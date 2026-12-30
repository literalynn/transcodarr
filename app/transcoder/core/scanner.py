"""Scanner incrémental des bibliothèques (§5.1) + marqueur anti-boucle (§5.7).

Déroulé par fichier :
1. filtres : extension, exclude_globs, date d'ajout (btime → fallback
   max(mtime, ctime), surcharge Jellyfin DateCreated si configurée) ;
2. sonde ffprobe — SAUF si (path, size, mtime) inchangé et déjà sondé
   (scan incrémental) : la sonde est alors reconstruite depuis la base ;
3. décision anti-boucle §5.7 (fonction pure `decide_status`) : re-traiter
   UNIQUEMENT si le tag conteneur est absent OU si le rule_hash applicable
   a changé (bascule de codec, bitrates modifiés, politiques…).
"""

from __future__ import annotations

import asyncio
import datetime
import decimal
import fnmatch
import logging
import os
from collections.abc import Callable
from dataclasses import dataclass, field
from typing import Any, NamedTuple

from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from transcoder import TOOL_ID
from transcoder.core.audio import AudioTarget, gain_hopeless
from transcoder.core.audio import skip_reason as audio_skip_reason
from transcoder.core.buckets import bucket_for_height
from transcoder.core.dovi import DvCapabilities, TreatmentAction, TreatmentPlan, plan_treatment
from transcoder.core.failures import FailureCategory
from transcoder.core.preflight import predict_gain
from transcoder.core.probe import MediaProbe, ProbeError, probe_file
from transcoder.core.rules import NoRuleError, parse_transcoder_tag, resolve_rule
from transcoder.enums import HdrFormat, MediaStatus, MediaType
from transcoder.models import BitrateRule, Library, MediaFile
from transcoder.runtime_config import RuntimeConfig

logger = logging.getLogger(__name__)


@dataclass(slots=True)
class ScanResult:
    scanned: int = 0
    new: int = 0
    updated: int = 0
    unchanged: int = 0
    queued: int = 0
    requeued_rule_change: int = 0
    requeued_failed_changed: int = 0
    skipped_no_gain_predicted: int = 0
    skipped_policy: int = 0
    ignored_date: int = 0
    failed_probe: int = 0
    removed: int = 0
    errors: list[str] = field(default_factory=list)

    def as_dict(self) -> dict[str, Any]:
        return {
            "scanned": self.scanned,
            "new": self.new,
            "updated": self.updated,
            "unchanged": self.unchanged,
            "queued": self.queued,
            "requeued_rule_change": self.requeued_rule_change,
            "requeued_failed_changed": self.requeued_failed_changed,
            "skipped_no_gain_predicted": self.skipped_no_gain_predicted,
            "skipped_policy": self.skipped_policy,
            "ignored_date": self.ignored_date,
            "failed_probe": self.failed_probe,
            "removed": self.removed,
            "errors": self.errors[:50],
        }


# ---------------------------------------------------------------------------
# Décision anti-boucle (§5.7) — fonction pure
# ---------------------------------------------------------------------------
@dataclass(frozen=True, slots=True)
class FileFacts:
    """Faits nécessaires à la décision de mise en queue d'un fichier."""

    plan_action: TreatmentAction
    rule_hash: str | None  # None = aucune règle applicable
    container_tag: str | None  # tag TRANSCODER_TAG lu dans le fichier
    date_ok: bool
    existing_status: MediaStatus | None
    existing_applied_hash: str | None
    existing_retry_count: int
    max_retries: int
    # Taille/mtime différents de la dernière sonde : fichier remplacé (*arr)
    file_changed: bool = False
    # « Forcer le réencodage » en attente (manual_rank = 0)
    forced: bool = False
    # Prédiction de gain (preflight.predict_gain) : None = pas d'avis
    gain_hopeless_reason: str | None = None
    existing_failure_category: str | None = None
    # La sonde de CE scan a réussi (fichier modifié ou jamais sondé)
    fresh_probe_ok: bool = False


EMPTY_FILE_ERROR = "fichier vide (0 octet) : à re-télécharger"


@dataclass(frozen=True, slots=True)
class Decision:
    status: MediaStatus
    reason: str
    rule_changed: bool = False
    # Nouvelle série de tentatives (compteurs et stratégies remis à zéro)
    reset_series: bool = False


def decide_status(facts: FileFacts) -> Decision:
    """Décision §5.7 : un fichier est re-traité UNIQUEMENT si le tag est
    absent ou si le hash de la règle applicable a changé."""
    # Statut ignoré posé par l'utilisateur : jamais touché par le scan
    if facts.existing_status is MediaStatus.IGNORED:
        return Decision(MediaStatus.IGNORED, "ignoré par l'utilisateur")

    # En cours de traitement : le scan ne s'en mêle pas. Les fichiers
    # simplement EN FILE sont en revanche re-décidés : un changement de
    # filtre de date ou de politique doit pouvoir les retirer de la queue.
    if facts.existing_status is MediaStatus.PROCESSING:
        return Decision(facts.existing_status, "en cours de traitement")

    if not facts.date_ok:
        return Decision(MediaStatus.IGNORED, "antérieur au filtre de date de la bibliothèque")

    if facts.plan_action is TreatmentAction.SKIP:
        return Decision(MediaStatus.SKIPPED_POLICY, "politique/capacités : non traité")

    if facts.rule_hash is None:
        return Decision(MediaStatus.FAILED, "aucune règle de bitrate applicable")

    # Tag conteneur présent : fichier produit par cette app
    if facts.container_tag is not None:
        parsed = parse_transcoder_tag(facts.container_tag)
        if parsed is not None:
            tool_id, tag_hash = parsed
            if tool_id == TOOL_ID:
                if tag_hash == facts.rule_hash:
                    return Decision(MediaStatus.DONE, "déjà traité, config inchangée")
                # Sans gain ou en échec avec la nouvelle règle : le tag garde
                # l'ancien hash, les branches ci-dessous évitent de relancer le
                # même job à chaque scan (prod : 8 épisodes par nuit)
                if facts.existing_status not in (MediaStatus.FAILED, MediaStatus.SKIPPED_NO_GAIN):
                    return Decision(
                        MediaStatus.QUEUED,
                        "règle modifiée depuis le dernier traitement : re-traitement",
                        rule_changed=True,
                    )

    # Pas de tag : jamais traité par cette app (ou tag illisible)
    if facts.existing_status is MediaStatus.FAILED:
        # Échec DÉFINITIF (tous les replis épuisés) : plus jamais relancé
        # automatiquement tant que ni le fichier ni la règle ne changent.
        # L'ancienne logique le remettait en file à chaque scan (règle jamais
        # mémorisée sur échec) : jusqu'à 161 tentatives du même épisode.
        if facts.file_changed:
            return Decision(
                MediaStatus.QUEUED, "fichier modifié depuis l'échec : nouvelle tentative",
                reset_series=True,
            )
        if facts.existing_applied_hash is not None and facts.existing_applied_hash != facts.rule_hash:
            return Decision(
                MediaStatus.QUEUED, "règle modifiée : nouvelle tentative",
                rule_changed=True, reset_series=True,
            )
        if facts.existing_failure_category == FailureCategory.NO_RULE.value or (
            facts.existing_failure_category == FailureCategory.SOURCE_UNREADABLE.value
            and facts.fresh_probe_ok
        ):
            # Règle désormais présente, ou source illisible que ce scan vient
            # de sonder avec succès : la situation a réellement changé
            return Decision(
                MediaStatus.QUEUED, "source de nouveau exploitable : nouvelle tentative",
                reset_series=True,
            )
        return Decision(MediaStatus.FAILED, "échec définitif : relance manuelle requise")

    if facts.existing_status is MediaStatus.SKIPPED_NO_GAIN:
        if facts.existing_applied_hash == facts.rule_hash and not facts.file_changed:
            # skipped_no_gain : marqué traité, jamais retenté sans changement (§5.5.7)
            return Decision(MediaStatus.SKIPPED_NO_GAIN, "gain insuffisant (déjà évalué)")
        if facts.gain_hopeless_reason is not None and not facts.forced:
            return Decision(
                MediaStatus.SKIPPED_NO_GAIN,
                f"gain prévu insuffisant : {facts.gain_hopeless_reason}",
            )
        return Decision(
            MediaStatus.QUEUED, "règle ou fichier modifié : nouvelle évaluation",
            rule_changed=facts.existing_applied_hash != facts.rule_hash, reset_series=True,
        )

    # Pré-vol dès le scan : inutile d'occuper la file (et le GPU) avec un
    # fichier dont le bitrate est déjà sous la cible
    if facts.gain_hopeless_reason is not None and not facts.forced:
        return Decision(
            MediaStatus.SKIPPED_NO_GAIN, f"gain prévu insuffisant : {facts.gain_hopeless_reason}"
        )

    # DONE en base sans tag dans le fichier : le fichier a été remplacé/modifié
    # hors de l'app, ou dry-run précédent → re-queue légitime.
    return Decision(MediaStatus.QUEUED, "à traiter (tag absent)")


# ---------------------------------------------------------------------------
# Reconstruction d'une sonde depuis la base (scan incrémental)
# ---------------------------------------------------------------------------
def probe_from_row(mf: MediaFile) -> MediaProbe:
    """Sonde minimale reconstruite depuis media_files (fichier inchangé)."""
    return MediaProbe(
        path=mf.path,
        format_name=None,
        duration_s=float(mf.duration_s) if mf.duration_s is not None else None,
        video_codec=mf.video_codec,
        width=mf.width,
        height=mf.height,
        resolution_bucket=mf.resolution_bucket,
        video_bitrate_kbps=mf.video_bitrate_kbps,
        pix_fmt=mf.pix_fmt,
        bit_depth=mf.bit_depth,
        color_primaries=mf.color_primaries,
        color_transfer=mf.color_transfer,
        color_space=mf.color_space,
        color_range=None,
        is_hdr=bool(mf.is_hdr),
        hdr_format=mf.hdr_format or HdrFormat.SDR,
        dv_profile=mf.dv_profile,
        dv_bl_compat_id=mf.dv_bl_compat_id,
        dv_has_el=mf.dv_has_el,
        dv_has_rpu=None,
        mastering_display=None,
        content_light=None,
        audio_codec=mf.audio_codec,
        audio_bitrate_kbps=mf.audio_bitrate_kbps,
        audio_streams=list(mf.audio_streams or []),
        subtitle_streams=list(mf.subtitle_streams or []),
        transcoder_tag=mf.transcoder_tag,
    )


# ---------------------------------------------------------------------------
# Filtres de parcours
# ---------------------------------------------------------------------------
def file_matches_filters(
    rel_path: str, *, include_extensions: list[str], exclude_globs: list[str]
) -> bool:
    ext = os.path.splitext(rel_path)[1].lstrip(".").lower()
    if ext not in {e.lstrip(".").lower() for e in include_extensions}:
        return False
    basename = os.path.basename(rel_path)
    for pattern in exclude_globs:
        if fnmatch.fnmatch(rel_path, pattern) or fnmatch.fnmatch(basename, pattern):
            return False
    return True


def added_date(
    st: os.stat_result | FileStat, jellyfin_date: datetime.datetime | None
) -> datetime.datetime:
    """Date d'ajout : Jellyfin DateCreated > btime > mtime.

    Le ctime est volontairement ÉCARTÉ du fallback : il est mis à jour par
    tout chown/chmod/renommage (opérations *arr, corrections de droits…),
    ce qui faisait paraître TOUTE la bibliothèque « ajoutée aujourd'hui »
    et vidait le filtre de date de son sens. mtime = date du média, c'est
    aussi ce que Jellyfin utilise pour « Récemment ajouté »."""
    if jellyfin_date is not None:
        return jellyfin_date
    btime = getattr(st, "st_birthtime", None)
    if isinstance(btime, float) and btime > 0:
        return datetime.datetime.fromtimestamp(btime, tz=datetime.timezone.utc)
    return datetime.datetime.fromtimestamp(st.st_mtime, tz=datetime.timezone.utc)


class FileStat(NamedTuple):
    """Taille et dates d'un fichier (mêmes noms qu'os.stat_result, 4 fois plus léger)."""

    st_size: int
    st_mtime: float
    st_ctime: float


def _walk_media_files(
    root: str, accept: Callable[[str], bool], on_count: Callable[[int], None]
) -> dict[str, FileStat]:
    """Fichiers retenus par `accept`, avec leur taille et leurs dates.

    En NFS la liste d'un dossier apporte déjà les attributs de ses fichiers : les
    lire aussitôt évite une requête par fichier (490 000 par nuit en prod)."""
    found: dict[str, FileStat] = {}
    stack = [root]
    while stack:
        try:
            with os.scandir(stack.pop()) as it:
                entries = list(it)
        except OSError as exc:
            # Ses fiches seront vérifiées une à une, jamais supprimées pour autant
            logger.warning("Scan : dossier illisible (%s)", exc)
            continue
        for entry in entries:
            # Fichiers cachés, dossiers temporaires d'encodage (.transcoder_tmp)
            if entry.name.startswith("."):
                continue
            try:
                if entry.is_dir():
                    if not entry.is_symlink():
                        stack.append(entry.path)
                elif accept(entry.path):
                    st = entry.stat()
                    found[entry.path] = FileStat(st.st_size, st.st_mtime, st.st_ctime)
            except OSError as exc:
                logger.warning("Scan : fichier illisible (%s)", exc)
        on_count(len(found))
    return found


def estimate_gain_bytes(
    src_bitrate_kbps: int | None, target_kbps: int, duration_s: float | None
) -> int | None:
    """Gain potentiel estimé : (bitrate source − cible) × durée (§5.2)."""
    if src_bitrate_kbps is None or duration_s is None:
        return None
    delta_kbps = src_bitrate_kbps - target_kbps
    return max(0, int(delta_kbps * duration_s * 125))  # 1 kbps = 125 o/s


def effective_video_bitrate_kbps(
    probe_bitrate_kbps: int | None, size_bytes: int, duration_s: float | None
) -> int | None:
    """Bitrate vidéo pour l'estimation de gain : celui de la sonde, sinon
    approximé depuis taille/durée (MKV sans bit_rate de flux ni tag BPS).
    Le facteur 0,85 retranche une part audio/conteneur forfaitaire."""
    if probe_bitrate_kbps is not None:
        return probe_bitrate_kbps
    if duration_s is None or duration_s <= 0 or size_bytes <= 0:
        return None
    return int(size_bytes * 8 / duration_s / 1000 * 0.85)


# ---------------------------------------------------------------------------
# Scan d'une bibliothèque
# ---------------------------------------------------------------------------
# (étape « listing » ou « checking », fichiers vus, total attendu) ; appelé aussi
# depuis le thread du parcours
ProgressCallback = Callable[[str, int, int], None]

_BATCH = 500
_COMMIT_EVERY = 200


async def scan_library(
    session: AsyncSession,
    library: Library,
    *,
    config: RuntimeConfig,
    dv_caps: DvCapabilities,
    jellyfin_dates: dict[str, datetime.datetime] | None = None,
    on_progress: ProgressCallback | None = None,
) -> ScanResult:
    """Scan incrémental d'une bibliothèque.

    1. Parcours du disque en une passe (noms, tailles, dates), dans un thread.
    2. Fiches connues, par lots de _BATCH : seuls les fichiers modifiés sont sondés.
    3. Fichiers restants : nouveaux, sondés un à un.

    Commit par lots : l'état est visible dans l'UI au fil de l'eau. Le commit
    final reste à l'appelant.

    Accès disque toujours dans un thread : sur la boucle asyncio, un NFS lent
    ou coupé figeait l'API et les workers (prod, 22-25/12/2026)."""
    result = ScanResult()
    if not await asyncio.to_thread(os.path.isdir, library.path):
        result.errors.append(f"chemin inexistant : {library.path}")
        logger.error("Scan %s : chemin inexistant %s", library.name, library.path)
        return result

    rules = (
        (
            await session.execute(
                select(BitrateRule).where(BitrateRule.library_id == library.id)
            )
        )
        .scalars()
        .all()
    )
    known = (
        await session.scalar(
            select(func.count()).select_from(MediaFile).where(MediaFile.library_id == library.id)
        )
    ) or 0
    # Le parcours peut durer : pas de transaction ouverte pendant ce temps
    await session.commit()

    def report(phase: str, done: int, total: int) -> None:
        if on_progress is not None:
            on_progress(phase, done, total)

    def accept(path: str) -> bool:
        return file_matches_filters(
            os.path.relpath(path, library.path),
            include_extensions=library.include_extensions,
            exclude_globs=library.exclude_globs,
        )

    files = await asyncio.to_thread(
        _walk_media_files, library.path, accept, lambda n: report("listing", n, known)
    )
    if known and not files:
        # Partage démonté : le dossier existe mais il est vide. Continuer effacerait
        # toutes les fiches et leur historique
        result.errors.append(
            f"aucun fichier trouvé alors que {known} sont connus : stockage démonté ? "
            "Rien n'a été modifié"
        )
        logger.error("Scan %s : %s", library.name, result.errors[-1])
        return result
    result.scanned = len(files)
    total = len(files)
    logger.info("Scan %s : %d fichiers à examiner", library.name, total)
    jf_dates = jellyfin_dates or {}
    music = library.media_type is MediaType.MUSIC
    target = AudioTarget(library.audio_codec, library.audio_container, library.audio_bitrate_kbps)

    async def examine(
        path: str, st: os.stat_result | FileStat, mf: MediaFile | None, *, unchanged: bool
    ) -> None:
        """Sonde si nécessaire, décide du statut et met la fiche à jour."""
        mtime = datetime.datetime.fromtimestamp(st.st_mtime, tz=datetime.timezone.utc)
        ctime = datetime.datetime.fromtimestamp(st.st_ctime, tz=datetime.timezone.utc)
        added = added_date(st, jf_dates.get(path))
        date_ok = library.date_filter_after is None or added > library.date_filter_after
        file_changed = (
            mf is not None
            and mf.size_bytes is not None
            and mf.mtime is not None
            and not _same_file(mf, st)
        )

        # --- Sonde (incrémentale §5.1) -------------------------------------
        probe: MediaProbe
        if unchanged and mf is not None:
            probe = probe_from_row(mf)
            result.unchanged += 1
        else:
            try:
                if st.st_size == 0:
                    # Constaté en production : 15 épisodes de 0 octet importés
                    # tels quels ; « EBML header parsing failed » n'aidait personne
                    raise ProbeError(EMPTY_FILE_ERROR)
                probe = await probe_file(path, config.ffprobe_path, frames=not music)
            except ProbeError as exc:
                result.failed_probe += 1
                if mf is None:
                    mf = MediaFile(library_id=library.id, path=path)
                    session.add(mf)
                mf.size_bytes = st.st_size
                mf.mtime = mtime
                mf.ctime = ctime
                mf.status = MediaStatus.FAILED
                mf.last_error = (
                    EMPTY_FILE_ERROR if st.st_size == 0 else f"sonde ffprobe impossible : {exc}"
                )
                mf.failure_category = FailureCategory.SOURCE_UNREADABLE.value
                return
            if mf is None:
                mf = MediaFile(library_id=library.id, path=path)
                session.add(mf)
                result.new += 1
            else:
                result.updated += 1
            _apply_probe(mf, probe, st, mtime, ctime, added)

        assert mf is not None

        # --- Plan de traitement + règle -------------------------------------
        rule_hash: str | None = None
        target_kbps: int | None = None
        hopeless_reason: str | None = None
        if music:
            # Cible unique de la bibliothèque : ni plan HDR ni échelle de bitrates
            # (seul SKIP compte dans la décision, l'action n'est qu'indicative)
            policy = audio_skip_reason(probe)
            plan = TreatmentPlan(
                action=TreatmentAction.SKIP if policy else TreatmentAction.SDR_PASSTHROUGH,
                effective_is_hdr=False,
                output_hdr_format=HdrFormat.SDR,
                reason=policy or "musique : réencodage vers la cible de la bibliothèque",
            )
            rule_hash = target.rule_hash
            target_kbps = target.bitrate_kbps
            src_kbps = probe.audio_bitrate_kbps
            if config.preflight_gain_check:
                hopeless_reason = gain_hopeless(
                    src_kbps, target, float(library.min_gain_percent)
                )
        else:
            plan = plan_treatment(
                probe,
                hdr_policy=library.hdr_policy,
                dv_policy=library.dv_policy,
                caps=dv_caps,
            )
            if probe.resolution_bucket is not None:
                try:
                    resolved = resolve_rule(
                        rules,
                        codec=library.output_codec,
                        bucket=probe.resolution_bucket,
                        is_hdr=plan.effective_is_hdr,
                        container=library.container,
                        hdr_policy=library.hdr_policy,
                        dv_policy=library.dv_policy,
                    )
                    rule_hash = resolved.rule_hash
                    target_kbps = resolved.target_kbps
                except NoRuleError:
                    rule_hash = None
            if target_kbps is not None and config.preflight_gain_check:
                prediction = predict_gain(
                    src_video_kbps=probe.video_bitrate_kbps,
                    size_bytes=st.st_size,
                    duration_s=probe.duration_s,
                    target_kbps=target_kbps,
                    min_gain_percent=float(library.min_gain_percent),
                    # Bitrate seulement estimable : la durée conteneur peut être
                    # fausse, le pré-vol du worker mesure la durée réelle
                    allow_estimated=False,
                )
                if prediction.hopeless:
                    hopeless_reason = prediction.reason
            src_kbps = effective_video_bitrate_kbps(
                probe.video_bitrate_kbps, st.st_size, probe.duration_s
            )

        decision = decide_status(
            FileFacts(
                plan_action=plan.action,
                rule_hash=rule_hash,
                container_tag=probe.transcoder_tag,
                date_ok=date_ok,
                existing_status=mf.status,
                existing_applied_hash=mf.applied_rule_hash,
                existing_retry_count=mf.retry_count,
                max_retries=config.max_retries,
                file_changed=file_changed,
                forced=mf.manual_rank == 0,
                gain_hopeless_reason=hopeless_reason,
                existing_failure_category=mf.failure_category,
                fresh_probe_ok=not unchanged,
            )
        )
        _apply_decision(mf, decision, plan, result, rule_hash=rule_hash)

        if target_kbps is not None:
            mf.estimated_gain_bytes = estimate_gain_bytes(
                src_kbps, target_kbps, probe.duration_s
            )

    # --- Fiches connues ---------------------------------------------------------
    # Lues APRÈS le parcours : un job peut finir pendant celui-ci et renommer sa
    # fiche (.flac → .opus)
    done, last_id = 0, 0
    while True:
        rows = (
            await session.scalars(
                select(MediaFile)
                .where(MediaFile.library_id == library.id, MediaFile.id > last_id)
                .order_by(MediaFile.id)
                .limit(_BATCH)
            )
        ).all()
        if not rows:
            break
        last_id = rows[-1].id
        for mf in rows:
            path = mf.path
            seen = files.pop(path, None)
            if mf.status is MediaStatus.PROCESSING:
                continue
            probed = (mf.audio_codec if music else mf.video_codec) is not None
            if seen is not None and probed and _same_file(mf, seen):
                await examine(path, seen, mf, unchanged=True)
                continue
            # Modifié, jamais sondé ou absent du parcours. Absent ≠ disparu :
            # renommé par un job entre-temps, ou dossier illisible
            try:
                st = await asyncio.to_thread(os.stat, path) if accept(path) else None
            except (FileNotFoundError, NotADirectoryError):
                st = None
            except OSError as exc:
                result.errors.append(f"{path} : stat impossible ({exc})")
                continue
            if st is None:
                await session.delete(mf)
                result.removed += 1
            elif seen is not None:
                await examine(path, st, mf, unchanged=probed and _same_file(mf, st))
        await session.commit()
        done += len(rows)
        report("checking", min(done, total), total)

    # --- Nouveaux fichiers --------------------------------------------------------
    logger.info("Scan %s : %d nouveau(x) fichier(s) à sonder", library.name, len(files))
    for n, path in enumerate(sorted(files), start=1):
        try:
            new_st = await asyncio.to_thread(os.stat, path)
        except OSError:
            continue  # renommé ou supprimé (job, *arr) depuis le parcours
        await examine(path, new_st, None, unchanged=False)
        if n % _COMMIT_EVERY == 0:
            await session.commit()
            report("checking", total - len(files) + n, total)

    logger.info(
        "Scan %s : %d fichiers, %d nouveaux, %d en queue (%d re-queue config), "
        "%d sans gain prévu, %d skipped_policy, %d hors date, %d supprimés",
        library.name,
        result.scanned,
        result.new,
        result.queued,
        result.requeued_rule_change,
        result.skipped_no_gain_predicted,
        result.skipped_policy,
        result.ignored_date,
        result.removed,
    )
    return result


def _same_file(mf: MediaFile, st: os.stat_result | FileStat) -> bool:
    return (
        mf.size_bytes == st.st_size
        and mf.mtime is not None
        and abs(mf.mtime.timestamp() - st.st_mtime) < 1.0
    )


def _apply_probe(
    mf: MediaFile,
    probe: MediaProbe,
    st: os.stat_result | FileStat,
    mtime: datetime.datetime,
    ctime: datetime.datetime,
    added: datetime.datetime,
) -> None:
    mf.size_bytes = st.st_size
    mf.mtime = mtime
    mf.ctime = ctime
    mf.btime = added
    mf.duration_s = (
        None if probe.duration_s is None else decimal.Decimal(f"{probe.duration_s:.3f}")
    )
    mf.video_codec = probe.video_codec
    mf.width = probe.width
    mf.height = probe.height
    mf.resolution_bucket = (
        probe.resolution_bucket
        if probe.resolution_bucket is not None
        else (bucket_for_height(probe.height) if probe.height else None)
    )
    mf.video_bitrate_kbps = probe.video_bitrate_kbps
    mf.pix_fmt = probe.pix_fmt
    mf.bit_depth = probe.bit_depth
    mf.color_primaries = probe.color_primaries
    mf.color_transfer = probe.color_transfer
    mf.color_space = probe.color_space
    mf.is_hdr = probe.is_hdr
    mf.hdr_format = probe.hdr_format
    mf.dv_profile = probe.dv_profile
    mf.dv_bl_compat_id = probe.dv_bl_compat_id
    mf.dv_has_el = probe.dv_has_el
    mf.audio_codec = probe.audio_codec
    mf.audio_bitrate_kbps = probe.audio_bitrate_kbps
    mf.audio_streams = probe.audio_streams
    mf.subtitle_streams = probe.subtitle_streams
    mf.transcoder_tag = probe.transcoder_tag


def _apply_decision(
    mf: MediaFile,
    decision: Decision,
    plan: TreatmentPlan,
    result: ScanResult,
    *,
    rule_hash: str | None = None,
) -> None:
    previous = mf.status
    mf.status = decision.status
    if decision.reset_series or decision.rule_changed:
        mf.retry_count = 0
        mf.attempt_count = 0
        mf.strategies_tried = []
        mf.next_strategy = None
        mf.next_attempt_at = None
        mf.failure_category = None
    if decision.status is MediaStatus.QUEUED:
        result.queued += 1
        if decision.rule_changed:
            result.requeued_rule_change += 1
        elif previous is MediaStatus.FAILED:
            result.requeued_failed_changed += 1
        # Fichier déjà en file au milieu d'une série de replis : la dernière
        # erreur reste affichée jusqu'à la prochaine tentative
        if previous is not MediaStatus.QUEUED or decision.reset_series or decision.rule_changed:
            mf.last_error = None
    elif decision.status is MediaStatus.SKIPPED_POLICY:
        result.skipped_policy += 1
        mf.last_error = plan.reason
    elif decision.status is MediaStatus.SKIPPED_NO_GAIN:
        if decision.reason.startswith("gain prévu insuffisant"):
            if previous is not MediaStatus.SKIPPED_NO_GAIN:
                result.skipped_no_gain_predicted += 1
            mf.last_error = decision.reason
            # Évalué avec cette règle : plus de réévaluation tant qu'elle ne
            # change pas (y compris après une règle modifiée toujours hors de portée)
            mf.applied_rule_hash = rule_hash
    elif decision.status is MediaStatus.IGNORED and previous is not MediaStatus.IGNORED:
        result.ignored_date += 1
        mf.last_error = decision.reason
    elif decision.status is MediaStatus.FAILED and previous is not MediaStatus.FAILED:
        mf.last_error = decision.reason
        if decision.reason.startswith("aucune règle"):
            mf.failure_category = FailureCategory.NO_RULE.value


__all__ = [
    "Decision",
    "FileFacts",
    "ScanResult",
    "added_date",
    "decide_status",
    "estimate_gain_bytes",
    "file_matches_filters",
    "probe_from_row",
    "scan_library",
]
