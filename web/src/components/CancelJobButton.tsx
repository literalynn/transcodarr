import { XCircle } from "lucide-react";
import { useJobAction } from "@/api/hooks";
import type { ButtonProps } from "@/components/ui/button";
import { ConfirmButton } from "@/components/ui/confirm";
import { basename } from "@/lib/format";
import { useT } from "@/lib/i18n";

/** Arrêt d'un encodage : un clic par erreur perdrait des heures de calcul. */
export function CancelJobButton({
  jobId,
  path,
  ...button
}: { jobId: number; path: string } & Pick<ButtonProps, "variant" | "className">) {
  const t = useT();
  const jobAction = useJobAction();
  return (
    <ConfirmButton
      size="sm"
      {...button}
      title={t("Arrêter cet encodage ?")}
      body={
        <>
          {path && <p className="break-all font-mono text-xs">{basename(path)}</p>}
          <p>{t("Le travail déjà fait est perdu. L'original reste intact et pourra repartir en file au prochain scan.")}</p>
        </>
      }
      confirmLabel={t("Arrêter l'encodage")}
      onConfirm={() => jobAction.mutateAsync({ id: jobId, action: "cancel" })}
    >
      <XCircle className="h-3.5 w-3.5" /> {t("Annuler")}
    </ConfirmButton>
  );
}
