import { Button } from "@/components/ui/button";
import { useTranslation } from "@/i18n/react";
import type { TeamChannelRecovery } from "./api";

export function ChannelRecovery({ recovery, busy, onRecover, onClose, onDelete }: {
  recovery: TeamChannelRecovery;
  busy: boolean;
  onRecover: () => void;
  onClose: () => void;
  onDelete: () => void;
}) {
  const { t } = useTranslation();
  const merge = recovery.action === "merge";
  const fields = [
    [t("workspace:teamsRecoveryRepository"), recovery.workspaceRoot],
    [t("workspace:teamsRecoveryWorktree"), recovery.worktreePath],
    [t("workspace:teamsRecoveryBranch"), recovery.worktreeBranch],
    [t("workspace:teamsRecoveryTarget"), recovery.targetRef],
    [t("workspace:teamsRecoveryTargetHead"), recovery.targetHead],
    [t("workspace:teamsRecoverySourceHead"), recovery.sourceHead],
  ];
  return <section aria-label={t("workspace:teamsRecoveryTitle")} className="space-y-2 border-b border-border bg-muted/40 px-4 py-3 text-xs">
    <h2 className="font-semibold text-foreground">{t("workspace:teamsRecoveryTitle")}</h2>
    <p className="max-w-prose leading-relaxed text-muted-foreground">{merge ? t("workspace:teamsRecoveryMergeHint")
      : recovery.action === "closed" ? t("workspace:teamsRecoveryCloseHint") : t("workspace:teamsRecoveryDeleteHint")}</p>
    <details>
      <summary className="w-fit cursor-pointer rounded-sm py-1 font-medium focus-visible:outline-2 focus-visible:outline-ring">{t("workspace:teamsRecoveryEvidence")}</summary>
      <dl className="mt-2 max-h-44 space-y-2 overflow-y-auto">
        <div><dt className="text-muted-foreground">{t("workspace:teamsRecoveryPhase")}</dt><dd>{recovery.phase === "prepared"
          ? t("workspace:teamsRecoveryPrepared") : recovery.phase === "merged" ? t("workspace:teamsRecoveryMerged") : t("workspace:teamsRecoveryCleaned")}</dd></div>
        {fields.filter(([, value]) => value).map(([label, value]) => <div key={label}>
          <dt className="text-muted-foreground">{label}</dt><dd className="break-all font-mono">{value}</dd>
        </div>)}
      </dl>
    </details>
    <Button variant="outline" size="sm" disabled={busy} onClick={merge ? onRecover : recovery.action === "closed" ? onClose : onDelete}>
      {busy ? t("workspace:teamsRecoveryWorking") : merge ? t("workspace:teamsRecoveryRecheck")
        : recovery.action === "closed" ? t("workspace:teamsRecoveryRetryClose") : t("workspace:teamsRecoveryRetryDelete")}
    </Button>
  </section>;
}
