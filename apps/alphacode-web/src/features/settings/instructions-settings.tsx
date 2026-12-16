import { useId, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  AlertTriangle,
  BookOpen,
  Check,
  CheckCircle2,
  Copy,
  FileCode2,
  FileText,
  FolderGit2,
  Link2,
  RefreshCw,
  Sparkles,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useTranslation } from "@/i18n/react";
import { cn } from "@/lib/utils";
import {
  getInstructionsSettings,
  instructionsSettingsQueryKey,
  type ProjectInstructionSourceView,
} from "./governance-api";

function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  return `${(bytes / 1024).toFixed(1)} KiB`;
}

function sourceIcon(source: ProjectInstructionSourceView) {
  if (source.kind === "import") return <Link2 className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />;
  if (source.kind === "rule") return <FileCode2 className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />;
  if (source.kind === "nested") return <FolderGit2 className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />;
  return <FileText className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />;
}

export function InstructionsSettingsSection() {
  const { t } = useTranslation();
  const headingId = useId();
  const projectSelectId = useId();
  const [selectedProjectId, setSelectedProjectId] = useState<string | undefined>(undefined);
  const [copiedPath, setCopiedPath] = useState<string | null>(null);
  const [announcement, setAnnouncement] = useState("");

  const query = useQuery({
    queryKey: instructionsSettingsQueryKey(selectedProjectId),
    queryFn: ({ signal }) => getInstructionsSettings(signal, selectedProjectId),
    retry: false,
  });

  const data = query.data;
  const activeProjectId = selectedProjectId ?? data?.projectId;
  const project = data?.project;

  const rootAndImports = project?.sources.filter(
    s => s.kind === "root" || s.kind === "local" || s.kind === "import",
  ) ?? [];
  const rules = project?.sources.filter(s => s.kind === "rule") ?? [];

  async function handleCopyPath(path: string) {
    try {
      await navigator.clipboard.writeText(path);
      setCopiedPath(path);
      setAnnouncement(t("settings:instructions.announcedCopied"));
      window.setTimeout(() => setCopiedPath(current => (current === path ? null : current)), 1800);
    } catch {
      // Clipboard unavailable in restricted contexts.
    }
  }

  async function handleRefresh() {
    await query.refetch();
    setAnnouncement(t("settings:instructions.announcedRefreshed"));
  }

  return (
    <section aria-labelledby={headingId} className="mt-8">
      <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2 px-0.5">
        <h2
          id={headingId}
          className="text-[0.6875rem] font-medium tracking-[0.04em] text-muted-foreground uppercase"
        >
          {t("settings:instructions.sectionTitle")}
        </h2>
        <div className="flex items-center gap-2">
          {data && data.projects.length > 1 && (
            <div className="flex items-center gap-2">
              <label htmlFor={projectSelectId} className="text-[0.6875rem] text-muted-foreground">
                {t("settings:governance.projectScopeLabel")}
              </label>
              <Select value={activeProjectId ?? ""} onValueChange={value => setSelectedProjectId(value || undefined)}>
                <SelectTrigger id={projectSelectId} size="sm" className="h-7 w-44 rounded-lg text-xs">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {data.projects.map(entry => (
                    <SelectItem key={entry.id} value={entry.id}>{entry.name}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          )}
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={query.isFetching}
            aria-label={t("settings:instructions.refreshAria")}
            onClick={() => void handleRefresh()}
            className="h-7 rounded-lg px-2 text-xs text-muted-foreground hover:text-foreground"
          >
            <RefreshCw className={cn("size-3.5", query.isFetching && "motion-safe:animate-spin")} aria-hidden="true" />
            {t("settings:instructions.refresh")}
          </Button>
        </div>
      </div>

      <p role="status" className="sr-only">{announcement}</p>

      <div className="divide-y divide-separator overflow-hidden rounded-2xl border border-border bg-card">
        <div className="p-4 sm:p-5">
          <div className="flex items-start gap-3">
            <span
              aria-hidden="true"
              className="flex size-8 shrink-0 items-center justify-center rounded-lg border border-border/80 bg-background text-muted-foreground shadow-[0_1px_2px_oklch(0_0_0/0.03)] dark:bg-card"
            >
              <BookOpen className="size-4" />
            </span>
            <div className="min-w-0 flex-1 space-y-1">
              <p className="text-[0.8125rem] leading-[1.4] font-medium text-foreground">
                {t("settings:instructions.sectionTitle")}
              </p>
              <p className="text-xs leading-[1.5] text-muted-foreground">
                {t("settings:instructions.sectionSubtitle")}
              </p>
            </div>
          </div>
        </div>

        {query.isError ? (
          <div className="flex flex-wrap items-center justify-between gap-3 p-4 sm:p-5">
            <p role="alert" className="text-xs text-status-danger">
              {t("settings:instructions.loadFailed")}
            </p>
            <Button type="button" variant="outline" size="sm" onClick={() => void query.refetch()}>
              <RefreshCw className="size-3.5" aria-hidden="true" />
              {t("settings:governance.retry")}
            </Button>
          </div>
        ) : (
          <>
            {/* Global instructions file */}
            {data && (
              <div className="p-4 sm:p-5">
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border/80 bg-background px-3 py-2 dark:bg-muted/20">
                  <div className="min-w-0 flex-1 space-y-0.5">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-xs font-medium text-foreground">
                        {t("settings:instructions.globalTitle")}
                      </span>
                      <span
                        className={cn(
                          "inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 text-[0.6875rem] font-medium tabular-nums",
                          data.global.exists && data.global.bytes > 0
                            ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
                            : "border-border bg-muted/40 text-muted-foreground",
                        )}
                      >
                        {data.global.exists && data.global.bytes > 0 && (
                          <CheckCircle2 className="size-3" aria-hidden="true" />
                        )}
                        <span>
                          {!data.global.exists
                            ? t("settings:instructions.statusNotFound")
                            : data.global.bytes === 0
                              ? t("settings:instructions.statusEmpty")
                              : t("settings:instructions.statusActiveSize", { size: formatByteSize(data.global.bytes) })}
                        </span>
                      </span>
                    </div>
                    <p className="truncate font-mono text-[0.6875rem] text-muted-foreground" title={data.global.path}>
                      {data.global.path}
                    </p>
                  </div>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={() => void handleCopyPath(data.global.path)}
                    className="h-7 shrink-0 rounded-lg px-2 text-xs text-muted-foreground hover:text-foreground"
                  >
                    {copiedPath === data.global.path
                      ? <Check className="size-3 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
                      : <Copy className="size-3" aria-hidden="true" />}
                    {copiedPath === data.global.path
                      ? t("settings:instructions.copiedPath")
                      : t("settings:instructions.copyPath")}
                  </Button>
                </div>
              </div>
            )}

            {/* Project instruction files & modular rules */}
            {project && (
              <div className="space-y-4 p-4 sm:p-5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-xs font-medium text-foreground">
                    {t("settings:instructions.projectHeading", { project: project.name })}
                  </span>
                  <span className="text-[0.6875rem] text-muted-foreground tabular-nums">
                    {t("settings:instructions.budgetSummary", {
                      used: formatByteSize(project.totalActiveBytes),
                      limit: formatByteSize(project.maxBytes),
                    })}
                  </span>
                </div>

                {project.sources.length === 0 ? (
                  <div className="rounded-xl border border-dashed border-border bg-background/60 p-4 text-center dark:bg-muted/10">
                    <p className="text-xs font-medium text-foreground">{t("settings:instructions.emptyTitle")}</p>
                    <p className="mt-1 text-xs leading-[1.5] text-muted-foreground">
                      {t("settings:instructions.emptyDescription")}
                    </p>
                  </div>
                ) : (
                  <div className="space-y-4">
                    {rootAndImports.length > 0 && (
                      <div className="space-y-2">
                        <p className="text-[0.6875rem] font-medium tracking-[0.03em] text-muted-foreground uppercase">
                          {t("settings:instructions.groupFiles")}
                        </p>
                        <ul className="max-h-56 space-y-1.5 overflow-y-auto overscroll-contain">
                          {rootAndImports.map(source => (
                            <li
                              key={`${source.kind}:${source.path}`}
                              className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border/80 bg-background px-3 py-2 dark:bg-muted/20"
                            >
                              <div className="flex min-w-0 flex-1 items-center gap-2">
                                {sourceIcon(source)}
                                <div className="min-w-0 flex-1">
                                  <p className="truncate font-mono text-xs text-foreground" title={source.path}>
                                    {source.path}
                                  </p>
                                  {source.importedFrom && (
                                    <p className="truncate text-[0.6875rem] text-muted-foreground">
                                      {t("settings:instructions.importedFrom", { path: source.importedFrom })}
                                    </p>
                                  )}
                                </div>
                              </div>
                              <div className="flex items-center gap-1.5">
                                <span className="inline-flex items-center rounded-md border border-border bg-muted/50 px-1.5 py-0.5 text-[0.6875rem] font-medium text-foreground">
                                  {source.kind === "local"
                                    ? t("settings:instructions.kindLocal")
                                    : source.kind === "import"
                                      ? t("settings:instructions.kindImport")
                                      : t("settings:instructions.kindRoot")}
                                </span>
                                <span className="text-[0.6875rem] text-muted-foreground tabular-nums">
                                  {formatByteSize(source.bytes)}
                                </span>
                              </div>
                            </li>
                          ))}
                        </ul>
                      </div>
                    )}

                    {rules.length > 0 && (
                      <div className="space-y-2">
                        <p className="text-[0.6875rem] font-medium tracking-[0.03em] text-muted-foreground uppercase">
                          {t("settings:instructions.groupRules", { count: rules.length })}
                        </p>
                        <ul className="max-h-64 space-y-2 overflow-y-auto overscroll-contain">
                          {rules.map(rule => {
                            const scoped = Boolean(rule.paths && rule.paths.length > 0);
                            return (
                              <li
                                key={`rule:${rule.path}`}
                                className="space-y-1.5 rounded-xl border border-border/80 bg-background px-3 py-2.5 dark:bg-muted/20"
                              >
                                <div className="flex flex-wrap items-center justify-between gap-2">
                                  <div className="flex min-w-0 flex-1 items-center gap-2">
                                    {sourceIcon(rule)}
                                    <span className="truncate font-mono text-xs font-medium text-foreground" title={rule.path}>
                                      {rule.path}
                                    </span>
                                  </div>
                                  <div className="flex items-center gap-1.5">
                                    <span
                                      className={cn(
                                        "inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 text-[0.6875rem] font-medium",
                                        scoped
                                          ? "border-sky-500/30 bg-sky-500/10 text-sky-700 dark:text-sky-300"
                                          : "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300",
                                      )}
                                    >
                                      {scoped
                                        ? <Sparkles className="size-3" aria-hidden="true" />
                                        : <CheckCircle2 className="size-3" aria-hidden="true" />}
                                      <span>
                                        {scoped
                                          ? t("settings:instructions.ruleOnDemand")
                                          : t("settings:instructions.ruleAlwaysActive")}
                                      </span>
                                    </span>
                                    <span className="text-[0.6875rem] text-muted-foreground tabular-nums">
                                      {formatByteSize(rule.bytes)}
                                    </span>
                                  </div>
                                </div>
                                {rule.description && (
                                  <p className="text-xs leading-[1.45] text-muted-foreground">{rule.description}</p>
                                )}
                                {rule.paths && rule.paths.length > 0 && (
                                  <div className="flex flex-wrap gap-1">
                                    {rule.paths.map(glob => (
                                      <code
                                        key={glob}
                                        className="rounded-md border border-border/80 bg-muted/40 px-1.5 py-0.5 font-mono text-[0.6875rem] text-muted-foreground"
                                      >
                                        {glob}
                                      </code>
                                    ))}
                                  </div>
                                )}
                              </li>
                            );
                          })}
                        </ul>
                      </div>
                    )}
                  </div>
                )}

                {project.diagnostics.length > 0 && (
                  <div className="space-y-1.5 rounded-xl border border-amber-500/30 bg-amber-500/10 p-3">
                    <p className="flex items-center gap-1.5 text-xs font-medium text-amber-800 dark:text-amber-200">
                      <AlertTriangle className="size-3.5 shrink-0" aria-hidden="true" />
                      <span>{t("settings:instructions.diagnosticsTitle", { count: project.diagnostics.length })}</span>
                    </p>
                    <ul className="space-y-1">
                      {project.diagnostics.map((diag, idx) => (
                        <li
                          key={`${diag.code}:${diag.path}:${idx}`}
                          className="font-mono text-[0.6875rem] text-amber-900/90 dark:text-amber-100/90"
                        >
                          {diag.code} · {diag.path}
                          {diag.detail ? ` — ${diag.detail}` : ""}
                        </li>
                      ))}
                    </ul>
                  </div>
                )}

                <p className="text-[0.6875rem] leading-[1.5] text-muted-foreground">
                  {t("settings:instructions.nestedHint")}
                </p>
              </div>
            )}
          </>
        )}
      </div>
    </section>
  );
}
