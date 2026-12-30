import { Component, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { useT } from "@/lib/i18n";

function CrashNotice() {
  const t = useT();
  return (
    <div role="alert" className="flex flex-col items-center gap-3 py-16 text-center text-sm text-muted-foreground">
      {t("Cette page n'a pas pu s'afficher. Transcodarr a peut-être été mis à jour, ou ne répond plus.")}
      <Button onClick={() => window.location.reload()}>{t("Recharger la page")}</Button>
    </div>
  );
}

/** Pages chargées à la demande : après une mise à jour, leurs anciens fichiers
 *  n'existent plus et l'écran resterait blanc. */
export class ErrorBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  render() {
    return this.state.failed ? <CrashNotice /> : this.props.children;
  }
}
