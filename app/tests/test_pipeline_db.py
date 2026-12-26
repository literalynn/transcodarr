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
        dovi_tool_path="/nonexistent",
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
        progress_snapshot_interval_s=1,
        preflight_gain_check=True,
        preflight_decode_check=True,
        auto_fallback=True,
        jellyfin_url=None,
        jellyfin_api_key=None,
    )


async def test_claim_process_validate_replace(tmp_path: Path) -> None:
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
            dovi_tool_ok=False,
            mkvpropedit_ok=False,
            gpus=[gpu_cap],
        )

        def software_cmd(params: BuildParams) -> list[str]:
            # Même squelette §5.3 que le builder (plan de pistes, options
            # d'entrée de la stratégie), encodeur logiciel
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


async def test_music_final_path_held_by_stale_row(tmp_path: Path) -> None:
    """FLAC → Opus alors qu'une fiche périmée occupe déjà le chemin .opus (prod,
    10/30 : .opus remplacé par un nouveau FLAC de Lidarr avant le scan). Le job
    était annulé par la contrainte d'unicité alors que le fichier était remplacé."""
    from sqlalchemy import select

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
                dovi_tool_ok=False,
                mkvpropedit_ok=False,
                gpus=[],
            )
        )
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

    def walk_during_a_job(root: str) -> list[str]:
        paths = real_walk(root)
        walked.set()
        # Sur la boucle, le job ci-dessous ne pourrait pas avancer
        assert renamed.wait(timeout=10), "parcours sur la boucle asyncio"
        return [paths[0], real_walk(root)[1]]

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
