import { useEffect, useId, useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Check,
  ChevronDown,
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  Copy,
  FileCode2,
  FileDiff,
  GitBranch,
  GitCompareArrows,
  MessageSquarePlus,
  Minus,
  PanelRight,
  Plus,
  RefreshCw,
  Search,
  Undo2,
  X,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Skeleton } from "@/components/ui/skeleton";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useTranslation } from "@/i18n/react";
import { cn } from "@/lib/utils";
import {
  countGitFileBuckets,
  filterChangedFiles,
  parseUnifiedDiff,
  statusBadgeLetter,
  type DiffLineKind,
  type GitFilterTab,
} from "./diff-utils";
import {
  applyWorkspaceGitFileAction,
  getWorkspaceGitSnapshot,
  type GitChangedFile,
  type GitFileAction,
  type GitFileStatus,
  type GitScope,
} from "./git-api";
import { emptyDraft, useSharedWorkspace } from "./workspace-state";
import "./workspace-diff.css";

function gitQueryKey(scope: GitScope | undefined) {
  return scope ? (["workspace-git", scope.kind, scope.id] as const) : (["workspace-git", "none"] as const);
}

function splitFilePath(filePath: string): { dir: string; name: string } {
  const normalized = filePath.replace(/\\/g, "/");
  const idx = normalized.lastIndexOf("/");
  if (idx < 0) return { dir: "", name: normalized };
  return { dir: normalized.slice(0, idx + 1), name: normalized.slice(idx + 1) };
}

function repoBaseName(workspaceRoot: string | undefined): string {
  if (!workspaceRoot) return "";
  const parts = workspaceRoot.replace(/\\/g, "/").split("/").filter(Boolean);
  return parts.at(-1) ?? workspaceRoot;
}

function diffRowClass(kind: DiffLineKind): string {
  if (kind === "hunk") return "bg-muted/60 text-muted-foreground";
  if (kind === "add") return "bg-status-success-bg/70 text-status-success";
  if (kind === "del") return "bg-status-danger-bg/70 text-status-danger";
  if (kind === "meta") return "bg-muted/30 text-muted-foreground italic";
  return "text-foreground/90";
}

function statusToneClass(status: GitFileStatus): string {
  if (status === "deleted" || status === "unmerged") return "text-status-danger";
  if (status === "added" || status === "untracked") return "text-status-success";
  return "text-status-warning";
}

function StatusDot({ status }: { status: GitFileStatus }) {
  return (
    <span
      aria-hidden="true"
      className={cn(
        "inline-block size-1.5 shrink-0 rounded-full",
        status === "deleted" || status === "unmerged"
          ? "bg-status-danger"
          : status === "added" || status === "untracked"
            ? "bg-status-success"
            : "bg-status-warning",
      )}
    />
  );
}

function StatusGlyph({ status }: { status: GitFileStatus }) {
  return (
    <span
      aria-hidden="true"
      className={cn(
        "inline-flex size-4 shrink-0 items-center justify-center rounded text-[10px] font-semibold tracking-tight",
        statusToneClass(status),
      )}
    >
      {statusBadgeLetter(status)}
    </span>
  );
}

/**
 * Top-right session pane actions:
 * 1) Changes summary popover ("更改") -> click repo/file to jump into docked right sidebar.
 * 2) Right sidebar toggle button (PanelRight).
 */
export function WorkspaceGitSummaryControls({ sessionId }: { sessionId?: string }) {
  const { t } = useTranslation();
  const shared = useSharedWorkspace();
  const [summaryOpen, setSummaryOpen] = useState(false);
  const [summaryTooltipOpen, setSummaryTooltipOpen] = useState(false);

  const activeSessionId = sessionId ?? shared.selectedSessionId;
  const isLocal = shared.localSessions.some(item => item.id === activeSessionId);
  const scope: GitScope | undefined = !isLocal && activeSessionId
    ? { kind: "session", id: activeSessionId }
    : undefined;

  const query = useQuery({
    queryKey: gitQueryKey(scope),
    queryFn: ({ signal }) => {
      if (!scope) throw new Error("NO_SCOPE");
      return getWorkspaceGitSnapshot(scope, signal);
    },
    enabled: summaryOpen && Boolean(scope),
    staleTime: 10_000,
    retry: false,
  });

  if (!scope) return null;

  const snapshot = query.data;
  const files = snapshot?.files ?? [];
  const repoLabel = repoBaseName(snapshot?.workspaceRoot);

  const openSidebar = (filePath?: string) => {
    setSummaryOpen(false);
    if (filePath) shared.setDiffSelectedPath(filePath);
    shared.setBrowserSheetOpen(false);
    shared.setBackgroundTasksSheetOpen(false);
    shared.setDiffSheetOpen(true);
  };

  return (
    <>
      <Popover open={summaryOpen} onOpenChange={setSummaryOpen}>
        <Tooltip open={!summaryOpen && summaryTooltipOpen} onOpenChange={setSummaryTooltipOpen}>
          <TooltipTrigger asChild>
            <PopoverTrigger asChild>
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                aria-expanded={summaryOpen}
                aria-label={t("sessions:git.openSummary")}
                className={cn(
                  "relative text-muted-foreground hover:text-foreground",
                  summaryOpen && "bg-accent text-foreground",
                )}
              >
                <GitCompareArrows className="size-icon" aria-hidden="true" />
                {snapshot && snapshot.files.length > 0 && (
                  <span className="absolute -end-0.5 -top-0.5 flex h-3.5 min-w-3.5 items-center justify-center rounded-full bg-foreground px-1 font-mono text-[9px] font-semibold leading-none text-background tabular-nums">
                    {snapshot.files.length > 99 ? "99+" : snapshot.files.length}
                  </span>
                )}
              </Button>
            </PopoverTrigger>
          </TooltipTrigger>
          <TooltipContent>{t("sessions:git.openSummary")}</TooltipContent>
        </Tooltip>
        <PopoverContent
          side="bottom"
          align="end"
          sideOffset={8}
          collisionPadding={12}
          className="w-76 max-w-[calc(100vw-24px)] rounded-2xl p-2"
        >
          <div className="mb-0.5 flex items-center justify-between px-2 py-1">
            <span className="text-xs font-medium text-muted-foreground">{t("sessions:git.summaryTitle")}</span>
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  className="text-muted-foreground hover:text-foreground"
                  disabled={query.isFetching}
                  aria-label={t("sessions:git.refresh")}
                  onClick={() => void query.refetch()}
                >
                  <RefreshCw className={cn("size-3", query.isFetching && "motion-safe:animate-spin")} aria-hidden="true" />
                </Button>
              </TooltipTrigger>
              <TooltipContent>{t("sessions:git.refresh")}</TooltipContent>
            </Tooltip>
          </div>

          {query.isPending ? (
            <div role="status" aria-label={t("sessions:git.loading")} className="space-y-2 p-2">
              <Skeleton className="h-8 w-full rounded-xl" />
              <Skeleton className="h-6 w-4/5 rounded-xl" />
            </div>
          ) : query.isError ? (
            <div role="alert" className="space-y-2 p-2.5 text-center">
              <p className="text-xs text-status-danger">{t("sessions:git.loadFailed")}</p>
              <Button type="button" variant="outline" size="sm" onClick={() => void query.refetch()}>
                {t("sessions:git.retry")}
              </Button>
            </div>
          ) : !snapshot?.isGitRepo ? (
            <button
              type="button"
              onClick={() => openSidebar()}
              className="flex w-full items-center justify-between gap-2 rounded-xl px-2.5 py-2 text-left text-[13px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
            >
              <span className="flex min-w-0 items-center gap-2.5">
                <GitBranch className="size-4 shrink-0" aria-hidden="true" />
                <span className="truncate">{t("sessions:git.notGitRepo")}</span>
              </span>
              <ChevronRight className="size-3.5 shrink-0 opacity-70" aria-hidden="true" />
            </button>
          ) : (
            <div className="space-y-1">
              <button
                type="button"
                onClick={() => openSidebar()}
                className="flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left text-[13px] transition-colors hover:bg-accent"
              >
                <GitBranch className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                <span className="min-w-0 flex-1 truncate font-medium text-foreground">
                  {repoLabel && snapshot.branch ? `${repoLabel} · ${snapshot.branch}` : (snapshot.branch || repoLabel || t("sessions:git.summaryTitle"))}
                </span>
                {files.length > 0 ? (
                  <span className="inline-flex shrink-0 items-center gap-1.5 text-xs font-medium tabular-nums">
                    {snapshot.totalAdditions > 0 && <span className="text-status-success">{`+${snapshot.totalAdditions}`}</span>}
                    {snapshot.totalDeletions > 0 && <span className="text-status-danger">{`-${snapshot.totalDeletions}`}</span>}
                  </span>
                ) : (
                  <span className="shrink-0 text-xs text-muted-foreground">{t("sessions:git.cleanBadge")}</span>
                )}
                <ChevronRight className="size-3.5 shrink-0 text-muted-foreground/70" aria-hidden="true" />
              </button>

              {files.length > 0 && (
                <div className="space-y-0.5 border-t border-separator/70 pt-1">
                  {files.slice(0, 6).map(file => {
                    const { name } = splitFilePath(file.path);
                    return (
                      <button
                        key={file.path}
                        type="button"
                        onClick={() => openSidebar(file.path)}
                        className="flex w-full items-center gap-2 rounded-xl px-2.5 py-1.5 text-left text-xs transition-colors hover:bg-accent/70"
                      >
                        <StatusDot status={file.status} />
                        <span className="min-w-0 flex-1 truncate text-foreground/90" title={file.path}>
                          {name}
                        </span>
                        {file.staged && (
                          <span className="shrink-0 rounded bg-status-success-bg/80 px-1 py-0.5 text-[10px] font-medium text-status-success">
                            {t("sessions:git.stagedBadge")}
                          </span>
                        )}
                        <span className="inline-flex shrink-0 items-center gap-1 text-[11px] font-medium tabular-nums">
                          {file.additions > 0 && <span className="text-status-success">{`+${file.additions}`}</span>}
                          {file.deletions > 0 && <span className="text-status-danger">{`-${file.deletions}`}</span>}
                        </span>
                      </button>
                    );
                  })}
                  {files.length > 6 && (
                    <button
                      type="button"
                      onClick={() => openSidebar()}
                      className="w-full rounded-xl px-2.5 py-1.5 text-left text-xs text-muted-foreground transition-colors hover:bg-accent/60 hover:text-foreground"
                    >
                      {t("sessions:git.viewAllFiles", { count: files.length })}
                    </button>
                  )}
                </div>
              )}
            </div>
          )}
        </PopoverContent>
      </Popover>

      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-pressed={shared.diffSheetOpen}
            aria-label={t("sessions:git.toggleSidebar")}
            onClick={() => shared.setDiffSheetOpen(previous => {
              const next = !previous;
              if (next) {
                shared.setBrowserSheetOpen(false);
                shared.setBackgroundTasksSheetOpen(false);
              }
              return next;
            })}
            className={cn(
              "text-muted-foreground hover:text-foreground",
              shared.diffSheetOpen && "bg-accent text-foreground",
            )}
          >
            <PanelRight className="size-icon" aria-hidden="true" />
          </Button>
        </TooltipTrigger>
        <TooltipContent>{t("sessions:git.toggleSidebar")}</TooltipContent>
      </Tooltip>
    </>
  );
}

function CollapsibleFileDiffCard({
  file,
  expanded,
  highlighted,
  busy,
  confirmingDiscard,
  copied,
  truncatedNotice,
  onToggle,
  onStage,
  onUnstage,
  onRequestDiscard,
  onConfirmDiscard,
  onCancelDiscard,
  onAskAboutFile,
  onAskAboutHunk,
  onCopyPath,
  cardRef,
}: {
  file: GitChangedFile;
  expanded: boolean;
  highlighted: boolean;
  busy: boolean;
  confirmingDiscard: boolean;
  copied: boolean;
  truncatedNotice?: string;
  onToggle: () => void;
  onStage: () => void;
  onUnstage: () => void;
  onRequestDiscard: () => void;
  onConfirmDiscard: () => void;
  onCancelDiscard: () => void;
  onAskAboutFile: () => void;
  onAskAboutHunk?: (hunkHeader: string) => void;
  onCopyPath: () => void;
  cardRef?: (node: HTMLElement | null) => void;
}) {
  const { t } = useTranslation();
  const { dir, name } = splitFilePath(file.path);
  const lines = useMemo(
    () => (expanded ? parseUnifiedDiff(file.diff, file.path) : []),
    [expanded, file.diff, file.path],
  );

  return (
    <article
      ref={cardRef}
      aria-label={file.path}
      className={cn(
        "overflow-hidden rounded-xl border border-border/80 bg-card transition-shadow",
        highlighted && "border-foreground/25 shadow-xs",
      )}
    >
      <div className="flex items-center gap-1 px-2 py-1.5">
        <button
          type="button"
          aria-expanded={expanded}
          onClick={onToggle}
          className="flex min-w-0 flex-1 items-center gap-1.5 rounded-lg px-1 py-0.5 text-left text-xs transition-colors hover:bg-accent/50"
        >
          {expanded
            ? <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
            : <ChevronRight className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />}
          <StatusGlyph status={file.status} />
          <span className="min-w-0 flex-1 truncate" title={file.path}>
            <span className="font-medium text-foreground">{name}</span>
            {dir && <span className="ms-1.5 text-muted-foreground">{dir}</span>}
          </span>
          {file.staged && (
            <span className="shrink-0 rounded-md bg-status-success-bg/80 px-1.5 py-0.5 text-[10px] font-medium text-status-success">
              {t("sessions:git.stagedBadge")}
            </span>
          )}
          <span className="inline-flex shrink-0 items-center gap-1.5 text-[11.5px] font-medium tabular-nums">
            {file.additions > 0 && <span className="text-status-success">{`+${file.additions}`}</span>}
            {file.deletions > 0 && <span className="text-status-danger">{`-${file.deletions}`}</span>}
          </span>
        </button>

        <div className="flex shrink-0 items-center gap-0.5">
          {file.unstaged && (
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  disabled={busy}
                  aria-label={t("sessions:git.stageFile")}
                  onClick={onStage}
                  className="text-muted-foreground hover:text-status-success"
                >
                  <Plus className="size-3.5" aria-hidden="true" />
                </Button>
              </TooltipTrigger>
              <TooltipContent>{t("sessions:git.stageFile")}</TooltipContent>
            </Tooltip>
          )}
          {file.staged && (
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  disabled={busy}
                  aria-label={t("sessions:git.unstageFile")}
                  onClick={onUnstage}
                  className="text-muted-foreground hover:text-foreground"
                >
                  <Minus className="size-3.5" aria-hidden="true" />
                </Button>
              </TooltipTrigger>
              <TooltipContent>{t("sessions:git.unstageFile")}</TooltipContent>
            </Tooltip>
          )}
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                disabled={busy}
                aria-label={t("sessions:git.askAboutFile")}
                onClick={onAskAboutFile}
                className="text-muted-foreground hover:text-foreground"
              >
                <MessageSquarePlus className="size-3.5" aria-hidden="true" />
              </Button>
            </TooltipTrigger>
            <TooltipContent>{t("sessions:git.askAboutFile")}</TooltipContent>
          </Tooltip>
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                aria-label={copied ? t("sessions:git.copiedPath") : t("sessions:git.copyPath")}
                onClick={onCopyPath}
                className="text-muted-foreground hover:text-foreground"
              >
                {copied
                  ? <Check className="size-3.5 text-status-success" aria-hidden="true" />
                  : <Copy className="size-3" aria-hidden="true" />}
              </Button>
            </TooltipTrigger>
            <TooltipContent>{copied ? t("sessions:git.copiedPath") : t("sessions:git.copyPath")}</TooltipContent>
          </Tooltip>
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                disabled={busy}
                aria-expanded={confirmingDiscard}
                aria-label={t("sessions:git.discardFile")}
                onClick={confirmingDiscard ? onCancelDiscard : onRequestDiscard}
                className={cn(
                  "text-muted-foreground hover:text-status-danger",
                  confirmingDiscard && "bg-status-danger-bg/70 text-status-danger",
                )}
              >
                <Undo2 className="size-3.5" aria-hidden="true" />
              </Button>
            </TooltipTrigger>
            <TooltipContent>{t("sessions:git.discardFile")}</TooltipContent>
          </Tooltip>
        </div>
      </div>

      {confirmingDiscard && (
        <div
          role="region"
          aria-label={t("sessions:git.discardConfirmTitle", { path: file.path })}
          onKeyDown={event => {
            if (event.key === "Escape") {
              event.stopPropagation();
              onCancelDiscard();
            }
          }}
          className="border-t border-status-danger/25 bg-status-danger-bg/45 px-3 py-2.5 text-xs"
        >
          <p className="font-medium text-foreground">
            {t("sessions:git.discardConfirmTitle", { path: file.path })}
          </p>
          <p className="mt-0.5 text-[11.5px] text-muted-foreground">
            {file.status === "untracked"
              ? t("sessions:git.discardConfirmUntrackedBody")
              : t("sessions:git.discardConfirmBody")}
          </p>
          <div className="mt-2 flex items-center gap-2">
            <Button
              type="button"
              variant="destructive"
              size="xs"
              disabled={busy}
              onClick={onConfirmDiscard}
            >
              {t("sessions:git.discardConfirmAction")}
            </Button>
            <Button
              type="button"
              variant="outline"
              size="xs"
              disabled={busy}
              onClick={onCancelDiscard}
            >
              {t("sessions:cancelEdit")}
            </Button>
          </div>
        </div>
      )}

      {expanded && (
        <div className="border-t border-separator/70 bg-background/60">
          {lines.length === 0 ? (
            <div className="px-3.5 py-4 text-center text-xs text-muted-foreground">
              {t("sessions:git.noPatchPreview")}
            </div>
          ) : (
            <div className="overflow-x-auto font-mono text-[11.5px] leading-[1.6]">
              <div className="min-w-fit py-1">
                {lines.map((line, index) => (
                  line.kind === "hunk" ? (
                    <div
                      key={index}
                      className={cn("group/hunk flex items-center justify-between gap-2 whitespace-pre px-3 py-1 text-[11px]", diffRowClass(line.kind))}
                    >
                      <span className="min-w-0 truncate">{line.raw}</span>
                      {onAskAboutHunk && (
                        <button
                          type="button"
                          onClick={() => onAskAboutHunk(line.raw.trim())}
                          aria-label={t("sessions:git.askAboutHunk")}
                          title={t("sessions:git.askAboutHunk")}
                          className="inline-flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted-foreground opacity-0 transition-[opacity,background-color,color] group-hover/hunk:opacity-100 hover:bg-background/80 hover:text-foreground focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:outline-none"
                        >
                          <MessageSquarePlus className="size-3" aria-hidden="true" />
                        </button>
                      )}
                    </div>
                  ) : (
                    <div key={index} className={cn("flex items-stretch", diffRowClass(line.kind))}>
                      <span
                        aria-hidden="true"
                        className="w-8 shrink-0 select-none pe-1.5 text-right text-[10.5px] text-muted-foreground/65 tabular-nums"
                      >
                        {line.oldLine ?? ""}
                      </span>
                      <span
                        aria-hidden="true"
                        className="w-8 shrink-0 select-none border-e border-separator/50 pe-2 text-right text-[10.5px] text-muted-foreground/65 tabular-nums"
                      >
                        {line.newLine ?? ""}
                      </span>
                      {line.kind === "context" && line.highlightedHtml !== undefined ? (
                        <span className="workspace-diff-code min-w-0 flex-1 whitespace-pre ps-2.5 pe-3.5">
                          {line.prefix}
                          <span dangerouslySetInnerHTML={{ __html: line.highlightedHtml }} />
                        </span>
                      ) : (
                        <span className="workspace-diff-code min-w-0 flex-1 whitespace-pre ps-2.5 pe-3.5">
                          {line.raw || " "}
                        </span>
                      )}
                    </div>
                  )
                ))}
              </div>
              {file.truncated && truncatedNotice && (
                <div className="border-t border-separator/70 bg-muted/40 px-3.5 py-2 font-sans text-xs text-muted-foreground">
                  {truncatedNotice}
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </article>
  );
}

/**
 * Docked right-hand Changes & Diff Review Workbench (Codex-style tab header + filter/search toolbar
 * + interactive collapsible file cards with line numbers, syntax highlighting, stage/unstage/discard, and ask-in-chat).
 * Sits inline beside the main conversation on desktop without blocking overlays.
 */
export function WorkspaceDiffSidebar({
  open,
  onClose,
  scope,
  selectedPath,
  onSelectPath,
}: {
  open: boolean;
  onClose: () => void;
  scope?: GitScope;
  selectedPath: string | null;
  onSelectPath: (path: string | null) => void;
}) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const shared = useSharedWorkspace();
  const filterInputId = useId();
  const [collapsedPaths, setCollapsedPaths] = useState<ReadonlyMap<string, number>>(() => new Map());
  const [busyPath, setBusyPath] = useState<string | null>(null);
  const [confirmDiscardPath, setConfirmDiscardPath] = useState<string | null>(null);
  const [copiedPath, setCopiedPath] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState("");
  const cardRefs = useRef<Map<string, HTMLElement>>(new Map());
  const copyTimerRef = useRef<number | undefined>(undefined);

  const query = useQuery({
    queryKey: gitQueryKey(scope),
    queryFn: ({ signal }) => {
      if (!scope) throw new Error("NO_SCOPE");
      return getWorkspaceGitSnapshot(scope, signal);
    },
    enabled: open && Boolean(scope),
    staleTime: 10_000,
    retry: false,
  });

  useEffect(() => () => {
    if (copyTimerRef.current !== undefined) window.clearTimeout(copyTimerRef.current);
  }, []);

  const snapshot = query.data;
  const files = useMemo(() => snapshot?.files ?? [], [snapshot?.files]);
  const buckets = useMemo(() => countGitFileBuckets(files), [files]);

  const resolvedSelectedPath = useMemo(() => {
    if (!selectedPath) return null;
    const normalized = selectedPath.replace(/\\/g, "/");
    const exact = files.find(file => file.path.replace(/\\/g, "/") === normalized);
    if (exact) return exact.path;
    const suffix = files.find(file => {
      const candidate = file.path.replace(/\\/g, "/");
      return normalized.endsWith(`/${candidate}`) || candidate.endsWith(`/${normalized}`);
    });
    return suffix?.path ?? selectedPath;
  }, [files, selectedPath]);

  const selectionResetKey = open && resolvedSelectedPath ? `${resolvedSelectedPath}\0${files.length}` : "";
  const [filterState, setFilterState] = useState<{
    resetKey: string;
    query: string;
    tab: GitFilterTab;
  }>({ resetKey: selectionResetKey, query: "", tab: "all" });
  const filterQuery = selectionResetKey && filterState.resetKey !== selectionResetKey ? "" : filterState.query;
  const filterTab: GitFilterTab = selectionResetKey && filterState.resetKey !== selectionResetKey ? "all" : filterState.tab;
  const setFilterQuery = (query: string) => {
    setFilterState({ resetKey: selectionResetKey, query, tab: filterTab });
  };
  const setFilterTab = (tab: GitFilterTab) => {
    setFilterState({ resetKey: selectionResetKey, query: filterQuery, tab });
  };

  const selectionTrackerRef = useRef<{
    key: string;
    epoch: number;
    lastSelectedEpoch: Map<string, number>;
  }>({
    key: selectionResetKey,
    epoch: 0,
    lastSelectedEpoch: new Map(open && resolvedSelectedPath ? [[resolvedSelectedPath, 0]] : []),
  });
  if (selectionTrackerRef.current.key !== selectionResetKey) {
    const nextEpoch = selectionTrackerRef.current.epoch + 1;
    if (open && resolvedSelectedPath) {
      selectionTrackerRef.current.lastSelectedEpoch.set(resolvedSelectedPath, nextEpoch);
    }
    selectionTrackerRef.current.key = selectionResetKey;
    selectionTrackerRef.current.epoch = nextEpoch;
  }
  const selectionEpoch = selectionTrackerRef.current.epoch;
  const isPathCollapsed = (filePath: string) => {
    const collapsedEpoch = collapsedPaths.get(filePath);
    if (collapsedEpoch === undefined) return false;
    const lastSelected = selectionTrackerRef.current.lastSelectedEpoch.get(filePath);
    return lastSelected === undefined || collapsedEpoch >= lastSelected;
  };

  const visibleFiles = useMemo(
    () => filterChangedFiles(files, filterTab, filterQuery),
    [files, filterTab, filterQuery],
  );

  // When a file is explicitly chosen from ToolActivity or the Changes summary popover, ensure it is scrolled into view.
  useEffect(() => {
    if (!open || !resolvedSelectedPath) return;
    const node = cardRefs.current.get(resolvedSelectedPath);
    if (node && typeof node.scrollIntoView === "function") {
      node.scrollIntoView({ block: "nearest", behavior: "smooth" });
    }
  }, [open, resolvedSelectedPath, files.length]);

  const toggleCard = (filePath: string) => {
    const willExpand = isPathCollapsed(filePath);
    setCollapsedPaths(previous => {
      const next = new Map(previous);
      if (willExpand) next.delete(filePath);
      else next.set(filePath, selectionEpoch);
      return next;
    });
    if (willExpand) onSelectPath(filePath);
    else if (selectedPath === filePath) onSelectPath(null);
  };

  const allVisibleCollapsed = visibleFiles.length > 0 && visibleFiles.every(file => isPathCollapsed(file.path));

  const toggleAllCards = () => {
    setCollapsedPaths(previous => {
      const next = new Map(previous);
      if (allVisibleCollapsed) {
        for (const file of visibleFiles) next.delete(file.path);
      } else {
        for (const file of visibleFiles) next.set(file.path, selectionEpoch);
      }
      return next;
    });
  };

  const runFileAction = async (filePath: string, action: GitFileAction) => {
    if (!scope || busyPath) return;
    setBusyPath(filePath);
    setActionError(null);
    try {
      const updated = await applyWorkspaceGitFileAction(scope, { action, path: filePath });
      queryClient.setQueryData(gitQueryKey(scope), updated);
      if (confirmDiscardPath === filePath) setConfirmDiscardPath(null);
      if (action === "discard" && selectedPath === filePath) onSelectPath(null);
      setStatusMessage(
        action === "stage"
          ? t("sessions:git.stagedStatus", { path: filePath })
          : action === "unstage"
            ? t("sessions:git.unstagedStatus", { path: filePath })
            : t("sessions:git.discardedStatus", { path: filePath }),
      );
    } catch {
      setActionError(t("sessions:git.actionFailed", { path: filePath }));
    } finally {
      setBusyPath(null);
    }
  };

  const handleAskAboutFile = (filePath: string) => {
    const targetSessionId = shared.selectedSessionId;
    if (!targetSessionId) return;
    shared.draftStore.set(previous => {
      const current = previous[targetSessionId] ?? emptyDraft;
      const trimmed = current.text.trim();
      const nextText = trimmed
        ? `${current.text.trimEnd()}\n\`${filePath}\` `
        : t("sessions:git.askFileTemplate", { path: filePath });
      return {
        ...previous,
        [targetSessionId]: {
          ...current,
          text: nextText,
        },
      };
    });
    shared.setFocusTarget(previous => ({ sessionId: targetSessionId, count: previous.count + 1 }));
  };

  const handleAskAboutHunk = (filePath: string, hunkHeader: string) => {
    const targetSessionId = shared.selectedSessionId;
    if (!targetSessionId) return;
    const compactHunk = hunkHeader.replace(/^@@\s*|\s*@@.*$/g, "").trim();
    const snippet = compactHunk ? `\`${filePath}\` (${compactHunk}) ` : `\`${filePath}\` `;
    shared.draftStore.set(previous => {
      const current = previous[targetSessionId] ?? emptyDraft;
      const trimmed = current.text.trim();
      return {
        ...previous,
        [targetSessionId]: {
          ...current,
          text: trimmed ? `${current.text.trimEnd()}\n${snippet}` : snippet,
        },
      };
    });
    shared.setFocusTarget(previous => ({ sessionId: targetSessionId, count: previous.count + 1 }));
  };

  const handleCopyPath = async (filePath: string) => {
    try {
      await navigator.clipboard.writeText(filePath);
      setCopiedPath(filePath);
      setStatusMessage(t("sessions:git.copiedPath"));
      if (copyTimerRef.current !== undefined) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => {
        setCopiedPath(current => (current === filePath ? null : current));
      }, 1500);
    } catch {
      // Clipboard unavailable in this environment.
    }
  };

  if (!open) return null;

  return (
    <aside
      aria-label={t("sessions:git.title")}
      className="fixed inset-y-0 end-0 z-40 flex h-full w-full max-w-md flex-col border-s border-separator bg-background shadow-(--shadow-overlay) md:static md:z-auto md:w-[460px] md:max-w-none md:shrink-0 md:shadow-none xl:w-[520px]"
    >
      {/* Persistent polite live region for action announcements (WCAG 4.1.3) */}
      <div role="status" aria-live="polite" className="sr-only">
        {statusMessage}
      </div>

      {/* 40px top header aligns with SessionCanvas tabbar; Codex-style active tab pill */}
      <div className="flex h-10 shrink-0 items-center justify-between gap-2 border-b border-separator px-2.5">
        <div className="inline-flex h-7 items-center gap-2 rounded-lg bg-muted/80 ps-2.5 pe-1.5 text-[13px] font-medium text-foreground">
          <FileDiff className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
          <h2>{t("sessions:git.sidebarTitle")}</h2>
          <Tooltip>
            <TooltipTrigger asChild>
              <button
                type="button"
                aria-label={t("common:close")}
                onClick={onClose}
                className="inline-flex size-5 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-background/80 hover:text-foreground"
              >
                <X className="size-3" aria-hidden="true" />
              </button>
            </TooltipTrigger>
            <TooltipContent>{t("common:close")}</TooltipContent>
          </Tooltip>
        </div>

        <div className="flex items-center gap-1">
          {snapshot?.isGitRepo && visibleFiles.length > 0 && (
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  className="size-7 text-muted-foreground hover:text-foreground"
                  aria-label={allVisibleCollapsed ? t("sessions:git.expandAll") : t("sessions:git.collapseAll")}
                  onClick={toggleAllCards}
                >
                  {allVisibleCollapsed
                    ? <ChevronsUpDown className="size-3.5" aria-hidden="true" />
                    : <ChevronsDownUp className="size-3.5" aria-hidden="true" />}
                </Button>
              </TooltipTrigger>
              <TooltipContent>{allVisibleCollapsed ? t("sessions:git.expandAll") : t("sessions:git.collapseAll")}</TooltipContent>
            </Tooltip>
          )}

          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                className="size-7 text-muted-foreground hover:text-foreground"
                disabled={query.isFetching || !scope}
                aria-label={t("sessions:git.refresh")}
                onClick={() => void query.refetch()}
              >
                <RefreshCw className={cn("size-3.5", query.isFetching && "motion-safe:animate-spin")} aria-hidden="true" />
              </Button>
            </TooltipTrigger>
            <TooltipContent>{t("sessions:git.refresh")}</TooltipContent>
          </Tooltip>
        </div>
      </div>

      {/* Minimal branch + diff stats strip */}
      <div className="flex shrink-0 flex-wrap items-center gap-2 px-3 pt-2.5 pb-2">
        {snapshot?.isGitRepo && snapshot.branch && (
          <span className="inline-flex h-7 max-w-44 items-center gap-1.5 rounded-full border border-border/80 bg-card px-2.5 text-xs font-medium text-foreground shadow-[0_1px_2px_oklch(0_0_0/0.03)]">
            <GitBranch className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
            <span className="truncate">{snapshot.branch}</span>
          </span>
        )}
        <span className="text-xs text-muted-foreground tabular-nums">
          {query.isPending ? t("sessions:git.loading")
            : query.isError ? t("sessions:git.loadFailed")
            : !snapshot?.isGitRepo ? t("sessions:git.notGitRepo")
            : snapshot.clean ? t("sessions:git.cleanSummary")
            : t("sessions:git.dirtySummary", {
                count: snapshot.files.length,
                additions: snapshot.totalAdditions,
                deletions: snapshot.totalDeletions,
              })}
        </span>
      </div>

      {/* Compact file filter & staged/unstaged segmentation toolbar */}
      {snapshot?.isGitRepo && !snapshot.clean && (
        <div className="shrink-0 space-y-2 border-b border-separator/70 px-3 pb-2.5">
          <div className="relative flex items-center">
            <label htmlFor={filterInputId} className="sr-only">
              {t("sessions:git.filterFilesLabel")}
            </label>
            <Search className="pointer-events-none absolute start-2.5 size-3.5 text-muted-foreground" aria-hidden="true" />
            <input
              id={filterInputId}
              type="search"
              value={filterQuery}
              onChange={event => setFilterQuery(event.target.value)}
              placeholder={t("sessions:git.filterFilesPlaceholder")}
              className="h-8 w-full rounded-lg border border-border/80 bg-card ps-8 pe-7 text-xs text-foreground placeholder:text-muted-foreground/80 focus-visible:outline-2 focus-visible:outline-offset-0 focus-visible:outline-ring"
            />
            {filterQuery && (
              <button
                type="button"
                aria-label={t("sessions:git.clearFilter")}
                onClick={() => setFilterQuery("")}
                className="absolute end-1.5 inline-flex size-5 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
              >
                <X className="size-3" aria-hidden="true" />
              </button>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-1" role="group" aria-label={t("sessions:git.changedFiles")}>
            {([
              { id: "all", label: t("sessions:git.filterAll"), count: buckets.all },
              { id: "staged", label: t("sessions:git.filterStaged"), count: buckets.staged },
              { id: "unstaged", label: t("sessions:git.filterUnstaged"), count: buckets.unstaged },
            ] as const).map(tab => {
              const active = filterTab === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  aria-pressed={active}
                  onClick={() => setFilterTab(tab.id)}
                  className={cn(
                    "inline-flex h-6 items-center gap-1.5 rounded-full border px-2.5 text-[11.5px] font-medium transition-colors tabular-nums",
                    active
                      ? "border-foreground/20 bg-accent text-foreground"
                      : "border-transparent bg-muted/50 text-muted-foreground hover:bg-muted hover:text-foreground",
                  )}
                >
                  <span>{tab.label}</span>
                  <span className="text-[10.5px] opacity-75">{tab.count}</span>
                </button>
              );
            })}
          </div>
        </div>
      )}

      {/* Action error banner */}
      {actionError && (
        <div role="alert" className="mx-3 mt-2 flex items-center justify-between gap-2 rounded-lg border border-status-danger/30 bg-status-danger-bg/60 px-2.5 py-1.5 text-xs text-status-danger">
          <span className="min-w-0 flex-1">{actionError}</span>
          <button
            type="button"
            aria-label={t("common:close")}
            onClick={() => setActionError(null)}
            className="inline-flex size-5 shrink-0 items-center justify-center rounded text-status-danger/80 hover:bg-status-danger-bg hover:text-status-danger"
          >
            <X className="size-3" aria-hidden="true" />
          </button>
        </div>
      )}

      {/* Main diff body — single smooth scrollable column of collapsible file cards */}
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-3 pt-2.5 pb-4">
        {query.isPending ? (
          <div role="status" aria-label={t("sessions:git.loading")} className="space-y-2.5 pt-1">
            <Skeleton className="h-10 w-full rounded-xl" />
            <Skeleton className="h-44 w-full rounded-xl" />
          </div>
        ) : query.isError ? (
          <div role="alert" className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center">
            <p className="text-xs text-status-danger">{t("sessions:git.loadFailed")}</p>
            <Button type="button" variant="outline" size="sm" onClick={() => void query.refetch()}>
              {t("sessions:git.retry")}
            </Button>
          </div>
        ) : !snapshot?.isGitRepo ? (
          <div className="flex h-full flex-col items-center justify-center gap-2 p-8 text-center">
            <GitBranch className="size-6 text-muted-foreground/60" aria-hidden="true" />
            <p className="text-sm font-medium text-foreground">{t("sessions:git.notGitRepo")}</p>
            <p className="max-w-xs text-xs text-muted-foreground">{t("sessions:git.notGitRepoHint")}</p>
          </div>
        ) : snapshot.clean ? (
          <div className="flex h-full flex-col items-center justify-center gap-2 p-8 text-center">
            <FileCode2 className="size-6 text-muted-foreground/60" aria-hidden="true" />
            <p className="text-sm font-medium text-foreground">{t("sessions:git.cleanTitle")}</p>
            <p className="max-w-xs text-xs text-muted-foreground">{t("sessions:git.cleanHint")}</p>
          </div>
        ) : visibleFiles.length === 0 ? (
          <div className="flex h-full flex-col items-center justify-center gap-2.5 p-8 text-center">
            <Search className="size-5 text-muted-foreground/60" aria-hidden="true" />
            <p className="text-xs text-muted-foreground">
              {filterQuery.trim()
                ? t("sessions:git.noMatchingQuery", { query: filterQuery.trim() })
                : t("sessions:git.noMatchingFiles")}
            </p>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => {
                setFilterState({ resetKey: selectionResetKey, query: "", tab: "all" });
              }}
            >
              {t("sessions:git.clearFilter")}
            </Button>
          </div>
        ) : (
          <div className="space-y-2.5">
            {visibleFiles.map(file => {
              const expanded = !isPathCollapsed(file.path);
              return (
                <CollapsibleFileDiffCard
                  key={file.path}
                  file={file}
                  expanded={expanded}
                  highlighted={resolvedSelectedPath === file.path}
                  busy={busyPath === file.path}
                  confirmingDiscard={confirmDiscardPath === file.path}
                  copied={copiedPath === file.path}
                  truncatedNotice={t("sessions:git.truncated")}
                  onToggle={() => toggleCard(file.path)}
                  onStage={() => void runFileAction(file.path, "stage")}
                  onUnstage={() => void runFileAction(file.path, "unstage")}
                  onRequestDiscard={() => setConfirmDiscardPath(file.path)}
                  onConfirmDiscard={() => void runFileAction(file.path, "discard")}
                  onCancelDiscard={() => setConfirmDiscardPath(null)}
                  onAskAboutFile={() => handleAskAboutFile(file.path)}
                  onAskAboutHunk={hunk => handleAskAboutHunk(file.path, hunk)}
                  onCopyPath={() => void handleCopyPath(file.path)}
                  cardRef={node => {
                    if (node) cardRefs.current.set(file.path, node);
                    else cardRefs.current.delete(file.path);
                  }}
                />
              );
            })}
          </div>
        )}
      </div>
    </aside>
  );
}
