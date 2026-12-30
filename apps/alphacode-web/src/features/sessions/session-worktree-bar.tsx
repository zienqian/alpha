import { useCallback, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Check,
  Copy,
  FileDiff,
  GitBranch,
  GitMerge,
  LoaderCircle,
  RefreshCw,
  Trash2,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { useTranslation } from "@/i18n/react";
import { cn } from "@/lib/utils";
import {
  cleanupSessionWorktree,
  getSessionWorktree,
  mergeSessionWorktree,
  worktreeErrorMessage,
  type SessionInfo,
  type SessionWorktree,
} from "./api";
import { sessionKeys } from "./application/session-cache";

type ConfirmAction = "merge" | "cleanup" | null;

export function SessionWorktreeBar({
  sessionId,
  worktree,
  busy,
  onOpenDiff,
}: {
  sessionId: string;
  worktree: SessionWorktree;
  busy: boolean;
  onOpenDiff: () => void;
}) {
  const { t } = useTranslation();
  const client = useQueryClient();
  const [open, setOpen] = useState(false);
  const [confirmState, setConfirmState] = useState<{ sessionId: string; action: ConfirmAction }>({
    sessionId,
    action: null,
  });
  const confirmAction = confirmState.sessionId === sessionId ? confirmState.action : null;
  const setConfirmAction = (action: ConfirmAction) => setConfirmState({ sessionId, action });
  const [cleanupAfterMerge, setCleanupAfterMerge] = useState(true);
  const [working, setWorking] = useState<"merge" | "cleanup" | null>(null);
  const [errorState, setErrorState] = useState<{ sessionId: string; message?: string }>({ sessionId });
  const error = errorState.sessionId === sessionId ? errorState.message : undefined;
  const setError = (message: string | undefined) => setErrorState({ sessionId, message });
  const [announcement, setAnnouncement] = useState("");
  const [copied, setCopied] = useState(false);

  const statusQuery = useQuery({
    queryKey: ["session-worktree", sessionId],
    queryFn: ({ signal }) => getSessionWorktree(sessionId, signal),
    staleTime: 10_000,
    retry: false,
  });

  function handleOpenChange(nextOpen: boolean) {
    setOpen(nextOpen);
    if (nextOpen) {
      void statusQuery.refetch();
    } else {
      setConfirmAction(null);
      setError(undefined);
    }
  }

  const activeWorktree = statusQuery.data?.worktree ?? worktree;
  const status = statusQuery.data?.status;
  const isCleaned = Boolean(activeWorktree.cleanedUpAt || status?.cleanedUp || (status && !status.exists));
  const isMerged = Boolean(activeWorktree.mergedAt || status?.merged);
  const targetBranch = status?.repoBranch ?? activeWorktree.baseBranch;
  const dirtyFiles = status?.dirtyFiles ?? 0;
  const aheadCount = status?.aheadCount ?? 0;

  const copyBranch = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(activeWorktree.branch);
      setCopied(true);
      setAnnouncement(t("sessions:worktree.copiedBranch", { branch: activeWorktree.branch }));
      setTimeout(() => setCopied(false), 1800);
    } catch {
      /* Clipboard write can be blocked in headless environments. */
    }
  }, [activeWorktree.branch, t]);

  async function handleMerge() {
    if (working || busy || isCleaned) return;
    setWorking("merge");
    setError(undefined);
    try {
      const response = await mergeSessionWorktree(sessionId, { cleanup: cleanupAfterMerge });
      client.setQueryData(sessionKeys.detail(sessionId), response.view);
      client.setQueryData(["session-worktree", sessionId], {
        worktree: response.worktree,
        status: response.status,
      });
      client.setQueryData<SessionInfo[]>(sessionKeys.list, previous =>
        previous?.map(item => (item.id === sessionId ? response.view.session : item)),
      );
      void client.invalidateQueries({ queryKey: ["workspace-git"] });
      setConfirmAction(null);
      setAnnouncement(
        response.result.alreadyUpToDate
          ? t("sessions:worktree.mergedUpToDate", { branch: response.result.targetBranch ?? targetBranch ?? "HEAD" })
          : t("sessions:worktree.mergedSuccess", {
            branch: response.worktree.branch,
            target: response.result.targetBranch ?? targetBranch ?? "HEAD",
          }),
      );
    } catch (cause) {
      setError(worktreeErrorMessage(t, cause));
    } finally {
      setWorking(null);
    }
  }

  async function handleCleanup() {
    if (working || busy || isCleaned) return;
    setWorking("cleanup");
    setError(undefined);
    try {
      const response = await cleanupSessionWorktree(sessionId, { deleteBranch: true });
      client.setQueryData(sessionKeys.detail(sessionId), response.view);
      client.setQueryData(["session-worktree", sessionId], {
        worktree: response.worktree,
        status: response.status,
      });
      client.setQueryData<SessionInfo[]>(sessionKeys.list, previous =>
        previous?.map(item => (item.id === sessionId ? response.view.session : item)),
      );
      void client.invalidateQueries({ queryKey: ["workspace-git"] });
      setConfirmAction(null);
      setAnnouncement(t("sessions:worktree.cleanedSuccess", { branch: response.worktree.branch }));
    } catch (cause) {
      setError(worktreeErrorMessage(t, cause));
    } finally {
      setWorking(null);
    }
  }

  const badgeTone = isCleaned
    ? "border-border bg-muted/60 text-muted-foreground"
    : isMerged
      ? "border-status-success-border bg-status-success-bg text-status-success"
      : "border-border bg-background/80 text-foreground dark:bg-card";

  return (
    <div className="flex min-w-0 items-center">
      <p role="status" aria-live="polite" className="sr-only">
        {announcement}
      </p>
      <Popover open={open} onOpenChange={handleOpenChange}>
        <PopoverTrigger asChild>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className={cn(
              "h-7 max-w-[260px] gap-1.5 rounded-full px-2.5 text-xs font-normal shadow-none",
              badgeTone,
            )}
            aria-label={t("sessions:worktree.triggerLabel", { branch: activeWorktree.branch })}
            title={`${activeWorktree.branch} — ${activeWorktree.path}`}
          >
            <GitBranch className="size-3.5 shrink-0" aria-hidden="true" />
            <span className="truncate font-mono text-[11px]">{activeWorktree.branch}</span>
            {isCleaned ? (
              <span className="shrink-0 rounded-full bg-muted px-1.5 py-0.2 text-[10px] font-medium text-muted-foreground">
                {t("sessions:worktree.badgeCleaned")}
              </span>
            ) : isMerged ? (
              <span className="inline-flex shrink-0 items-center gap-0.5 rounded-full bg-status-success-bg px-1.5 py-0.2 text-[10px] font-medium text-status-success">
                <Check className="size-2.5" aria-hidden="true" />
                {t("sessions:worktree.badgeMerged")}
              </span>
            ) : dirtyFiles > 0 ? (
              <span className="shrink-0 rounded-full bg-status-warning-bg px-1.5 py-0.2 text-[10px] font-medium tabular-nums text-status-warning">
                {t("sessions:worktree.badgeDirty", { count: dirtyFiles })}
              </span>
            ) : aheadCount > 0 ? (
              <span className="shrink-0 rounded-full bg-primary/10 px-1.5 py-0.2 text-[10px] font-medium tabular-nums text-primary">
                {t("sessions:worktree.badgeAhead", { count: aheadCount })}
              </span>
            ) : null}
          </Button>
        </PopoverTrigger>
        <PopoverContent
          align="start"
          className="w-80 overscroll-contain p-3.5"
          onKeyDown={event => {
            if (event.key === "Escape" && confirmAction) {
              event.preventDefault();
              event.stopPropagation();
              setConfirmAction(null);
            }
          }}
        >
          <div className="space-y-3">
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0 space-y-0.5">
                <p className="text-xs font-semibold text-foreground">{t("sessions:worktree.title")}</p>
                <div className="flex items-center gap-1.5">
                  <code className="truncate font-mono text-[11px] text-foreground">{activeWorktree.branch}</code>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    className="size-5 shrink-0 text-muted-foreground"
                    aria-label={t("sessions:worktree.copyBranch")}
                    onClick={() => void copyBranch()}
                  >
                    {copied ? <Check className="size-3 text-status-success" aria-hidden="true" /> : <Copy className="size-3" aria-hidden="true" />}
                  </Button>
                </div>
                {targetBranch ? (
                  <p className="text-[11px] text-muted-foreground">
                    {t("sessions:worktree.baseBranch", { branch: targetBranch })}
                  </p>
                ) : null}
              </div>
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                className="size-6 shrink-0 text-muted-foreground"
                disabled={statusQuery.isFetching}
                aria-label={t("sessions:worktree.refresh")}
                onClick={() => void statusQuery.refetch()}
              >
                <RefreshCw
                  className={cn("size-3.5", statusQuery.isFetching && "motion-safe:animate-spin")}
                  aria-hidden="true"
                />
              </Button>
            </div>

            <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
              {isCleaned ? (
                <span className="inline-flex items-center gap-1 rounded-md border border-border bg-muted/50 px-2 py-0.5 text-muted-foreground">
                  {t("sessions:worktree.statusCleaned")}
                </span>
              ) : (
                <>
                  <span className="inline-flex items-center gap-1 rounded-md border border-border bg-muted/40 px-2 py-0.5 tabular-nums text-foreground">
                    {t("sessions:worktree.dirtyCount", { count: dirtyFiles })}
                  </span>
                  <span className="inline-flex items-center gap-1 rounded-md border border-border bg-muted/40 px-2 py-0.5 tabular-nums text-foreground">
                    {t("sessions:worktree.aheadCount", { count: aheadCount })}
                  </span>
                  {isMerged ? (
                    <span className="inline-flex items-center gap-1 rounded-md border border-status-success-border bg-status-success-bg px-2 py-0.5 text-status-success">
                      <Check className="size-3" aria-hidden="true" />
                      {t("sessions:worktree.badgeMerged")}
                    </span>
                  ) : null}
                </>
              )}
            </div>

            <p className="truncate rounded-md bg-muted/40 px-2 py-1 font-mono text-[10.5px] text-muted-foreground" title={activeWorktree.path}>
              {activeWorktree.path}
            </p>

            {error ? (
              <p role="alert" className="rounded-lg border border-status-danger-border bg-status-danger-bg px-2.5 py-2 text-xs leading-[1.45] text-status-danger">
                {error}
              </p>
            ) : null}

            {!isCleaned ? (
              <div className="space-y-2 pt-0.5">
                {confirmAction === "merge" ? (
                  <div className="space-y-2.5 rounded-lg border border-border bg-muted/30 p-2.5">
                    <p className="text-xs leading-[1.45] text-foreground">
                      {t("sessions:worktree.mergeConfirm", {
                        branch: activeWorktree.branch,
                        target: targetBranch ?? "HEAD",
                      })}
                    </p>
                    <label className="flex cursor-pointer items-center gap-2 text-xs text-muted-foreground">
                      <input
                        type="checkbox"
                        checked={cleanupAfterMerge}
                        disabled={Boolean(working)}
                        onChange={event => setCleanupAfterMerge(event.target.checked)}
                        className="size-3.5 rounded border-border accent-primary"
                      />
                      <span>{t("sessions:worktree.cleanupAfterMerge")}</span>
                    </label>
                    <div className="flex justify-end gap-1.5">
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        disabled={Boolean(working)}
                        onClick={() => setConfirmAction(null)}
                      >
                        {t("sessions:cancelEdit")}
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        disabled={Boolean(working) || busy}
                        onClick={() => void handleMerge()}
                      >
                        {working === "merge" ? (
                          <LoaderCircle className="size-3.5 motion-safe:animate-spin" aria-hidden="true" />
                        ) : (
                          <GitMerge className="size-3.5" aria-hidden="true" />
                        )}
                        {t(working === "merge" ? "sessions:worktree.merging" : "sessions:worktree.confirmMerge")}
                      </Button>
                    </div>
                  </div>
                ) : confirmAction === "cleanup" ? (
                  <div className="space-y-2.5 rounded-lg border border-status-danger-border bg-status-danger-bg/60 p-2.5">
                    <p className="text-xs leading-[1.45] text-foreground">
                      {t("sessions:worktree.cleanupConfirm", { branch: activeWorktree.branch })}
                    </p>
                    <div className="flex justify-end gap-1.5">
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        disabled={Boolean(working)}
                        onClick={() => setConfirmAction(null)}
                      >
                        {t("sessions:cancelEdit")}
                      </Button>
                      <Button
                        type="button"
                        variant="destructive"
                        size="sm"
                        disabled={Boolean(working) || busy}
                        onClick={() => void handleCleanup()}
                      >
                        {working === "cleanup" ? (
                          <LoaderCircle className="size-3.5 motion-safe:animate-spin" aria-hidden="true" />
                        ) : (
                          <Trash2 className="size-3.5" aria-hidden="true" />
                        )}
                        {t(working === "cleanup" ? "sessions:worktree.cleaning" : "sessions:worktree.confirmCleanup")}
                      </Button>
                    </div>
                  </div>
                ) : (
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className="h-7.5 flex-1 gap-1.5 text-xs"
                      onClick={() => {
                        handleOpenChange(false);
                        onOpenDiff();
                      }}
                    >
                      <FileDiff className="size-3.5" aria-hidden="true" />
                      {t("sessions:worktree.reviewDiff")}
                    </Button>
                    <Button
                      type="button"
                      variant="default"
                      size="sm"
                      className="h-7.5 flex-1 gap-1.5 text-xs"
                      disabled={busy || Boolean(working)}
                      onClick={() => {
                        setError(undefined);
                        setConfirmAction("merge");
                      }}
                    >
                      <GitMerge className="size-3.5" aria-hidden="true" />
                      {t("sessions:worktree.mergeAction")}
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-sm"
                      className="size-7.5 shrink-0 text-muted-foreground hover:text-status-danger"
                      disabled={busy || Boolean(working)}
                      aria-label={t("sessions:worktree.cleanupAction")}
                      title={t("sessions:worktree.cleanupAction")}
                      onClick={() => {
                        setError(undefined);
                        setConfirmAction("cleanup");
                      }}
                    >
                      <Trash2 className="size-3.5" aria-hidden="true" />
                    </Button>
                  </div>
                )}
              </div>
            ) : null}
          </div>
        </PopoverContent>
      </Popover>
    </div>
  );
}
