import type { UseQueryResult } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { useT } from "@/lib/i18n";
import { cn } from "@/lib/utils";

export function Skeleton({ className }: { className?: string }) {
  return <div aria-hidden className={cn("rounded-md bg-muted motion-safe:animate-pulse", className)} />;
}

/** Contenu selon l'état de sa requête : chargement, erreur, ou données
 *  (atténuées tant qu'elles sont celles du filtre précédent). Sans lui, une
 *  erreur ou un chargement s'affiche comme un vrai zéro. */
export function QueryBody({
  query,
  className,
  children,
}: {
  query: Pick<UseQueryResult, "data" | "isError" | "isPlaceholderData" | "isFetching" | "refetch">;
  /** Hauteur réservée pendant le chargement */
  className?: string;
  children: ReactNode;
}) {
  const t = useT();
  if (query.data === undefined) {
    return query.isError ? (
      <div
        role="alert"
        className={cn("flex h-full flex-col items-center justify-center gap-2 text-sm text-muted-foreground", className)}
      >
        {t("Données indisponibles : le serveur n'a pas répondu.")}
        <Button size="sm" variant="outline" disabled={query.isFetching} onClick={() => void query.refetch()}>
          {t("Réessayer")}
        </Button>
      </div>
    ) : (
      <>
        <span className="sr-only">{t("Chargement…")}</span>
        <Skeleton className={cn("h-full", className)} />
      </>
    );
  }
  return (
    <div
      aria-busy={query.isPlaceholderData}
      className={cn("flex h-full flex-col transition-opacity", query.isPlaceholderData && "opacity-50")}
    >
      {query.isError && (
        <p className="mb-1 text-xs text-warning">{t("Actualisation impossible : dernières données connues.")}</p>
      )}
      <div className="min-h-0 flex-1">{children}</div>
    </div>
  );
}
