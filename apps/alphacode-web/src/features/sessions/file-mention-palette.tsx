import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import {
  File,
  FileCode2,
  FileImage,
  FileJson,
  FileText,
  LoaderCircle,
} from "lucide-react";
import { Popover, PopoverAnchor, PopoverContent } from "@/components/ui/popover";
import { useTranslation } from "@/i18n/react";
import { cn } from "@/lib/utils";
import {
  searchWorkspaceFiles,
  type WorkspaceFileEntry,
  type WorkspaceFileGitStatus,
  type WorkspaceFileScope,
} from "./file-mention-api";

export interface FileMentionQueryMatch {
  readonly query: string;
  readonly replaceLength: number;
  readonly token: string;
}

/** Detect an active @file mention immediately before the cursor, ignoring email addresses. */
export function extractFileMentionQuery(textBeforeCursor: string): FileMentionQueryMatch | null {
  const match = /(?:^|[\s([{"'（【「])@([^\s@]*)$/.exec(textBeforeCursor);
  if (!match) return null;
  const query = match[1] ?? "";
  return {
    query,
    replaceLength: query.length + 1,
    token: `@${query}`,
  };
}

export function formatMentionInsertion(path: string): string {
  return /\s/.test(path) ? `@"${path}" ` : `@${path} `;
}

export function splitFilePath(path: string): {
  readonly fileName: string;
  readonly directory: string;
  readonly fileNameOffset: number;
} {
  const slashIndex = path.lastIndexOf("/");
  if (slashIndex < 0) {
    return { fileName: path, directory: "", fileNameOffset: 0 };
  }
  return {
    fileName: path.slice(slashIndex + 1),
    directory: path.slice(0, slashIndex),
    fileNameOffset: slashIndex + 1,
  };
}

export interface HighlightSegment {
  readonly text: string;
  readonly matched: boolean;
}

export function buildHighlightSegments(
  text: string,
  matchIndices: readonly number[] | undefined,
  baseOffset = 0,
): HighlightSegment[] {
  if (!text) return [];
  if (!matchIndices?.length) return [{ text, matched: false }];
  const matchedSet = new Set<number>();
  const endOffset = baseOffset + text.length;
  for (const index of matchIndices) {
    if (index >= baseOffset && index < endOffset) {
      matchedSet.add(index - baseOffset);
    }
  }
  if (matchedSet.size === 0) return [{ text, matched: false }];

  const segments: HighlightSegment[] = [];
  let current = "";
  let currentMatched = matchedSet.has(0);
  for (let i = 0; i < text.length; i++) {
    const isMatched = matchedSet.has(i);
    if (isMatched !== currentMatched && current) {
      segments.push({ text: current, matched: currentMatched });
      current = "";
    }
    currentMatched = isMatched;
    current += text[i];
  }
  if (current) segments.push({ text: current, matched: currentMatched });
  return segments;
}

export function gitStatusBadgeLetter(status: WorkspaceFileGitStatus): string {
  switch (status) {
    case "modified": return "M";
    case "added": return "A";
    case "renamed": return "R";
    case "untracked": return "U";
  }
}

function gitStatusToneClass(status: WorkspaceFileGitStatus): string {
  switch (status) {
    case "modified":
      return "border-status-warning-border bg-status-warning-bg text-status-warning";
    case "added":
    case "untracked":
      return "border-status-success-border bg-status-success-bg text-status-success";
    case "renamed":
      return "border-border bg-muted text-foreground";
  }
}

const CODE_EXTENSIONS = new Set([
  "ts", "tsx", "js", "jsx", "mjs", "cjs", "py", "go", "rs", "java", "kt",
  "c", "cc", "cpp", "h", "hpp", "cs", "rb", "php", "swift", "sh", "bash",
  "zsh", "ps1", "css", "scss", "less", "html", "vue", "svelte", "sql", "graphql",
]);
const DATA_EXTENSIONS = new Set(["json", "jsonc", "yaml", "yml", "toml", "xml"]);
const IMAGE_EXTENSIONS = new Set(["png", "jpg", "jpeg", "gif", "webp", "svg", "ico", "avif"]);
const TEXT_EXTENSIONS = new Set(["md", "mdx", "txt", "rst", "env", "gitignore", "lock", "csv"]);

function FileKindIcon({ path }: { path: string }) {
  const iconClass = "size-4 shrink-0 text-muted-foreground";
  const dot = path.lastIndexOf(".");
  const ext = dot >= 0 ? path.slice(dot + 1).toLowerCase() : "";
  if (CODE_EXTENSIONS.has(ext)) return <FileCode2 className={iconClass} aria-hidden="true" />;
  if (DATA_EXTENSIONS.has(ext)) return <FileJson className={iconClass} aria-hidden="true" />;
  if (IMAGE_EXTENSIONS.has(ext)) return <FileImage className={iconClass} aria-hidden="true" />;
  if (TEXT_EXTENSIONS.has(ext)) return <FileText className={iconClass} aria-hidden="true" />;
  return <File className={iconClass} aria-hidden="true" />;
}

function HighlightedText({
  text,
  matchIndices,
  baseOffset = 0,
}: {
  text: string;
  matchIndices?: readonly number[];
  baseOffset?: number;
}) {
  const segments = buildHighlightSegments(text, matchIndices, baseOffset);
  return (
    <>
      {segments.map((segment, idx) =>
        segment.matched ? (
          <mark
            key={idx}
            className="rounded-xs bg-foreground/12 px-0 font-semibold text-foreground dark:bg-foreground/20"
          >
            {segment.text}
          </mark>
        ) : (
          <span key={idx}>{segment.text}</span>
        ),
      )}
    </>
  );
}

export interface UseFileMentionPaletteOptions {
  readonly scope?: WorkspaceFileScope;
  readonly textBeforeCursor: string;
  readonly inCode: boolean;
  readonly suppressed: boolean;
  readonly onSelectFile: (entry: WorkspaceFileEntry, match: FileMentionQueryMatch) => void;
}

export function useFileMentionPalette(options: UseFileMentionPaletteOptions) {
  const { scope, textBeforeCursor, inCode, suppressed, onSelectFile } = options;
  const mention = !suppressed && !inCode && scope ? extractFileMentionQuery(textBeforeCursor) : null;
  const textStateRef = useRef({ text: textBeforeCursor, revision: 0 });
  if (textStateRef.current.text !== textBeforeCursor) {
    textStateRef.current = { text: textBeforeCursor, revision: textStateRef.current.revision + 1 };
  }
  const textRevision = textStateRef.current.revision;
  const [dismissedRevision, setDismissedRevision] = useState<number | null>(null);
  const open = mention !== null && dismissedRevision !== textRevision;

  const query = mention?.query ?? "";
  const activeIndexKey = `${scope?.kind ?? ""}:${scope?.id ?? ""}:${query}`;
  const [activeIndexState, setActiveIndexState] = useState<{ key: string; index: number }>({
    key: activeIndexKey,
    index: 0,
  });
  const activeIndex = activeIndexState.key === activeIndexKey ? activeIndexState.index : 0;
  const setActiveIndex = useCallback((next: number | ((previous: number) => number)) => {
    setActiveIndexState(previous => {
      const current = previous.key === activeIndexKey ? previous.index : 0;
      const resolved = typeof next === "function" ? next(current) : next;
      return { key: activeIndexKey, index: resolved };
    });
  }, [activeIndexKey]);

  const searchQuery = useQuery({
    queryKey: ["workspace-files", scope?.kind, scope?.id, query],
    queryFn: ({ signal }) => searchWorkspaceFiles(scope!, { query, limit: 24, signal }),
    enabled: open && Boolean(scope),
    staleTime: 4_000,
    placeholderData: keepPreviousData,
    retry: false,
  });

  const files = useMemo(
    () => (open ? (searchQuery.data?.files ?? []) : []),
    [open, searchQuery.data?.files],
  );
  const totalIndexed = searchQuery.data?.totalIndexed ?? 0;
  const loading = open && searchQuery.isPending && files.length === 0;
  const fetching = open && searchQuery.isFetching;
  const error = open && searchQuery.isError;

  const safeActiveIndex = files.length === 0 ? 0 : Math.min(activeIndex, files.length - 1);

  const dismiss = useCallback(() => {
    setDismissedRevision(textRevision);
  }, [textRevision]);

  const selectFile = useCallback((entry: WorkspaceFileEntry) => {
    if (!mention) return;
    setDismissedRevision(null);
    onSelectFile(entry, mention);
  }, [mention, onSelectFile]);

  const handleKeyDown = useCallback((event: KeyboardEvent): boolean => {
    if (!open || !mention) return false;
    if (event.key === "Escape") {
      event.preventDefault();
      dismiss();
      return true;
    }
    if (event.key === "ArrowDown") {
      if (files.length === 0) return false;
      event.preventDefault();
      setActiveIndex(prev => (prev + 1) % files.length);
      return true;
    }
    if (event.key === "ArrowUp") {
      if (files.length === 0) return false;
      event.preventDefault();
      setActiveIndex(prev => (prev - 1 + files.length) % files.length);
      return true;
    }
    if (event.key === "Enter" && !event.shiftKey && !event.altKey && !event.metaKey && !event.ctrlKey) {
      const selected = files[safeActiveIndex];
      if (!selected) return false;
      event.preventDefault();
      selectFile(selected);
      return true;
    }
    if (event.key === "Tab" && !event.shiftKey) {
      const selected = files[safeActiveIndex];
      if (!selected) return false;
      event.preventDefault();
      selectFile(selected);
      return true;
    }
    return false;
  }, [open, mention, files, safeActiveIndex, setActiveIndex, dismiss, selectFile]);

  return {
    open,
    query,
    files,
    totalIndexed,
    loading,
    fetching,
    error,
    activeIndex: safeActiveIndex,
    setActiveIndex,
    dismiss,
    selectFile,
    handleKeyDown,
  };
}

export function FileMentionPalette({
  open,
  query,
  files,
  totalIndexed,
  loading,
  fetching,
  error,
  activeIndex,
  onDismiss,
  onHover,
  onSelect,
}: {
  open: boolean;
  query: string;
  files: readonly WorkspaceFileEntry[];
  totalIndexed: number;
  loading: boolean;
  fetching: boolean;
  error: boolean;
  activeIndex: number;
  onDismiss?: () => void;
  onHover: (index: number) => void;
  onSelect: (entry: WorkspaceFileEntry) => void;
}) {
  const { t } = useTranslation();
  const activeRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    if (open && activeRef.current && typeof activeRef.current.scrollIntoView === "function") {
      activeRef.current.scrollIntoView({ block: "nearest" });
    }
  }, [open, activeIndex]);

  const showGrouped = !query.trim() && files.some(f => Boolean(f.gitStatus)) && files.some(f => !f.gitStatus);
  const modifiedRows = showGrouped
    ? files.map((file, index) => ({ file, index })).filter(({ file }) => Boolean(file.gitStatus))
    : [];
  const otherRows = showGrouped
    ? files.map((file, index) => ({ file, index })).filter(({ file }) => !file.gitStatus)
    : files.map((file, index) => ({ file, index }));

  const statusAnnouncement = !open
    ? ""
    : loading
      ? t("sessions:mention.loading")
      : error
        ? t("sessions:mention.error")
        : files.length === 0
          ? t("sessions:mention.empty", { query })
          : t("sessions:mention.resultCount", { count: files.length });

  const renderRow = (entry: WorkspaceFileEntry, index: number) => {
    const active = index === activeIndex;
    const { fileName, directory, fileNameOffset } = splitFilePath(entry.path);
    const statusLabel = entry.gitStatus ? t(`sessions:mention.status.${entry.gitStatus}`) : undefined;

    const accessibleName = [fileName, directory, statusLabel].filter(Boolean).join(" ");

    return (
      <button
        key={entry.path}
        ref={active ? activeRef : undefined}
        type="button"
        role="option"
        aria-label={accessibleName}
        aria-selected={active}
        onMouseDown={event => event.preventDefault()}
        onMouseEnter={() => onHover(index)}
        onClick={() => onSelect(entry)}
        className={cn(
          "flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left text-[13px] leading-snug transition-colors",
          active ? "bg-accent text-accent-foreground" : "text-foreground hover:bg-accent/60",
        )}
      >
        <FileKindIcon path={entry.path} />
        <span className="shrink-0 font-medium text-foreground">
          <HighlightedText text={fileName} matchIndices={entry.matchIndices} baseOffset={fileNameOffset} />
        </span>
        {directory && (
          <span className="min-w-0 flex-1 truncate font-mono text-xs text-muted-foreground" title={entry.path}>
            <HighlightedText text={directory} matchIndices={entry.matchIndices} baseOffset={0} />
          </span>
        )}
        {!directory && <span className="min-w-0 flex-1" aria-hidden="true" />}
        {entry.gitStatus && statusLabel && (
          <span
            title={statusLabel}
            className={cn(
              "inline-flex shrink-0 items-center gap-1 rounded-md border px-1.5 py-0.5 text-[11px] leading-none font-medium tabular-nums",
              gitStatusToneClass(entry.gitStatus),
            )}
          >
            <span aria-hidden="true">{gitStatusBadgeLetter(entry.gitStatus)}</span>
            <span className="sr-only">{statusLabel}</span>
          </span>
        )}
      </button>
    );
  };

  return (
    <>
      <span className="sr-only" role="status" aria-live="polite">
        {statusAnnouncement}
      </span>
      <Popover open={open} onOpenChange={next => { if (!next) onDismiss?.(); }}>
        <PopoverAnchor asChild>
          <div className="pointer-events-none absolute inset-0" aria-hidden="true" />
        </PopoverAnchor>
        {open && (
          <PopoverContent
            side="top"
            align="start"
            sideOffset={8}
            collisionPadding={8}
            onOpenAutoFocus={event => event.preventDefault()}
            onCloseAutoFocus={event => event.preventDefault()}
            onInteractOutside={event => event.preventDefault()}
            className="w-(--radix-popover-trigger-width) max-w-[calc(100vw-24px)] rounded-2xl p-1.5"
          >
            <div role="listbox" aria-label={t("sessions:mention.ariaLabel")}>
              <div className="flex items-center justify-between gap-2 px-2.5 pt-1 pb-1 text-xs text-muted-foreground">
                <span className="font-medium">{t("sessions:mention.heading")}</span>
                <span className="inline-flex items-center gap-1.5 tabular-nums">
                  {fetching && <LoaderCircle className="size-3 motion-safe:animate-spin" aria-hidden="true" />}
                  {totalIndexed > 0 && (
                    <span>{t("sessions:mention.indexedCount", { shown: files.length, total: totalIndexed })}</span>
                  )}
                </span>
              </div>
              <div className="max-h-72 overflow-y-auto overscroll-contain">
                {loading ? (
                  <p className="px-2.5 py-5 text-center text-xs text-muted-foreground">
                    {t("sessions:mention.loading")}
                  </p>
                ) : error ? (
                  <p className="px-2.5 py-5 text-center text-xs text-status-danger">
                    {t("sessions:mention.error")}
                  </p>
                ) : files.length === 0 ? (
                  <p className="px-2.5 py-5 text-center text-xs text-muted-foreground">
                    {query.trim()
                      ? t("sessions:mention.empty", { query: query.trim() })
                      : t("sessions:mention.emptyWorkspace")}
                  </p>
                ) : showGrouped ? (
                  <div className="space-y-1.5">
                    <div>
                      <div className="px-2.5 pt-1 pb-1 text-xs font-medium text-muted-foreground">
                        {t("sessions:mention.modifiedHeading")}
                      </div>
                      <div className="space-y-0.5">
                        {modifiedRows.map(({ file, index }) => renderRow(file, index))}
                      </div>
                    </div>
                    <div className="border-t border-separator/80 pt-1.5">
                      <div className="px-2.5 pt-1 pb-1 text-xs font-medium text-muted-foreground">
                        {t("sessions:mention.filesHeading")}
                      </div>
                      <div className="space-y-0.5">
                        {otherRows.map(({ file, index }) => renderRow(file, index))}
                      </div>
                    </div>
                  </div>
                ) : (
                  <div className="space-y-0.5">
                    {otherRows.map(({ file, index }) => renderRow(file, index))}
                  </div>
                )}
              </div>
            </div>
          </PopoverContent>
        )}
      </Popover>
    </>
  );
}
