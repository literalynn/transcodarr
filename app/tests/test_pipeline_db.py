"""Pipeline complet contre une vraie base PostgreSQL (§9.6, complément e2e).

Couvre ce que l'e2e logicielle ne peut pas : claim `FOR UPDATE SKIP LOCKED`,
préparation (sonde + règle depuis la DB), finalisation en base, et le
REMPLACEMENT ATOMIQUE réel (corbeille, mtime, tag) après les 9 validations.

L'encodeur matériel est remplacé par libx265 via monkeypatch du builder
(même squelette de commande) : aucun GPU requis. Skip propre si PostgreSQL
ou ffmpeg/libx265 sont absents.
"""

from __future__ import annotations

import asyncio
import os
import shutil
import subprocess
import uuid
from pathlib import Path
from typing import Any

import pytest

from transcoder.config import get_settings
from transcoder.runtime_config import RuntimeConfig

def _find_tool(binary: str) -> str | None:
    """Cherche dans le PATH puis à l'emplacement jellyfin-ffmpeg (conteneur)."""
    found = shutil.which(binary)
    if found:
        return found
    candidate = f"/usr/lib/jellyfin-ffmpeg/{binary}"
    return candidate if os.access(candidate, os.X_OK) else None

FFMPEG = _find_tool("ffmpeg")
FFPROBE = _find_tool("ffprobe")


def _db_reachable() -> bool:
    import asyncpg

    async def ping() -> bool:
        settings = get_settings()
        try:
            conn = await asyncio.wait_for(
                asyncpg.connect(
                    host=settings.postgres_host,
                    port=settings.postgres_port,
                    user=settings.postgres_user,
                    password=settings.postgres_password,
                    database=settings.postgres_db,
                ),
                timeout=3.0,
            )
        except Exception:
            return False
        await conn.close()
        return True

    return asyncio.run(ping())


def _has_libx265() -> bool:
    if FFMPEG is None:
        return False
    out = subprocess.run(
        [FFMPEG, "-hide_banner", "-encoders"], capture_output=True, text=True
    ).stdout
    return " libx265 " in out


pytestmark = pytest.mark.skipif(
    FFMPEG is None or FFPROBE is None or not _has_libx265() or not _db_reachable(),
    reason="PostgreSQL ou ffmpeg/libx265 indisponibles : pipeline DB skippé",
)


def _runtime_config(tmp_path: Path) -> RuntimeConfig:
    assert FFMPEG is not None and FFPROBE is not None
    return RuntimeConfig(
        ffmpeg_path=FFMPEG,
        ffprobe_path=FFPROBE,
        mkvpropedit_path="/nonexistent",
        tmp_strategy="sibling",
        tmp_dir=str(tmp_path / "tmp"),
        trash_dir=str(tmp_path / "trash"),
        dry_run_out_dir=str(tmp_path / "out"),
        log_dir=str(tmp_path / "logs"),
        trash_retention_days=14,
        log_retention_days=90,
        immediate_delete=False,
        dry_run_global=True,  # la bibliothèque surcharge à False
        max_concurrent_jobs=2,
        min_free_disk_gb=0.0,
        queue_paused=False,
        dv_ssim_threshold=0.90,
        dv_chroma_delta_max=8.0,
        validation_decode="full",
        max_retries=2,
        early_abort_no_gain=False,  # mire courte : la projection serait bruitée
        preflight_gain_check=True,
        preflight_decode_check=True,
        auto_fallback=True,
        jellyfin_url=None,
        jellyfin_api_key=None,
    )


@pytest.mark.parametrize("gpu_decode_fails", [False, True])
async def test_claim_process_validate_replace(tmp_path: Path, gpu_decode_fails: bool) -> None:
    from sqlalchemy import select

    from transcoder.core.capabilities import Capabilities, EncoderTest, GpuCapability
    from transcoder.core.cmd_builder import BuildParams, input_flags, stream_mapping_args
    from transcoder.core.dovi import DvCapabilities
    from transcoder.core.queue import QueueManager
    from transcoder.core.rules import build_transcoder_tag
    from transcoder.core.scanner import scan_library
    from transcoder.db import dispose_engine, session_scope
    from transcoder.enums import Codec, GpuApi, JobState, MediaStatus
    from transcoder.models import BitrateRule, Gpu, Job, Library, MediaFile
    from transcoder.seed_data import SEED_BITRATES, default_bufsize_kbps, default_max_kbps
    import transcoder.core.queue as queue_module

    assert FFMPEG is not None and FFPROBE is not None
    marker = uuid.uuid4().hex[:8]

    # --- Source : mire haut bitrate + audio, mtime ancien -------------------
    media_dir = tmp_path / "Films"
    media_dir.mkdir()
    src = media_dir / "film.mkv"
    subprocess.run(
        [
            FFMPEG, "-hide_banner", "-nostdin", "-y", "-v", "error",
            "-f", "lavfi", "-i", "testsrc2=duration=6:size=640x360:rate=25",
            "-f", "lavfi", "-i", "sine=duration=6",
            "-c:v", "libx264", "-b:v", "2500k", "-pix_fmt", "yuv420p",
            "-c:a", "aac", str(src),
        ],
        check=True,
    )
    os.utime(src, (1_600_000_000, 1_500_000_000))
    original_size = src.stat().st_size

    config = _runtime_config(tmp_path)

    # --- Bibliothèque + règles en base --------------------------------------
    async with session_scope() as session:
        lib = Library(
            name=f"pipeline-test-{marker}",
            path=str(media_dir),
            priority=10_000,
            scan_cron=None,
            dry_run=False,  # remplacement RÉEL testé (surcharge §9.4)
        )
        session.add(lib)
        gpu_row = Gpu(
            name=f"software-test-{marker}",
            drm_node=f"/dev/null-{marker}",
            api=GpuApi.QSV,
            worker_count=1,
            enabled=True,
        )
        session.add(gpu_row)
        await session.flush()
        lib_id = lib.id
        gpu_id = gpu_row.id
        for bucket, (sdr, _hdr) in SEED_BITRATES[Codec.HEVC]["Movies"].items():
            for is_hdr, target in ((False, 300), (True, sdr)):
                session.add(
                    BitrateRule(
                        library_id=lib_id,
                        codec=Codec.HEVC,
                        resolution_bucket=bucket,
                        is_hdr=is_hdr,
                        target_bitrate_kbps=target,
                        max_bitrate_kbps=default_max_kbps(target),
                        bufsize_kbps=default_bufsize_kbps(target),
                    )
                )
                session.add(
                    BitrateRule(
                        library_id=lib_id,
                        codec=Codec.AV1,
                        resolution_bucket=bucket,
                        is_hdr=is_hdr,
                        target_bitrate_kbps=target,
                        max_bitrate_kbps=default_max_kbps(target),
                        bufsize_kbps=default_bufsize_kbps(target),
                    )
                )

    try:
        # --- Scan : le fichier doit finir queued (pas de tag) ----------------
        async with session_scope() as session:
            lib_obj = await session.get(Library, lib_id)
            assert lib_obj is not None
            result = await scan_library(
                session,
                lib_obj,
                config=config,
                dv_caps=DvCapabilities(libplacebo_dv=False, libplacebo=False),
            )
            assert result.queued == 1, result.as_dict()
        async with session_scope() as session:
            mf = (
                await session.execute(
                    select(MediaFile).where(MediaFile.library_id == lib_id)
                )
            ).scalar_one()
            assert mf.status is MediaStatus.QUEUED
            assert mf.estimated_gain_bytes is not None and mf.estimated_gain_bytes > 0
            mf.manual_rank = 0  # tête de queue : le claim doit prendre CE fichier
            media_id = mf.id

        # --- Capacités factices + builder logiciel ---------------------------
        gpu_cap = GpuCapability(
            gpu_id=gpu_id,
            name="software-test",
            drm_node="/dev/null",
            configured_api=GpuApi.QSV,
            effective_api=GpuApi.QSV,
            fell_back_to_vaapi=False,
            encoders={"hevc_qsv": EncoderTest(encoder="hevc_qsv", ok=True)},
            p5_zero_copy=False,
        )
        caps = Capabilities(
            ffmpeg_ok=True,
            ffmpeg_version="test",
            ffprobe_ok=True,
            libplacebo=False,
            libplacebo_dv=False,
            mkvpropedit_ok=False,
            gpus=[gpu_cap],
        )

        def software_cmd(params: BuildParams) -> list[str]:
            # Même squelette §5.3 que le builder (plan de pistes, options
            # d'entrée de la stratégie), encodeur logiciel
            if gpu_decode_fails and params.gpu_decode:
                return ["sh", "-c", "echo 'Failed to configure output pad' >&2; exit 218"]
            return [
                params.ffmpeg_path, "-hide_banner", "-nostdin", "-y",
                *input_flags(params.strategy, params.input_format),
                "-i", params.src_path,
                *stream_mapping_args(params.stream_plan, "libx265"),
                "-preset:v", "ultrafast",
                "-b:v", f"{params.rule.target_kbps}k",
                "-maxrate", f"{params.rule.max_kbps}k",
                "-bufsize", f"{params.rule.bufsize_kbps}k",
                "-pix_fmt", "yuv420p",
                "-map_metadata", "0", "-map_chapters", "0",
                "-metadata", f"TRANSCODER_TAG={build_transcoder_tag(params.rule)}",
                "-progress", "pipe:1", "-nostats", "-loglevel", "warning",
                params.dst_path,
            ]

        original_builder = queue_module.build_ffmpeg_cmd
        queue_module.build_ffmpeg_cmd = software_cmd  # type: ignore[assignment]
        try:
            qm = QueueManager(caps)
            work = await qm._claim([Codec.HEVC])
            assert work is not None and work.media_id == media_id
            await qm._process(work, gpu_cap, 0, config)
        finally:
            queue_module.build_ffmpeg_cmd = original_builder  # type: ignore[assignment]

        # --- Assertions : DB + filesystem ------------------------------------
        async with session_scope() as session:
            job = (
                await session.execute(
                    select(Job).where(Job.media_file_id == media_id).order_by(Job.id.desc())
                )
            ).scalars().first()
            assert job is not None
            assert job.state is JobState.SUCCESS, (job.state, job.error_message)
            assert job.dry_run is False
            assert job.exit_code == 0
            assert job.validation_report is not None
            assert job.validation_report["outcome"] == "passed"
            assert job.bytes_saved is not None and job.bytes_saved > 0
            assert job.trashed_path is not None
            assert job.dst_path == str(src)
            assert job.diagnostics is not None
            decode = job.diagnostics["strategy"]["decode"]
            assert decode == ("cpu_fallback" if gpu_decode_fails else "cpu")
            assert job.ffmpeg_cmd is not None and job.ffmpeg_cmd[0] == FFMPEG

            mf2 = await session.get(MediaFile, media_id)
            assert mf2 is not None
            assert mf2.status is MediaStatus.DONE
            assert mf2.video_codec == "hevc"
            assert mf2.applied_rule_hash == job.rule_hash
            assert mf2.transcoder_tag is not None and "jftranscoder-v1" in mf2.transcoder_tag

            # Remplacement atomique réel (§5.6)
            assert src.exists()
            assert src.stat().st_size < original_size  # réencodé, plus petit
            assert os.stat(src).st_mtime == pytest.approx(1_500_000_000)  # mtime restauré
            assert Path(job.trashed_path).exists()  # original en corbeille
            assert Path(job.trashed_path).stat().st_size == original_size
            assert job.log_path is not None and os.path.exists(job.log_path)

        # --- Anti-boucle : un rescan ne re-queue PAS le fichier (§5.7) -------
        async with session_scope() as session:
            lib_obj = await session.get(Library, lib_id)
            assert lib_obj is not None
            rescan = await scan_library(
                session,
                lib_obj,
                config=config,
                dv_caps=DvCapabilities(libplacebo_dv=False, libplacebo=False),
            )
            assert rescan.queued == 0, rescan.as_dict()
        async with session_scope() as session:
            mf3 = await session.get(MediaFile, media_id)
            assert mf3 is not None and mf3.status is MediaStatus.DONE
    finally:
        async with session_scope() as session:
            lib_obj = await session.get(Library, lib_id)
            if lib_obj is not None:
                await session.delete(lib_obj)
            gpu_obj = await session.get(Gpu, gpu_id)
            if gpu_obj is not None:
                await session.delete(gpu_obj)
        await dispose_engine()


async def test_music_final_path_held_by_stale_row(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """FLAC → Opus alors qu'une fiche périmée occupe déjà le chemin .opus (prod,
    10/30 : .opus remplacé par un nouveau FLAC de Lidarr avant le scan). Le job
    était annulé par la contrainte d'unicité alors que le fichier était remplacé."""
    from sqlalchemy import select

    import transcoder.core.queue as queue_module
    from transcoder.core.audio import MUSIC_EXTENSIONS
    from transcoder.core.capabilities import Capabilities
    from transcoder.core.dovi import DvCapabilities
    from transcoder.core.queue import QueueManager
    from transcoder.core.scanner import scan_library
    from transcoder.db import dispose_engine, session_scope
    from transcoder.enums import AudioCodec, AudioContainer, JobState, MediaStatus, MediaType
    from transcoder.models import Job, Library, MediaFile

    assert FFMPEG is not None
    root = tmp_path / "Musique"
    (root / "Album").mkdir(parents=True)
    src = root / "Album" / "01.flac"
    final = src.with_suffix(".opus")
    subprocess.run(
        [FFMPEG, "-v", "error", "-f", "lavfi", "-i", "anoisesrc=d=6:c=pink:r=44100:a=0.5",
         "-ac", "2", "-c:a", "flac", str(src)],
        check=True,
    )
    os.utime(src, (1_600_000_000, 1_500_000_000))
    config = _runtime_config(tmp_path)

    async with session_scope() as session:
        lib = Library(
            name=f"music-test-{uuid.uuid4().hex[:8]}",
            path=str(root),
            priority=10_000,
            scan_cron=None,
            dry_run=False,
            media_type=MediaType.MUSIC,
            audio_codec=AudioCodec.OPUS,
            audio_container=AudioContainer.OPUS,
            audio_bitrate_kbps=128,
            include_extensions=list(MUSIC_EXTENSIONS),
        )
        session.add(lib)
        await session.flush()
        lib_id = lib.id

    try:
        async with session_scope() as session:
            lib_obj = await session.get(Library, lib_id)
            assert lib_obj is not None
            result = await scan_library(
                session,
                lib_obj,
                config=config,
                dv_caps=DvCapabilities(libplacebo_dv=False, libplacebo=False),
            )
            assert result.queued == 1, result.as_dict()
        async with session_scope() as session:
            mf = (
                await session.execute(select(MediaFile).where(MediaFile.library_id == lib_id))
            ).scalar_one()
            mf.manual_rank = 0
            media_id = mf.id
            stale = MediaFile(library_id=lib_id, path=str(final), status=MediaStatus.DONE)
            session.add(stale)
            await session.flush()
            stale_id = stale.id

        qm = QueueManager(
            Capabilities(
                ffmpeg_ok=True,
                ffmpeg_version="test",
                ffprobe_ok=True,
                libplacebo=False,
                libplacebo_dv=False,
                mkvpropedit_ok=False,
                gpus=[],
            )
        )
        work = await qm._claim([], MediaType.MUSIC)
        assert work is not None and work.media_id == media_id

        # Annulé pendant la validation : l'original était quand même remplacé
        real_validate = queue_module.validate_audio_output

        async def cancelled_meanwhile(*args: Any, **kwargs: Any) -> Any:
            assert qm.cancel_job(work.job_id)
            return await real_validate(*args, **kwargs)

        with monkeypatch.context() as patched:
            patched.setattr(queue_module, "validate_audio_output", cancelled_meanwhile)
            await qm._process_audio(work, 0, config)
        assert [p.name for p in (root / "Album").rglob("*")] == ["01.flac"]
        async with session_scope() as session:
            cancelled = await session.get(Job, work.job_id)
            assert cancelled is not None and cancelled.state is JobState.CANCELLED
            await session.delete(cancelled)
            row = await session.get(MediaFile, media_id)
            assert row is not None and row.status is MediaStatus.PENDING
            row.status, row.manual_rank = MediaStatus.QUEUED, 0

        work = await qm._claim([], MediaType.MUSIC)
        assert work is not None and work.media_id == media_id
        await qm._process_audio(work, 0, config)

        async with session_scope() as session:
            job = (
                await session.execute(select(Job).where(Job.media_file_id == media_id))
            ).scalar_one()
            assert job.state is JobState.SUCCESS, (job.state, job.error_message)
            mf2 = await session.get(MediaFile, media_id)
            assert mf2 is not None and mf2.status is MediaStatus.DONE
            assert mf2.path == str(final)
            assert await session.get(MediaFile, stale_id) is None
        assert final.exists() and not src.exists()
    finally:
        async with session_scope() as session:
            lib_obj = await session.get(Library, lib_id)
            if lib_obj is not None:
                await session.delete(lib_obj)
        await dispose_engine()


async def test_scan_off_loop_keeps_rows_renamed_meanwhile(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Le parcours et les stat ne tournent pas sur la boucle (API figée 3 jours
    par une coupure NFS), et une fiche renommée par un job pendant le parcours,
    ou devenue illisible, n'est pas prise pour un fichier disparu."""
    import threading

    from sqlalchemy import select

    from transcoder.core import scanner
    from transcoder.core.dovi import DvCapabilities
    from transcoder.db import dispose_engine, session_scope
    from transcoder.enums import MediaStatus, MediaType
    from transcoder.models import Library, MediaFile

    media_dir = tmp_path / "Musique"
    media_dir.mkdir()
    # 01 est renommé après avoir été listé, 02 avant
    flacs = [media_dir / "01.flac", media_dir / "02.flac"]
    opus = [f.with_suffix(".opus") for f in flacs]
    gone, unreadable = media_dir / "03.flac", media_dir / "04.flac"
    for f in flacs:
        f.touch()

    async with session_scope() as session:
        lib = Library(
            name=f"scan-test-{uuid.uuid4().hex[:8]}", path=str(media_dir), priority=10_000,
            scan_cron=None, dry_run=False, media_type=MediaType.MUSIC,
            include_extensions=["flac", "opus"],
        )
        session.add(lib)
        await session.flush()
        lib_id = lib.id
        session.add_all(
            MediaFile(library_id=lib_id, path=str(p), status=MediaStatus.DONE)
            for p in (*flacs, gone, unreadable)
        )

    walked, renamed = threading.Event(), threading.Event()
    real_walk, real_stat = scanner._walk_media_files, os.stat
    stat_on_loop: list[str] = []

    def walk_during_a_job(root: str, *args: Any) -> dict[str, scanner.FileStat]:
        before = real_walk(root, *args)
        walked.set()
        # Sur la boucle, le job ci-dessous ne pourrait pas avancer
        assert renamed.wait(timeout=10), "parcours sur la boucle asyncio"
        after = real_walk(root, *args)
        return {str(flacs[0]): before[str(flacs[0])], str(opus[1]): after[str(opus[1])]}

    def spy_stat(path: object, *args: object, **kwargs: object) -> os.stat_result:
        if str(path).startswith(str(media_dir)):
            if threading.current_thread() is threading.main_thread():
                stat_on_loop.append(str(path))
            if str(path) == str(unreadable):
                raise TimeoutError("NFS")
        return real_stat(path, *args, **kwargs)  # type: ignore[arg-type]

    async def jobs_rename_flacs() -> None:
        await asyncio.to_thread(walked.wait, 10)
        async with session_scope() as session:
            for src, dst in zip(flacs, opus, strict=True):
                src.rename(dst)
                mf = (
                    await session.execute(select(MediaFile).where(MediaFile.path == str(src)))
                ).scalar_one()
                mf.path = str(dst)
        renamed.set()

    monkeypatch.setattr(scanner, "_walk_media_files", walk_during_a_job)
    monkeypatch.setattr(os, "stat", spy_stat)
    try:
        async with session_scope() as session:
            lib_obj = await session.get(Library, lib_id)
            assert lib_obj is not None
            result, _ = await asyncio.gather(
                scanner.scan_library(
                    session, lib_obj, config=_runtime_config(tmp_path),
                    dv_caps=DvCapabilities(libplacebo_dv=False, libplacebo=False),
                ),
                jobs_rename_flacs(),
            )
        assert result.removed == 1, result.as_dict()
        assert stat_on_loop == []
        async with session_scope() as session:
            paths = set(
                await session.scalars(select(MediaFile.path).where(MediaFile.library_id == lib_id))
            )
        assert paths == {*map(str, opus), str(unreadable)}
    finally:
        monkeypatch.undo()
        async with session_scope() as session:
            lib_obj = await session.get(Library, lib_id)
            if lib_obj is not None:
                await session.delete(lib_obj)
        await dispose_engine()


async def test_gain_by_bucket_is_weighted_by_job_count(tmp_path: Path) -> None:
    """Regroupé en SQL par résolution brute puis par bucket : la moyenne reste
    celle des jobs, pas une moyenne de moyennes."""
    import datetime
    from decimal import Decimal

    from transcoder.api.routers.stats import gain_by_bucket
    from transcoder.db import dispose_engine, get_session_factory
    from transcoder.enums import JobState, MediaStatus, MediaType
    from transcoder.models import Job, Library, MediaFile

    codec = f"test-{uuid.uuid4().hex[:8]}"
    try:
        async with get_session_factory()() as session:  # jamais commité
            lib = Library(
                name=codec, path=str(tmp_path), priority=10_000, scan_cron=None,
                dry_run=False, media_type=MediaType.VIDEO,
            )
            session.add(lib)
            await session.flush()
            mf = MediaFile(library_id=lib.id, path=str(tmp_path / "a.mkv"), status=MediaStatus.DONE)
            session.add(mf)
            await session.flush()
            session.add_all(
                Job(
                    media_file_id=mf.id, library_id=lib.id, state=JobState.SUCCESS,
                    dry_run=False, rule_hash="x", dst_codec=codec, src_resolution=resolution,
                    gain_percent=Decimal(gain),
                    finished_at=datetime.datetime.now(tz=datetime.UTC),
                )
                for resolution, gain in (
                    ("1920x1080", "10"), ("1920x1080", "20"), ("1920x1080", "30"),
                    ("1920x1036", "80"), ("3840x2160", "50"),
                    ("illisible", "99"), ("1920xabc", "99"), (None, "99"),
                )
            )
            await session.flush()
            rows = [r for r in await gain_by_bucket(session=session, days=None) if r["codec"] == codec]
        assert rows == [
            {"resolution": "2160p", "codec": codec, "avg_gain_percent": 50.0, "count": 1},
            {"resolution": "1080p", "codec": codec, "avg_gain_percent": 35.0, "count": 4},
        ]
    finally:
        await dispose_engine()


async def test_scan_of_unmounted_share_keeps_every_row(tmp_path: Path) -> None:
    """Partage démonté : dossier présent mais vide. Le scan effaçait toutes les
    fiches de la bibliothèque et leur historique."""
    from sqlalchemy import func, select

    from transcoder.core.dovi import DvCapabilities
    from transcoder.core.scanner import scan_library
    from transcoder.db import dispose_engine, get_session_factory
    from transcoder.enums import MediaStatus
    from transcoder.models import Library, MediaFile

    media_dir = tmp_path / "Films"
    media_dir.mkdir()
    try:
        async with get_session_factory()() as session:
            lib = Library(name=f"vide-{uuid.uuid4().hex[:8]}", path=str(media_dir), dry_run=False)
            session.add(lib)
            await session.flush()
            session.add(
                MediaFile(library_id=lib.id, path=str(media_dir / "a.mkv"), status=MediaStatus.DONE)
            )
            await session.commit()
            result = await scan_library(
                session, lib, config=_runtime_config(tmp_path),
                dv_caps=DvCapabilities(libplacebo_dv=False, libplacebo=False),
            )
            left = await session.scalar(
                select(func.count()).select_from(MediaFile).where(MediaFile.library_id == lib.id)
            )
            await session.delete(lib)
            await session.commit()
        assert (result.removed, len(result.errors), left) == (0, 1, 1)
    finally:
        await dispose_engine()


async def test_api_stats_scans_settings_and_restore(tmp_path: Path) -> None:
    """Les requêtes du tableau de bord répondent sur une vraie base, les réglages
    hors bornes sont refusés et un original revient de la corbeille."""
    import datetime
    from decimal import Decimal
    from types import SimpleNamespace

    from fastapi import HTTPException

    from transcoder import scan_service
    from transcoder.api import schemas
    from transcoder.api.routers import files, jobs, queue, stats, system
    from transcoder.db import dispose_engine, get_session_factory
    from transcoder.enums import JobState, MediaStatus, MediaType
    from transcoder.models import Job, Library, MediaFile

    now = datetime.datetime.now(tz=datetime.UTC)
    music = tmp_path / "Musique"
    trash = tmp_path / "corbeille" / "1-job1"
    music.mkdir()
    trash.mkdir(parents=True)
    (music / "a.opus").write_bytes(b"N" * 400)
    (trash / "a.flac").write_bytes(b"O" * 1000)
    qm: Any = SimpleNamespace(worker_count=lambda: 3, active_jobs=list)
    try:
        async with get_session_factory()() as session:  # jamais commité
            before = await stats.reliability(session=session, days=None)
            saved = (await stats.summary(session=session, qm=qm))["bytes_saved"]
            lib = Library(
                name=f"api-{uuid.uuid4().hex[:8]}", path=str(music), dry_run=False,
                media_type=MediaType.MUSIC, priority=10_000,
            )
            session.add(lib)
            await session.flush()
            mf = MediaFile(
                library_id=lib.id, path=str(music / "a.opus"), status=MediaStatus.DONE,
                size_bytes=400, audio_codec="opus",
            )
            waiting = MediaFile(
                library_id=lib.id, path=str(music / "b.flac"), status=MediaStatus.QUEUED
            )
            session.add_all([mf, waiting])
            await session.flush()

            def job(state: JobState, **kw: Any) -> Job:
                return Job(
                    media_file_id=mf.id, library_id=lib.id, state=state, dry_run=False,
                    rule_hash="x", finished_at=now, duration_s=Decimal(kw.pop("s", "10")), **kw,
                )

            done = job(
                JobState.SUCCESS, strategy="standard", attempt=2, bytes_saved=600,
                gain_percent=Decimal(60), src_path=str(music / "a.flac"), src_codec="flac",
                dst_path=str(music / "a.opus"), dst_size_bytes=400, dst_codec="opus",
                trashed_path=str(trash / "a.flac"), ffmpeg_cmd=["ffmpeg"],
            )
            session.add_all([
                done,
                job(JobState.SUCCESS, strategy="standard", attempt=1),
                job(JobState.FAILED, strategy="tolerant", failure_category="mux_other"),
                job(JobState.SKIPPED_NO_GAIN, strategy="preflight", s="0"),
                job(JobState.SKIPPED_NO_GAIN, error_message="abandon anticipé : x"),
            ])
            await session.flush()

            after = await stats.reliability(session=session, days=None)
            gained = {k: after["counts"][k] - before["counts"][k] for k in after["counts"]}
            assert gained == {
                "success": 2, "failed": 1, "no_gain": 1, "no_gain_early": 1,
                "no_gain_preflight": 1, "cancelled": 0,
            }
            assert after["first_try_success"] - before["first_try_success"] == 1
            summary = await stats.summary(session=session, qm=qm, media_type=MediaType.MUSIC)
            assert summary["queued"] >= 1 and summary["eta_s"] > 0
            assert (await stats.summary(session=session, qm=qm))["bytes_saved"] - saved == 600
            for endpoint in (stats.savings_over_time, stats.throughput, stats.failures):
                for days in (None, 1, 365):
                    assert await endpoint(session=session, days=days)
            assert await stats.codecs(session=session)
            assert await stats.progress_by_library(session=session)
            state = await queue.queue_state(session=session, qm=qm)
            assert state.waiting_count >= 1 and state.quiet_until is None
            page = await files.list_files(
                session=session, status=MediaStatus.QUEUED, order="queue", limit=1, offset=0
            )
            assert page.items[0].id == waiting.id  # bibliothèque la plus prioritaire

            # --- Ordre manuel : un fichier déjà classé et non cité passe derrière
            pinned = MediaFile(
                library_id=lib.id, path=str(music / "c.flac"), status=MediaStatus.QUEUED,
                manual_rank=1,
            )
            session.add(pinned)
            await session.flush()
            await queue.reorder(schemas.ReorderRequest(media_file_ids=[waiting.id]), session)
            await session.refresh(pinned)
            await session.refresh(waiting)
            assert (waiting.manual_rank, pinned.manual_rank) == (1, 2)

            # --- Scans
            scheduler: Any = SimpleNamespace(next_runs=lambda: {lib.id: now})
            scan_service.running = {
                "library_id": lib.id, "name": lib.name, "phase": "listing", "done": 1,
                "total": 2, "started_at": now,
            }
            try:
                scans = await system.scans(session=session, scheduler=scheduler)
            finally:
                scan_service.running = None
            assert scans.running is not None and scans.running.done == 1
            assert {s.library_id: s.next_run_at for s in scans.libraries}[lib.id] == now

            # --- Réglages
            for bad in (
                {"trash_retention_days": 0}, {"max_concurrent_jobs": None}, {"max_retries": True},
                {"quiet_start": "25:00"}, {"quiet_end": "7h"},
            ):
                with pytest.raises(HTTPException) as refused:
                    await system.patch_settings(schemas.SettingsPatch(values=bad), session)
                assert refused.value.status_code == 422
            good = {"quiet_start": "18:00", "quiet_end": None, "trash_retention_days": 2}
            out = await system.patch_settings(schemas.SettingsPatch(values=good), session)
            assert out.values["quiet_start"] == "18:00"

            # --- Restauration : refusée si le fichier a changé, acceptée sinon
            assert (await jobs.job_detail(done.id, session)).restorable
            (music / "a.opus").write_bytes(b"nouvelle version")
            with pytest.raises(HTTPException):
                await jobs.restore_original(done.id, session)
            (music / "a.opus").write_bytes(b"N" * 400)
            assert (await jobs.restore_original(done.id, session)).ok
            assert (music / "a.flac").read_bytes() == b"O" * 1000
            assert not (music / "a.opus").exists()
            assert (mf.path, mf.status) == (str(music / "a.flac"), MediaStatus.IGNORED)
            assert not (await jobs.job_detail(done.id, session)).restorable
    finally:
        await dispose_engine()


async def test_schedule_and_workers_follow_api_changes(tmp_path: Path) -> None:
    """Le planificateur et les workers relisaient la base avant le commit : un cron
    ou un nombre de workers modifié n'était pris en compte qu'au redémarrage."""
    from types import SimpleNamespace

    from transcoder.api import schemas
    from transcoder.api.routers import gpus, libraries
    from transcoder.db import dispose_engine, session_scope
    from transcoder.models import Gpu, Library

    crons: list[str | None] = []
    counts: list[int] = []
    ids: dict[str, int] = {}

    async def read_cron() -> None:
        async with session_scope() as other:
            lib = await other.get(Library, ids["lib"])
            crons.append(lib.scan_cron if lib else None)

    async def read_count() -> None:
        async with session_scope() as other:
            gpu = await other.get(Gpu, ids["gpu"])
            counts.append(gpu.worker_count if gpu else 0)

    scheduler: Any = SimpleNamespace(reload=read_cron)
    qm: Any = SimpleNamespace(reload_workers=read_count)
    try:
        async with session_scope() as session:
            lib = Library(name=f"cron-{uuid.uuid4().hex[:8]}", path=str(tmp_path))
            gpu = Gpu(name="test", drm_node=str(tmp_path / "renderD999"), enabled=False)
            session.add_all([lib, gpu])
            await session.flush()
            ids.update(lib=lib.id, gpu=gpu.id)
        async with session_scope() as session:
            patch = schemas.LibraryPatch(scan_cron="5 5 * * *")
            await libraries.patch_library(ids["lib"], patch, session, scheduler)
            await gpus.patch_gpu(ids["gpu"], schemas.GpuPatch(worker_count=3), session, qm, qm)
        async with session_scope() as session:
            await libraries.delete_library(ids["lib"], session, scheduler)
            await gpus.delete_gpu(ids["gpu"], session, SimpleNamespace(gpus=[]), qm)  # type: ignore[arg-type]
        assert crons == ["5 5 * * *", None]
        assert counts == [3, 0]
    finally:
        await dispose_engine()


async def test_maintenance_drops_details_of_old_successes_only(tmp_path: Path) -> None:
    import datetime

    from transcoder.db import dispose_engine, session_scope
    from transcoder.enums import JobState, MediaStatus
    from transcoder.models import Job, Library, MediaFile
    from transcoder.scan_service import run_maintenance

    now = datetime.datetime.now(tz=datetime.UTC)
    old = now - datetime.timedelta(days=4000)
    async with session_scope() as session:
        lib = Library(name=f"purge-{uuid.uuid4().hex[:8]}", path=str(tmp_path))
        session.add(lib)
        await session.flush()
        mf = MediaFile(library_id=lib.id, path=str(tmp_path / "a.mkv"), status=MediaStatus.DONE)
        session.add(mf)
        await session.flush()
        jobs = [
            Job(
                media_file_id=mf.id, library_id=lib.id, state=state, dry_run=False, rule_hash="x",
                finished_at=when, ffmpeg_cmd=["ffmpeg"], bytes_saved=5,
            )
            for state, when in (
                (JobState.SUCCESS, old), (JobState.FAILED, old), (JobState.SUCCESS, now)
            )
        ]
        session.add_all(jobs)
        await session.flush()
        ids = [j.id for j in jobs]
    try:
        assert (await run_maintenance())["jobs_slimmed"] == 1
        async with session_scope() as session:
            rows = [await session.get_one(Job, i) for i in ids]
            assert [r.ffmpeg_cmd for r in rows] == [None, ["ffmpeg"], ["ffmpeg"]]
            assert rows[0].bytes_saved == 5
            await session.delete(await session.get_one(Library, lib.id))
    finally:
        await dispose_engine()
