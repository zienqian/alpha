import { useState } from "react";
import { Check, ShieldAlert, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useTranslation } from "@/i18n/react";
import type { TeamApprovalRequest } from "./api";

export function ChannelApprovalCard({
  approval,
  onResolve,
}: {
  readonly approval: TeamApprovalRequest;
  readonly onResolve: (approvalId: string, decision: "approve" | "deny", note?: string) => Promise<void>;
}) {
  const { t } = useTranslation();
  const [busy, setBusy] = useState<"approve" | "deny" | null>(null);
  const [note, setNote] = useState("");

  async function decide(decision: "approve" | "deny") {
    if (busy) return;
    setBusy(decision);
    try {
      const trimmed = note.trim();
      await onResolve(approval.id, decision, trimmed || undefined);
    } finally {
      setBusy(null);
    }
  }

  return (
    <div
      role="region"
      aria-label={approval.title}
      className="rounded-2xl border border-status-warning-border bg-status-warning-bg/60 p-3.5 text-xs shadow-xs"
    >
      <div className="flex items-start gap-2.5">
        <ShieldAlert className="mt-0.5 size-4 shrink-0 text-status-warning" aria-hidden="true" />
        <div className="min-w-0 flex-1 space-y-1.5">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="font-semibold text-foreground">{approval.title}</span>
            <span className="rounded-md border border-border/70 bg-background px-1.5 py-px font-mono text-[10px] text-muted-foreground">
              {approval.employeeName} · {approval.actionKind}
            </span>
          </div>
          <p className="leading-relaxed text-foreground/85 whitespace-pre-wrap">{approval.detail}</p>
          {approval.command && (
            <pre className="overflow-x-auto rounded-lg border border-border/70 bg-background px-2.5 py-1.5 font-mono text-[11px] text-foreground">
              {approval.command}
            </pre>
          )}
          <input
            type="text"
            value={note}
            disabled={busy !== null}
            onChange={event => setNote(event.target.value)}
            placeholder={t("workspace:teamsApprovalNotePlaceholder")}
            aria-label={t("workspace:teamsApprovalNotePlaceholder")}
            className="h-7.5 w-full rounded-lg border border-border/80 bg-background px-2.5 text-[11.5px] text-foreground outline-none placeholder:text-muted-foreground/75 focus:border-input"
          />
          <div className="flex items-center gap-2 pt-0.5">
            <Button
              type="button"
              size="sm"
              disabled={busy !== null}
              onClick={() => void decide("approve")}
              className="h-7 gap-1 px-2.5 text-[11.5px]"
            >
              <Check className="size-3" aria-hidden="true" />
              <span>{t("workspace:teamsApprovalApprove")}</span>
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={busy !== null}
              onClick={() => void decide("deny")}
              className="h-7 gap-1 px-2.5 text-[11.5px]"
            >
              <X className="size-3" aria-hidden="true" />
              <span>{t("workspace:teamsApprovalDeny")}</span>
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}
