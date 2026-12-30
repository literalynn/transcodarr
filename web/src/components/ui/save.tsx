import { Check } from "lucide-react";
import { useCallback, useEffect, useRef, useState, type FocusEvent, type InputHTMLAttributes } from "react";
import { errorDetail } from "@/api/client";
import { Input } from "@/components/ui/input";
import { useT } from "@/lib/i18n";
import { cn } from "@/lib/utils";

type SaveState = { saved: true } | { error: string } | null;

/** Suivi d'un enregistrement : « Enregistré » quelques secondes, ou l'erreur du serveur. */
export function useSave() {
  const t = useT();
  const [state, setState] = useState<SaveState>(null);
  const timer = useRef<number>();
  useEffect(() => () => window.clearTimeout(timer.current), []);
  const clear = useCallback(() => setState(null), []);
  const run = async (save: () => unknown) => {
    window.clearTimeout(timer.current);
    setState(null);
    try {
      const result = save();
      // Brouillon local (formulaire de création) : rien n'a été enregistré
      if (!(result instanceof Promise)) return;
      await result;
      setState({ saved: true });
      timer.current = window.setTimeout(clear, 2500);
    } catch (error) {
      setState({ error: errorDetail(error) ?? t("Enregistrement impossible : le serveur n'a pas répondu.") });
    }
  };
  return { state, run, clear };
}

export function SaveNote({ state }: { state: SaveState }) {
  const t = useT();
  return (
    <span role="status" className="text-xs">
      {state && "saved" in state && (
        <span className="inline-flex items-center gap-1 text-success">
          <Check className="h-3.5 w-3.5" /> {t("Enregistré")}
        </span>
      )}
      {state && "error" in state && <span className="text-destructive">{state.error}</span>}
    </span>
  );
}

/** Champ enregistré en le quittant (ou avec Entrée), seulement si sa valeur a changé. */
export function SavedInput({
  value,
  onSave,
  className,
  wrapperClassName,
  ...props
}: Omit<InputHTMLAttributes<HTMLInputElement>, "value" | "defaultValue" | "onChange" | "onBlur"> & {
  value: string;
  onSave: (value: string) => unknown;
  wrapperClassName?: string;
}) {
  const t = useT();
  const [draft, setDraft] = useState(value);
  const { state, run, clear } = useSave();
  useEffect(() => setDraft(value), [value]);
  const saved = state !== null && "saved" in state;
  const error = state !== null && "error" in state ? state.error : null;

  const commit = (e: FocusEvent<HTMLInputElement>) => {
    // Un nombre vidé vaudrait 0 (corbeille purgée, encodages arrêtés) et une
    // date incomplète effacerait le filtre : on reprend l'ancienne valeur
    const emptied =
      e.target.validity.badInput ||
      (draft === "" && (props.type === "number" || props.type === "time"));
    const same = draft === value || (props.type === "number" && Number(draft) === Number(value));
    if (emptied || same) {
      setDraft(value);
      clear();
      return;
    }
    void run(() => onSave(draft));
  };

  return (
    <span className={cn("block", wrapperClassName)}>
      <span className="relative block">
        <Input
          {...props}
          className={cn(saved && "border-success", error && "border-destructive", className)}
          aria-invalid={error !== null}
          value={draft}
          onChange={(e) => {
            setDraft(e.target.value);
            clear();
          }}
          onBlur={commit}
          onKeyDown={(e) => {
            if (e.key === "Enter") e.currentTarget.blur();
            if (e.key === "Escape") setDraft(value);
          }}
        />
        {saved && (
          <Check className="pointer-events-none absolute right-2 top-2 h-4 w-4 rounded-sm bg-card text-success" />
        )}
      </span>
      <span role="status" className={cn("block text-xs", error ? "mt-1 text-destructive" : "sr-only")}>
        {error ?? (saved ? t("Enregistré") : "")}
      </span>
    </span>
  );
}
