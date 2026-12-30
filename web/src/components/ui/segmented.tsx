import { useT } from "@/lib/i18n";
import { cn } from "@/lib/utils";

/** Choix exclusif compact (période, médias, issue). */
export function Segmented<T>({
  options,
  value,
  onChange,
  label,
}: {
  options: { value: T; label: string }[];
  value: T;
  onChange: (v: T) => void;
  label: string;
}) {
  const t = useT();
  return (
    <div className="inline-flex min-h-8 flex-wrap items-center rounded-md bg-muted p-0.5" role="group" aria-label={label}>
      {options.map((p) => (
        <button
          key={p.label}
          aria-pressed={value === p.value}
          onClick={() => onChange(p.value)}
          className={cn(
            "rounded px-2.5 py-1 text-xs font-medium text-muted-foreground transition-colors",
            value === p.value && "bg-background text-foreground shadow-sm",
          )}
        >
          {t(p.label)}
        </button>
      ))}
    </div>
  );
}
