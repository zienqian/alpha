import { useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { AlertDialog, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { useTranslation } from "@/i18n/react";
import { TeamApiError } from "./api";

export function DeleteChannelDialog({ title, onDelete, onClose }: {
  title: string;
  onDelete: () => Promise<void> | void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const pending = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  async function submit() {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError(undefined);
    try {
      await onDelete();
      onClose();
    } catch (cause) {
      setError(cause instanceof TeamApiError ? cause.detail ?? cause.code : t("workspace:teamsActionNetworkError"));
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }
  return <AlertDialog open onOpenChange={open => { if (!open && !pending.current) onClose(); }}>
    <AlertDialogContent>
      <AlertDialogHeader>
        <AlertDialogTitle>{t("workspace:teamsChannelDeleteConfirm")}</AlertDialogTitle>
        <AlertDialogDescription className="break-words">{t("workspace:teamsDeleteDescription", { title })}</AlertDialogDescription>
      </AlertDialogHeader>
      {error && <div role="alert" className="space-y-1 text-xs text-destructive">
        <p>{t("workspace:teamsDeleteFailed")}</p><p className="break-all">{error}</p>
      </div>}
      <AlertDialogFooter>
        <Button variant="outline" disabled={busy} onClick={onClose}>{t("workspace:teamsChannelDeleteCancel")}</Button>
        <Button variant="destructive" disabled={busy} onClick={() => void submit()}>{busy ? t("workspace:teamsRecoveryWorking") : t("workspace:teamsChannelDeleteConfirm")}</Button>
      </AlertDialogFooter>
    </AlertDialogContent>
  </AlertDialog>;
}
