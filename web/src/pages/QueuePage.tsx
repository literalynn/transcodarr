/** Queue (§7.2 + §7.3) : file d'attente (drag pour réordonner), encodages en
 *  cours, historique filtrable de toutes les tentatives, et gestion des
 *  fichiers en échec (causes, méthodes essayées, relance ciblée).
 *  L'onglet actif et les filtres vivent dans l'URL (liens partageables). */

import {
  ArrowUpToLine,
  Ban,
  Download,
  GripVertical,
  RefreshCw,
  RotateCcw,
  Search,
  TrendingDown,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { errorDetail, type Job, type MediaFile } from "@/api/client";
import {
  useFailures,
  useFiles,
  useIgnoreFiles,
  useInvalidate,
  useJobs,
  useLibraries,
  useQueueState,
  useReorderQueue,
  useRetryFailed,
  useReviewNoGain,
} from "@/api/hooks";
import { CancelJobButton } from "@/components/CancelJobButton";
import { AttemptBadge, FailureBadge, StrategyBadge } from "@/components/diagnostics/badges";
import { JobDetailDialog } from "@/components/diagnostics/JobDetailDialog";
import { CardList, ListCard, PAGE, Pager } from "@/components/lists";
import { PauseNotice } from "@/components/PauseNotice";
import { Badge, StatusBadge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ConfirmButton } from "@/components/ui/confirm";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { Input, Select } from "@/components/ui/input";
import { QueryBody } from "@/components/ui/query-state";
import { Segmented } from "@/components/ui/segmented";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { FAILURE_CATEGORIES, failureMeta, STRATEGIES, strategyMeta } from "@/lib/failures";
import {
  basename,
  formatBitrate,
  formatBytes,
  formatDate,
  formatDuration,
  formatPercent,
} from "@/lib/format";
import { useI18n, useT } from "@/lib/i18n";
import { cn, useDebounced } from "@/lib/utils";
import { useQueueSocket } from "@/ws/useQueueSocket";

// Maximum accepté par l'API en une page
const MAX_WAITING = 1000;

type TabId = "waiting" | "active" | "history" | "failures";

function relativeFuture(iso: string | null | undefined, t: (s: string) => string): string | null {
  if (!iso) return null;
  const diff = new Date(iso).getTime() - Date.now();
  if (diff <= 0) return null;
  return `${t("dans")} ${formatDuration(diff / 1000)}`;
}

// ---------------------------------------------------------------------------
// En attente
// ---------------------------------------------------------------------------
function WaitingTab({ search }: { search: string }) {
  const t = useT();
  const [limit, setLimit] = useState(PAGE);
  const query = useFiles({ status: "queued", search, order: "queue", limit });
  const { data } = query;
  const reorder = useReorderQueue();
  const [dragIndex, setDragIndex] = useState<number | null>(null);
  const [localOrder, setLocalOrder] = useState<MediaFile[] | null>(null);

  const items = localOrder ?? data?.items ?? [];
  const total = data?.meta.total ?? 0;
  // Une recherche masque des lignes : l'ordre affiché ne serait pas celui de la file
  const draggable = !search;

  // Rang 0 = « réencodage forcé » : un autre rang lui ferait perdre ce statut
  const rank = (files: MediaFile[], movedId: number) =>
    files.filter((f) => f.id === movedId || f.manual_rank !== 0).map((f) => f.id);

  const onDrop = (target: number) => {
    setDragIndex(null);
    const moved = dragIndex === null ? undefined : items[dragIndex];
    if (dragIndex === null || !moved || dragIndex === target) return;
    const next = items.filter((f) => f.id !== moved.id);
    next.splice(target, 0, moved);
    setLocalOrder(next);
    // Seulement du haut jusqu'à la plus basse des deux positions : la suite
    // garde son tri automatique
    reorder.mutate(rank(next.slice(0, Math.max(dragIndex, target) + 1), moved.id), {
      onSettled: () => setLocalOrder(null),
    });
  };

  // Le serveur décale les fichiers déjà classés à la main
  const prioritize = (file: MediaFile) => reorder.mutate([file.id]);

  const codec = (f: MediaFile) => f.video_codec ?? f.audio_codec ?? "—";
  const attempt = (f: MediaFile) => {
    if (!f.attempt_count) return <span className="text-muted-foreground">{t("1er essai")}</span>;
    const delay = relativeFuture(f.next_attempt_at, t);
    return (
      <>
        <AttemptBadge attempt={f.attempt_count + 1} />
        <StrategyBadge strategy={f.next_strategy} />
        {delay && <span className="text-muted-foreground">{delay}</span>}
      </>
    );
  };
  const rankBadge = (f: MediaFile) =>
    f.manual_rank != null && (
      <span className="mr-1 rounded bg-primary/15 px-1 text-primary">#{f.manual_rank}</span>
    );
  const priorityButton = (f: MediaFile) => (
    <Button
      size="sm"
      variant="ghost"
      title={t("Prioriser (tête de queue)")}
      aria-label={t("Prioriser (tête de queue)")}
      disabled={reorder.isPending || f.manual_rank === 0}
      onClick={() => prioritize(f)}
    >
      <ArrowUpToLine className="h-3.5 w-3.5" />
    </Button>
  );

  return (
    <div className="space-y-3">
      {reorder.error && (
        <p role="alert" className="text-sm text-destructive">
          {errorDetail(reorder.error) ?? t("Action impossible : le serveur n'a pas répondu.")}
        </p>
      )}
      <QueryBody query={query} className="h-[62vh]">
        <CardList empty={t("Aucun fichier en attente.")}>
          {items.map((file) => (
            <ListCard
              key={file.id}
              name={basename(file.path)}
              info={`${codec(file)} · ${formatBytes(file.size_bytes)} · ${t("Gain estimé")} ${formatBytes(file.estimated_gain_bytes)}`}
              badges={
                <span className="flex flex-wrap items-center gap-1 text-xs">
                  {rankBadge(file)}
                  {attempt(file)}
                </span>
              }
              action={priorityButton(file)}
            />
          ))}
        </CardList>
        <div className="hidden overflow-x-auto rounded-md border md:block">
          <table className="w-full min-w-[860px] text-sm">
            <thead>
              <tr className="border-b bg-card text-left text-xs uppercase tracking-wide text-muted-foreground">
                <th className="w-6 px-2 py-2" />
                <th className="px-2 py-2">{t("Fichier")}</th>
                <th className="px-2 py-2">{t("Codec")}</th>
                <th className="px-2 py-2">{t("Résolution")}</th>
                <th className="px-2 py-2">{t("Bitrate")}</th>
                <th className="px-2 py-2">{t("Gain estimé")}</th>
                <th className="px-2 py-2">{t("Tentative")}</th>
                <th className="px-2 py-2" />
              </tr>
            </thead>
            <tbody>
              {items.map((file, index) => (
                <tr
                  key={file.id}
                  draggable={draggable}
                  onDragStart={() => setDragIndex(index)}
                  onDragEnd={() => setDragIndex(null)}
                  onDragOver={(e) => e.preventDefault()}
                  onDrop={() => onDrop(index)}
                  className={cn(
                    "border-b border-border/50 hover:bg-accent/40",
                    draggable && "cursor-grab",
                    dragIndex === index && "opacity-40",
                  )}
                >
                  <td className="px-2 py-1.5">
                    {draggable && <GripVertical className="h-3.5 w-3.5 text-muted-foreground" />}
                  </td>
                  <td className="max-w-[24rem] truncate px-2 py-1.5 font-mono text-xs" title={file.path}>
                    {rankBadge(file)}
                    {basename(file.path)}
                  </td>
                  <td className="px-2 py-1.5 font-mono text-xs">{codec(file)}</td>
                  <td className="whitespace-nowrap px-2 py-1.5 font-mono text-xs">
                    {file.resolution_bucket ?? "—"}
                    {file.hdr_format && file.hdr_format !== "sdr" ? " HDR" : ""}
                  </td>
                  <td className="whitespace-nowrap px-2 py-1.5 font-mono text-xs">
                    {formatBitrate(file.video_bitrate_kbps ?? file.audio_bitrate_kbps)}
                  </td>
                  <td className="whitespace-nowrap px-2 py-1.5 font-mono text-xs text-success">
                    {formatBytes(file.estimated_gain_bytes)}
                  </td>
                  <td className="px-2 py-1.5">
                    <span className="flex flex-wrap items-center gap-1 text-xs">{attempt(file)}</span>
                  </td>
                  <td className="px-2 py-1 text-right">{priorityButton(file)}</td>
                </tr>
              ))}
              {items.length === 0 && (
                <tr>
                  <td colSpan={8} className="py-10 text-center text-sm text-muted-foreground">
                    {t("Aucun fichier en attente.")}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
        <div className="mt-3 flex flex-wrap items-center justify-between gap-2 text-sm text-muted-foreground">
          <span>
            {items.length.toLocaleString()} / {total.toLocaleString()} {t("fichier(s) en attente")}
            {draggable && <span className="hidden md:inline"> — {t("glisser pour réordonner")}</span>}
          </span>
          {items.length < Math.min(total, MAX_WAITING) && (
            <Button variant="outline" size="sm" onClick={() => setLimit(Math.min(limit + PAGE, MAX_WAITING))}>
              {t("Afficher la suite")}
            </Button>
          )}
        </div>
      </QueryBody>
    </div>
  );
}

// ---------------------------------------------------------------------------
// En cours
// ---------------------------------------------------------------------------
function ActiveTab({ onDetails }: { onDetails: (jobId: number) => void }) {
  const { t, tPhase } = useI18n();
  const { active, connected } = useQueueSocket();
  return (
    <div className="space-y-2">
      {active.length === 0 && (
        <div className="rounded-md border py-10 text-center text-sm text-muted-foreground">
          {connected ? t("Aucun encodage en cours.") : t("Connexion au serveur…")}
        </div>
      )}
      {active.map((job) => (
        <div key={job.job_id} className="flex flex-wrap items-center gap-3 rounded-md border px-3 py-2">
          <div className="min-w-0 flex-1 basis-72">
            <button
              className="block max-w-full truncate text-left font-mono text-xs hover:underline"
              title={job.path}
              onClick={() => onDetails(job.job_id)}
            >
              {job.path || t("Préparation…")}
            </button>
            <div className="mt-0.5 flex flex-wrap items-center gap-1.5">
              {job.phase && <span className="text-[11px] text-primary">{tPhase(job.phase)}</span>}
              <StrategyBadge strategy={job.strategy} />
              <AttemptBadge attempt={job.attempt} />
            </div>
            <div className="mt-1 h-1.5 overflow-hidden rounded bg-muted">
              <div className="h-full bg-primary transition-all" style={{ width: `${job.percent ?? 0}%` }} />
            </div>
          </div>
          <span className="w-16 text-right font-mono text-xs">{formatPercent(job.percent ?? 0)}</span>
          <span className="w-16 text-right font-mono text-xs">{job.fps ? `${job.fps.toFixed(0)} fps` : "—"}</span>
          <span className="w-14 text-right font-mono text-xs">{job.speed ? `${job.speed.toFixed(2)}x` : "—"}</span>
          <span className="w-16 text-right font-mono text-xs">{formatDuration(job.eta_s)}</span>
          <CancelJobButton jobId={job.job_id} path={job.path} variant="ghost" className="text-destructive" />
        </div>
      ))}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Historique
// ---------------------------------------------------------------------------
const OUTCOMES: { value: string; label: string }[] = [
  { value: "finished", label: "Tous" },
  { value: "success", label: "Réussis" },
  { value: "recovered", label: "Récupérés" },
  { value: "failed", label: "Échecs" },
  { value: "no_gain", label: "Sans gain" },
  { value: "cancelled", label: "Annulés" },
];

function toCsv(jobs: Job[]): string {
  const header = [
    "date", "file", "library", "status", "cause", "strategy", "attempt",
    "codec_before", "codec_after", "size_before", "size_after", "gain_bytes",
    "gain_percent", "duration_s", "error",
  ];
  const esc = (v: unknown) => `"${String(v ?? "").replaceAll('"', '""')}"`;
  const rows = jobs.map((j) =>
    [
      j.finished_at ?? "", esc(j.src_path), j.library_id, j.state, j.failure_category ?? "",
      j.strategy ?? "", j.attempt ?? 1, j.src_codec ?? "", j.dst_codec ?? "",
      j.src_size_bytes ?? "", j.dst_size_bytes ?? "", j.bytes_saved ?? "", j.gain_percent ?? "",
      j.duration_s ?? "", esc(j.error_message),
    ].join(","),
  );
  return [header.join(","), ...rows].join("\n");
}

function HistoryTab({
  search,
  params,
  setParam,
  onDetails,
}: {
  search: string;
  params: URLSearchParams;
  setParam: (key: string, value: string | null) => void;
  onDetails: (jobId: number) => void;
}) {
  const t = useT();
  const { data: libraries } = useLibraries();
  const outcome = params.get("outcome") ?? "finished";
  const category = params.get("category") ?? "";
  const strategy = params.get("strategy") ?? "";
  const libraryId = params.get("library") ?? "";
  const sort = params.get("sort") ?? "recent";
  const [offset, setOffset] = useState(0);
  useEffect(() => setOffset(0), [outcome, category, strategy, libraryId, sort, search]);

  const query = useJobs({
    outcome: category ? "failed" : outcome,
    failure_category: category || undefined,
    strategy: strategy || undefined,
    library_id: libraryId ? Number(libraryId) : undefined,
    search,
    sort,
    limit: PAGE,
    offset,
  });
  const { data } = query;
  const items = data?.items ?? [];
  const libraryName = (id: number) => libraries?.find((l) => l.id === id)?.name ?? `#${id}`;

  const exportCsv = () => {
    const blob = new Blob([toCsv(data?.items ?? [])], { type: "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "transcodarr-history.csv";
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <Segmented
          options={OUTCOMES}
          value={category ? "" : outcome}
          label={t("Issue")}
          onChange={(value) => {
            setParam("category", null);
            setParam("outcome", value === "finished" ? null : value);
          }}
        />
        <Select className="w-52" aria-label={t("Bibliothèque")} value={libraryId} onChange={(e) => setParam("library", e.target.value || null)}>
          <option value="">{t("Toutes les bibliothèques")}</option>
          {(libraries ?? []).map((lib) => (
            <option key={lib.id} value={lib.id}>
              {lib.name}
            </option>
          ))}
        </Select>
        <Select className="w-52" aria-label={t("Cause")} value={category} onChange={(e) => setParam("category", e.target.value || null)}>
          <option value="">{t("Toutes les causes")}</option>
          {Object.entries(FAILURE_CATEGORIES).map(([key, meta]) => (
            <option key={key} value={key}>
              {t(meta.label)}
            </option>
          ))}
        </Select>
        <Select className="w-48" aria-label={t("Méthode")} value={strategy} onChange={(e) => setParam("strategy", e.target.value || null)}>
          <option value="">{t("Toutes les méthodes")}</option>
          {Object.entries(STRATEGIES).map(([key, meta]) => (
            <option key={key} value={key}>
              {t(meta.label)}
            </option>
          ))}
        </Select>
        <Select className="w-44" aria-label={t("Tri")} value={sort} onChange={(e) => setParam("sort", e.target.value === "recent" ? null : e.target.value)}>
          <option value="recent">{t("Plus récents")}</option>
          <option value="gain">{t("Plus gros gain")}</option>
          <option value="size">{t("Plus gros fichiers")}</option>
          <option value="duration">{t("Plus longs")}</option>
          <option value="attempt">{t("Plus de tentatives")}</option>
        </Select>
        <Button variant="secondary" size="sm" className="ml-auto" onClick={exportCsv}>
          <Download className="h-3.5 w-3.5" /> CSV
        </Button>
      </div>

      <QueryBody query={query} className="h-[62vh]">
        <CardList empty={t("Aucun job ne correspond à ces filtres.")}>
          {items.map((job) => (
            <ListCard
              key={job.id}
              name={basename(job.src_path ?? "")}
              info={`${libraryName(job.library_id)} · ${formatDate(job.finished_at ?? job.started_at)} · ${formatDuration(job.duration_s)}`}
              onOpen={() => onDetails(job.id)}
              badges={
                <>
                  <StatusBadge status={job.state} />
                  {job.failure_category && <FailureBadge category={job.failure_category} />}
                  {job.dry_run && <Badge variant="warning">DRY RUN</Badge>}
                  {job.bytes_saved != null && job.state === "success" && (
                    <span className="font-mono text-xs text-success">
                      {formatBytes(job.bytes_saved)} · {formatPercent(job.gain_percent)}
                    </span>
                  )}
                </>
              }
            />
          ))}
        </CardList>
        <div className="hidden overflow-x-auto rounded-md border md:block">
          <table className="w-full min-w-[860px] text-sm">
            <thead>
              <tr className="border-b bg-card text-left text-xs uppercase tracking-wide text-muted-foreground">
                <th className="px-2 py-2">{t("Date")}</th>
                <th className="px-2 py-2">{t("Fichier")}</th>
                <th className="px-2 py-2">{t("Issue")}</th>
                <th className="px-2 py-2">{t("Méthode")}</th>
                <th className="px-2 py-2">{t("Taille")}</th>
                <th className="px-2 py-2 text-right">{t("Gain")}</th>
                <th className="px-2 py-2 text-right">{t("Durée")}</th>
              </tr>
            </thead>
            <tbody>
              {items.map((job) => (
                <tr
                  key={job.id}
                  className="cursor-pointer border-b border-border/50 hover:bg-accent/40"
                  onClick={() => onDetails(job.id)}
                >
                  <td className="whitespace-nowrap px-2 py-1.5 font-mono text-xs">
                    {formatDate(job.finished_at ?? job.started_at)}
                  </td>
                  <td className="max-w-[18rem] px-2 py-1.5">
                    {/* Bouton : ouvrir le détail au clavier (le clic remonte à la ligne) */}
                    <button className="block w-full truncate text-left font-mono text-xs" title={job.src_path ?? ""}>
                      {basename(job.src_path ?? "")}
                    </button>
                    <div className="text-[11px] text-muted-foreground">{libraryName(job.library_id)}</div>
                  </td>
                  <td className="px-2 py-1.5">
                    <div className="flex flex-wrap items-center gap-1">
                      <StatusBadge status={job.state} />
                      {job.failure_category && <FailureBadge category={job.failure_category} />}
                      {job.dry_run && <span className="text-[10px] font-bold text-warning">DRY</span>}
                    </div>
                    {job.state === "skipped_no_gain" && job.strategy === "preflight" && (
                      <div className="text-[11px] text-muted-foreground">{t("écarté avant encodage")}</div>
                    )}
                  </td>
                  <td className="px-2 py-1.5">
                    <div className="flex flex-wrap items-center gap-1">
                      <StrategyBadge strategy={job.strategy} hideStandard={false} />
                      <AttemptBadge attempt={job.attempt} />
                    </div>
                  </td>
                  <td className="whitespace-nowrap px-2 py-1.5 font-mono text-xs">
                    <div>
                      {formatBytes(job.src_size_bytes)} → {formatBytes(job.dst_size_bytes)}
                    </div>
                    <div className="text-[11px] text-muted-foreground">
                      {job.src_codec ?? "—"} → {job.dst_codec ?? "—"}
                    </div>
                  </td>
                  <td className="whitespace-nowrap px-2 py-1.5 text-right font-mono text-xs text-success">
                    {job.bytes_saved != null && job.state === "success" ? (
                      <>
                        <div>{formatBytes(job.bytes_saved)}</div>
                        <div className="text-[11px]">{formatPercent(job.gain_percent)}</div>
                      </>
                    ) : (
                      "—"
                    )}
                  </td>
                  <td className="whitespace-nowrap px-2 py-1.5 text-right font-mono text-xs">
                    {formatDuration(job.duration_s)}
                  </td>
                </tr>
              ))}
              {items.length === 0 && (
                <tr>
                  <td colSpan={7} className="py-10 text-center text-sm text-muted-foreground">
                    {t("Aucun job ne correspond à ces filtres.")}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </QueryBody>

      <Pager total={data?.meta.total ?? 0} offset={offset} unit={t("job(s)")} onChange={setOffset} />
    </div>
  );
}

// ---------------------------------------------------------------------------
// Échecs (par fichier)
// ---------------------------------------------------------------------------
function FailuresTab({
  search,
  params,
  setParam,
  onFileDetails,
}: {
  search: string;
  params: URLSearchParams;
  setParam: (key: string, value: string | null) => void;
  onFileDetails: (fileId: number) => void;
}) {
  const t = useT();
  const category = params.get("category") ?? "";
  const libraryId = params.get("library") ?? "";
  const { data: libraries } = useLibraries();
  const { data: failureStats } = useFailures(null);
  const [offset, setOffset] = useState(0);
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [message, setMessage] = useState<string | null>(null);
  const retry = useRetryFailed();
  const ignore = useIgnoreFiles();
  useEffect(() => {
    setOffset(0);
    setSelected(new Set());
  }, [category, libraryId, search]);

  const query = useFiles({
    status: "failed",
    failure_category: category || undefined,
    library_id: libraryId ? Number(libraryId) : undefined,
    search,
    order: "recent",
    with_job_count: true,
    limit: PAGE,
    offset,
  });
  const { data } = query;
  const items = data?.items ?? [];
  const total = data?.meta.total ?? 0;
  const chips = (failureStats?.categories ?? []).filter((c) => c.failed_files > 0);
  const libraryName = (id: number) => libraries?.find((l) => l.id === id)?.name ?? `#${id}`;
  const allOnPageSelected = items.length > 0 && items.every((f) => selected.has(f.id));

  const toggle = (id: number) =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const done = (detail: string | null | undefined) => {
    setMessage(detail ?? null);
    setSelected(new Set());
  };
  const failed = (error: unknown) =>
    setMessage(errorDetail(error) ?? t("Action impossible : le serveur n'a pas répondu."));
  const retryOne = (id: number) =>
    retry.mutate({ file_ids: [id] }, { onSuccess: (d) => done(d.detail), onError: failed });

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-1.5">
        <button
          onClick={() => setParam("category", null)}
          className={cn(
            "rounded-full border px-2.5 py-1 text-xs",
            !category ? "border-primary bg-primary/10 text-primary" : "text-muted-foreground hover:bg-accent",
          )}
        >
          {t("Toutes les causes")} ({failureStats?.failed_files_total ?? 0})
        </button>
        {chips.map((c) => (
          <button
            key={c.category}
            onClick={() => setParam("category", c.category)}
            title={t(failureMeta(c.category).explanation)}
            className={cn(
              "rounded-full border px-2.5 py-1 text-xs",
              category === c.category
                ? "border-destructive bg-destructive/10 text-destructive"
                : "text-muted-foreground hover:bg-accent",
            )}
          >
            {t(failureMeta(c.category).label)} ({c.failed_files})
          </button>
        ))}
      </div>

      {category && (
        <div className="rounded-md border bg-card p-3 text-sm">
          <div className="font-medium">{t(failureMeta(category).label)}</div>
          <div className="mt-0.5 text-muted-foreground">{t(failureMeta(category).explanation)}</div>
          <div className="mt-1 text-xs text-muted-foreground">
            <span className="font-medium">{t("Remède :")}</span> {t(failureMeta(category).remedy)}
          </div>
        </div>
      )}

      <div className="flex flex-wrap items-center gap-2">
        <Select className="w-52" aria-label={t("Bibliothèque")} value={libraryId} onChange={(e) => setParam("library", e.target.value || null)}>
          <option value="">{t("Toutes les bibliothèques")}</option>
          {(libraries ?? []).map((lib) => (
            <option key={lib.id} value={lib.id}>
              {lib.name}
            </option>
          ))}
        </Select>
        <div className="ml-auto flex flex-wrap items-center gap-2">
          {message && <span role="status" className="text-xs text-muted-foreground">{message}</span>}
          {selected.size > 0 && (
            <>
              <Button
                size="sm"
                disabled={retry.isPending}
                onClick={() =>
                  retry.mutate({ file_ids: [...selected] }, { onSuccess: (d) => done(d.detail), onError: failed })
                }
              >
                <RotateCcw className="h-3.5 w-3.5" /> {t("Relancer la sélection")} ({selected.size})
              </Button>
              <Button
                size="sm"
                variant="ghost"
                disabled={ignore.isPending}
                onClick={() =>
                  ignore.mutate([...selected], {
                    onSuccess: (n) => done(`${n} / ${selected.size} ${t("fichier(s) ignoré(s)")}`),
                    onError: failed,
                  })
                }
              >
                <Ban className="h-3.5 w-3.5" /> {t("Ignorer la sélection")}
              </Button>
            </>
          )}
          <ConfirmButton
            size="sm"
            variant="secondary"
            disabled={retry.isPending || total === 0}
            title={category || libraryId ? t("Relancer ces échecs ?") : t("Relancer tous les échecs ?")}
            body={`${total.toLocaleString()} ${t("fichier(s) en échec repartent en file, avec toutes les méthodes.")}`}
            confirmLabel={t("Relancer")}
            confirmVariant="default"
            onConfirm={async () =>
              done(
                (
                  await retry.mutateAsync({
                    failure_category: category || undefined,
                    library_id: libraryId ? Number(libraryId) : undefined,
                  })
                ).detail,
              )
            }
          >
            <RotateCcw className="h-3.5 w-3.5" />
            {category || libraryId ? t("Relancer ce filtre") : t("Relancer tous les échecs")} ({total.toLocaleString()})
          </ConfirmButton>
        </div>
      </div>

      <QueryBody query={query} className="h-[50vh]">
        <CardList empty={t("Aucun fichier en échec définitif.")}>
          {items.map((file) => (
            <ListCard
              key={file.id}
              name={basename(file.path)}
              info={`${libraryName(file.library_id)} · ${formatBytes(file.size_bytes)} · ${(file.job_count ?? 0).toLocaleString()} ${t("tent.")}`}
              badges={<FailureBadge category={file.failure_category ?? "unknown"} />}
              onOpen={() => onFileDetails(file.id)}
              lead={
                <input
                  type="checkbox"
                  className="mt-1"
                  aria-label={basename(file.path)}
                  checked={selected.has(file.id)}
                  onChange={() => toggle(file.id)}
                />
              }
              action={
                <Button
                  size="icon"
                  variant="ghost"
                  aria-label={t("Relancer avec toutes les méthodes")}
                  onClick={() => retryOne(file.id)}
                >
                  <RotateCcw className="h-4 w-4" />
                </Button>
              }
            />
          ))}
        </CardList>
        <div className="hidden overflow-x-auto rounded-md border md:block">
          <table className="w-full min-w-[860px] text-sm">
            <thead>
              <tr className="border-b bg-card text-left text-xs uppercase tracking-wide text-muted-foreground">
                <th className="w-8 px-2 py-2">
                  <input
                    type="checkbox"
                    aria-label={t("Tout sélectionner")}
                    checked={allOnPageSelected}
                    onChange={() =>
                      setSelected((prev) => {
                        const next = new Set(prev);
                        for (const f of items) {
                          if (allOnPageSelected) next.delete(f.id);
                          else next.add(f.id);
                        }
                        return next;
                      })
                    }
                  />
                </th>
                <th className="px-2 py-2">{t("Fichier")}</th>
                <th className="px-2 py-2">{t("Cause")}</th>
                <th className="px-2 py-2">{t("Méthodes essayées")}</th>
                <th className="px-2 py-2 text-right">{t("Tentatives")}</th>
                <th className="px-2 py-2" />
              </tr>
            </thead>
            <tbody>
              {items.map((file) => (
                <tr
                  key={file.id}
                  className="cursor-pointer border-b border-border/50 align-top hover:bg-accent/40"
                  onClick={() => onFileDetails(file.id)}
                >
                  <td className="px-2 py-2" onClick={(e) => e.stopPropagation()}>
                    <input
                      type="checkbox"
                      aria-label={basename(file.path)}
                      checked={selected.has(file.id)}
                      onChange={() => toggle(file.id)}
                    />
                  </td>
                  <td className="max-w-sm px-2 py-2">
                    <button className="block w-full truncate text-left font-mono text-xs" title={file.path}>
                      {basename(file.path)}
                    </button>
                    <div className="text-[11px] text-muted-foreground">
                      {libraryName(file.library_id)} · {file.video_codec ?? file.audio_codec ?? "?"} ·{" "}
                      {formatBytes(file.size_bytes)}
                    </div>
                  </td>
                  <td className="max-w-md px-2 py-2">
                    <FailureBadge category={file.failure_category ?? "unknown"} />
                    {file.last_error && (
                      <div className="mt-0.5 line-clamp-2 break-all font-mono text-[11px] text-muted-foreground" title={file.last_error}>
                        {file.last_error}
                      </div>
                    )}
                  </td>
                  <td className="px-2 py-2">
                    <div className="flex flex-wrap gap-1">
                      {(file.strategies_tried ?? []).length > 0 ? (
                        (file.strategies_tried ?? []).map((s) => (
                          <span key={s} className="rounded bg-muted px-1.5 py-0.5 text-[11px]" title={t(strategyMeta(s).description)}>
                            {t(strategyMeta(s).label)}
                          </span>
                        ))
                      ) : (
                        <span className="text-[11px] text-muted-foreground">{t("avant les replis")}</span>
                      )}
                    </div>
                  </td>
                  <td className="px-2 py-2 text-right font-mono text-xs">{(file.job_count ?? 0).toLocaleString()}</td>
                  <td className="px-2 py-2 text-right" onClick={(e) => e.stopPropagation()}>
                    <Button
                      size="sm"
                      variant="ghost"
                      title={t("Relancer avec toutes les méthodes")}
                      aria-label={t("Relancer avec toutes les méthodes")}
                      onClick={() => retryOne(file.id)}
                    >
                      <RotateCcw className="h-3.5 w-3.5" />
                    </Button>
                  </td>
                </tr>
              ))}
              {items.length === 0 && (
                <tr>
                  <td colSpan={6} className="py-10 text-center text-sm text-muted-foreground">
                    {t("Aucun fichier en échec définitif.")}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </QueryBody>

      {total > PAGE && <Pager total={total} offset={offset} unit={t("fichier(s)")} onChange={setOffset} />}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Réévaluation des « sans gain » estimés
// ---------------------------------------------------------------------------
function NoGainReviewDialog({
  open,
  onClose,
  onDone,
}: {
  open: boolean;
  onClose: () => void;
  onDone: (detail: string) => void;
}) {
  const t = useT();
  const { data: libraries } = useLibraries();
  const [libraryId, setLibraryId] = useState<number | undefined>(undefined);
  const preview = useReviewNoGain();
  const apply = useReviewNoGain();
  const previewMutate = preview.mutate;

  useEffect(() => {
    if (open) previewMutate({ library_id: libraryId, dry_run: true });
  }, [open, libraryId, previewMutate]);

  const data = preview.data;
  const rows: { label: string; value: number | undefined; tone?: "good" | "muted" }[] = [
    { label: t("Abandons anticipés (taille projetée à 15 %)"), value: data?.early_aborts },
    { label: t("Prédictions du pré-vol ou du scan"), value: data?.predictions },
    { label: t("→ remis en file pour un encodage complet"), value: data?.requeued, tone: "good" },
    { label: t("→ confirmés sans gain (bitrate source déjà proche de la cible)"), value: data?.still_hopeless, tone: "muted" },
    { label: t("→ non évaluables (politique ou règle absente)"), value: data?.not_evaluable, tone: "muted" },
    { label: t("Gains mesurés après un encodage complet : conservés"), value: data?.measured_kept, tone: "muted" },
  ];

  return (
    <Dialog open={open} onOpenChange={(next) => !next && onClose()}>
      <DialogContent className="max-w-xl">
        <DialogTitle>{t("Réévaluer les fichiers « sans gain »")}</DialogTitle>
        <p className="text-sm text-muted-foreground">
          {t(
            "Seules les décisions estimées sont réévaluées : l'ancien abandon anticipé jugeait « sans gain » des fichiers qui gagnent en réalité 15 à 58 %. Chaque fichier repasse la prédiction actuelle ; ceux qui laissent espérer un gain sont remis en file et encodés en entier, avec les 9 validations habituelles.",
          )}
        </p>
        <div className="mt-4 space-y-3">
          <Select
            value={libraryId ?? ""}
            onChange={(e) => setLibraryId(e.target.value ? Number(e.target.value) : undefined)}
            aria-label={t("Bibliothèque")}
          >
            <option value="">{t("Toutes les bibliothèques")}</option>
            {(libraries ?? []).map((lib) => (
              <option key={lib.id} value={lib.id}>
                {lib.name}
              </option>
            ))}
          </Select>
          {preview.isPending || !data ? (
            <div className="py-6 text-center text-sm text-muted-foreground">
              {preview.isError ? t("Aperçu impossible.") : t("Calcul de l'aperçu…")}
            </div>
          ) : (
            <dl className="space-y-1.5 rounded-md border p-3 text-sm">
              {rows.map((row) => (
                <div key={row.label} className="flex items-baseline justify-between gap-4">
                  <dt className={cn(row.tone === "muted" && "text-muted-foreground")}>{row.label}</dt>
                  <dd
                    className={cn(
                      "font-mono",
                      row.tone === "good" && "font-semibold text-success",
                      row.tone === "muted" && "text-muted-foreground",
                    )}
                  >
                    {(row.value ?? 0).toLocaleString()}
                  </dd>
                </div>
              ))}
            </dl>
          )}
        </div>
        <div className="mt-4 flex justify-end gap-2">
          <Button variant="secondary" onClick={onClose}>
            {t("Annuler")}
          </Button>
          <Button
            disabled={!data || data.requeued === 0 || apply.isPending || preview.isPending}
            onClick={() =>
              apply.mutate(
                { library_id: libraryId, dry_run: false },
                {
                  onSuccess: (result) => {
                    onDone(result.detail);
                    onClose();
                  },
                },
              )
            }
          >
            <RefreshCw className="h-3.5 w-3.5" />
            {t("Remettre en file")} ({(data?.requeued ?? 0).toLocaleString()})
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

// ---------------------------------------------------------------------------
// Page
// ---------------------------------------------------------------------------
export function QueuePage() {
  const t = useT();
  const [params, setParams] = useSearchParams();
  const tab = (params.get("tab") as TabId | null) ?? "waiting";
  const [searchInput, setSearchInput] = useState(params.get("q") ?? "");
  const search = useDebounced(searchInput);
  const [detailJobId, setDetailJobId] = useState<number | null>(null);
  const [detailFileId, setDetailFileId] = useState<number | null>(null);
  const [actionResult, setActionResult] = useState<string | null>(null);
  const [reviewOpen, setReviewOpen] = useState(false);
  const invalidate = useInvalidate();
  const { data: queue } = useQueueState();

  const setParam = useMemo(
    () => (key: string, value: string | null) =>
      setParams(
        (prev) => {
          const next = new URLSearchParams(prev);
          if (value === null || value === "") next.delete(key);
          else next.set(key, value);
          return next;
        },
        { replace: true },
      ),
    [setParams],
  );

  const runAction = async (path: string) => {
    try {
      const resp = await fetch(path, { method: "POST" });
      if (!resp.ok) throw await resp.json();
      const data = (await resp.json()) as { detail?: string };
      setActionResult(data.detail ?? t("fait"));
      invalidate("files", "queue", "jobs", "stats");
    } catch (error) {
      setActionResult(errorDetail(error) ?? t("Action impossible : le serveur n'a pas répondu."));
    }
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-lg font-bold">{t("Queue")}</h1>
        <div className="flex flex-wrap items-center gap-2">
          {actionResult && <span role="status" className="text-xs text-muted-foreground">{actionResult}</span>}
          <Button
            variant="secondary"
            size="sm"
            title={t("Remet en queue les jobs figés en running/validating qui ne tournent plus (après un arrêt brutal)")}
            onClick={() => void runAction("/api/v1/queue/recover")}
          >
            <RotateCcw className="h-3.5 w-3.5" /> {t("Relancer les jobs bloqués")}
          </Button>
          <Button
            variant="secondary"
            size="sm"
            title={t("Re-queue les fichiers traités uniquement en dry-run (après passage en réel)")}
            onClick={() => void runAction("/api/v1/files/requeue-dry-run")}
          >
            <RefreshCw className="h-3.5 w-3.5" /> {t("Re-queuer les dry-run")}
          </Button>
          <Button
            variant="secondary"
            size="sm"
            title={t("Réévalue les fichiers jugés « sans gain » sur une estimation (abandon anticipé, prédiction)")}
            onClick={() => setReviewOpen(true)}
          >
            <TrendingDown className="h-3.5 w-3.5" /> {t("Réévaluer les « sans gain »")}
          </Button>
          <div className="relative w-full sm:w-64">
            <Search className="absolute left-2 top-2 h-4 w-4 text-muted-foreground" />
            <Input
              className="pl-7"
              placeholder={t("Rechercher par chemin…")}
              aria-label={t("Rechercher par chemin…")}
              value={searchInput}
              onChange={(e) => setSearchInput(e.target.value)}
            />
          </div>
        </div>
      </div>

      <PauseNotice />

      <Tabs
        value={tab}
        onValueChange={(value) =>
          setParams(
            (prev) => {
              const next = new URLSearchParams();
              next.set("tab", value);
              const q = prev.get("q");
              if (q) next.set("q", q);
              return next;
            },
            { replace: true },
          )
        }
      >
        <TabsList className="h-auto flex-wrap">
          <TabsTrigger value="waiting">
            {t("En attente")} <Count n={queue?.waiting_count} />
          </TabsTrigger>
          <TabsTrigger value="active">
            {t("En cours")} <ActiveCount />
          </TabsTrigger>
          <TabsTrigger value="history">{t("Historique")}</TabsTrigger>
          <TabsTrigger value="failures">
            {t("Échecs")} <Count n={queue?.failed_count} tone="bad" />
          </TabsTrigger>
        </TabsList>
        <div className="mt-3">
          <TabsContent value="waiting">
            <WaitingTab search={search} />
          </TabsContent>
          <TabsContent value="active">
            <ActiveTab onDetails={setDetailJobId} />
          </TabsContent>
          <TabsContent value="history">
            <HistoryTab search={search} params={params} setParam={setParam} onDetails={setDetailJobId} />
          </TabsContent>
          <TabsContent value="failures">
            <FailuresTab search={search} params={params} setParam={setParam} onFileDetails={setDetailFileId} />
          </TabsContent>
        </div>
      </Tabs>

      <NoGainReviewDialog
        open={reviewOpen}
        onClose={() => setReviewOpen(false)}
        onDone={setActionResult}
      />
      <JobDetailDialog
        jobId={detailJobId}
        fileId={detailFileId}
        onClose={() => {
          setDetailJobId(null);
          setDetailFileId(null);
        }}
      />
    </div>
  );
}

function ActiveCount() {
  const { active, connected } = useQueueSocket();
  return <Count n={connected ? active.length : null} />;
}

function Count({ n, tone }: { n: number | null | undefined; tone?: "bad" }) {
  if (n === null || n === undefined) return null;
  return (
    <span
      className={cn(
        "ml-1.5 rounded-full px-1.5 py-px font-mono text-[10px]",
        tone === "bad" && n > 0 ? "bg-destructive/15 text-destructive" : "bg-background/60 text-muted-foreground",
      )}
    >
      {n.toLocaleString()}
    </span>
  );
}
