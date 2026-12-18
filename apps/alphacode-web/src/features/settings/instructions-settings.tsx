import { useEffect, useId, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  FileCode2,
  FileText,
  FolderGit2,
  Link2,
  LoaderCircle,
  Sparkles,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { useTranslation } from "@/i18n/react";
import { cn } from "@/lib/utils";
import {
  getInstructionsSettings,
  instructionsSettingsQueryKey,
  saveGlobalInstructions,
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

export function InstructionsSettingsSection({ projectId }: { projectId?: string } = {}) {
  const { t } = useTranslation();
  const client = useQueryClient();
  const headingId = useId();
  const editorId = useId();
  const isProjectScope = Boolean(projectId);
  const [draft, setDraft] = useState("");
  const [syncedContent, setSyncedContent] = useState<string | undefined>(undefined);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [saveError, setSaveError] = useState(false);

  const query = useQuery({
    queryKey: instructionsSettingsQueryKey(projectId),
    queryFn: ({ signal }) => getInstructionsSettings(signal, projectId),
    retry: false,
  });

  const data = query.data;
  const serverContent = data?.global.content ?? "";

  useEffect(() => {
    if (!data || isProjectScope) return;
    if (syncedContent === undefined) {
      setDraft(serverContent);
      setSyncedContent(serverContent);
    }
  }, [data, isProjectScope, serverContent, syncedContent]);

  const dirty = syncedContent !== undefined && draft !== syncedContent;

  async function handleSave() {
    if (saving || !dirty) return;
    setSaving(true);
    setSaveError(false);
    setSaved(false);
    try {
      const updated = await saveGlobalInstructions(draft);
      client.setQueryData(instructionsSettingsQueryKey(projectId), updated);
      const nextContent = updated.global.content ?? draft;
      setDraft(nextContent);
      setSyncedContent(nextContent);
      setSaved(true);
      window.setTimeout(() => setSaved(false), 1800);
    } catch {
      setSaveError(true);
    } finally {
      setSaving(false);
    }
  }

  const project = data?.project;
  const rootAndImports = project?.sources.filter(
    s => s.kind === "root" || s.kind === "local" || s.kind === "import",
  ) ?? [];
  const rules = project?.sources.filter(s => s.kind === "rule") ?? [];

  return (
    <section aria-labelledby={headingId} className="min-w-0">
      <div className="mb-2.5 flex items-center justify-between gap-3">
        <h2
          id={headingId}
          className="text-[0.9375rem] leading-6 font-semibold tracking-[-0.01em] text-foreground"
        >
          {isProjectScope ? t("settings:instructions.projectSectionTitle") : t("settings:instructions.sectionTitle")}
        </h2>
        {!isProjectScope && (
          <div className="flex items-center gap-2">
            {saved && (
              <span role="status" className="inline-flex items-center gap-1 text-xs text-status-success">
                <Check className="size-3.5" aria-hidden="true" />
                {t("settings:instructions.saved")}
              </span>
            )}
            <Button
              type="button"
              size="sm"
              variant={dirty ? "default" : "secondary"}
              disabled={!dirty || saving || query.isPending}
              onClick={() => void handleSave()}
              className="h-7 rounded-lg px-2.5 text-xs"
            >
              {saving && <LoaderCircle className="size-3 animate-spin" aria-hidden="true" />}
              {t("settings:instructions.save")}
            </Button>
          </div>
        )}
      </div>

      <div className="divide-y divide-separator overflow-hidden rounded-xl border border-border/85 bg-card">
        {query.isError ? (
          <div className="flex flex-wrap items-center justify-between gap-3 p-4 sm:p-5">
            <p role="alert" className="text-xs text-status-danger">
              {t("settings:instructions.loadFailed")}
            </p>
            <Button type="button" variant="outline" size="sm" onClick={() => void query.refetch()}>
              {t("settings:governance.retry")}
            </Button>
          </div>
        ) : !isProjectScope ? (
          <div className="p-3.5 sm:p-4">
            <label htmlFor={editorId} className="sr-only">
              {t("settings:instructions.sectionTitle")}
            </label>
            <textarea
              id={editorId}
              rows={5}
              value={draft}
              disabled={query.isPending || saving}
              placeholder={t("settings:instructions.editorPlaceholder")}
              onChange={event => {
                setDraft(event.target.value);
                if (saved) setSaved(false);
                if (saveError) setSaveError(false);
              }}
              className="min-h-28 w-full resize-y rounded-lg border border-border/80 bg-background px-3 py-2.5 text-[0.8125rem] leading-relaxed text-foreground outline-none placeholder:text-muted-foreground/70 focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/25 disabled:opacity-60 dark:bg-muted/20"
            />
            {saveError && (
              <p role="alert" className="mt-2 text-xs text-status-danger">
                {t("settings:instructions.saveFailed")}
              </p>
            )}
          </div>
        ) : project ? (
          <div className="space-y-4 p-4 sm:p-5">
            {project.sources.length === 0 ? (
              <p className="py-2 text-center text-xs text-muted-foreground">
                {t("settings:instructions.emptyTitle")}
              </p>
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
                                      ? "border-border bg-muted text-foreground"
                                      : "border-status-success-border bg-status-success-bg text-status-success",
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
              <div className="space-y-1.5 rounded-xl border border-status-warning-border bg-status-warning-bg p-3">
                <p className="flex items-center gap-1.5 text-xs font-medium text-status-warning">
                  <AlertTriangle className="size-3.5 shrink-0" aria-hidden="true" />
                  <span>{t("settings:instructions.diagnosticsTitle", { count: project.diagnostics.length })}</span>
                </p>
                <ul className="space-y-1">
                  {project.diagnostics.map((diag, idx) => (
                    <li
                      key={`${diag.code}:${diag.path}:${idx}`}
                      className="font-mono text-[0.6875rem] text-status-warning/90"
                    >
                      {diag.code} · {diag.path}
                      {diag.detail ? ` — ${diag.detail}` : ""}
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        ) : null}
      </div>
    </section>
  );
}
