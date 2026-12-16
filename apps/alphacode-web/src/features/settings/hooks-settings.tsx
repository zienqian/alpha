import { useId, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  AlertTriangle,
  Check,
  Copy,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Terminal,
  Webhook,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useTranslation } from "@/i18n/react";
import { cn } from "@/lib/utils";
import {
  getHooksSettings,
  hooksSettingsQueryKey,
  type LifecycleHookEvent,
} from "./governance-api";

const HOOK_EVENTS: readonly LifecycleHookEvent[] = ["PreToolUse", "PostToolUse", "Stop"];

export function HooksSettingsSection() {
  const { t } = useTranslation();
  const headingId = useId();
  const projectSelectId = useId();
  const [selectedProjectId, setSelectedProjectId] = useState<string | undefined>(undefined);
  const [copiedPath, setCopiedPath] = useState<string | null>(null);
  const [announcement, setAnnouncement] = useState("");

  const query = useQuery({
    queryKey: hooksSettingsQueryKey(selectedProjectId),
    queryFn: ({ signal }) => getHooksSettings(signal, selectedProjectId),
    retry: false,
  });

  const data = query.data;
  const activeProjectId = selectedProjectId ?? data?.projectId;

  async function handleCopyPath(path: string) {
    try {
      await navigator.clipboard.writeText(path);
      setCopiedPath(path);
      setAnnouncement(t("settings:hooks.announcedCopied"));
      window.setTimeout(() => setCopiedPath(current => (current === path ? null : current)), 1800);
    } catch {
      // Clipboard unavailable in restricted contexts.
    }
  }

  async function handleRefresh() {
    await query.refetch();
    setAnnouncement(t("settings:hooks.announcedRefreshed"));
  }

  return (
    <section aria-labelledby={headingId} className="mt-8">
      <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2 px-0.5">
        <h2
          id={headingId}
          className="text-[0.6875rem] font-medium tracking-[0.04em] text-muted-foreground uppercase"
        >
          {t("settings:hooks.sectionTitle")}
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
                  {data.projects.map(project => (
                    <SelectItem key={project.id} value={project.id}>{project.name}</SelectItem>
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
            onClick={() => void handleRefresh()}
            className="h-7 rounded-lg px-2 text-xs text-muted-foreground hover:text-foreground"
          >
            <RefreshCw className={cn("size-3.5", query.isFetching && "motion-safe:animate-spin")} aria-hidden="true" />
            {t("settings:hooks.refresh")}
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
              <Webhook className="size-4" />
            </span>
            <div className="min-w-0 flex-1 space-y-1">
              <p className="text-[0.8125rem] leading-[1.4] font-medium text-foreground">
                {t("settings:hooks.sectionTitle")}
              </p>
              <p className="text-xs leading-[1.5] text-muted-foreground">
                {t("settings:hooks.sectionSubtitle")}
              </p>
            </div>
          </div>
        </div>

        {query.isError ? (
          <div className="flex flex-wrap items-center justify-between gap-3 p-4 sm:p-5">
            <p role="alert" className="text-xs text-status-danger">
              {t("settings:hooks.loadFailed")}
            </p>
            <Button type="button" variant="outline" size="sm" onClick={() => void query.refetch()}>
              <RefreshCw className="size-3.5" aria-hidden="true" />
              {t("settings:governance.retry")}
            </Button>
          </div>
        ) : (
          <>
            {/* Hook sources */}
            {data && data.sources.length > 0 && (
              <div className="space-y-2 p-4 sm:p-5">
                {data.sources.map(source => {
                  const statusText = !source.exists
                    ? t("settings:hooks.sourceNotFound")
                    : !source.trusted
                      ? t("settings:hooks.sourceUntrusted")
                      : t("settings:hooks.sourceLoaded", { count: source.loaded });
                  const copied = copiedPath === source.path;
                  return (
                    <div
                      key={`${source.source}:${source.path}`}
                      className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border/80 bg-background px-3 py-2 dark:bg-muted/20"
                    >
                      <div className="min-w-0 flex-1 space-y-0.5">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-xs font-medium text-foreground">
                            {source.source === "user"
                              ? t("settings:hooks.sourceUser")
                              : t("settings:hooks.sourceProject")}
                          </span>
                          <span
                            className={cn(
                              "inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 text-[0.6875rem] font-medium tabular-nums",
                              source.exists && source.trusted
                                ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
                                : source.exists && !source.trusted
                                  ? "border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300"
                                  : "border-border bg-muted/40 text-muted-foreground",
                            )}
                          >
                            {source.exists && source.trusted
                              ? <ShieldCheck className="size-3" aria-hidden="true" />
                              : source.exists && !source.trusted
                                ? <ShieldAlert className="size-3" aria-hidden="true" />
                                : null}
                            <span>{statusText}</span>
                          </span>
                        </div>
                        <p className="truncate font-mono text-[0.6875rem] text-muted-foreground" title={source.path}>
                          {source.path}
                        </p>
                      </div>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        onClick={() => void handleCopyPath(source.path)}
                        className="h-7 shrink-0 rounded-lg px-2 text-xs text-muted-foreground hover:text-foreground"
                      >
                        {copied
                          ? <Check className="size-3 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
                          : <Copy className="size-3" aria-hidden="true" />}
                        {copied ? t("settings:hooks.copiedPath") : t("settings:hooks.copyPath")}
                      </Button>
                    </div>
                  );
                })}
              </div>
            )}

            {/* Loaded hook rules grouped by event */}
            <div className="p-4 sm:p-5">
              {!data || data.hooks.length === 0 ? (
                <div className="rounded-xl border border-dashed border-border bg-background/60 p-4 text-center dark:bg-muted/10">
                  <p className="text-xs font-medium text-foreground">{t("settings:hooks.emptyTitle")}</p>
                  <p className="mt-1 text-xs leading-[1.5] text-muted-foreground">
                    {t("settings:hooks.emptyDescription")}
                  </p>
                </div>
              ) : (
                <div className="space-y-4">
                  {HOOK_EVENTS.map(event => {
                    const rules = data.hooks.filter(item => item.event === event);
                    if (rules.length === 0) return null;
                    return (
                      <div key={event} className="space-y-2">
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-mono text-xs font-medium text-foreground">{event}</span>
                          <span className="font-mono text-[0.6875rem] text-muted-foreground tabular-nums">
                            {rules.length}
                          </span>
                        </div>
                        <ul className="space-y-1.5">
                          {rules.map((rule, index) => (
                            <li
                              key={`${rule.event}-${rule.id ?? index}-${rule.command}`}
                              className="space-y-1.5 rounded-xl border border-border/80 bg-background px-3 py-2.5 dark:bg-muted/20"
                            >
                              <div className="flex flex-wrap items-center gap-1.5 text-[0.6875rem]">
                                {rule.id && (
                                  <span className="font-medium text-foreground">{rule.id}</span>
                                )}
                                {rule.event !== "Stop" && (
                                  <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-foreground">
                                    {rule.matcher ?? "*"}
                                  </code>
                                )}
                                <span className="rounded-md border border-border px-1.5 py-0.5 text-muted-foreground">
                                  {rule.source === "project"
                                    ? t("settings:governance.originProject")
                                    : t("settings:governance.originUser")}
                                </span>
                                {rule.failClosed && (
                                  <span className="inline-flex items-center gap-1 rounded-md border border-status-danger/30 bg-status-danger/10 px-1.5 py-0.5 text-status-danger">
                                    <ShieldAlert className="size-3" aria-hidden="true" />
                                    {t("settings:hooks.failClosed")}
                                  </span>
                                )}
                                {rule.timeoutMs !== undefined && (
                                  <span className="font-mono text-muted-foreground tabular-nums">
                                    {t("settings:hooks.timeoutSeconds", { seconds: Math.max(1, Math.round(rule.timeoutMs / 1000)) })}
                                  </span>
                                )}
                              </div>
                              <div className="flex items-start gap-2 font-mono text-xs text-foreground">
                                <Terminal className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                                <code className="min-w-0 flex-1 break-all">{rule.command}</code>
                              </div>
                            </li>
                          ))}
                        </ul>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            {/* Diagnostics */}
            {data && data.diagnostics.length > 0 && (
              <div className="space-y-2 p-4 sm:p-5">
                <p className="text-xs font-medium text-foreground">{t("settings:hooks.diagnosticsTitle")}</p>
                <ul className="space-y-1.5">
                  {data.diagnostics.map((diag, idx) => (
                    <li
                      key={`${diag.code}-${idx}`}
                      className="flex items-start gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-800 dark:text-amber-200"
                    >
                      <AlertTriangle className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
                      <div className="min-w-0 flex-1">
                        <code className="font-mono font-medium">{diag.code}</code>
                        {diag.detail ? <span> — {diag.detail}</span> : null}
                        <p className="mt-0.5 truncate font-mono text-[0.6875rem] opacity-80" title={diag.path}>
                          {diag.path}
                        </p>
                      </div>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </>
        )}
      </div>
    </section>
  );
}
