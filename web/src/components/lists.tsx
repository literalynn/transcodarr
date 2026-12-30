/** Briques communes des listes paginées (file, historique, échecs, fichiers). */

import type { ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { useT } from "@/lib/i18n";

export const PAGE = 50;

export function Pager({
  total,
  offset,
  unit,
  onChange,
}: {
  total: number;
  offset: number;
  unit: string;
  onChange: (offset: number) => void;
}) {
  const t = useT();
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 text-sm text-muted-foreground">
      <span>
        {total.toLocaleString()} {unit} — {t("page")} {(Math.floor(offset / PAGE) + 1).toLocaleString()}
        {" / "}
        {Math.max(1, Math.ceil(total / PAGE)).toLocaleString()}
      </span>
      <div className="flex gap-2">
        <Button variant="outline" size="sm" disabled={offset === 0} onClick={() => onChange(Math.max(0, offset - PAGE))}>
          {t("Précédent")}
        </Button>
        <Button variant="outline" size="sm" disabled={offset + PAGE >= total} onClick={() => onChange(offset + PAGE)}>
          {t("Suivant")}
        </Button>
      </div>
    </div>
  );
}

/** Liste sur mobile (cartes), à la place du tableau. */
export function CardList({ children, empty }: { children: ReactNode[]; empty: string }) {
  return (
    <ul className="space-y-2 md:hidden">
      {children}
      {children.length === 0 && (
        <li className="rounded-md border py-10 text-center text-sm text-muted-foreground">{empty}</li>
      )}
    </ul>
  );
}

export function ListCard({
  name,
  info,
  badges,
  lead,
  action,
  onOpen,
}: {
  name: string;
  info: ReactNode;
  badges?: ReactNode;
  lead?: ReactNode;
  action?: ReactNode;
  onOpen?: () => void;
}) {
  const content = (
    <>
      <span className="block break-all font-mono text-xs">{name}</span>
      <span className="mt-0.5 block text-[11px] text-muted-foreground">{info}</span>
      {badges && <span className="mt-1.5 flex flex-wrap items-center gap-1">{badges}</span>}
    </>
  );
  return (
    <li className="flex items-start gap-2 rounded-md border bg-card p-3">
      {lead}
      {onOpen ? (
        <button className="min-w-0 flex-1 text-left" onClick={onOpen}>
          {content}
        </button>
      ) : (
        <div className="min-w-0 flex-1">{content}</div>
      )}
      {action}
    </li>
  );
}
