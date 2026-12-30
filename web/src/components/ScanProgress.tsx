import type { LibraryScan, RunningScan } from "@/api/client";
import { InlineBar } from "@/components/charts";
import { formatDate, formatDuration, formatPercent } from "@/lib/format";
import { useT } from "@/lib/i18n";

/** Avancement d'un scan en cours. */
export function ScanProgress({ scan }: { scan: RunningScan }) {
  const t = useT();
  const { done, total } = scan;
  // Parcours des dossiers : `total` n'est que le nombre de fichiers du scan
  // précédent, un pourcentage serait faux
  const listing = scan.phase === "listing";
  return (
    <div className="space-y-1" role="status">
      <div className="flex flex-wrap justify-between gap-x-3 text-xs">
        <span>
          {listing ? t("Scan : parcours des dossiers") : t("Scan : vérification des fichiers")}
        </span>
        <span className="font-mono text-muted-foreground">
          {done.toLocaleString()}
          {listing
            ? ` ${t("fichiers trouvés")}${total > 0 ? ` (${total.toLocaleString()} ${t("au scan précédent")})` : ""}`
            : ` / ${total.toLocaleString()} · ${formatPercent(total > 0 ? (done / total) * 100 : 0)}`}
        </span>
      </div>
      <InlineBar value={Math.min(done, total)} max={total} />
    </div>
  );
}

/** Dernier scan et prochain passage d'une bibliothèque. */
export function ScanSummary({ scan }: { scan: LibraryScan }) {
  const t = useT();
  const { last } = scan;
  return (
    <p className="text-xs text-muted-foreground">
      {scan.next_run_at
        ? `${t("Prochain scan :")} ${formatDate(scan.next_run_at)}`
        : t("Aucun scan planifié")}
      {last && (
        <>
          {" · "}
          {t("Dernier :")} {formatDate(last.finished_at)}, {last.scanned.toLocaleString()} {t("fichiers")}{" "}
          {t("en")} {formatDuration(last.duration_s)} ({last.new.toLocaleString()} {t("nouveaux")},{" "}
          {last.queued.toLocaleString()} {t("mis en file")}, {last.removed.toLocaleString()} {t("retirés")}
          {last.errors > 0 && (
            <span className="text-warning">
              , {last.errors.toLocaleString()} {t("erreurs")}
            </span>
          )}
          )
        </>
      )}
    </p>
  );
}
