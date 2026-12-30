/** Fichiers : tous les médias connus, leur état et les actions par fichier. */

import { Ban, Search, Undo2, Zap } from "lucide-react";
import { useEffect, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { errorDetail, type MediaFile } from "@/api/client";
import { useFileAction, useFiles, useLibraries } from "@/api/hooks";
import { JobDetailDialog } from "@/components/diagnostics/JobDetailDialog";
import { CardList, ListCard, PAGE, Pager } from "@/components/lists";
import { FILE_STATUSES, STATUS_LABELS, StatusBadge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input, Select } from "@/components/ui/input";
import { QueryBody } from "@/components/ui/query-state";
import { basename, formatBitrate, formatBytes } from "@/lib/format";
import { useT } from "@/lib/i18n";
import { useDebounced } from "@/lib/utils";

export function FilesPage() {
  const t = useT();
  const [params, setParams] = useSearchParams();
  const libraryId = params.get("library") ?? "";
  const status = params.get("status") ?? "";
  const [searchInput, setSearchInput] = useState(params.get("q") ?? "");
  const search = useDebounced(searchInput);
  const [offset, setOffset] = useState(0);
  const [detailId, setDetailId] = useState<number | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const { data: libraries } = useLibraries();
  const action = useFileAction();
  const query = useFiles({
    library_id: libraryId ? Number(libraryId) : undefined,
    status: status || undefined,
    search,
    order: "path",
    limit: PAGE,
    offset,
  });
  const items = query.data?.items ?? [];
  const libraryName = (id: number) => libraries?.find((l) => l.id === id)?.name ?? `#${id}`;

  const setParam = (key: string, value: string) =>
    setParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        if (value) next.set(key, value);
        else next.delete(key);
        return next;
      },
      { replace: true },
    );
  useEffect(() => setParam("q", search), [search]);
  useEffect(() => setOffset(0), [search, libraryId, status]);

  const run = (file: MediaFile, name: "force" | "ignore" | "reset") =>
    action.mutate(
      { id: file.id, action: name },
      {
        onSuccess: (d) => setMessage(`${basename(file.path)} : ${d.detail ?? t("fait")}`),
        onError: (error) =>
          setMessage(errorDetail(error) ?? t("Action impossible : le serveur n'a pas répondu.")),
      },
    );

  const actions = (file: MediaFile) => {
    const button = (name: "force" | "ignore" | "reset", label: string, Icon: typeof Zap) => (
      <Button
        size="icon"
        variant="ghost"
        title={label}
        aria-label={`${label} : ${basename(file.path)}`}
        disabled={action.isPending}
        onClick={() => run(file, name)}
      >
        <Icon className="h-4 w-4" />
      </Button>
    );
    if (file.status === "processing") return null;
    return (
      <span className="flex justify-end">
        {file.status !== "done" && button("force", t("Forcer le réencodage"), Zap)}
        {file.status === "ignored"
          ? button("reset", t("Ne plus ignorer (repris au prochain scan)"), Undo2)
          : button("ignore", t("Ignorer ce fichier"), Ban)}
      </span>
    );
  };
  const codec = (file: MediaFile) => file.video_codec ?? file.audio_codec ?? "—";

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-lg font-bold">{t("Fichiers")}</h1>
        <span role="status" className="break-all text-xs text-muted-foreground">
          {message}
        </span>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <div className="relative w-full sm:w-72">
          <Search className="absolute left-2 top-2 h-4 w-4 text-muted-foreground" />
          <Input
            className="pl-7"
            placeholder={t("Rechercher par chemin…")}
            aria-label={t("Rechercher par chemin…")}
            value={searchInput}
            onChange={(e) => setSearchInput(e.target.value)}
          />
        </div>
        <Select
          className="w-52"
          aria-label={t("Bibliothèque")}
          value={libraryId}
          onChange={(e) => setParam("library", e.target.value)}
        >
          <option value="">{t("Toutes les bibliothèques")}</option>
          {(libraries ?? []).map((l) => (
            <option key={l.id} value={l.id}>
              {l.name}
            </option>
          ))}
        </Select>
        <Select
          className="w-44"
          aria-label={t("État")}
          value={status}
          onChange={(e) => setParam("status", e.target.value)}
        >
          <option value="">{t("Tous les états")}</option>
          {FILE_STATUSES.map((s) => (
            <option key={s} value={s}>
              {t(STATUS_LABELS[s] ?? s)}
            </option>
          ))}
        </Select>
      </div>

      <QueryBody query={query} className="h-[62vh]">
        <CardList empty={t("Aucun fichier ne correspond à ces filtres.")}>
          {items.map((file) => (
            <ListCard
              key={file.id}
              name={basename(file.path)}
              info={`${libraryName(file.library_id)} · ${codec(file)} · ${formatBytes(file.size_bytes)}`}
              badges={<StatusBadge status={file.status} />}
              onOpen={() => setDetailId(file.id)}
              action={actions(file)}
            />
          ))}
        </CardList>
        <div className="hidden overflow-x-auto rounded-md border md:block">
          <table className="w-full min-w-[860px] text-sm">
            <thead>
              <tr className="border-b bg-card text-left text-xs uppercase tracking-wide text-muted-foreground">
                <th className="px-2 py-2">{t("Fichier")}</th>
                <th className="px-2 py-2">{t("Bibliothèque")}</th>
                <th className="px-2 py-2">{t("État")}</th>
                <th className="px-2 py-2">{t("Codec")}</th>
                <th className="px-2 py-2">{t("Résolution")}</th>
                <th className="px-2 py-2">{t("Bitrate")}</th>
                <th className="px-2 py-2">{t("Taille")}</th>
                <th className="px-2 py-2" />
              </tr>
            </thead>
            <tbody>
              {items.map((file) => (
                <tr key={file.id} className="border-b border-border/50 hover:bg-accent/40">
                  <td className="max-w-[26rem] px-2 py-1.5">
                    <button
                      className="block w-full truncate text-left font-mono text-xs hover:underline"
                      title={file.path}
                      onClick={() => setDetailId(file.id)}
                    >
                      {basename(file.path)}
                    </button>
                  </td>
                  <td className="px-2 py-1.5 text-xs">{libraryName(file.library_id)}</td>
                  <td className="px-2 py-1.5">
                    <StatusBadge status={file.status} />
                  </td>
                  <td className="px-2 py-1.5 font-mono text-xs">{codec(file)}</td>
                  <td className="px-2 py-1.5 font-mono text-xs">{file.resolution_bucket ?? "—"}</td>
                  <td className="whitespace-nowrap px-2 py-1.5 font-mono text-xs">
                    {formatBitrate(file.video_bitrate_kbps ?? file.audio_bitrate_kbps)}
                  </td>
                  <td className="whitespace-nowrap px-2 py-1.5 font-mono text-xs">
                    {formatBytes(file.size_bytes)}
                  </td>
                  <td className="px-2 py-0.5">{actions(file)}</td>
                </tr>
              ))}
              {items.length === 0 && (
                <tr>
                  <td colSpan={8} className="py-10 text-center text-sm text-muted-foreground">
                    {t("Aucun fichier ne correspond à ces filtres.")}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </QueryBody>

      <Pager total={query.data?.meta.total ?? 0} offset={offset} unit={t("fichier(s)")} onChange={setOffset} />

      <JobDetailDialog jobId={null} fileId={detailId} onClose={() => setDetailId(null)} />
    </div>
  );
}
