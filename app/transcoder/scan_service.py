"""Orchestration des scans : déclenchement manuel (API) + cron APScheduler.

Chaque bibliothèque a son propre cron (`libraries.scan_cron`) ; le
scheduler est rechargé quand la config des bibliothèques change.
"""

from __future__ import annotations

import asyncio
import datetime
import logging
from collections.abc import Callable
from typing import Any

from apscheduler.schedulers.asyncio import AsyncIOScheduler
from apscheduler.triggers.cron import CronTrigger
from sqlalchemy import null, or_, select, update

from transcoder.core.dovi import DvCapabilities
from transcoder.core.jellyfin import fetch_dates_created
from transcoder.core.replace import purge_old_logs, purge_trash
from transcoder.core.scanner import ScanResult, scan_library
from transcoder.db import session_scope
from transcoder.enums import JobState, MediaType
from transcoder.events import event_bus
from transcoder.models import Job, Library
from transcoder.runtime_config import load_runtime_config

logger = logging.getLogger(__name__)

# Un seul scan à la fois : un scan cron et un scan manuel simultanés
# n'apportent que des conflits d'upsert.
_scan_lock = asyncio.Lock()

# État affiché par l'UI (GET /scans), perdu au redémarrage : le scan en cours et
# le bilan du dernier scan de chaque bibliothèque
running: dict[str, Any] | None = None
last_scans: dict[int, dict[str, Any]] = {}


def _now() -> datetime.datetime:
    return datetime.datetime.now(tz=datetime.UTC)


async def run_scan(
    dv_caps: DvCapabilities, library_ids: list[int] | None = None
) -> dict[int, dict[str, Any]]:
    """Scanne les bibliothèques activées (toutes, ou celles demandées)."""
    global running
    async with _scan_lock:
        results: dict[int, dict[str, Any]] = {}
        async with session_scope() as session:
            config = await load_runtime_config(session)
            stmt = select(Library).where(Library.enabled.is_(True))
            if library_ids:
                stmt = select(Library).where(Library.id.in_(library_ids))
            libraries = (await session.execute(stmt)).scalars().all()

        jellyfin_dates: dict[str, datetime.datetime] = {}
        # Films et épisodes seulement : inutile pour la musique
        if (
            config.jellyfin_url
            and config.jellyfin_api_key
            and any(lib.media_type is MediaType.VIDEO for lib in libraries)
        ):
            jellyfin_dates = await fetch_dates_created(
                config.jellyfin_url, config.jellyfin_api_key
            )

        # Une session/transaction PAR bibliothèque : sur 70k fichiers, une
        # transaction unique rendrait le scan invisible pendant des heures.
        for lib_id in [lib.id for lib in libraries]:
            async with session_scope() as session:
                library = await session.get(Library, lib_id)
                if library is None:
                    continue
                event_bus.publish_queue(
                    {"type": "scan_started", "library_id": library.id, "name": library.name}
                )

                started = _now()
                running = state = {
                    "library_id": library.id, "name": library.name, "phase": "listing",
                    "done": 0, "total": 0, "started_at": started,
                }

                def on_progress(
                    phase: str, done: int, total: int, state: dict[str, Any] = state
                ) -> None:
                    state.update(phase=phase, done=done, total=total)

                try:
                    result: ScanResult = await scan_library(
                        session,
                        library,
                        config=config,
                        dv_caps=dv_caps,
                        jellyfin_dates=jellyfin_dates,
                        on_progress=on_progress,
                    )
                finally:
                    running = None
                results[library.id] = result.as_dict()
            finished = _now()
            last_scans[lib_id] = {
                "finished_at": finished,
                "duration_s": (finished - started).total_seconds(),
                "scanned": result.scanned,
                "new": result.new,
                "queued": result.queued,
                "removed": result.removed,
                "errors": len(result.errors),
            }
            event_bus.publish_queue(
                {
                    "type": "scan_finished",
                    "library_id": lib_id,
                    "result": results.get(lib_id, {}),
                }
            )
        return results


async def run_maintenance() -> dict[str, int]:
    """Maintenance quotidienne : rétention corbeille (§5.6) et logs."""
    # Bilan de validation, commande et diagnostic d'un encodage réussi suivent la
    # rétention de ses logs ; gains, tailles et échecs restent pour les statistiques
    details = (Job.ffmpeg_cmd, Job.validation_report, Job.diagnostics)
    async with session_scope() as session:
        config = await load_runtime_config(session)
    trashed = await asyncio.to_thread(
        purge_trash, config.trash_dir, config.trash_retention_days
    )
    logs = await asyncio.to_thread(
        purge_old_logs, config.log_dir, config.log_retention_days
    )
    async with session_scope() as session:
        slimmed = (
            await session.execute(
                update(Job)
                .where(
                    Job.state == JobState.SUCCESS,
                    Job.finished_at < _now() - datetime.timedelta(days=config.log_retention_days),
                    or_(*(c.is_not(None) for c in details)),
                )
                .values({c: null() for c in details})
                .execution_options(synchronize_session=False)
            )
        ).rowcount
    if slimmed:
        logger.info("Historique : détails de %d encodage(s) expirés", slimmed)
    return {"trash_purged": trashed, "logs_purged": logs, "jobs_slimmed": slimmed}


class ScanScheduler:
    """Crons de scan par bibliothèque (APScheduler), rechargés à chaud."""

    def __init__(self, dv_caps_getter: Callable[[], DvCapabilities]) -> None:
        self._scheduler = AsyncIOScheduler()
        self._dv_caps_getter = dv_caps_getter

    def start(self) -> None:
        self._scheduler.start()

    def shutdown(self) -> None:
        if self._scheduler.running:
            self._scheduler.shutdown(wait=False)

    def next_runs(self) -> dict[int, datetime.datetime]:
        """Prochain scan planifié par bibliothèque."""
        prefix = "scan-lib-"
        return {
            int(job.id.removeprefix(prefix)): job.next_run_time
            for job in self._scheduler.get_jobs()
            if job.id.startswith(prefix)
        }

    async def reload(self) -> None:
        """Reconstruit tous les jobs cron depuis la table libraries."""
        self._scheduler.remove_all_jobs()
        async with session_scope() as session:
            libraries = (
                (await session.execute(select(Library).where(Library.enabled.is_(True))))
                .scalars()
                .all()
            )
            for lib in libraries:
                if not lib.scan_cron:
                    continue
                try:
                    trigger = CronTrigger.from_crontab(lib.scan_cron)
                except ValueError as exc:
                    logger.error(
                        "Cron invalide pour %s (« %s ») : %s", lib.name, lib.scan_cron, exc
                    )
                    continue
                self._scheduler.add_job(
                    run_scan,
                    trigger,
                    args=[self._dv_caps_getter(), [lib.id]],
                    id=f"scan-lib-{lib.id}",
                    replace_existing=True,
                    coalesce=True,
                    max_instances=1,
                )
        # Maintenance quotidienne : rétention corbeille + logs (04:30)
        self._scheduler.add_job(
            run_maintenance,
            CronTrigger.from_crontab("30 4 * * *"),
            id="maintenance",
            replace_existing=True,
            coalesce=True,
            max_instances=1,
        )
        logger.info("Scheduler de scans rechargé : %d cron(s)", len(self._scheduler.get_jobs()))
