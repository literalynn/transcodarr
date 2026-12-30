import { useState, type ReactNode } from "react";
import { errorDetail } from "@/api/client";
import { Button, type ButtonProps } from "@/components/ui/button";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { useT } from "@/lib/i18n";

interface ConfirmProps {
  title: string;
  /** Ce qui va se passer, en clair */
  body: ReactNode;
  confirmLabel: string;
  confirmVariant?: ButtonProps["variant"];
  onConfirm: () => Promise<unknown>;
}

/** Demande de confirmation : reste ouverte avec l'erreur du serveur si l'action échoue. */
export function ConfirmDialog({
  open,
  onClose,
  title,
  body,
  confirmLabel,
  confirmVariant = "destructive",
  onConfirm,
}: ConfirmProps & { open: boolean; onClose: () => void }) {
  const t = useT();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const close = () => {
    setError(null);
    onClose();
  };
  const confirm = async () => {
    setPending(true);
    setError(null);
    try {
      await onConfirm();
      close();
    } catch (err) {
      setError(errorDetail(err) ?? t("Action impossible : le serveur n'a pas répondu."));
    } finally {
      setPending(false);
    }
  };
  return (
    <Dialog open={open} onOpenChange={(next) => !next && close()}>
      <DialogContent>
        <DialogTitle className="pr-6">{title}</DialogTitle>
        <div className="space-y-2 text-sm">{body}</div>
        {error && (
          <p role="alert" className="mt-3 text-sm text-destructive">
            {error}
          </p>
        )}
        <div className="mt-4 flex flex-wrap justify-end gap-2">
          <Button variant="secondary" onClick={close}>
            {t("Retour")}
          </Button>
          <Button variant={confirmVariant} disabled={pending} onClick={() => void confirm()}>
            {confirmLabel}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

export function ConfirmButton({
  title,
  body,
  confirmLabel,
  confirmVariant,
  onConfirm,
  ...button
}: ConfirmProps & Omit<ButtonProps, "title" | "onClick">) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button {...button} onClick={() => setOpen(true)} />
      <ConfirmDialog
        open={open}
        onClose={() => setOpen(false)}
        title={title}
        body={body}
        confirmLabel={confirmLabel}
        confirmVariant={confirmVariant}
        onConfirm={onConfirm}
      />
    </>
  );
}
