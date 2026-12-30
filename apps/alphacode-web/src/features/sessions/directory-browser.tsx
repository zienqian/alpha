import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ArrowUp, Check, ChevronRight, Eye, EyeOff, Folder, FolderGit2, HardDrive, Home, LoaderCircle, Search } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useTranslation } from "@/i18n/react";
import { cn } from "@/lib/utils";
import { listDirectories, SessionApiError, type DirectoryListing, type DirectoryQuickRoot } from "./api";

interface PathSegment {
  readonly label: string;
  readonly path: string;
}

export function buildPathSegments(fullPath: string, separator: "/" | "\\"): PathSegment[] {
  if (!fullPath) return [];
  if (separator === "\\") {
    const driveMatch = /^([a-zA-Z]:\\)(.*)$/.exec(fullPath);
    if (driveMatch?.[1]) {
      const root = driveMatch[1];
      const rest = (driveMatch[2] ?? "").split("\\").filter(Boolean);
      const segments: PathSegment[] = [{ label: root, path: root }];
      let acc = root;
      for (const part of rest) {
        acc = acc.endsWith("\\") ? `${acc}${part}` : `${acc}\\${part}`;
        segments.push({ label: part, path: acc });
      }
      return segments;
    }
    if (fullPath.startsWith("\\\\")) {
      const parts = fullPath.slice(2).split("\\").filter(Boolean);
      if (parts.length >= 2) {
        const root = `\\\\${parts[0]}\\${parts[1]}`;
        const segments: PathSegment[] = [{ label: root, path: root }];
        let acc = root;
        for (const part of parts.slice(2)) {
          acc = `${acc}\\${part}`;
          segments.push({ label: part, path: acc });
        }
        return segments;
      }
    }
  }
  const parts = fullPath.split("/").filter(Boolean);
  const segments: PathSegment[] = [{ label: "/", path: "/" }];
  let acc = "";
  for (const part of parts) {
    acc = `${acc}/${part}`;
    segments.push({ label: part, path: acc });
  }
  return segments;
}

function normalizeComparablePath(value: string): string {
  const trimmed = value.trim().replace(/[\\/]+$/, "");
  return trimmed.replace(/\\/g, "/").toLowerCase();
}

export function DirectoryBrowser({
  initialPath,
  existingPaths = [],
  disabled = false,
  onSelect,
}: {
  initialPath?: string;
  existingPaths?: readonly string[];
  disabled?: boolean;
  onSelect: (path: string) => void;
}) {
  const { t } = useTranslation();
  const [listing, setListing] = useState<DirectoryListing | null>(null);
  const [loading, setLoading] = useState(true);
  const [errorCode, setErrorCode] = useState<string>();
  const [showHidden, setShowHidden] = useState(false);
  const [filter, setFilter] = useState("");
  const initialTargetRef = useRef<string | undefined>(initialPath?.trim() || undefined);
  const currentTarget = useRef<string | undefined>(initialTargetRef.current);
  const requestController = useRef<AbortController | null>(null);

  const existingSet = useMemo(
    () => new Set(existingPaths.filter(Boolean).map(normalizeComparablePath)),
    [existingPaths],
  );

  const loadDirectory = useCallback(async (
    targetPath: string | undefined,
    hidden: boolean,
    allowHomeFallback = false,
  ) => {
    requestController.current?.abort();
    const controller = new AbortController();
    requestController.current = controller;
    currentTarget.current = targetPath;
    setLoading(true);
    setErrorCode(undefined);
    try {
      const next = await listDirectories({ path: targetPath, showHidden: hidden }, controller.signal);
      if (controller.signal.aborted) return;
      currentTarget.current = next.path;
      setListing(next);
      setFilter("");
    } catch (cause) {
      if (controller.signal.aborted) return;
      if (
        allowHomeFallback &&
        targetPath &&
        cause instanceof SessionApiError &&
        (cause.code === "DIRECTORY_NOT_FOUND" || cause.code === "INVALID_DIRECTORY")
      ) {
        void loadDirectory(undefined, hidden, false);
        return;
      }
      setErrorCode(cause instanceof SessionApiError ? cause.code : "DIRECTORY_UNAVAILABLE");
    } finally {
      if (!controller.signal.aborted) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadDirectory(initialTargetRef.current, false, true);
    return () => {
      requestController.current?.abort();
    };
    // Initial mount loads once using the current path input (or home directory).
  }, [loadDirectory]);

  const segments = useMemo(
    () => (listing ? buildPathSegments(listing.path, listing.separator) : []),
    [listing],
  );

  const filteredEntries = useMemo(() => {
    if (!listing) return [];
    const query = filter.trim().toLowerCase();
    if (!query) return listing.entries;
    return listing.entries.filter(entry => entry.name.toLowerCase().includes(query));
  }, [listing, filter]);

  const errorMessage = errorCode === "PERMISSION_DENIED"
    ? t("workspace:folderBrowser.errorPermission")
    : errorCode === "DIRECTORY_NOT_FOUND"
      ? t("workspace:folderBrowser.errorNotFound")
      : errorCode
        ? t("workspace:folderBrowser.errorUnavailable")
        : undefined;

  function rootLabel(root: DirectoryQuickRoot): string {
    if (root.kind === "home") return t("workspace:folderBrowser.home");
    if (root.kind === "desktop") return t("workspace:folderBrowser.desktop");
    if (root.kind === "documents") return t("workspace:folderBrowser.documents");
    if (root.kind === "downloads") return t("workspace:folderBrowser.downloads");
    return root.label;
  }

  function handleNavigate(nextPath: string | undefined) {
    if (disabled) return;
    void loadDirectory(nextPath, showHidden, false);
  }

  function handleToggleHidden() {
    if (disabled) return;
    const nextHidden = !showHidden;
    setShowHidden(nextHidden);
    void loadDirectory(listing?.path ?? currentTarget.current, nextHidden, false);
  }

  const currentComparable = listing ? normalizeComparablePath(listing.path) : "";

  return (
    <div
      role="region"
      aria-label={t("workspace:folderBrowser.regionLabel")}
      className="overflow-hidden rounded-lg border border-border bg-background"
    >
      {listing && listing.roots.length > 0 && (
        <div className="flex flex-wrap items-center gap-1 border-b border-border/70 bg-muted/30 px-2.5 py-2">
          {listing.roots.map(root => {
            const active = normalizeComparablePath(root.path) === currentComparable;
            return (
              <button
                key={root.path}
                type="button"
                disabled={disabled || loading}
                onClick={() => handleNavigate(root.path)}
                className={cn(
                  "inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs transition-colors focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:outline-none disabled:opacity-50",
                  active
                    ? "bg-accent font-medium text-foreground"
                    : "text-muted-foreground hover:bg-accent/70 hover:text-foreground",
                )}
              >
                {root.kind === "home" ? (
                  <Home className="size-3.5 shrink-0" aria-hidden="true" />
                ) : root.kind === "drive" || root.kind === "root" ? (
                  <HardDrive className="size-3.5 shrink-0" aria-hidden="true" />
                ) : (
                  <Folder className="size-3.5 shrink-0" aria-hidden="true" />
                )}
                <span>{rootLabel(root)}</span>
              </button>
            );
          })}
        </div>
      )}

      <div className="flex items-center gap-1.5 border-b border-border/70 px-2 py-1.5">
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          disabled={disabled || loading || !listing?.parent}
          aria-label={t("workspace:folderBrowser.goUp")}
          onClick={() => { if (listing?.parent) handleNavigate(listing.parent); }}
        >
          <ArrowUp aria-hidden="true" />
        </Button>

        <nav
          aria-label={t("workspace:folderBrowser.breadcrumbs")}
          className="flex min-w-0 flex-1 items-center gap-0.5 overflow-x-auto text-xs"
        >
          {segments.map((segment, index) => {
            const isLast = index === segments.length - 1;
            return (
              <span key={segment.path} className="flex shrink-0 items-center gap-0.5">
                {index > 0 && <ChevronRight className="size-3 text-muted-foreground/60" aria-hidden="true" />}
                {isLast ? (
                  <span className="max-w-44 truncate rounded px-1.5 py-0.5 font-medium text-foreground">
                    {segment.label}
                  </span>
                ) : (
                  <button
                    type="button"
                    disabled={disabled || loading}
                    onClick={() => handleNavigate(segment.path)}
                    className="max-w-36 truncate rounded px-1.5 py-0.5 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:outline-none disabled:opacity-50"
                  >
                    {segment.label}
                  </button>
                )}
              </span>
            );
          })}
        </nav>

        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          disabled={disabled || loading}
          aria-pressed={showHidden}
          aria-label={t(showHidden ? "workspace:folderBrowser.hideHidden" : "workspace:folderBrowser.showHidden")}
          title={t(showHidden ? "workspace:folderBrowser.hideHidden" : "workspace:folderBrowser.showHidden")}
          onClick={handleToggleHidden}
        >
          {showHidden ? <Eye aria-hidden="true" /> : <EyeOff aria-hidden="true" />}
        </Button>
      </div>

      <div className="border-b border-border/60 px-2.5 py-2">
        <div className="relative">
          <Search className="pointer-events-none absolute top-1/2 start-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" aria-hidden="true" />
          <Input
            value={filter}
            onChange={event => setFilter(event.target.value)}
            onKeyDown={event => {
              if (event.key === "Enter") event.preventDefault();
            }}
            disabled={disabled || loading || !listing}
            aria-label={t("workspace:folderBrowser.filterLabel")}
            placeholder={t("workspace:folderBrowser.filterPlaceholder")}
            autoComplete="off"
            spellCheck={false}
            className="h-8 ps-8 text-xs"
          />
        </div>
      </div>

      <div className="max-h-56 overflow-y-auto p-1.5">
        {loading ? (
          <div className="flex items-center justify-center gap-2 py-8 text-xs text-muted-foreground">
            <LoaderCircle className="size-4 motion-safe:animate-spin" aria-hidden="true" />
            <span>{t("workspace:folderBrowser.loading")}</span>
          </div>
        ) : errorMessage ? (
          <div role="alert" className="space-y-2.5 px-3 py-5 text-center">
            <p className="text-xs text-status-danger">{errorMessage}</p>
            <div className="flex items-center justify-center gap-2">
              <Button type="button" variant="outline" size="xs" onClick={() => handleNavigate(currentTarget.current)}>
                {t("workspace:folderBrowser.retry")}
              </Button>
              <Button type="button" variant="ghost" size="xs" onClick={() => handleNavigate(undefined)}>
                {t("workspace:folderBrowser.backHome")}
              </Button>
            </div>
          </div>
        ) : filteredEntries.length === 0 ? (
          <p className="px-3 py-6 text-center text-xs text-muted-foreground">
            {filter.trim() ? t("workspace:folderBrowser.noMatches") : t("workspace:folderBrowser.empty")}
          </p>
        ) : (
          <ul role="list" className="space-y-0.5">
            {filteredEntries.map(entry => {
              const alreadyAdded = existingSet.has(normalizeComparablePath(entry.path));
              return (
                <li
                  key={entry.path}
                  className="group/dir-row flex items-center gap-1 rounded-md pr-1 transition-colors hover:bg-accent/70 focus-within:bg-accent/70"
                >
                  <button
                    type="button"
                    disabled={disabled}
                    onClick={() => handleNavigate(entry.path)}
                    className="flex min-w-0 flex-1 items-center gap-2 rounded-md px-2 py-1.5 text-start text-[0.8125rem] text-foreground focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:outline-none disabled:opacity-50"
                  >
                    {entry.isGitRepo ? (
                      <FolderGit2 className="size-icon shrink-0 text-primary" aria-hidden="true" />
                    ) : (
                      <Folder className="size-icon shrink-0 text-muted-foreground" aria-hidden="true" />
                    )}
                    <span className="min-w-0 flex-1 truncate">{entry.name}</span>
                    {entry.isGitRepo && (
                      <span className="sr-only">{t("workspace:folderBrowser.gitRepo")}</span>
                    )}
                    {alreadyAdded && (
                      <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-[0.6875rem] text-muted-foreground">
                        {t("workspace:folderBrowser.added")}
                      </span>
                    )}
                    <ChevronRight className="size-3.5 shrink-0 text-muted-foreground/60 opacity-0 transition-opacity group-hover/dir-row:opacity-100 group-focus-within/dir-row:opacity-100" aria-hidden="true" />
                  </button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    disabled={disabled}
                    aria-label={t("workspace:folderBrowser.selectNamed", { name: entry.name })}
                    onClick={() => onSelect(entry.path)}
                    className="h-6 shrink-0 px-2 text-xs text-muted-foreground hover:bg-background hover:text-foreground sm:opacity-0 sm:group-hover/dir-row:opacity-100 sm:group-focus-within/dir-row:opacity-100 [@media(hover:none)]:opacity-100"
                  >
                    {t("workspace:folderBrowser.select")}
                  </Button>
                </li>
              );
            })}
          </ul>
        )}
        {!loading && !errorMessage && listing?.truncated && (
          <p className="border-t border-border/50 px-2.5 pt-2 pb-1 text-[0.7rem] text-muted-foreground">
            {t("workspace:folderBrowser.truncated")}
          </p>
        )}
      </div>

      <div className="flex items-center justify-between gap-2 border-t border-border/70 bg-muted/30 px-2.5 py-2">
        <span className="min-w-0 flex-1 truncate font-mono text-[0.75rem] text-muted-foreground" title={listing?.path}>
          {listing?.path ?? ""}
        </span>
        <Button
          type="button"
          variant="secondary"
          size="xs"
          disabled={disabled || loading || !listing}
          onClick={() => { if (listing) onSelect(listing.path); }}
          className="shrink-0"
        >
          <Check className="size-3.5" aria-hidden="true" />
          {t("workspace:folderBrowser.useCurrent")}
        </Button>
      </div>
    </div>
  );
}
