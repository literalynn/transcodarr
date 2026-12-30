/** Dashboard unifié (§7.1 + §7.4) : activité en direct, indicateurs clés,
 *  fiabilité des réencodages et causes d'échec, économies, répartitions,
 *  progression, ressources. Remplace l'ancien couple Dashboard / Statistiques.
 *
 *  Le sélecteur de période filtre toutes les statistiques d'ACTIVITÉ
 *  (tentatives, échecs, espace récupéré, débit, gain) — leurs titres
 *  l'indiquent. Les cartes d'ÉTAT (codecs, progression, fichiers restants,
 *  ressources) décrivent la bibliothèque actuelle. Le sélecteur de médias
 *  (tout / vidéo / musique) filtre toutes les statistiques. */

import { useQuery } from "@tanstack/react-query";
import {
  ArrowRight,
  FileText,
  Pause,
  Play,
  RotateCcw,
  ScanSearch,
} from "lucide-react";
import { lazy, Suspense, useEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { Link } from "react-router-dom";
import {
  errorDetail,
  fetchJson,
  type ActiveJob,
  type MediaFilter,
  type StatsPeriod,
} from "@/api/client";
import {
  useCapabilities,
  useFailures,
  useLibraries,
  useLibraryProgress,
  useQueueAction,
  useQueueState,
  useReliability,
  useRetryFailed,
  useSavingsOverTime,
  useScans,
  useStatsSummary,
  useThroughput,
  useTopRemaining,
  useTriggerScan,
} from "@/api/hooks";
import { CHART, InlineBar, PERIODS, PeriodTag, type StatsFilter } from "@/components/charts";
import { CancelJobButton } from "@/components/CancelJobButton";
import { AttemptBadge, StrategyBadge } from "@/components/diagnostics/badges";
import { JobDetailDialog } from "@/components/diagnostics/JobDetailDialog";
import { JobLogViewer } from "@/components/JobLogViewer";
import { PauseNotice } from "@/components/PauseNotice";
import { ScanProgress } from "@/components/ScanProgress";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { ConfirmButton } from "@/components/ui/confirm";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { QueryBody, Skeleton } from "@/components/ui/query-state";
import { Segmented } from "@/components/ui/segmented";
import { failureMeta, FAILURE_GROUP_LABELS } from "@/lib/failures";
import { basename, formatBytes, formatDate, formatDuration, formatPercent } from "@/lib/format";
import { useI18n, useT } from "@/lib/i18n";
import { cn } from "@/lib/utils";
import { useQueueSocket } from "@/ws/useQueueSocket";

const charts = () => import("@/pages/DashboardCharts");
const ReliabilityCard = lazy(async () => ({ default: (await charts()).ReliabilityCard }));
const SavingsCard = lazy(async () => ({ default: (await charts()).SavingsCard }));
const ThroughputCard = lazy(async () => ({ default: (await charts()).ThroughputCard }));
const GainByBucketCard = lazy(async () => ({ default: (await charts()).GainByBucketCard }));
const CodecsCard = lazy(async () => ({ default: (await charts()).CodecsCard }));

/** Place d'un graphique pendant le chargement de son code. */
function ChartSlot({ className, children }: { className?: string; children: ReactNode }) {
  return <Suspense fallback={<Skeleton className={cn("h-[19rem]", className)} />}>{children}</Suspense>;
}

// ---------------------------------------------------------------------------
// Filtres des statistiques : période et médias (persistés par navigateur)
// ---------------------------------------------------------------------------
function usePeriod(): [StatsPeriod, (p: StatsPeriod) => void] {
  const [period, setPeriod] = useState<StatsPeriod>(() => {
    try {
      const raw = localStorage.getItem("stats-period");
      if (raw === "all") return null;
      const n = Number(raw);
      return n === 1 || n === 7 || n === 30 ? n : 7;
    } catch {
      return 7;
    }
  });
  const update = (p: StatsPeriod) => {
    setPeriod(p);
    try {
      localStorage.setItem("stats-period", p === null ? "all" : String(p));
    } catch {
      /* stockage indisponible : préférence non mémorisée */
    }
  };
  return [period, update];
}

const MEDIA: { value: MediaFilter; label: string }[] = [
  { value: null, label: "Tout" },
  { value: "video", label: "Vidéo" },
  { value: "music", label: "Musique" },
];

function useMedia(): [MediaFilter, (m: MediaFilter) => void] {
  const [media, setMedia] = useState<MediaFilter>(() => {
    try {
      const raw = localStorage.getItem("stats-media");
      return raw === "video" || raw === "music" ? raw : null;
    } catch {
      return null;
    }
  });
  const update = (m: MediaFilter) => {
    setMedia(m);
    try {
      localStorage.setItem("stats-media", m ?? "all");
    } catch {
      /* stockage indisponible : préférence non mémorisée */
    }
  };
  return [media, update];
}

// ---------------------------------------------------------------------------
// Jobs en cours
// ---------------------------------------------------------------------------
function ActiveJobCard({
  job,
  onLogs,
  onDetails,
}: {
  job: ActiveJob;
  onLogs: () => void;
  onDetails: () => void;
}) {
  const { t, tPhase } = useI18n();
  return (
    <Card className="min-w-0 flex-1 basis-80">
      <CardContent className="space-y-2 p-3">
        <div className="flex items-center justify-between gap-2">
          <button
            className="truncate text-left font-mono text-xs hover:underline"
            title={job.path}
            onClick={onDetails}
          >
            {basename(job.path) || t("Préparation…")}
          </button>
          <div className="flex shrink-0 gap-1">
            <StrategyBadge strategy={job.strategy} />
            <AttemptBadge attempt={job.attempt} />
            {job.dry_run && <Badge variant="warning">DRY RUN</Badge>}
          </div>
        </div>
        <div
          className="h-1.5 overflow-hidden rounded bg-muted"
          role="progressbar"
          aria-valuenow={Math.round(job.percent ?? 0)}
          aria-valuemin={0}
          aria-valuemax={100}
        >
          <div
            className="h-full rounded bg-primary transition-all"
            style={{ width: `${job.percent ?? 0}%` }}
          />
        </div>
        <div className="flex items-center justify-between font-mono text-xs text-muted-foreground">
          <span>{formatPercent(job.percent ?? 0)}</span>
          <span>{job.fps ? `${job.fps.toFixed(0)} fps` : "—"}</span>
          <span>{job.speed ? `${job.speed.toFixed(2)}x` : "—"}</span>
          <span>ETA {formatDuration(job.eta_s)}</span>
        </div>
        {job.phase && (
          <div className="truncate text-xs text-primary" title={tPhase(job.phase) ?? ""}>
            {tPhase(job.phase)}
          </div>
        )}
        <div className="flex items-center justify-between text-xs text-muted-foreground">
          <span className="truncate">
            {job.gpu} · slot {job.slot}
          </span>
          <div className="flex gap-1">
            <Button size="sm" variant="ghost" onClick={onLogs}>
              <FileText className="h-3.5 w-3.5" /> {t("Logs")}
            </Button>
            <CancelJobButton jobId={job.job_id} path={job.path} variant="ghost" className="text-destructive" />
          </div>
        </div>
      </CardContent>
    </Card>
  );
}

/** Jobs, pause et scan en direct : seule cette section se redessine à chaque
 *  événement du WebSocket, pas les graphiques. */
function LiveSection({
  onLogs,
  onDetails,
}: {
  onLogs: (jobId: number) => void;
  onDetails: (jobId: number) => void;
}) {
  const t = useT();
  const { active, connected } = useQueueSocket();
  const { data: queue } = useQueueState();
  const { data: libraries } = useLibraries();
  const { data: scans } = useScans();
  // Les encodages musique (CPU) n'occupent pas de slot GPU
  const musicJobs = active.filter((j) => j.media_type === "music").length;
  const running = scans?.running;
  const next = (scans?.libraries ?? [])
    .filter((l) => l.next_run_at !== null)
    .sort((a, b) => Date.parse(a.next_run_at!) - Date.parse(b.next_run_at!))[0];

  return (
    <section className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
        <h2 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
          {t("Jobs en cours")} ({active.length - musicJobs}/{queue?.workers ?? "…"} {t("slots")}
          {musicJobs > 0 && ` · ${musicJobs} ${t("musique")}`})
        </h2>
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs">
          {!running && next && (
            <span className="text-muted-foreground">
              {t("Prochain scan :")} {libraries?.find((l) => l.id === next.library_id)?.name},{" "}
              {formatDate(next.next_run_at)}
            </span>
          )}
          <Link to="/queue" className="flex items-center gap-1 text-primary hover:underline">
            {queue?.waiting_count.toLocaleString() ?? "…"} {t("en file d'attente")} <ArrowRight className="h-3 w-3" />
          </Link>
        </div>
      </div>
      <PauseNotice />
      {running && (
        <Card>
          <CardContent className="p-3">
            <div className="mb-1 text-sm font-medium">{running.name}</div>
            <ScanProgress scan={running} />
          </CardContent>
        </Card>
      )}
      {active.length === 0 ? (
        <Card>
          <CardContent className="py-6 text-center text-sm text-muted-foreground">
            {connected ? t("Aucun encodage en cours.") : t("Connexion au serveur…")}
          </CardContent>
        </Card>
      ) : (
        <div className="flex flex-wrap gap-3">
          {active.map((job) => (
            <ActiveJobCard
              key={job.job_id}
              job={job}
              onLogs={() => onLogs(job.job_id)}
              onDetails={() => onDetails(job.job_id)}
            />
          ))}
        </div>
      )}
    </section>
  );
}

// ---------------------------------------------------------------------------
// Indicateurs
// ---------------------------------------------------------------------------
function Kpi({
  query,
  label,
  value,
  sub,
  tone,
}: {
  query: { data: unknown; isError: boolean; isPlaceholderData: boolean };
  label: string;
  value: string;
  sub: string;
  tone?: "good" | "bad";
}) {
  const t = useT();
  const missing = query.data === undefined;
  return (
    <Card>
      <CardContent className={cn("p-4 transition-opacity", query.isPlaceholderData && "opacity-50")}>
        <div className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">{label}</div>
        {missing && !query.isError ? (
          <>
            <Skeleton className="mb-1.5 mt-2 h-6 w-20" />
            <Skeleton className="h-3.5 w-28 max-w-full" />
          </>
        ) : (
          <>
            <div
              className={cn(
                "mt-1 text-2xl font-bold",
                !missing && tone === "good" && "text-success",
                !missing && tone === "bad" && "text-destructive",
              )}
            >
              {missing ? "—" : value}
            </div>
            <div className="mt-0.5 text-xs text-muted-foreground">{missing ? t("indisponible") : sub}</div>
          </>
        )}
      </CardContent>
    </Card>
  );
}

function ratio(value: number | null | undefined): string {
  return value === null || value === undefined ? "—" : formatPercent(value * 100);
}

// ---------------------------------------------------------------------------
// Causes d'échec
// ---------------------------------------------------------------------------
function FailureCausesCard({ period, media }: StatsFilter) {
  const t = useT();
  const query = useFailures(period, media);
  const { data } = query;
  const retry = useRetryFailed();
  const [message, setMessage] = useState<string | null>(null);
  const categories = (data?.categories ?? []).filter((c) => c.jobs > 0 || c.failed_files > 0);
  const max = Math.max(1, ...categories.map((c) => c.jobs));

  return (
    <Card>
      <CardHeader className="flex-row flex-wrap items-center justify-between gap-2 space-y-0">
        <CardTitle>
          {t("Causes d'échec")}
          <PeriodTag period={period} />
        </CardTitle>
        <div className="flex items-center gap-2">
          {(data?.failed_files_total ?? 0) > 0 && (
            <ConfirmButton
              size="sm"
              variant="secondary"
              title={t("Relancer tous les échecs ?")}
              body={`${(data?.failed_files_total ?? 0).toLocaleString()} ${t("fichier(s) en échec repartent en file, avec toutes les méthodes.")}`}
              confirmLabel={t("Relancer")}
              confirmVariant="default"
              onConfirm={async () => setMessage((await retry.mutateAsync({})).detail ?? null)}
            >
              <RotateCcw className="h-3.5 w-3.5" />
              {t("Relancer les échecs")} ({data?.failed_files_total})
            </ConfirmButton>
          )}
          <Link to="/queue?tab=failures" className="text-xs text-primary hover:underline">
            {t("Détails")}
          </Link>
        </div>
      </CardHeader>
      <CardContent className="space-y-3">
        {message && <div className="text-xs text-muted-foreground">{message}</div>}
        <QueryBody query={query} className="h-60">
          {categories.length === 0 ? (
            <div className="py-6 text-center text-sm text-muted-foreground">{t("Aucun échec sur la période.")}</div>
          ) : (
            <ul className="max-h-[22rem] space-y-2.5 overflow-auto pr-1">
              {categories.map((c) => {
                const meta = failureMeta(c.category);
                return (
                  <li key={c.category} className="space-y-1">
                    <Link
                      to={`/queue?tab=failures&category=${c.category}`}
                      className="block text-sm hover:underline"
                      title={`${t(meta.explanation)}\n→ ${t(meta.remedy)}`}
                    >
                      {t(meta.label)}
                      <span className="ml-1.5 text-[11px] text-muted-foreground">
                        {t(FAILURE_GROUP_LABELS[meta.group])}
                      </span>
                    </Link>
                    <InlineBar value={c.jobs} max={max} color={CHART.bad} />
                    <div className="flex items-center justify-between gap-2 text-[11px] text-muted-foreground">
                      <span className="font-mono">
                        {c.jobs.toLocaleString()} {t("tent.")} · {c.files} {t("fich.")}
                        {c.failed_files > 0 && (
                          <span className="text-destructive"> · {c.failed_files} {t("en échec définitif")}</span>
                        )}
                      </span>
                      {c.failed_files > 0 && (
                        <button
                          className="shrink-0 text-primary hover:underline disabled:opacity-50"
                          disabled={retry.isPending}
                          onClick={() =>
                            retry.mutate(
                              { failure_category: c.category },
                              { onSuccess: (d) => setMessage(d.detail ?? null) },
                            )
                          }
                        >
                          {t("Relancer")}
                        </button>
                      )}
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </QueryBody>
      </CardContent>
    </Card>
  );
}

// ---------------------------------------------------------------------------
// Ressources et GPU
// ---------------------------------------------------------------------------
interface ResourcesInfo {
  cpu: { cores: number; app_percent: number | null; other_percent: number | null; host_percent: number | null };
  memory: { total_bytes: number | null; app_bytes: number | null; other_bytes: number | null; used_bytes: number | null };
  gpu: { busy_percent: number | null; freq_mhz: number | null; freq_max_mhz: number | null };
}

function UsageBar({
  label,
  parts,
  detail,
}: {
  label: string;
  parts: { value: number | null; color: string; title: string }[];
  detail: string;
}) {
  return (
    <div>
      <div className="mb-0.5 flex justify-between text-xs">
        <span className="text-muted-foreground">{label}</span>
        <span className="font-mono">{detail}</span>
      </div>
      <div className="flex h-2 gap-0.5 overflow-hidden rounded bg-muted">
        {parts.map(
          (p) =>
            p.value !== null && (
              <div
                key={p.title}
                className="h-full rounded-sm"
                style={{ width: `${Math.min(100, p.value)}%`, background: p.color }}
                title={p.title}
              />
            ),
        )}
      </div>
    </div>
  );
}

function useOnScreen(ref: RefObject<HTMLElement>): boolean {
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    if (!ref.current) return;
    const observer = new IntersectionObserver((entries) => setVisible(entries.some((e) => e.isIntersecting)));
    observer.observe(ref.current);
    return () => observer.disconnect();
  }, [ref]);
  return visible;
}

function ResourcesCard() {
  const t = useT();
  const ref = useRef<HTMLDivElement>(null);
  // En bas de page : mesuré seulement quand on le regarde
  const query = useQuery({
    queryKey: ["resources"],
    enabled: useOnScreen(ref),
    refetchInterval: 5000,
    queryFn: () => fetchJson<ResourcesInfo>("/api/v1/stats/resources"),
  });
  const { data } = query;
  const { data: caps } = useCapabilities();
  const cpu = data?.cpu;
  const memory = data?.memory;
  const gpu = data?.gpu;
  const total = memory?.total_bytes ?? 1;
  return (
    <Card>
      <CardHeader>
        <CardTitle>{t("Ressources & GPU")}</CardTitle>
      </CardHeader>
      <CardContent className="space-y-3">
        <div ref={ref}>
          <QueryBody query={query} className="h-24">
            {cpu && memory && gpu && (
              <div className="space-y-3">
                <UsageBar
                  label="CPU"
                  detail={
                    cpu.app_percent !== null
                      ? `${t("app")} ${cpu.app_percent.toFixed(0)}% · ${t("reste du système")} ${(cpu.other_percent ?? 0).toFixed(0)}%`
                      : t("indisponible")
                  }
                  parts={[
                    { value: cpu.app_percent, color: CHART.series, title: t("app") },
                    { value: cpu.other_percent, color: CHART.neutral, title: t("reste du système") },
                  ]}
                />
                <UsageBar
                  label="RAM"
                  detail={
                    memory.used_bytes !== null && memory.total_bytes !== null
                      ? `${formatBytes(memory.used_bytes)} / ${formatBytes(memory.total_bytes)}`
                      : t("indisponible")
                  }
                  parts={[
                    {
                      value: memory.used_bytes !== null ? (memory.used_bytes / total) * 100 : null,
                      color: CHART.neutral,
                      title: "RAM",
                    },
                  ]}
                />
                <UsageBar
                  label="GPU"
                  detail={
                    gpu.busy_percent !== null
                      ? `${gpu.busy_percent.toFixed(0)}%${gpu.freq_mhz ? ` · ${gpu.freq_mhz} MHz` : ""}`
                      : t("indisponible")
                  }
                  parts={[{ value: gpu.busy_percent, color: CHART.series, title: t("app") }]}
                />
              </div>
            )}
          </QueryBody>
        </div>
        <div className="space-y-2 border-t pt-3">
          {(caps?.gpus ?? []).map((g) => (
            <div key={g.gpu_id} className="flex flex-wrap items-center justify-between gap-2">
              <div className="min-w-0">
                <div className="truncate text-sm font-medium">{g.name}</div>
                <div className="font-mono text-xs text-muted-foreground">
                  {g.drm_node} · {g.effective_api.toUpperCase()}
                  {g.fell_back_to_vaapi && " (fallback VAAPI)"}
                </div>
              </div>
              <div className="flex flex-wrap gap-1">
                {Object.entries(g.encoders).map(([name, res]) => (
                  <Badge key={name} variant={res.ok ? "success" : "destructive"} title={res.error ?? ""}>
                    {name}
                  </Badge>
                ))}
                {g.alt_api && (
                  <Badge variant="info" title={t("API alternative utilisée par la stratégie de repli « Autre API GPU »")}>
                    {t("repli")} {g.alt_api.toUpperCase()}
                  </Badge>
                )}
                {g.p5_zero_copy && <Badge variant="info">P5 zéro-copie</Badge>}
              </div>
            </div>
          ))}
          {caps && !caps.libplacebo_dv && (
            <div className="text-xs text-warning">
              {t("libplacebo sans support Dolby Vision : les fichiers DV P5 seront marqués « non traité (politique) », jamais convertis en best-effort.")}
            </div>
          )}
        </div>
      </CardContent>
    </Card>
  );
}

// ---------------------------------------------------------------------------
// Page
// ---------------------------------------------------------------------------
export function Dashboard() {
  const t = useT();
  const [period, setPeriod] = usePeriod();
  const [media, setMedia] = useMedia();
  const summaryQuery = useStatsSummary(media);
  const reliabilityQuery = useReliability(period, media);
  const savingsQuery = useSavingsOverTime(period, media);
  const throughputQuery = useThroughput(period, media);
  const topRemaining = useTopRemaining(media);
  const progress = useLibraryProgress(media);
  const { data: summary } = summaryQuery;
  const { data: reliability } = reliabilityQuery;
  const { data: savings } = savingsQuery;
  const { data: throughput } = throughputQuery;
  const { data: queue } = useQueueState();
  const { data: libraries } = useLibraries();
  const { data: scans } = useScans();
  const queueAction = useQueueAction();
  const scan = useTriggerScan();
  const [logJobId, setLogJobId] = useState<number | null>(null);
  const [detailJobId, setDetailJobId] = useState<number | null>(null);

  const paused = queue?.paused ?? false;
  const scanning = scans?.running != null;
  const actionError = queueAction.error ?? scan.error;
  const failedNow = reliability?.files.failed_now ?? 0;

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-lg font-bold">{t("Dashboard")}</h1>
        <div className="flex flex-wrap items-center gap-2">
          {actionError && (
            <span role="alert" className="text-xs text-destructive">
              {errorDetail(actionError) ?? t("Action impossible : le serveur n'a pas répondu.")}
            </span>
          )}
          <Segmented options={MEDIA} value={media} onChange={setMedia} label={t("Médias")} />
          <Segmented options={PERIODS} value={period} onChange={setPeriod} label={t("Période")} />
          <Button
            variant={paused ? "default" : "secondary"}
            disabled={!queue || queueAction.isPending}
            onClick={() => queueAction.mutate({ action: paused ? "resume" : "pause" })}
          >
            {paused ? <Play className="h-4 w-4" /> : <Pause className="h-4 w-4" />}
            {paused ? t("Reprendre") : t("Pause")}
          </Button>
          <Button
            variant="secondary"
            disabled={scan.isPending || scanning || !libraries?.length}
            onClick={() => {
              for (const lib of libraries ?? []) {
                if (lib.enabled) scan.mutate(lib.id);
              }
            }}
          >
            <ScanSearch className="h-4 w-4" /> {scanning ? t("Scan en cours") : t("Lancer un scan")}
          </Button>
        </div>
      </div>

      <LiveSection onLogs={setLogJobId} onDetails={setDetailJobId} />

      {/* Indicateurs clés */}
      <section className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
        <Kpi
          query={summaryQuery}
          label={t("Fichiers traités")}
          value={`${(summary?.processed ?? 0).toLocaleString()}`}
          sub={`${t("sur")} ${(summary?.total_files ?? 0).toLocaleString()} · ${(summary?.queued ?? 0).toLocaleString()} ${t("en file")}`}
        />
        <Kpi
          query={savingsQuery}
          label={t("Espace récupéré")}
          value={formatBytes(savings?.total_bytes ?? 0)}
          sub={
            `${t("gain moyen")} ${formatPercent(savings?.avg_gain_percent)}` +
            (period !== null ? ` · ${t("total")} ${formatBytes(summary?.bytes_saved)}` : "")
          }
        />
        <Kpi
          query={reliabilityQuery}
          label={t("Taux de réussite")}
          value={ratio(reliability?.success_rate)}
          tone={reliability?.success_rate != null ? (reliability.success_rate >= 0.9 ? "good" : reliability.success_rate < 0.6 ? "bad" : undefined) : undefined}
          sub={`${(reliability?.counts.success ?? 0).toLocaleString()} ${t("réussis")} · ${(reliability?.counts.failed ?? 0).toLocaleString()} ${t("échecs")}`}
        />
        <Kpi
          query={reliabilityQuery}
          label={t("Réussis au 1er essai")}
          value={ratio(reliability?.first_try_rate)}
          sub={`${(reliability?.recovered_by_fallback ?? 0).toLocaleString()} ${t("récupérés après nouvel essai")}`}
        />
        <Kpi
          query={reliabilityQuery}
          label={t("Fichiers en échec")}
          value={failedNow.toLocaleString()}
          tone={failedNow > 0 ? "bad" : "good"}
          sub={`${(reliability?.files.retrying_now ?? 0).toLocaleString()} ${t("en cours de nouvel essai")}`}
        />
        <Kpi
          query={throughputQuery}
          label={t("Débit")}
          value={`${(throughput?.files_per_hour ?? 0).toFixed(1)} f/h`}
          sub={`${(throughput?.files ?? 0).toLocaleString()} ${t("fichiers")} · ${t("reste")} ${formatDuration(summary?.eta_s)}`}
        />
      </section>

      {/* Fiabilité */}
      <section className="grid gap-4 lg:grid-cols-3">
        <ChartSlot className="lg:col-span-2">
          <ReliabilityCard period={period} media={media} />
        </ChartSlot>
        <FailureCausesCard period={period} media={media} />
      </section>

      {/* Économies et débit (période), répartition des codecs (état) */}
      <section className="grid gap-4 lg:grid-cols-2">
        <ChartSlot>
          <SavingsCard period={period} media={media} />
        </ChartSlot>
        <ChartSlot>
          <ThroughputCard period={period} media={media} />
        </ChartSlot>
        <ChartSlot>
          <GainByBucketCard period={period} media={media} />
        </ChartSlot>
        <ChartSlot>
          <CodecsCard media={media} />
        </ChartSlot>
      </section>

      {/* Progression, restants, ressources */}
      <section className="grid gap-4 lg:grid-cols-3">
        <Card>
          <CardHeader>
            <CardTitle>{t("Progression par bibliothèque")}</CardTitle>
          </CardHeader>
          <CardContent>
            <QueryBody query={progress} className="h-40">
              <div className="space-y-3">
                {(progress.data ?? []).map((p) => (
                  <div key={p.library_id}>
                    <div className="mb-1 flex flex-wrap justify-between gap-x-3 text-sm">
                      <span>
                        {p.name}{" "}
                        {libraries?.find((l) => l.id === p.library_id)?.paused && (
                          <Badge variant="warning">{t("en pause")}</Badge>
                        )}
                      </span>
                      <span className="font-mono text-xs text-muted-foreground">
                        {p.conform.toLocaleString()}/{p.total.toLocaleString()} · {formatPercent(p.percent)}
                      </span>
                    </div>
                    <InlineBar value={p.percent} max={100} color={CHART.good} />
                  </div>
                ))}
              </div>
            </QueryBody>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>{t("Plus gros fichiers restants")}</CardTitle>
          </CardHeader>
          <CardContent className="max-h-72 overflow-auto">
            <QueryBody query={topRemaining} className="h-60">
              {topRemaining.data?.length === 0 && (
                <p className="py-6 text-center text-sm text-muted-foreground">{t("Aucun fichier en attente.")}</p>
              )}
              <table className="w-full text-sm">
                <tbody>
                  {(topRemaining.data ?? []).map((f) => (
                    <tr key={f.id} className="border-b border-border/50">
                      <td className="w-full max-w-0 truncate py-1 pr-2 font-mono text-xs" title={f.path}>
                        {basename(f.path)}
                      </td>
                      <td className="whitespace-nowrap py-1 pr-2 text-right font-mono text-xs">{formatBytes(f.size_bytes)}</td>
                      <td className="whitespace-nowrap py-1 pr-1 text-right font-mono text-xs text-success">
                        {f.estimated_gain_bytes ? `~${formatBytes(f.estimated_gain_bytes)}` : "—"}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </QueryBody>
          </CardContent>
        </Card>

        <ResourcesCard />
      </section>

      <Dialog open={logJobId !== null} onOpenChange={(open) => !open && setLogJobId(null)}>
        <DialogContent className="max-w-3xl">
          <DialogTitle>
            {t("Log du job")} #{logJobId}
          </DialogTitle>
          {logJobId !== null && <JobLogViewer jobId={logJobId} live />}
        </DialogContent>
      </Dialog>
      <JobDetailDialog jobId={detailJobId} onClose={() => setDetailJobId(null)} />
    </div>
  );
}