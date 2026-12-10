import { useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { useTranslation } from "@/i18n/react";
import { reconcileAlfiMerge, type AlfiStateView, type PersonalMergeRecoveryView } from "./api";

export function AlfiMergeRecovery({ items, onState }: {
  items: readonly PersonalMergeRecoveryView[];
  onState: (state: AlfiStateView) => void;
}) {
  const { t } = useTranslation();
  const pending = useRef(new Set<string>());
  const [busy, setBusy] = useState<ReadonlySet<string>>(new Set());
  const [feedback, setFeedback] = useState<Record<string, { error: boolean; text: string }>>({});

  async function reconcile(taskId: string) {
    if (pending.current.has(taskId)) return;
    pending.current.add(taskId);
    setBusy(new Set(pending.current));
    setFeedback(previous => ({ ...previous, [taskId]: { error: false, text: "" } }));
    try {
      const result = await reconcileAlfiMerge(taskId);
      onState(result.state);
      const text = result.outcome === "completed" ? t("workspace:alfiRecoveryCompleted")
        : result.outcome === "retry" ? t("workspace:alfiRecoveryRetry")
          : result.outcome === "unresolved" ? t("workspace:alfiRecoveryUnresolved")
            : t("workspace:alfiRecoveryUnchanged");
      setFeedback(previous => ({ ...previous, [taskId]: { error: false, text } }));
    } catch {
      setFeedback(previous => ({ ...previous, [taskId]: { error: true, text: t("workspace:alfiRecoveryFailed") } }));
    } finally {
      pending.current.delete(taskId);
      setBusy(new Set(pending.current));
    }
  }

  if (items.length === 0 && !Object.values(feedback).some(item => item.text)) return null;
  return (
    <section aria-label={t("workspace:alfiRecoveryTitle")} className="mt-4 w-full min-w-0 border-t border-border pt-4 text-sm">
      {items.length > 0 && <h2 className="font-medium">{t("workspace:alfiRecoveryTitle")}</h2>}
      {items.map(item => (
        <details key={item.taskId} className="mt-3 min-w-0">
          <summary className="cursor-pointer break-words rounded-sm py-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
            {item.title}
          </summary>
          <p className="my-2 text-muted-foreground">{t("workspace:alfiRecoveryHelp")}</p>
          <dl className="grid min-w-0 gap-x-3 gap-y-1 text-sm sm:grid-cols-[auto_minmax(0,1fr)]">
            {[
              [t("workspace:alfiRecoveryRepository"), item.repoRoot],
              [t("workspace:alfiRecoveryTarget"), item.targetRef],
              [t("workspace:alfiRecoveryBase"), item.targetHead],
              [t("workspace:alfiRecoverySource"), item.sourceHead],
              [t("workspace:alfiRecoveryWorktree"), item.worktreePath],
              [t("workspace:alfiRecoveryBranch"), item.worktreeBranch],
            ].filter(([, value]) => value).map(([label, value]) => (
              <div key={label} className="contents">
                <dt className="text-muted-foreground">{label}</dt>
                <dd className="min-w-0 break-all font-mono text-xs leading-5">{value}</dd>
              </div>
            ))}
            <dt className="text-muted-foreground">{t("workspace:alfiRecoveryPhase")}</dt>
            <dd>{item.phase === "prepared" ? t("workspace:alfiRecoveryPrepared")
              : item.phase === "merged" ? t("workspace:alfiRecoveryMerged") : t("workspace:alfiRecoveryCleaned")}</dd>
          </dl>
          {item.summary && <p className="mt-3 whitespace-pre-wrap break-words text-muted-foreground">{item.summary}</p>}
          <Button className="mt-3" variant="outline" disabled={item.busy || busy.has(item.taskId)} onClick={() => void reconcile(item.taskId)}>
            {item.busy || busy.has(item.taskId) ? t("workspace:alfiRecoveryChecking") : t("workspace:alfiRecoveryCheck")}
          </Button>
        </details>
      ))}
      {Object.entries(feedback).map(([id, item]) => item.text && (
        <p key={id} role={item.error ? "alert" : "status"} className="mt-3 break-words text-muted-foreground">{item.text}</p>
      ))}
    </section>
  );
}
