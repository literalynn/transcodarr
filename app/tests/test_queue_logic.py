"""Logique pure de la queue : backoff, bus d'événements, config runtime."""

from __future__ import annotations

import asyncio
import contextlib
import datetime
from collections.abc import AsyncIterator
from pathlib import Path
from typing import Any

import pytest

from transcoder.core.queue import QueueManager, retry_backoff_s
from transcoder.events import EventBus
from transcoder.runtime_config import config_from_values


def test_retry_backoff_progression() -> None:
    assert retry_backoff_s(1) == 300.0
    assert retry_backoff_s(2) == 600.0
    assert retry_backoff_s(3) == 1200.0
    assert retry_backoff_s(0) == 300.0  # jamais négatif


async def test_release_tmp_dir_spares_folder_of_other_active_job(tmp_path: Path) -> None:
    album = tmp_path / "Album"
    tmp_dir = album / ".transcoder_tmp"
    tmp_dir.mkdir(parents=True)
    qm = QueueManager(None)  # type: ignore[arg-type]
    # Piste 2 du même album en cours : son temporaire peut arriver à tout moment
    qm._active_jobs[2] = {"path": str(album / "02.flac")}
    qm._active_jobs[3] = {"path": ""}  # job pas encore préparé
    await qm._release_tmp_dir(str(album / "01.flac"))
    assert tmp_dir.is_dir()
    del qm._active_jobs[2]
    (tmp_dir / "reste.opus").write_bytes(b"z")
    await qm._release_tmp_dir(str(album / "01.flac"))
    assert tmp_dir.is_dir()  # non vide : conservé
    (tmp_dir / "reste.opus").unlink()
    await qm._release_tmp_dir(str(album / "01.flac"))
    assert not tmp_dir.exists()
    await qm._release_tmp_dir(str(album / "01.flac"))  # déjà absent : sans erreur
    await qm._release_tmp_dir("")


# ---------------------------------------------------------------------------
# EventBus
# ---------------------------------------------------------------------------
async def test_event_bus_queue_channel() -> None:
    bus = EventBus()
    q1 = bus.subscribe_queue()
    q2 = bus.subscribe_queue()
    bus.publish_queue({"type": "x"})
    assert (await q1.get())["type"] == "x"
    assert (await q2.get())["type"] == "x"
    bus.unsubscribe_queue(q1)
    bus.publish_queue({"type": "y"})
    assert q1.empty()
    assert (await q2.get())["type"] == "y"


async def test_event_bus_log_channels_are_isolated() -> None:
    bus = EventBus()
    qa = bus.subscribe_log(1)
    qb = bus.subscribe_log(2)
    bus.publish_log(1, {"line": "a"})
    assert (await qa.get())["line"] == "a"
    assert qb.empty()
    bus.unsubscribe_log(1, qa)
    bus.publish_log(1, {"line": "b"})  # plus d'abonné : no-op


async def test_event_bus_slow_consumer_drops_oldest() -> None:
    bus = EventBus()
    q = bus.subscribe_queue()
    for i in range(500):  # dépasse la taille max (256)
        bus.publish_queue({"i": i})
    # Le plus récent est conservé, les plus anciens jetés
    items = []
    while not q.empty():
        items.append(q.get_nowait()["i"])
    assert len(items) <= 256
    assert items[-1] == 499


# ---------------------------------------------------------------------------
# RuntimeConfig
# ---------------------------------------------------------------------------
def test_config_from_values_nominal() -> None:
    cfg = config_from_values(
        {
            "ffmpeg_path": "/opt/ffmpeg",
            "dry_run_global": False,
            "max_concurrent_jobs": 3,
            "dv_ssim_threshold": 0.95,
            "min_free_disk_gb": 50,
            "jellyfin_url": "http://jf:8096",
            "jellyfin_api_key": "k",
            "validation_decode": "sample",
        }
    )
    assert cfg.ffmpeg_path == "/opt/ffmpeg"
    assert cfg.dry_run_global is False
    assert cfg.max_concurrent_jobs == 3
    assert cfg.dv_ssim_threshold == 0.95
    assert cfg.min_free_disk_gb == 50.0
    assert cfg.jellyfin_url == "http://jf:8096"
    assert cfg.validation_decode == "sample"


def test_config_from_values_defaults_and_bad_types() -> None:
    cfg = config_from_values(
        {
            "max_concurrent_jobs": "trois",  # mauvais type → défaut
            "dry_run_global": "oui",  # mauvais type → défaut (True, sûr)
            "jellyfin_url": None,
        }
    )
    assert cfg.max_concurrent_jobs == 1
    assert cfg.dry_run_global is True  # le défaut sûr est TOUJOURS dry-run
    assert cfg.jellyfin_url is None
    assert cfg.dv_ssim_threshold == 0.90
    assert cfg.validation_decode == "full"


def _run(coro: object) -> None:  # garde asyncio importé utile en cas d'ajout
    assert asyncio is not None


# ---------------------------------------------------------------------------
# Ressources : parsers purs (app vs hôte)
# ---------------------------------------------------------------------------
def test_parse_proc_stat_line() -> None:
    from transcoder.core.resources import parse_proc_stat_line

    busy_total = parse_proc_stat_line(
        "cpu  100 20 50 800 30 0 10 0 0 0"
    )
    assert busy_total is not None
    busy, total = busy_total
    assert total == 1010
    assert busy == 1010 - 800 - 30  # idle + iowait exclus
    assert parse_proc_stat_line("cpu0 1 2 3") is None
    assert parse_proc_stat_line("garbage") is None


def test_parse_meminfo() -> None:
    from transcoder.core.resources import parse_meminfo

    parsed = parse_meminfo(
        "MemTotal:       32768000 kB\nMemFree:  100 kB\nMemAvailable:   16384000 kB\n"
    )
    assert parsed == (32768000 * 1024, 16384000 * 1024)
    assert parse_meminfo("rien") is None


def test_parse_cgroup_cpu() -> None:
    from transcoder.core.resources import parse_cgroup_cpu_usage_usec

    assert (
        parse_cgroup_cpu_usage_usec("usage_usec 123456\nuser_usec 100\n") == 123456
    )
    assert parse_cgroup_cpu_usage_usec("nope") is None


async def test_sample_resources_degrades_gracefully() -> None:
    """Sur une machine sans cgroup v2/intel_gpu_top (dev macOS), tout est
    null mais l'appel ne lève jamais."""
    from transcoder.core.resources import sample_resources

    out = await sample_resources("/dev/dri/renderD999")
    assert set(out.keys()) == {"cpu", "memory", "gpu"}
    assert "app_percent" in out["cpu"]
    assert "total_bytes" in out["memory"]
    assert "busy_percent" in out["gpu"]


def test_parse_drm_fdinfo() -> None:
    from transcoder.core.resources import parse_drm_fdinfo

    text = (
        "pos:\t0\nflags:\t02100002\n"
        "drm-driver:\ti915\n"
        "drm-client-id:\t42\n"
        "drm-engine-render:\t123456789 ns\n"
        "drm-engine-video:\t987654321 ns\n"
        "drm-engine-video-enhance:\t0 ns\n"
    )
    client_id, engines = parse_drm_fdinfo(text)
    assert client_id == "42"
    assert engines["render"] == 123456789
    assert engines["video"] == 987654321
    assert engines["video-enhance"] == 0
    assert parse_drm_fdinfo("pos: 0\n") == (None, {})


async def test_reload_lets_running_encode_finish_and_wake_is_immediate(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Changer un réglage GPU annulait les encodages en cours sans arrêter FFmpeg :
    la requête attendait leur fin et leur résultat était perdu."""
    from types import SimpleNamespace

    from transcoder.core import queue as queue_module

    claimed: list[str] = []
    finish = asyncio.Event()

    class FakeQueue(QueueManager):
        @staticmethod
        async def _load_gpu_row(gpu_id: int) -> dict[str, Any] | None:
            return {"enabled": True, "worker_count": 1}

        async def _claim(self, *_: Any) -> Any:
            claimed.append("claim")
            return "job" if len(claimed) == 1 else None

        async def _process(self, *_: Any) -> None:
            await finish.wait()
            claimed.append("fini")

    @contextlib.asynccontextmanager
    async def no_session() -> AsyncIterator[None]:
        yield None

    async def config(_: Any) -> Any:
        return SimpleNamespace(
            queue_paused=False, quiet_start=None, quiet_end=None, max_concurrent_jobs=8,
            audio_workers=0,
        )

    monkeypatch.setattr(queue_module, "session_scope", no_session)
    monkeypatch.setattr(queue_module, "load_runtime_config", config)
    gpu = SimpleNamespace(gpu_id=1, drm_node="d", supports=lambda _: True)
    qm = FakeQueue(SimpleNamespace(gpus=[gpu]))  # type: ignore[arg-type]
    await qm.start()
    try:
        await asyncio.sleep(0.05)
        await asyncio.wait_for(qm.reload_workers(), 1)
        await asyncio.sleep(0.05)
        assert claimed == ["claim", "claim"]  # le nouveau worker cherche, l'ancien encode
        finish.set()
        await asyncio.sleep(0.05)
        assert claimed[-1] == "fini" and not qm._retired  # l'ancien n'a rien repris
        qm.wake()
        await asyncio.sleep(0.05)
        assert claimed.count("claim") == 3
    finally:
        await qm.stop()


def test_quiet_until() -> None:
    from dataclasses import replace

    from transcoder.runtime_config import config_from_values, quiet_until

    def end(start: str | None, stop: str | None, now: str) -> str | None:
        config = replace(config_from_values({}), quiet_start=start, quiet_end=stop)
        value = quiet_until(config, datetime.datetime.fromisoformat(now).astimezone())
        return value.strftime("%d %H:%M") if value else None

    assert end(None, None, "2027-01-01T12:00") is None
    assert end("18:00", "23:30", "2027-01-01T17:59") is None
    assert end("18:00", "23:30", "2027-01-01T18:00") == "01 23:30"
    assert end("18:00", "23:30", "2027-01-01T23:30") is None
    # passe minuit
    assert end("22:00", "07:00", "2027-01-01T22:30") == "02 07:00"
    assert end("22:00", "07:00", "2027-01-02T06:59") == "02 07:00"
    assert end("22:00", "07:00", "2027-01-02T07:00") is None
