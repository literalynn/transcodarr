"""Historique des jobs : liste paginée, détail, log complet, annulation, retry."""

from __future__ import annotations

import asyncio
import datetime
import os
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Query
from fastapi.responses import PlainTextResponse
from sqlalchemy import and_, func, select
from sqlalchemy.ext.asyncio import AsyncSession

from transcoder.api import schemas
from transcoder.api.deps import get_queue_manager
from transcoder.core.queue import QueueManager, reset_for_retry
from transcoder.core.replace import ReplaceError, restore_from_trash
from transcoder.db import get_db
from transcoder.enums import JobState, MediaStatus
from transcoder.models import Job, MediaFile

router = APIRouter(prefix="/jobs", tags=["jobs"])

_ACTIVE_STATES = (JobState.QUEUED, JobState.RUNNING, JobState.VALIDATING, JobState.REPLACING)


def _outcome_condition(outcome: str) -> Any:
    """Groupes d'issues lisibles pour l'UI (onglets/segments de l'historique)."""
    if outcome == "success":
        return Job.state == JobState.SUCCESS
    if outcome == "recovered":
        return and_(Job.state == JobState.SUCCESS, Job.attempt > 1)
    if outcome == "failed":
        return Job.state == JobState.FAILED
    if outcome == "no_gain":
        return Job.state == JobState.SKIPPED_NO_GAIN
    if outcome == "cancelled":
        return Job.state == JobState.CANCELLED
    if outcome == "active":
        return Job.state.in_(_ACTIVE_STATES)
    if outcome == "finished":
        return Job.state.not_in(_ACTIVE_STATES)
    raise HTTPException(422, f"issue inconnue : {outcome}")


_SORTS: dict[str, Any] = {
    "recent": (Job.id.desc(),),
    "duration": (Job.duration_s.desc().nulls_last(), Job.id.desc()),
    "gain": (Job.bytes_saved.desc().nulls_last(), Job.id.desc()),
    "size": (Job.src_size_bytes.desc().nulls_last(), Job.id.desc()),
    "attempt": (Job.attempt.desc(), Job.id.desc()),
}


@router.get("", response_model=schemas.JobPage)
async def list_jobs(
    session: AsyncSession = Depends(get_db),
    library_id: int | None = None,
    state: JobState | None = None,
    outcome: str | None = Query(
        default=None,
        pattern="^(success|recovered|failed|no_gain|cancelled|active|finished)$",
    ),
    failure_category: str | None = None,
    strategy: str | None = None,
    media_file_id: int | None = None,
    dry_run: bool | None = None,
    codec: str | None = None,
    date_from: datetime.datetime | None = None,
    date_to: datetime.datetime | None = None,
    search: str | None = None,
    sort: str = Query(default="recent", pattern="^(recent|duration|gain|size|attempt)$"),
    limit: int = Query(default=50, ge=1, le=500),
    offset: int = Query(default=0, ge=0),
) -> schemas.JobPage:
    stmt = select(Job)
    count_stmt = select(func.count()).select_from(Job)
    conditions = []
    if library_id is not None:
        conditions.append(Job.library_id == library_id)
    if state is not None:
        conditions.append(Job.state == state)
    if outcome:
        conditions.append(_outcome_condition(outcome))
    if failure_category:
        conditions.append(Job.failure_category == failure_category)
    if strategy:
        conditions.append(Job.strategy == strategy)
    if media_file_id is not None:
        conditions.append(Job.media_file_id == media_file_id)
    if dry_run is not None:
        conditions.append(Job.dry_run.is_(dry_run))
    if codec:
        conditions.append(Job.dst_codec == codec)
    if date_from is not None:
        conditions.append(Job.started_at >= date_from)
    if date_to is not None:
        conditions.append(Job.started_at <= date_to)
    if search:
        conditions.append(Job.src_path.ilike(f"%{search}%"))
    if conditions:
        stmt = stmt.where(*conditions)
        count_stmt = count_stmt.where(*conditions)
    total = (await session.scalar(count_stmt)) or 0
    rows = (
        (
            await session.execute(
                stmt.order_by(*_SORTS[sort]).limit(limit).offset(offset)
            )
        )
        .scalars()
        .all()
    )
    return schemas.JobPage(
        items=[schemas.JobOut.model_validate(r) for r in rows],
        meta=schemas.PageMeta(total=total, limit=limit, offset=offset),
    )


async def _get_job(session: AsyncSession, job_id: int) -> Job:
    job = await session.get(Job, job_id)
    if job is None:
        raise HTTPException(404, "job introuvable")
    return job


@router.get("/{job_id}", response_model=schemas.JobDetail)
async def job_detail(job_id: int, session: AsyncSession = Depends(get_db)) -> schemas.JobDetail:
    job = await _get_job(session, job_id)
    detail = schemas.JobDetail.model_validate(job)
    if job.trashed_path:
        detail.restorable = await asyncio.to_thread(os.path.exists, job.trashed_path)
    return detail


@router.post("/{job_id}/restore", response_model=schemas.ActionResult)
async def restore_original(
    job_id: int, session: AsyncSession = Depends(get_db)
) -> schemas.ActionResult:
    """Remet l'original depuis la corbeille à la place de la version transcodée.
    Le fichier passe en « ignoré » : sinon le prochain scan le réencoderait."""
    job = await _get_job(session, job_id)
    mf = await session.get(MediaFile, job.media_file_id, with_for_update=True)
    if job.state is not JobState.SUCCESS or not (job.trashed_path and job.src_path and job.dst_path):
        raise HTTPException(409, "aucun original à restaurer pour ce job")
    if mf is None or mf.path != job.dst_path or mf.size_bytes != job.dst_size_bytes:
        raise HTTPException(409, "le fichier a changé depuis cet encodage : restauration refusée")
    if mf.status is MediaStatus.PROCESSING:
        raise HTTPException(409, "fichier en cours de traitement")
    if job.src_path != job.dst_path and await session.scalar(
        select(MediaFile.id).where(MediaFile.path == job.src_path)
    ):
        raise HTTPException(409, "un autre fichier occupe déjà l'emplacement d'origine")
    try:
        size = await asyncio.to_thread(os.path.getsize, job.dst_path)
        if size != job.dst_size_bytes:
            raise ReplaceError("le fichier a changé depuis cet encodage : restauration refusée")
        await asyncio.to_thread(restore_from_trash, job.trashed_path, job.src_path, job.dst_path)
    except (OSError, ReplaceError) as exc:
        reason = getattr(exc, "strerror", None) or exc
        raise HTTPException(409, f"restauration impossible : {reason}") from exc
    job.trashed_path = None
    mf.path = job.src_path
    mf.status = MediaStatus.IGNORED
    mf.manual_rank = None
    mf.transcoder_tag = None
    mf.applied_rule_hash = None
    # Resondé au prochain scan
    mf.size_bytes = None
    mf.last_error = "original restauré depuis la corbeille"
    return schemas.ActionResult(ok=True, detail="original restauré, fichier ignoré")


async def read_log(job: Job) -> str:
    """Fichier de log s'il existe encore, sinon la fin gardée en base."""

    def read(path: str) -> str | None:
        try:
            with open(path, encoding="utf-8", errors="replace") as fh:
                return fh.read()
        except OSError:
            return None

    content = await asyncio.to_thread(read, job.log_path) if job.log_path else None
    return content if content is not None else job.log_tail or ""


@router.get("/{job_id}/log", response_class=PlainTextResponse)
async def job_log(
    job_id: int,
    download: bool = False,
    session: AsyncSession = Depends(get_db),
) -> PlainTextResponse:
    content = await read_log(await _get_job(session, job_id))
    headers = {}
    if download:
        headers["Content-Disposition"] = f'attachment; filename="job_{job_id}.log"'
    return PlainTextResponse(content, headers=headers)


@router.post("/{job_id}/cancel", response_model=schemas.ActionResult)
async def cancel_job(
    job_id: int,
    session: AsyncSession = Depends(get_db),
    qm: QueueManager = Depends(get_queue_manager),
) -> schemas.ActionResult:
    job = await _get_job(session, job_id)
    if job.state in (JobState.RUNNING, JobState.VALIDATING, JobState.REPLACING):
        if qm.cancel_job(job_id):
            return schemas.ActionResult(ok=True, detail="SIGTERM envoyé à FFmpeg")
        raise HTTPException(409, "job actif mais introuvable dans ce process")
    if job.state is JobState.QUEUED:
        job.state = JobState.CANCELLED
        job.error_message = "annulé avant démarrage"
        mf = await session.get(MediaFile, job.media_file_id)
        if mf is not None and mf.status in (MediaStatus.QUEUED, MediaStatus.PROCESSING):
            mf.status = MediaStatus.PENDING
        return schemas.ActionResult(ok=True, detail="job retiré de la file")
    raise HTTPException(409, f"job non annulable (état {job.state.value})")


@router.post("/{job_id}/retry", response_model=schemas.ActionResult)
async def retry_job(job_id: int, session: AsyncSession = Depends(get_db)) -> schemas.ActionResult:
    job = await _get_job(session, job_id)
    if job.state not in (JobState.FAILED, JobState.CANCELLED, JobState.SKIPPED_NO_GAIN):
        raise HTTPException(409, f"job non rejouable (état {job.state.value})")
    mf = await session.get(MediaFile, job.media_file_id)
    if mf is None:
        raise HTTPException(404, "fichier associé introuvable")
    if mf.status is MediaStatus.PROCESSING:
        raise HTTPException(409, "fichier en cours de traitement")
    if mf.status is MediaStatus.DONE:
        # Ancien échec d'un fichier réussi depuis : relancer réencoderait
        # le fichier déjà produit (utiliser « Forcer » si c'est voulu)
        raise HTTPException(409, "fichier déjà traité avec succès depuis cette tentative")
    if mf.status is MediaStatus.QUEUED:
        raise HTTPException(409, "fichier déjà en file d'attente")
    reset_for_retry(mf)
    return schemas.ActionResult(
        ok=True, detail="fichier remis en file : nouvelle série depuis la stratégie standard"
    )
