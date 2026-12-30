"""Configuration d'exploitation, lue depuis app_settings à chaque usage.

Toute la config runtime vit en base et est rechargée à chaud : le scanner
et chaque worker rechargent une RuntimeConfig avant chaque cycle — aucune
modification ne nécessite de redémarrage (§3).
"""

from __future__ import annotations

import datetime
from dataclasses import dataclass
from typing import Any

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from transcoder.models import AppSetting


@dataclass(frozen=True, slots=True)
class RuntimeConfig:
    """Vue typée d'app_settings au moment du chargement."""

    ffmpeg_path: str
    ffprobe_path: str
    mkvpropedit_path: str
    tmp_strategy: str
    tmp_dir: str
    trash_dir: str
    dry_run_out_dir: str
    log_dir: str
    trash_retention_days: int
    log_retention_days: int
    immediate_delete: bool
    dry_run_global: bool
    max_concurrent_jobs: int
    min_free_disk_gb: float
    queue_paused: bool
    dv_ssim_threshold: float
    dv_chroma_delta_max: float
    validation_decode: str
    max_retries: int
    early_abort_no_gain: bool
    # Pré-vol (core/preflight.py) : écarter les encodages sans gain prévisible
    # et tester le décodage de la source avant de lancer le GPU
    preflight_gain_check: bool
    preflight_decode_check: bool
    # Replis automatiques (core/strategy.py) après un échec lié au fichier
    auto_fallback: bool
    jellyfin_url: str | None
    jellyfin_api_key: str | None
    # Workers CPU des bibliothèques musique (0 = musique en attente)
    audio_workers: int = 2
    # Heures calmes « HH:MM » (heure locale du serveur) : aucun nouveau job entre les deux
    quiet_start: str | None = None
    quiet_end: str | None = None


def _str(values: dict[str, Any], key: str, default: str) -> str:
    v = values.get(key)
    return v if isinstance(v, str) and v else default


def _opt_str(values: dict[str, Any], key: str) -> str | None:
    v = values.get(key)
    return v if isinstance(v, str) and v else None


def _int(values: dict[str, Any], key: str, default: int) -> int:
    v = values.get(key)
    return int(v) if isinstance(v, (int, float)) and not isinstance(v, bool) else default


def _float(values: dict[str, Any], key: str, default: float) -> float:
    v = values.get(key)
    return float(v) if isinstance(v, (int, float)) and not isinstance(v, bool) else default


def _bool(values: dict[str, Any], key: str, default: bool) -> bool:
    v = values.get(key)
    return v if isinstance(v, bool) else default


def config_from_values(values: dict[str, Any]) -> RuntimeConfig:
    """Construit la vue typée (fonction pure, testée sans DB)."""
    return RuntimeConfig(
        ffmpeg_path=_str(values, "ffmpeg_path", "/usr/lib/jellyfin-ffmpeg/ffmpeg"),
        ffprobe_path=_str(values, "ffprobe_path", "/usr/lib/jellyfin-ffmpeg/ffprobe"),
        mkvpropedit_path=_str(values, "mkvpropedit_path", "/usr/bin/mkvpropedit"),
        tmp_strategy=_str(values, "tmp_strategy", "sibling"),
        tmp_dir=_str(values, "tmp_dir", "/data/tmp"),
        trash_dir=_str(values, "trash_dir", "/data/trash"),
        dry_run_out_dir=_str(values, "dry_run_out_dir", "/data/out"),
        log_dir=_str(values, "log_dir", "/data/logs"),
        trash_retention_days=_int(values, "trash_retention_days", 14),
        log_retention_days=_int(values, "log_retention_days", 90),
        immediate_delete=_bool(values, "immediate_delete", False),
        dry_run_global=_bool(values, "dry_run_global", True),
        max_concurrent_jobs=_int(values, "max_concurrent_jobs", 1),
        min_free_disk_gb=_float(values, "min_free_disk_gb", 20.0),
        queue_paused=_bool(values, "queue_paused", False),
        dv_ssim_threshold=_float(values, "dv_ssim_threshold", 0.90),
        dv_chroma_delta_max=_float(values, "dv_chroma_delta_max", 8.0),
        validation_decode=_str(values, "validation_decode", "full"),
        max_retries=_int(values, "max_retries", 2),
        early_abort_no_gain=_bool(values, "early_abort_no_gain", True),
        preflight_gain_check=_bool(values, "preflight_gain_check", True),
        preflight_decode_check=_bool(values, "preflight_decode_check", True),
        auto_fallback=_bool(values, "auto_fallback", True),
        jellyfin_url=_opt_str(values, "jellyfin_url"),
        jellyfin_api_key=_opt_str(values, "jellyfin_api_key"),
        audio_workers=_int(values, "audio_workers", 2),
        quiet_start=_opt_str(values, "quiet_start"),
        quiet_end=_opt_str(values, "quiet_end"),
    )


def quiet_until(
    config: RuntimeConfig, now: datetime.datetime | None = None
) -> datetime.datetime | None:
    """Fin des heures calmes en cours, None en dehors. La plage peut passer minuit."""
    if not config.quiet_start or not config.quiet_end:
        return None
    now = now or datetime.datetime.now().astimezone()
    start = datetime.time.fromisoformat(config.quiet_start)
    end = datetime.time.fromisoformat(config.quiet_end)
    current = now.time()
    inside = start <= current < end if start <= end else (current >= start or current < end)
    if not inside:
        return None
    day = now.date() + datetime.timedelta(days=1 if current >= end else 0)
    return datetime.datetime.combine(day, end).astimezone(now.tzinfo)


async def load_runtime_config(session: AsyncSession) -> RuntimeConfig:
    rows = (await session.execute(select(AppSetting))).scalars().all()
    return config_from_values({r.key: r.value for r in rows})
