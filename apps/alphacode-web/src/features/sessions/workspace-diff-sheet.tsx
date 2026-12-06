import { useEffect, useMemo, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  ChevronDown,
  ChevronRight,
  FileCode2,
  FileDiff,
  GitBranch,
  GitCompareArrows,
  PanelRight,
  RefreshCw,
  X,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Skeleton } from "@/components/ui/skeleton";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useTranslation } from "@/i18n/react";
import { cn } from "@/lib/utils";
import { useSharedWorkspace } from "./workspace-state";
import {
  getWorkspaceGitSnapshot,
  type GitChangedFile,
  type GitFileStatus,
  type GitScope,
} from "./git-api";

const GIT_HEADER_LINE_RE = /^(?:diff --git |index |--- |\+\+\+ |(?:new|deleted|old) (?:file )?mode |similarity index |(?:rename|copy) (?:from|to) )/;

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

function extractCleanPatchLines(diff: string): string[] {
  if (!diff) return [];
  const raw = diff.split(/\r?\n/);
  const cleaned: string[] = [];
  let inBody = false;
  for (const line of raw) {
    if (!inBody) {
      if (GIT_HEADER_LINE_RE.test(line)) continue;
      inBody = true;
    }
    cleaned.push(line);
  }
  while (cleaned.length > 0 && cleaned[cleaned.length - 1] === "") {
    cleaned.pop();
  }
  return cleaned;
}

function diffLineClass(line: string): string {
  if (line.startsWith("@@")) return "bg-muted/60 py-1 text-[11px] text-muted-foreground";
  if (line.startsWith("+")) return "bg-status-success-bg/70 text-status-success";
  if (line.startsWith("-")) return "bg-status-danger-bg/70 text-status-danger";
  return "text-foreground/90";
}

function StatusDot({ status }: { status: GitFileStatus }) {
  return (
    <span
      aria-hidden="true"
      className={cn(
        "inline-block size-1.5 shrink-0 rounded-full",
        status === "deleted"
          ? "bg-status-danger"
          : status === "added" || status === "untracked"
            ? "bg-status-success"
            : "bg-status-warning",
      )}
    />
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
  const localSession = shared.localSessions.find(item => item.id === activeSessionId);
  const scope: GitScope | undefined = localSession
    ? (localSession.folderId ? { kind: "project", id: localSession.folderId } : undefined)
    : (activeSessionId ? { kind: "session", id: activeSessionId } : undefined);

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
                  "text-muted-foreground hover:text-foreground",
                  summaryOpen && "bg-accent text-foreground",
                )}
              >
                <GitCompareArrows className="size-icon" aria-hidden="true" />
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
            onClick={() => shared.setDiffSheetOpen(previous => !previous)}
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
  truncatedNotice,
  onToggle,
  cardRef,
}: {
  file: GitChangedFile;
  expanded: boolean;
  highlighted: boolean;
  truncatedNotice?: string;
  onToggle: () => void;
  cardRef?: (node: HTMLDivElement | null) => void;
}) {
  const { t } = useTranslation();
  const { dir, name } = splitFilePath(file.path);
  const lines = useMemo(() => extractCleanPatchLines(file.diff), [file.diff]);

  return (
    <div
      ref={cardRef}
      className={cn(
        "overflow-hidden rounded-xl border border-border/80 bg-card transition-shadow",
        highlighted && "border-foreground/25 shadow-xs",
      )}
    >
      <button
        type="button"
        aria-expanded={expanded}
        onClick={onToggle}
        className="flex w-full items-center gap-2 px-3 py-2 text-left text-xs transition-colors hover:bg-accent/50"
      >
        {expanded
          ? <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
          : <ChevronRight className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />}
        <StatusDot status={file.status} />
        <span className="min-w-0 flex-1 truncate" title={file.path}>
          <span className="font-medium text-foreground">{name}</span>
          {dir && <span className="ms-1.5 text-muted-foreground">{dir}</span>}
        </span>
        <span className="inline-flex shrink-0 items-center gap-1.5 text-[11.5px] font-medium tabular-nums">
          {file.additions > 0 && <span className="text-status-success">{`+${file.additions}`}</span>}
          {file.deletions > 0 && <span className="text-status-danger">{`-${file.deletions}`}</span>}
        </span>
      </button>

      {expanded && (
        <div className="border-t border-separator/70 bg-background/60">
          {lines.length === 0 ? (
            <div className="px-3.5 py-4 text-center text-xs text-muted-foreground">
              {t("sessions:git.noPatchPreview")}
            </div>
          ) : (
            <div className="overflow-x-auto font-mono text-[11.5px] leading-[1.6]">
              <div className="min-w-fit py-1.5">
                {lines.map((line, index) => (
                  <div key={index} className={cn("whitespace-pre px-3.5", diffLineClass(line))}>
                    {line || " "}
                  </div>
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
    </div>
  );
}

/**
 * Docked right-hand Changes & Diff sidebar panel (Codex-style tab header + floating pill toolbar + collapsible file cards).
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
  const [collapsedPaths, setCollapsedPaths] = useState<ReadonlySet<string>>(() => new Set());
  const cardRefs = useRef<Map<string, HTMLDivElement>>(new Map());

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

  const snapshot = query.data;
  const files = snapshot?.files ?? [];

  // When a file is explicitly chosen from the Changes summary popover, ensure it is expanded and scrolled into view.
  useEffect(() => {
    if (!open || !selectedPath) return;
    setCollapsedPaths(previous => {
      if (!previous.has(selectedPath)) return previous;
      const next = new Set(previous);
      next.delete(selectedPath);
      return next;
    });
    const node = cardRefs.current.get(selectedPath);
    if (node && typeof node.scrollIntoView === "function") {
      node.scrollIntoView({ block: "nearest", behavior: "smooth" });
    }
  }, [open, selectedPath, files.length]);

  const toggleCard = (filePath: string) => {
    const willExpand = collapsedPaths.has(filePath);
    setCollapsedPaths(previous => {
      const next = new Set(previous);
      if (willExpand) next.delete(filePath);
      else next.add(filePath);
      return next;
    });
    if (willExpand) onSelectPath(filePath);
    else if (selectedPath === filePath) onSelectPath(null);
  };

  if (!open) return null;

  return (
    <aside
      aria-label={t("sessions:git.title")}
      className="fixed inset-y-0 end-0 z-40 flex h-full w-full max-w-md flex-col border-s border-separator bg-background shadow-(--shadow-overlay) md:static md:z-auto md:w-[440px] md:max-w-none md:shrink-0 md:shadow-none xl:w-[500px]"
    >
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

      {/* Minimal branch + diff stats strip */}
      <div className="flex shrink-0 flex-wrap items-center gap-2 px-3 py-2.5">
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

      {/* Main diff body — single smooth scrollable column of collapsible file cards */}
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-3 pb-4">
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
        ) : (
          <div className="space-y-2.5">
            {files.map(file => {
              const expanded = !collapsedPaths.has(file.path);
              return (
                <CollapsibleFileDiffCard
                  key={file.path}
                  file={file}
                  expanded={expanded}
                  highlighted={selectedPath === file.path}
                  truncatedNotice={t("sessions:git.truncated")}
                  onToggle={() => toggleCard(file.path)}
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
