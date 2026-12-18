import { useId, useRef, useState } from "react";
import { useInfiniteQuery, useIsMutating, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router";
import { Button } from "@/components/ui/button";
import { useTranslation } from "@/i18n/react";
import { actionErrorMessage, diagnoseSessionCreation, listSessionCreations, recoverSessionCreation, SessionApiError,
  type SessionCreationBlockReason, type SessionCreationReceipt, type SessionInfo } from "@/features/sessions/api";
import { cacheSession, sessionKeys } from "@/features/sessions/application/session-cache";

const reasonKeys = {
  repository_unavailable: "settings:creationRecovery.reasons.repositoryUnavailable",
  repository_mismatch: "settings:creationRecovery.reasons.repositoryMismatch",
  path_unavailable: "settings:creationRecovery.reasons.pathUnavailable",
  path_mismatch: "settings:creationRecovery.reasons.pathMismatch",
  registration_missing: "settings:creationRecovery.reasons.registrationMissing",
  locked: "settings:creationRecovery.reasons.locked",
  detached: "settings:creationRecovery.reasons.detached",
  prunable: "settings:creationRecovery.reasons.prunable",
  branch_mismatch: "settings:creationRecovery.reasons.branchMismatch",
  git_check_failed: "settings:creationRecovery.reasons.gitCheckFailed",
  checkout_mismatch: "settings:creationRecovery.reasons.checkoutMismatch",
  repository_metadata_mismatch: "settings:creationRecovery.reasons.metadataMismatch",
  history_mismatch: "settings:creationRecovery.reasons.historyMismatch",
  missing_evidence: "settings:creationRecovery.reasons.missingEvidence",
  project_missing: "settings:creationRecovery.reasons.projectMissing",
} as const satisfies Record<SessionCreationBlockReason, string>;

function CreationRow({ receipt }: { receipt: SessionCreationReceipt }) {
  const { t } = useTranslation();
  const client = useQueryClient();
  const headingId = useId();
  const pending = useRef(false);
  const [checked, setChecked] = useState(false);
  const [needsCheck, setNeedsCheck] = useState(false);
  const mutationKey = ["recover-session-creation", receipt.requestId];
  const recovering = useIsMutating({ mutationKey }) > 0;
  const query = useQuery({
    queryKey: ["session-creation", receipt.requestId],
    queryFn: ({ signal }) => diagnoseSessionCreation(receipt.requestId, AbortSignal.any([signal, AbortSignal.timeout(15_000)])),
    enabled: false, retry: false,
  });
  const recovery = useMutation({
    mutationKey,
    mutationFn: () => recoverSessionCreation(receipt.requestId),
    retry: false,
    onSuccess: async view => {
      await client.cancelQueries({ queryKey: sessionKeys.list });
      cacheSession(client, view);
      client.setQueryData<SessionInfo[]>(sessionKeys.list, previous => [view.session, ...(previous ?? []).filter(item => item.id !== view.session.id)]);
      void client.invalidateQueries({ queryKey: sessionKeys.list });
      void client.invalidateQueries({ queryKey: ["projects"] });
    },
  });
  const data = query.data;
  const state = recovery.isSuccess ? "ready" : checked ? data?.recovery.state : undefined;
  const busy = query.isFetching || recovering;
  const canRecover = state === "available" && !needsCheck && !query.isError;
  const worktree = data?.worktree;

  async function check() {
    if (pending.current || busy) return;
    pending.current = true;
    recovery.reset();
    setNeedsCheck(true);
    try {
      const result = await query.refetch();
      if (!result.isError) { setNeedsCheck(false); setChecked(true); }
    } finally { pending.current = false; }
  }
  async function recover() {
    if (pending.current || busy || !canRecover) return;
    pending.current = true;
    try { await recovery.mutateAsync(); }
    catch { setNeedsCheck(true); }
    finally { pending.current = false; }
  }
  const reason = data?.recovery.state === "blocked" ? reasonKeys[data.recovery.reason] : undefined;
  return <li aria-labelledby={headingId} className="min-w-0 space-y-3 py-4">
    <h3 id={headingId} className="break-all text-sm font-medium">{receipt.sessionId}</h3>
    <dl className="grid min-w-0 gap-2 text-xs sm:grid-cols-[auto_minmax(0,1fr)] sm:gap-x-4">
      <dt className="text-muted-foreground">{t("settings:creationRecovery.project")}</dt><dd className="break-all">{receipt.projectId}</dd>
      <dt className="text-muted-foreground">{t("settings:creationRecovery.created")}</dt><dd className="break-all"><time dateTime={receipt.createdAt}>{receipt.createdAt}</time></dd>
      {worktree && <>
        <dt className="text-muted-foreground">{t("settings:creationRecovery.repository")}</dt><dd className="break-all">{worktree.repoRoot}</dd>
        <dt className="text-muted-foreground">{t("settings:creationRecovery.path")}</dt><dd className="break-all">{worktree.path}</dd>
        <dt className="text-muted-foreground">{t("settings:creationRecovery.branch")}</dt><dd className="break-all">{worktree.branch}</dd>
      </>}
    </dl>
    <p role="status" className="text-sm leading-relaxed text-muted-foreground">
      {busy ? t("settings:creationRecovery.working") : needsCheck || query.isError ? t("settings:creationRecovery.checkAgain")
        : state === "ready" ? t("settings:creationRecovery.ready")
          : state === "available" ? t("settings:creationRecovery.available")
            : state === "busy" ? t("settings:creationRecovery.busy")
              : state === "deleted" ? t("settings:creationRecovery.deleted")
                : state === "blocked" ? t(reason ?? "settings:creationRecovery.unknownReason") : t("settings:creationRecovery.unchecked")}
    </p>
    {(query.isError || recovery.isError) && <p role="alert" className="break-words text-sm text-status-danger">
      {actionErrorMessage(t, recovery.error ?? query.error)}
    </p>}
    <div className="flex flex-wrap gap-2">
      {state !== "ready" && state !== "deleted" && <Button variant="outline" size="sm" disabled={busy} onClick={() => void check()}>
        {data ? t("settings:creationRecovery.recheck") : t("settings:creationRecovery.check")}
      </Button>}
      {canRecover && <Button size="sm" disabled={busy} onClick={() => void recover()}>{t("settings:creationRecovery.recover")}</Button>}
      {state === "ready" && <Button asChild size="sm"><Link to={`/?${new URLSearchParams({ session: receipt.sessionId })}`}>{t("settings:creationRecovery.open")}</Link></Button>}
    </div>
  </li>;
}

export function SessionCreationRecoverySection() {
  const { t } = useTranslation();
  const headingId = useId();
  const [expanded, setExpanded] = useState(false);
  const query = useInfiniteQuery({
    queryKey: ["session-creations"],
    queryFn: ({ signal, pageParam }) => listSessionCreations(AbortSignal.any([signal, AbortSignal.timeout(15_000)]), pageParam),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: page => page.nextCursor ?? undefined,
    enabled: expanded, retry: false, refetchOnWindowFocus: false,
  });
  const rows = [...new Map(query.data?.pages.flatMap(page => page.creations).map(row => [row.requestId, row])).values()];
  const unavailable = query.error instanceof SessionApiError && (query.error.status === 404 || query.error.code === "API_UNAVAILABLE");
  return <section aria-labelledby={headingId} className="min-w-0">
    <h2 id={headingId} className="mb-2.5 text-[0.9375rem] leading-6 font-semibold tracking-[-0.01em] text-foreground">{t("settings:creationRecovery.title")}</h2>
    <div className="divide-y divide-separator overflow-hidden rounded-xl border border-border/85 bg-card">
      <div className="flex flex-col gap-3 px-4 py-3.5 sm:flex-row sm:items-center sm:justify-between sm:gap-6 sm:px-5 sm:py-4">
        <p className="min-w-0 text-xs leading-[1.5] text-muted-foreground">{t("settings:creationRecovery.description")}</p>
        <Button variant="outline" size="sm" className="h-8 shrink-0 rounded-lg px-3 text-xs font-medium" aria-expanded={expanded} onClick={() => setExpanded(value => !value)}>
          {expanded ? t("settings:creationRecovery.hide") : t("settings:creationRecovery.show")}
        </Button>
      </div>
      {expanded && <div className="min-w-0">
        <div className="flex items-center justify-end border-b border-separator px-4 py-2.5 sm:px-5">
          <Button variant="outline" size="sm" className="h-7 rounded-lg px-2.5 text-xs" disabled={query.isFetching} onClick={() => void query.refetch()}>{t("settings:creationRecovery.refresh")}</Button>
        </div>
        <div className="px-4 py-2 sm:px-5">
          {query.isFetching && <p role="status" className="py-2 text-xs text-muted-foreground">{t("settings:creationRecovery.loading")}</p>}
          {query.isError && <p role="alert" className="py-2 text-xs text-status-danger">{t(unavailable ? "settings:creationRecovery.unavailable" : "settings:creationRecovery.loadFailed")}</p>}
          {query.isSuccess && rows.length === 0 && <p role="status" className="py-2 text-xs text-muted-foreground">{t("settings:creationRecovery.empty")}</p>}
          <ul className="divide-y divide-separator">{rows.map(receipt => <CreationRow key={receipt.requestId} receipt={receipt} />)}</ul>
          {query.hasNextPage && <div className="py-3"><Button variant="outline" size="sm" className="h-7 rounded-lg px-2.5 text-xs" disabled={query.isFetching} onClick={() => void query.fetchNextPage()}>{t("settings:creationRecovery.more")}</Button></div>}
        </div>
      </div>}
    </div>
  </section>;
}
