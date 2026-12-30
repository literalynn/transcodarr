import { Moon, Pause } from "lucide-react";
import { useQueueState } from "@/api/hooks";
import { formatTime } from "@/lib/format";
import { useT } from "@/lib/i18n";

/** Pourquoi aucun nouvel encodage ne démarre : pause manuelle ou heures calmes. */
export function PauseNotice() {
  const t = useT();
  const { data: queue } = useQueueState();
  if (!queue?.paused && !queue?.quiet_until) return null;
  const Icon = queue.paused ? Pause : Moon;
  return (
    <div role="status" className="flex items-start gap-2 rounded-md border border-warning/40 bg-warning/5 px-3 py-2 text-sm">
      <Icon className="mt-0.5 h-4 w-4 shrink-0 text-warning" />
      <span>
        <span className="font-medium">
          {queue.paused
            ? t("File en pause.")
            : `${t("Heures calmes : en pause jusqu'à")} ${formatTime(queue.quiet_until)}.`}
        </span>{" "}
        <span className="text-muted-foreground">
          {t("Aucun nouvel encodage ne démarre ; ceux en cours se terminent.")}
        </span>
      </span>
    </div>
  );
}
