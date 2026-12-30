/** Graphiques du dashboard, chargés à la demande : recharts pèse la moitié du
 *  JavaScript de l'appli. */

import {
  Area,
  AreaChart,
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  Pie,
  PieChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import type { MediaFilter, MediaType, ThroughputStats, TimeUnit } from "@/api/client";
import {
  useCodecStats,
  useGainByBucket,
  useReliability,
  useSavingsOverTime,
  useThroughput,
} from "@/api/hooks";
import {
  axisProps,
  barCursor,
  bucketLabel,
  bucketTick,
  CHART,
  ChartCard,
  ChartTooltip,
  EmptyChart,
  gridProps,
  LegendDot,
  PeriodTag,
  TooltipBox,
  type StatsFilter,
} from "@/components/charts";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { QueryBody } from "@/components/ui/query-state";
import { strategyMeta } from "@/lib/failures";
import { formatBytes, formatPercent } from "@/lib/format";
import { useI18n, useT } from "@/lib/i18n";

const GIB = 1024 ** 3;

// ---------------------------------------------------------------------------
// Fiabilité : tentatives par jour + répartition
// ---------------------------------------------------------------------------
export function ReliabilityCard({ period, media }: StatsFilter) {
  const { t, lang } = useI18n();
  const query = useReliability(period, media);
  const { data } = query;
  const unit: TimeUnit = data?.unit ?? "day";
  const counts = data?.counts;
  const attempts = data?.attempts ?? 0;
  const pct = (n: number) => (attempts ? `${((n / attempts) * 100).toFixed(1)} %` : "—");

  return (
    <Card className="lg:col-span-2">
      <CardHeader className="flex-row flex-wrap items-center justify-between gap-2 space-y-0">
        <CardTitle>
          {t("Tentatives de réencodage")}
          <PeriodTag period={period} />
        </CardTitle>
        <div className="flex flex-wrap gap-3">
          <LegendDot color={CHART.good} label={t("Réussis")} />
          <LegendDot color={CHART.neutral} label={t("Sans gain")} />
          <LegendDot color={CHART.bad} label={t("Échecs")} />
        </div>
      </CardHeader>
      <CardContent>
        <QueryBody query={query} className="h-60">
          <div className="grid gap-4 md:grid-cols-[minmax(0,1fr)_15rem]">
            <div className="h-60">
              {attempts === 0 ? (
                <EmptyChart message={t("Aucune tentative sur la période.")} />
              ) : (
                <ResponsiveContainer>
                  <BarChart data={data?.timeline ?? []} margin={{ top: 4, right: 4, bottom: 0, left: -12 }}>
                    <CartesianGrid {...gridProps} />
                    <XAxis
                      dataKey="t"
                      {...axisProps}
                      minTickGap={16}
                      tickFormatter={(v: string) => bucketTick(v, unit, lang)}
                    />
                    <YAxis {...axisProps} axisLine={false} allowDecimals={false} />
                    <Tooltip
                      cursor={barCursor}
                      content={<ChartTooltip formatLabel={(l) => bucketLabel(l, unit, lang)} />}
                    />
                    <Bar isAnimationActive={false} dataKey="success" name={t("Réussis")} stackId="a" fill={CHART.good} stroke="hsl(var(--card))" strokeWidth={1} maxBarSize={28} />
                    <Bar isAnimationActive={false} dataKey="no_gain" name={t("Sans gain")} stackId="a" fill={CHART.neutral} stroke="hsl(var(--card))" strokeWidth={1} maxBarSize={28} />
                    <Bar isAnimationActive={false} dataKey="failed" name={t("Échecs")} stackId="a" fill={CHART.bad} stroke="hsl(var(--card))" strokeWidth={1} radius={[4, 4, 0, 0]} maxBarSize={28} />
                  </BarChart>
                </ResponsiveContainer>
              )}
            </div>
            <dl className="space-y-2.5 text-sm">
              <div className="flex items-baseline justify-between">
                <dt className="text-muted-foreground">{t("Tentatives")}</dt>
                <dd className="font-mono">{attempts.toLocaleString()}</dd>
              </div>
              <div className="flex items-baseline justify-between">
                <dt className="flex items-center gap-1.5"><LegendDot color={CHART.good} label={t("Réussis")} /></dt>
                <dd className="font-mono">{(counts?.success ?? 0).toLocaleString()} <span className="text-xs text-muted-foreground">{pct(counts?.success ?? 0)}</span></dd>
              </div>
              <div className="flex items-baseline justify-between">
                <dt><LegendDot color={CHART.neutral} label={t("Sans gain")} /></dt>
                <dd className="font-mono">{(counts?.no_gain ?? 0).toLocaleString()} <span className="text-xs text-muted-foreground">{pct(counts?.no_gain ?? 0)}</span></dd>
              </div>
              <div className="flex items-baseline justify-between">
                <dt><LegendDot color={CHART.bad} label={t("Échecs")} /></dt>
                <dd className="font-mono">{(counts?.failed ?? 0).toLocaleString()} <span className="text-xs text-muted-foreground">{pct(counts?.failed ?? 0)}</span></dd>
              </div>
              <div className="border-t pt-2.5 text-xs text-muted-foreground">
                <div className="flex justify-between">
                  <span>{t("Abandons anticipés (sans gain)")}</span>
                  <span className="font-mono">{(counts?.no_gain_early ?? 0).toLocaleString()}</span>
                </div>
                <div className="flex justify-between">
                  <span>{t("Écartés avant encodage")}</span>
                  <span className="font-mono">
                    {((counts?.no_gain_preflight ?? 0) + (data?.files.predicted_no_gain ?? 0)).toLocaleString()}
                  </span>
                </div>
                <div className="flex justify-between">
                  <span>{t("Heures perdues en échecs")}</span>
                  <span className="font-mono">{(data?.gpu_hours.failed ?? 0).toFixed(1)} h</span>
                </div>
                <div className="flex justify-between">
                  <span>{t("Heures perdues sans gain")}</span>
                  <span className="font-mono">{(data?.gpu_hours.no_gain ?? 0).toFixed(1)} h</span>
                </div>
              </div>
              {(data?.strategies ?? []).some((s) => s.strategy !== "standard") && (
                <div className="border-t pt-2.5 text-xs">
                  <div className="mb-1 text-muted-foreground">{t("Réussites par méthode")}</div>
                  {(data?.strategies ?? []).map((s) => (
                    <div key={s.strategy} className="flex justify-between">
                      <span title={t(strategyMeta(s.strategy).description)}>{t(strategyMeta(s.strategy).label)}</span>
                      <span className="font-mono">
                        <span className="text-success">{s.success}</span> / <span className="text-destructive">{s.failed}</span>
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </dl>
          </div>
        </QueryBody>
      </CardContent>
    </Card>
  );
}

// ---------------------------------------------------------------------------
// Espace récupéré et débit (période)
// ---------------------------------------------------------------------------
export function SavingsCard({ period, media }: StatsFilter) {
  const { t, lang } = useI18n();
  const query = useSavingsOverTime(period, media);
  const { data } = query;
  const unit: TimeUnit = data?.unit ?? "day";
  const points = (data?.points ?? []).map((p) => ({ ...p, cumulative_gib: p.cumulative / GIB }));
  const empty = !data || data.total_bytes <= 0;

  return (
    <ChartCard
      query={query}
      title={
        <>
          {t("Espace récupéré cumulé (Gio)")}
          <PeriodTag period={period} />
        </>
      }
      action={
        !empty && (
          <span className="font-mono text-sm font-semibold text-success">
            {formatBytes(data.total_bytes)}
          </span>
        )
      }
    >
      {empty ? (
        <EmptyChart message={t("Aucun fichier remplacé sur la période.")} />
      ) : (
        <ResponsiveContainer>
          <AreaChart data={points} margin={{ top: 4, right: 4, bottom: 0, left: -8 }}>
            <CartesianGrid {...gridProps} />
            <XAxis
              dataKey="t"
              {...axisProps}
              minTickGap={24}
              tickFormatter={(v: string) => bucketTick(v, unit, lang)}
            />
            <YAxis
              {...axisProps}
              axisLine={false}
              tickFormatter={(v: number) => (v === 0 || v >= 10 ? v.toFixed(0) : v.toFixed(1))}
            />
            <Tooltip
              cursor={{ stroke: CHART.axis, strokeDasharray: "3 3" }}
              content={({ active, payload }) => {
                const point = payload?.[0]?.payload as (typeof points)[number] | undefined;
                if (!active || !point) return null;
                return (
                  <TooltipBox
                    title={bucketLabel(point.t, unit, lang)}
                    rows={[
                      { label: t("sur le créneau"), value: `+${formatBytes(point.bytes_saved)}` },
                      { label: t("cumulé"), value: formatBytes(point.cumulative), color: CHART.series },
                    ]}
                  />
                );
              }}
            />
            <Area
              isAnimationActive={false}
              type="monotone"
              dataKey="cumulative_gib"
              name={t("cumulé")}
              stroke={CHART.series}
              strokeWidth={2}
              fill={CHART.series}
              fillOpacity={0.15}
              dot={false}
              activeDot={{ r: 4, stroke: CHART.surface, strokeWidth: 2 }}
            />
          </AreaChart>
        </ResponsiveContainer>
      )}
    </ChartCard>
  );
}

type ThroughputPoint = ThroughputStats["points"][number];

const THROUGHPUT_TITLES: Record<TimeUnit, string> = {
  hour: "Débit d'encodage (fichiers/heure)",
  day: "Débit d'encodage (fichiers/jour)",
  week: "Débit d'encodage (fichiers/semaine)",
};

// Musique encodée sur CPU : « tout » mélange temps GPU et CPU
const ENCODE_TIME: Record<MediaType | "all", { hours: string; label: string }> = {
  video: { hours: "h GPU", label: "temps GPU" },
  music: { hours: "h CPU", label: "temps CPU" },
  all: { hours: "h d'encodage", label: "temps d'encodage" },
};

export function ThroughputCard({ period, media }: StatsFilter) {
  const { t, lang } = useI18n();
  const query = useThroughput(period, media);
  const { data } = query;
  const time = ENCODE_TIME[media ?? "all"];
  const unit: TimeUnit = data?.unit ?? "day";
  const empty = !data || data.files === 0;

  return (
    <ChartCard
      query={query}
      title={
        <>
          {t(THROUGHPUT_TITLES[unit])}
          <PeriodTag period={period} />
        </>
      }
      action={
        !empty && (
          <span className="font-mono text-xs text-muted-foreground">
            <span className="text-sm font-semibold text-foreground">{data.files.toLocaleString()}</span>{" "}
            {t("fichiers")} · {data.gpu_hours.toFixed(1)} {t(time.hours)}
          </span>
        )
      }
    >
      {empty ? (
        <EmptyChart message={t("Aucun fichier réencodé sur la période.")} />
      ) : (
        <ResponsiveContainer>
          <BarChart data={data.points} margin={{ top: 4, right: 4, bottom: 0, left: -12 }}>
            <CartesianGrid {...gridProps} />
            <XAxis
              dataKey="t"
              {...axisProps}
              minTickGap={16}
              tickFormatter={(v: string) => bucketTick(v, unit, lang)}
            />
            <YAxis {...axisProps} axisLine={false} allowDecimals={false} />
            <Tooltip
              cursor={barCursor}
              content={({ active, payload }) => {
                const point = payload?.[0]?.payload as ThroughputPoint | undefined;
                if (!active || !point) return null;
                return (
                  <TooltipBox
                    title={bucketLabel(point.t, unit, lang)}
                    rows={[
                      { label: t("fichiers"), value: point.files.toLocaleString(), color: CHART.series },
                      { label: t(time.label), value: `${point.gpu_hours.toFixed(1)} h` },
                    ]}
                  />
                );
              }}
            />
            <Bar
              isAnimationActive={false}
              dataKey="files"
              name={t("fichiers")}
              fill={CHART.series}
              radius={[4, 4, 0, 0]}
              maxBarSize={28}
            />
          </BarChart>
        </ResponsiveContainer>
      )}
    </ChartCard>
  );
}

export function GainByBucketCard({ period, media }: StatsFilter) {
  const t = useT();
  const query = useGainByBucket(period, media);
  const { data } = query;
  const music = media === "music";
  const gainData = (data ?? []).map((g) => ({
    // Musique : « resolution » porte le codec source
    name: music
      ? `${codecName(g.resolution ?? "?")} → ${codecName(g.codec ?? "?")}`
      : `${g.resolution ?? "?"} ${(g.codec ?? "").toUpperCase()}`,
    gain: g.avg_gain_percent ?? 0,
    count: g.count,
  }));

  return (
    <ChartCard
      query={query}
      title={
        <>
          {t(music ? "Gain moyen par codec source (%)" : "Gain moyen par bucket et codec cible (%)")}
          <PeriodTag period={period} />
        </>
      }
    >
      {gainData.length === 0 ? (
        <EmptyChart message={t("Aucun fichier remplacé sur la période.")} />
      ) : (
        <ResponsiveContainer>
          <BarChart data={gainData} margin={{ top: 4, right: 4, bottom: 0, left: -12 }}>
            <CartesianGrid {...gridProps} />
            <XAxis dataKey="name" {...axisProps} />
            <YAxis {...axisProps} axisLine={false} />
            <Tooltip
              cursor={barCursor}
              content={({ active, payload }) => {
                const row = payload?.[0]?.payload as (typeof gainData)[number] | undefined;
                if (!active || !row) return null;
                return (
                  <TooltipBox
                    title={row.name}
                    rows={[
                      { label: t("gain moyen"), value: formatPercent(row.gain), color: CHART.series },
                      { label: t("fichiers"), value: row.count.toLocaleString() },
                    ]}
                  />
                );
              }}
            />
            <Bar
              isAnimationActive={false}
              dataKey="gain"
              name={t("gain moyen")}
              fill={CHART.series}
              radius={[4, 4, 0, 0]}
              maxBarSize={40}
            />
          </BarChart>
        </ResponsiveContainer>
      )}
    </ChartCard>
  );
}

// ---------------------------------------------------------------------------
// Codecs de la bibliothèque (état actuel)
// ---------------------------------------------------------------------------
/** Couleur par CODEC (jamais par rang), la même quel que soit le filtre : les
 *  codecs qui comptent pour un transcodeur, dans l'ordre des séries validé
 *  (vidéo 1→3, musique 4→6) ; le reste est regroupé. */
const CODEC_SLOTS: { codec: string; color: string }[] = [
  { codec: "hevc", color: CHART.cat1 },
  { codec: "av1", color: CHART.cat2 },
  { codec: "h264", color: CHART.cat3 },
];

const AUDIO_CODEC_SLOTS: { codec: string; color: string }[] = [
  { codec: "opus", color: CHART.cat4 },
  { codec: "flac", color: CHART.cat5 },
  { codec: "mp3", color: CHART.cat6 },
];

const ALL_CODEC_SLOTS = [...CODEC_SLOTS, ...AUDIO_CODEC_SLOTS];

const CODEC_NAMES: Record<string, string> = {
  hevc: "HEVC",
  av1: "AV1",
  h264: "H.264",
  mpeg4: "MPEG-4",
  mpeg2video: "MPEG-2",
  vc1: "VC-1",
  prores: "ProRes",
  msmpeg4v3: "MS-MPEG4",
  vp9: "VP9",
  opus: "Opus",
  vorbis: "Vorbis",
};

function codecName(codec: string): string {
  return CODEC_NAMES[codec] ?? codec.toUpperCase();
}

interface CodecSlice {
  key: string;
  label: string;
  value: number;
  color: string;
  /** Codecs regroupés dans « Autres » */
  members?: { codec: string; value: number }[];
}

function sharePercent(value: number, total: number): string {
  if (!total) return "—";
  const pct = (value / total) * 100;
  return pct > 0 && pct < 0.1 ? "< 0.1 %" : formatPercent(pct);
}

export function CodecsCard({ media }: { media: MediaFilter }) {
  const t = useT();
  const query = useCodecStats(media);
  const { data } = query;
  const slots = media === "music" ? AUDIO_CODEC_SLOTS : media === "video" ? CODEC_SLOTS : ALL_CODEC_SLOTS;
  const current = data?.current ?? {};
  const total = Object.values(current).reduce((sum, n) => sum + n, 0);

  const slices: CodecSlice[] = slots.filter((s) => (current[s.codec] ?? 0) > 0).map((s) => ({
    key: s.codec,
    label: codecName(s.codec),
    value: current[s.codec] ?? 0,
    color: s.color,
  }));
  const others = Object.entries(current)
    .filter(([codec, n]) => n > 0 && !slots.some((s) => s.codec === codec))
    .map(([codec, value]) => ({ codec, value }))
    .sort((a, b) => b.value - a.value);
  if (others.length > 0) {
    slices.push({
      key: "others",
      label: others.length === 1 ? codecName(others[0]!.codec) : t("Autres"),
      value: others.reduce((sum, o) => sum + o.value, 0),
      color: CHART.neutral,
      members: others.length > 1 ? others : undefined,
    });
  }

  return (
    <ChartCard query={query} title={t("Codecs de la bibliothèque")} bodyClassName="h-auto min-h-64">
      {total === 0 ? (
        <EmptyChart message={t("Pas encore de données.")} />
      ) : (
        <div className="grid items-center gap-5 sm:grid-cols-[11rem_minmax(0,1fr)]">
          <div className="relative mx-auto aspect-square w-44 max-w-full">
            <ResponsiveContainer>
              <PieChart>
                <Pie
                  data={slices}
                  dataKey="value"
                  nameKey="label"
                  innerRadius="68%"
                  outerRadius="100%"
                  startAngle={90}
                  endAngle={-270}
                  minAngle={3}
                  stroke={CHART.surface}
                  strokeWidth={2}
                  isAnimationActive={false}
                >
                  {slices.map((slice) => (
                    <Cell key={slice.key} fill={slice.color} />
                  ))}
                </Pie>
                <Tooltip
                  wrapperStyle={{ zIndex: 10 }}
                  content={({ active, payload }) => {
                    const slice = payload?.[0]?.payload as CodecSlice | undefined;
                    if (!active || !slice) return null;
                    return (
                      <TooltipBox
                        title={slice.label}
                        rows={[
                          {
                            label: t("fichiers"),
                            value: `${slice.value.toLocaleString()} · ${sharePercent(slice.value, total)}`,
                            color: slice.color,
                          },
                          ...(slice.members ?? []).map((m) => ({
                            label: codecName(m.codec),
                            value: m.value.toLocaleString(),
                          })),
                        ]}
                      />
                    );
                  }}
                />
              </PieChart>
            </ResponsiveContainer>
            <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center">
              <span className="font-mono text-xl font-bold">{total.toLocaleString()}</span>
              <span className="text-xs text-muted-foreground">{t("fichiers")}</span>
            </div>
          </div>
          <ul className="space-y-3">
            {slices.map((slice) => (
              <li key={slice.key}>
                <div className="flex items-baseline justify-between gap-3">
                  <span className="flex items-center gap-2 text-sm">
                    <span
                      className="inline-block h-2.5 w-2.5 shrink-0 rounded-sm"
                      style={{ background: slice.color }}
                    />
                    {slice.label}
                  </span>
                  <span className="font-mono text-base font-semibold">
                    {sharePercent(slice.value, total)}
                  </span>
                </div>
                <div className="pl-[1.125rem] font-mono text-xs text-muted-foreground">
                  {slice.value.toLocaleString()} {t("fichiers")}
                  {slice.members && (
                    <span>
                      {" "}
                      ({slice.members.map((m) => `${codecName(m.codec)} ${m.value.toLocaleString()}`).join(" · ")})
                    </span>
                  )}
                </div>
              </li>
            ))}
          </ul>
        </div>
      )}
    </ChartCard>
  );
}
