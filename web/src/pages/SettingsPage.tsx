/** GPU & Réglages (§7.6) : GPU CRUD + test, réglages globaux, export/import. */

import { Download, FlaskConical, Plus, Trash2, Upload } from "lucide-react";
import { useRef, useState, type ReactNode } from "react";
import { api, errorDetail, type ConfigExport, type Gpu } from "@/api/client";
import {
  useCapabilities,
  useGpuMutations,
  useGpus,
  useHealth,
  useInvalidate,
  usePatchSettings,
  useSettings,
} from "@/api/hooks";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { ConfirmButton } from "@/components/ui/confirm";
import { Select } from "@/components/ui/input";
import { QueryBody } from "@/components/ui/query-state";
import { SavedInput, SaveNote, useSave } from "@/components/ui/save";
import { Switch } from "@/components/ui/switch";
import { useI18n, useT, type Lang } from "@/lib/i18n";
import { cn } from "@/lib/utils";

// ---------------------------------------------------------------------------
// GPU
// ---------------------------------------------------------------------------
function GpuRow({ gpu }: { gpu: Gpu }) {
  const t = useT();
  const { patch, remove, test } = useGpuMutations();
  const { data: caps } = useCapabilities();
  const gpuCap = caps?.gpus.find((g) => g.gpu_id === gpu.id);
  const [testResult, setTestResult] = useState<Record<string, { ok: boolean; error: string | null }> | null>(null);
  const { state, run } = useSave();
  const save = (change: Parameters<typeof patch.mutateAsync>[0]["patch"]) =>
    patch.mutateAsync({ id: gpu.id, patch: change });

  return (
    <Card>
      <CardContent className="space-y-2 p-3">
      <div className="flex flex-wrap items-center gap-3">
        <SavedInput
          wrapperClassName="w-full sm:w-44"
          aria-label={t("Nom du GPU")}
          value={gpu.name}
          onSave={(name) => save({ name })}
        />
        <SavedInput
          wrapperClassName="w-full sm:w-48"
          className="font-mono"
          aria-label={t("Périphérique (node DRM)")}
          value={gpu.drm_node}
          onSave={(drm_node) => save({ drm_node })}
        />
        <Select
          className="w-24"
          aria-label={t("API GPU")}
          value={gpu.api}
          onChange={(e) => void run(() => save({ api: e.target.value as Gpu["api"] }))}
        >
          <option value="qsv">QSV</option>
          <option value="vaapi">VAAPI</option>
        </Select>
        <label className="flex items-center gap-1">
          <span className="text-xs font-medium text-muted-foreground">{t("Workers")}</span>
          <SavedInput
            type="number"
            min={1}
            max={8}
            wrapperClassName="w-16"
            value={String(gpu.worker_count)}
            onSave={(v) => save({ worker_count: Number(v) })}
          />
        </label>
        <label className="flex items-center gap-1.5">
          <Switch checked={gpu.enabled} onCheckedChange={(enabled) => void run(() => save({ enabled }))} />
          <span className="text-xs font-medium text-muted-foreground">{t("Activé")}</span>
        </label>
        <SaveNote state={state} />
        <div className="ml-auto flex gap-2">
          <Button
            size="sm"
            variant="secondary"
            disabled={test.isPending}
            onClick={() =>
              test.mutate(gpu.id, {
                onSuccess: (data) =>
                  setTestResult(
                    data.results as Record<string, { ok: boolean; error: string | null }>,
                  ),
              })
            }
          >
            <FlaskConical className="h-3.5 w-3.5" />
            {test.isPending ? t("Test en cours…") : t("Tester le GPU")}
          </Button>
          <ConfirmButton
            size="sm"
            variant="destructive"
            aria-label={t("Supprimer ce GPU")}
            title={t("Supprimer ce GPU ?")}
            body={
              <>
                <p>
                  <b>{gpu.name}</b> <span className="font-mono text-xs">({gpu.drm_node})</span>
                </p>
                <p>{t("Il n'encodera plus rien. Pour seulement le mettre au repos, désactive-le.")}</p>
              </>
            }
            confirmLabel={t("Supprimer")}
            onConfirm={() => remove.mutateAsync(gpu.id)}
          >
            <Trash2 className="h-3.5 w-3.5" />
          </ConfirmButton>
        </div>
      </div>
      {test.isError && (
        <p role="alert" className="text-xs text-destructive">
          {errorDetail(test.error) ?? t("Action impossible : le serveur n'a pas répondu.")}
        </p>
      )}
      <div className="flex flex-wrap gap-1.5">
        {gpuCap?.fell_back_to_vaapi && <Badge variant="warning">{t("fallback VAAPI actif")}</Badge>}
        {gpuCap?.p5_zero_copy && <Badge variant="info">{t("DV P5 zéro-copie OK")}</Badge>}
        {Object.entries(testResult ?? gpuCap?.encoders ?? {}).map(([name, r]) => (
          <Badge key={name} variant={r.ok ? "success" : "destructive"} title={r.error ?? ""}>
            {name} {r.ok ? "✓" : "✗"}
          </Badge>
        ))}
      </div>
      </CardContent>
    </Card>
  );
}

function GpuSection() {
  const t = useT();
  const gpus = useGpus();
  const { create } = useGpuMutations();
  const [detected, setDetected] = useState<string[]>([]);
  const [message, setMessage] = useState<string | null>(null);

  const detect = async () => {
    const { data } = await api.GET("/api/v1/gpus/detect").catch(() => ({ data: undefined }));
    setDetected(data?.nodes ?? []);
    setMessage(
      !data
        ? t("Action impossible : le serveur n'a pas répondu.")
        : data.nodes.length === 0
          ? t("Aucun GPU détecté.")
          : null,
    );
  };

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-sm font-semibold uppercase tracking-wide text-muted-foreground">
          {t("GPU")}
        </h2>
        <div className="flex gap-2">
          <Button size="sm" variant="secondary" onClick={() => void detect()}>
            {t("Détecter les nodes")}
          </Button>
          <Button
            size="sm"
            disabled={create.isPending}
            onClick={() =>
              create.mutate(
                {
                  name: t("Nouveau GPU"),
                  drm_node: detected[0] ?? "/dev/dri/renderD128",
                  api: "qsv",
                  worker_count: 1,
                  enabled: true,
                },
                {
                  onSuccess: () => setMessage(null),
                  onError: (error) =>
                    setMessage(errorDetail(error) ?? t("Action impossible : le serveur n'a pas répondu.")),
                },
              )
            }
          >
            <Plus className="h-3.5 w-3.5" /> {t("Ajouter")}
          </Button>
        </div>
      </div>
      {detected.length > 0 && (
        <div className="text-xs text-muted-foreground">
          {t("Nodes détectés :")} <span className="font-mono">{detected.join(", ")}</span>
        </div>
      )}
      {message && (
        <p role="status" className="text-xs text-muted-foreground">
          {message}
        </p>
      )}
      <QueryBody query={gpus} className="h-24">
        <div className="space-y-3">
          {gpus.data?.length === 0 && (
            <p className="rounded-md border py-6 text-center text-sm text-muted-foreground">
              {t("Aucun GPU configuré : les vidéos ne sont pas réencodées.")}
            </p>
          )}
          {(gpus.data ?? []).map((gpu) => (
            <GpuRow key={gpu.id} gpu={gpu} />
          ))}
        </div>
      </QueryBody>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Réglages globaux
// ---------------------------------------------------------------------------
interface SettingFieldDef {
  key: string;
  label: string;
  type: "text" | "number" | "bool" | "select";
  options?: string[];
  mono?: boolean;
}

const SETTING_FIELDS: SettingFieldDef[] = [
  { key: "dry_run_global", label: "Dry-run global (aucun remplacement)", type: "bool" },
  { key: "max_concurrent_jobs", label: "Concurrence max", type: "number" },
  { key: "audio_workers", label: "Encodages musique simultanés (CPU, 0 à 4)", type: "number" },
  { key: "min_free_disk_gb", label: "Espace disque minimal (Go)", type: "number" },
  { key: "tmp_strategy", label: "Stratégie tmp", type: "select", options: ["sibling", "data_tmp"] },
  { key: "tmp_dir", label: "Dossier temporaire", type: "text", mono: true },
  { key: "trash_dir", label: "Corbeille", type: "text", mono: true },
  { key: "trash_retention_days", label: "Rétention corbeille (jours)", type: "number" },
  { key: "immediate_delete", label: "Suppression immédiate (sans corbeille) ⚠", type: "bool" },
  { key: "dry_run_out_dir", label: "Sortie dry-run", type: "text", mono: true },
  { key: "log_dir", label: "Dossier des logs", type: "text", mono: true },
  { key: "log_retention_days", label: "Rétention logs (jours)", type: "number" },
  { key: "validation_decode", label: "Décodage de validation", type: "select", options: ["full", "sample"] },
  { key: "dv_ssim_threshold", label: "Seuil SSIM DV (contrôle 9)", type: "number" },
  { key: "dv_chroma_delta_max", label: "Écart chroma max DV", type: "number" },
  { key: "max_retries", label: "Nouveaux essais max (échecs transitoires)", type: "number" },
  { key: "early_abort_no_gain", label: "Abandon anticipé si gain projeté insuffisant", type: "bool" },
  { key: "preflight_gain_check", label: "Pré-vol : écarter les fichiers sans gain prévisible", type: "bool" },
  { key: "preflight_decode_check", label: "Pré-vol : tester le décodage de la source", type: "bool" },
  { key: "auto_fallback", label: "Replis automatiques après un échec (autres méthodes)", type: "bool" },
  { key: "ffmpeg_path", label: "Chemin ffmpeg", type: "text", mono: true },
  { key: "ffprobe_path", label: "Chemin ffprobe", type: "text", mono: true },
  { key: "mkvpropedit_path", label: "Chemin mkvpropedit", type: "text", mono: true },
  { key: "jellyfin_url", label: "URL Jellyfin (optionnel)", type: "text", mono: true },
  { key: "jellyfin_api_key", label: "API key Jellyfin (optionnel)", type: "text", mono: true },
];

function SettingRow({
  label,
  inline = false,
  children,
}: {
  label: string;
  /** Contrôle court : reste à côté du libellé sur mobile */
  inline?: boolean;
  children: ReactNode;
}) {
  return (
    <label
      className={cn(
        "flex justify-between gap-x-3 gap-y-1",
        inline ? "items-center" : "flex-col sm:flex-row sm:items-center",
      )}
    >
      <span className="text-xs font-medium text-muted-foreground sm:flex-1">{label}</span>
      {children}
    </label>
  );
}

function SettingField({ field, value }: { field: SettingFieldDef; value: unknown }) {
  const t = useT();
  const patchSettings = usePatchSettings();
  const { state, run } = useSave();
  const save = (next: unknown) => patchSettings.mutateAsync({ [field.key]: next });

  if (field.type === "bool") {
    return (
      <SettingRow label={t(field.label)} inline>
        <SaveNote state={state} />
        <Switch checked={Boolean(value)} onCheckedChange={(v) => void run(() => save(v))} />
      </SettingRow>
    );
  }
  if (field.type === "select") {
    return (
      <SettingRow label={t(field.label)}>
        <SaveNote state={state} />
        <Select
          className="w-full sm:w-40"
          value={String(value ?? "")}
          onChange={(e) => void run(() => save(e.target.value))}
        >
          {(field.options ?? []).map((o) => (
            <option key={o} value={o}>
              {o}
            </option>
          ))}
        </Select>
      </SettingRow>
    );
  }
  return (
    <SettingRow label={t(field.label)}>
      <SavedInput
        wrapperClassName="w-full sm:w-64"
        className={field.mono ? "font-mono text-xs" : undefined}
        type={field.type}
        step={field.type === "number" ? "any" : undefined}
        value={value === null || value === undefined ? "" : String(value)}
        onSave={(v) => save(field.type === "number" ? Number(v) : v === "" ? null : v)}
      />
    </SettingRow>
  );
}

/** Plage horaire sans nouvel encodage : les deux heures sont toujours enregistrées ensemble. */
function QuietHours({ values }: { values: Record<string, unknown> }) {
  const t = useT();
  const { data: health } = useHealth();
  const patchSettings = usePatchSettings();
  const { state, run } = useSave();
  const start = (values.quiet_start as string | null | undefined) ?? null;
  const end = (values.quiet_end as string | null | undefined) ?? null;
  const enabled = start !== null && end !== null;
  const save = (quiet_start: string | null, quiet_end: string | null) =>
    patchSettings.mutateAsync({ quiet_start, quiet_end });

  return (
    <div className="space-y-2 border-b pb-3 md:col-span-2">
      <SettingRow label={t("Heures calmes : aucun nouvel encodage ne démarre")} inline>
        <SaveNote state={state} />
        <Switch
          checked={enabled}
          onCheckedChange={(on) => void run(() => (on ? save("18:00", "23:00") : save(null, null)))}
        />
      </SettingRow>
      {enabled && (
        <div className="flex flex-wrap items-center gap-2 text-sm">
          {t("de")}
          <SavedInput
            type="time"
            wrapperClassName="w-32"
            aria-label={t("Début des heures calmes")}
            value={start}
            onSave={(v) => save(v, end)}
          />
          {t("à")}
          <SavedInput
            type="time"
            wrapperClassName="w-32"
            aria-label={t("Fin des heures calmes")}
            value={end}
            onSave={(v) => save(start, v)}
          />
        </div>
      )}
      <p className="text-xs text-muted-foreground">
        {t("Les encodages en cours se terminent. La plage peut passer minuit.")}
        {health && ` ${t("Fuseau horaire :")} ${health.timezone}.`}
      </p>
    </div>
  );
}

function SettingsSection() {
  const t = useT();
  const { lang, setLang } = useI18n();
  const query = useSettings();
  const values = query.data?.values ?? {};

  return (
    <div className="space-y-3">
      <h2 className="text-sm font-semibold uppercase tracking-wide text-muted-foreground">
        {t("Réglages globaux (appliqués à chaud, sans redémarrage)")}
      </h2>
      <Card>
        <CardContent className="p-4">
          <QueryBody query={query} className="h-96">
            <div className="grid grid-cols-1 gap-x-6 gap-y-3 md:grid-cols-2">
              <QuietHours values={values} />
              <SettingRow label={t("Langue de l'interface")}>
                <Select
                  className="w-full sm:w-40"
                  value={lang}
                  onChange={(e) => setLang(e.target.value as Lang)}
                >
                  <option value="en">English</option>
                  <option value="fr">Français</option>
                </Select>
              </SettingRow>
              {SETTING_FIELDS.map((field) => (
                <SettingField key={field.key} field={field} value={values[field.key]} />
              ))}
            </div>
          </QueryBody>
        </CardContent>
      </Card>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Export / import de configuration (§9.5.10)
// ---------------------------------------------------------------------------
function ConfigSection() {
  const t = useT();
  const invalidate = useInvalidate();
  const fileRef = useRef<HTMLInputElement>(null);
  const [importStatus, setImportStatus] = useState<string | null>(null);

  const doExport = async () => {
    const { data } = await api.GET("/api/v1/config/export");
    if (!data) return;
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `transcoder-config-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const doImport = async (file: File) => {
    try {
      const parsed = JSON.parse(await file.text()) as ConfigExport;
      const { data, error } = await api.POST("/api/v1/config/import", { body: parsed });
      if (error) throw error;
      setImportStatus(
        `Import OK : ${data.libraries} bibliothèque(s), ${data.gpus} GPU, ${data.settings} réglage(s)`,
      );
      invalidate("libraries", "gpus", "settings", "bitrate-rules");
    } catch (err) {
      setImportStatus(`Échec de l'import : ${errorDetail(err) ?? String(err)}`);
    }
  };

  return (
    <div className="space-y-3">
      <h2 className="text-sm font-semibold uppercase tracking-wide text-muted-foreground">
        {t("Sauvegarde de la configuration")}
      </h2>
      <Card>
        <CardHeader>
          <CardTitle>{t("Export / import de la configuration (JSON)")}</CardTitle>
        </CardHeader>
        <CardContent className="flex flex-wrap items-center gap-3">
          <Button variant="secondary" onClick={() => void doExport()}>
            <Download className="h-4 w-4" /> {t("Exporter (JSON)")}
          </Button>
          <Button variant="secondary" onClick={() => fileRef.current?.click()}>
            <Upload className="h-4 w-4" /> {t("Importer")}
          </Button>
          <input
            ref={fileRef}
            type="file"
            accept="application/json"
            className="hidden"
            onChange={(e) => {
              const file = e.target.files?.[0];
              if (file) void doImport(file);
              e.target.value = "";
            }}
          />
          {importStatus && <span role="status" className="text-xs text-muted-foreground">{importStatus}</span>}
        </CardContent>
      </Card>
    </div>
  );
}

export function SettingsPage() {
  const t = useT();
  return (
    <div className="space-y-6">
      <h1 className="text-lg font-bold">{t("GPU & Réglages")}</h1>
      <GpuSection />
      <SettingsSection />
      <ConfigSection />
    </div>
  );
}
