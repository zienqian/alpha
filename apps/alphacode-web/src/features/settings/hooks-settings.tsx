import { useId, useState, type FormEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertTriangle,
  LoaderCircle,
  Plus,
  ShieldAlert,
  Terminal,
  Trash2,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { useTranslation } from "@/i18n/react";
import {
  addUserHook,
  getHooksSettings,
  hooksSettingsQueryKey,
  removeUserHook,
  type HooksSettingsRule,
  type LifecycleHookEvent,
} from "./governance-api";

const HOOK_EVENTS: readonly LifecycleHookEvent[] = ["PreToolUse", "PostToolUse", "Stop"];

function isHookEvent(value: string): value is LifecycleHookEvent {
  return value === "PreToolUse" || value === "PostToolUse" || value === "Stop";
}

export function HooksSettingsSection({ projectId }: { projectId?: string } = {}) {
  const { t } = useTranslation();
  const client = useQueryClient();
  const headingId = useId();
  const eventId = useId();
  const matcherId = useId();
  const commandId = useId();
  const failClosedId = useId();
  const isProjectScope = Boolean(projectId);
  const targetSource = isProjectScope ? "project" : "user";

  const [dialogOpen, setDialogOpen] = useState(false);
  const [hookEvent, setHookEvent] = useState<LifecycleHookEvent>("PreToolUse");
  const [matcher, setMatcher] = useState("");
  const [command, setCommand] = useState("");
  const [failClosed, setFailClosed] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [removingKey, setRemovingKey] = useState<string | null>(null);

  const query = useQuery({
    queryKey: hooksSettingsQueryKey(projectId),
    queryFn: ({ signal }) => getHooksSettings(signal, projectId),
    retry: false,
  });

  const data = query.data;
  const excludedPaths = new Set(
    data?.sources.filter(source => source.source !== targetSource).map(source => source.path) ?? [],
  );
  const scopedHooks = data?.hooks.filter(hook => hook.source === targetSource) ?? [];
  const scopedDiagnostics = data?.diagnostics.filter(diag => !excludedPaths.has(diag.path)) ?? [];

  function openAddDialog() {
    setHookEvent("PreToolUse");
    setMatcher("");
    setCommand("");
    setFailClosed(false);
    setFormError(null);
    setDialogOpen(true);
  }

  async function handleAddSubmit(event: FormEvent) {
    event.preventDefault();
    if (saving) return;
    const trimmedCommand = command.trim();
    if (!trimmedCommand) {
      setFormError(t("settings:hooks.errorCommandRequired"));
      return;
    }
    setSaving(true);
    setFormError(null);
    try {
      const updated = await addUserHook({
        event: hookEvent,
        ...(hookEvent !== "Stop" && matcher.trim() ? { matcher: matcher.trim() } : {}),
        command: trimmedCommand,
        ...(failClosed ? { failClosed: true } : {}),
      });
      client.setQueryData(hooksSettingsQueryKey(projectId), updated);
      setDialogOpen(false);
    } catch {
      setFormError(t("settings:hooks.saveFailed"));
    } finally {
      setSaving(false);
    }
  }

  async function handleRemove(rule: HooksSettingsRule, key: string) {
    if (removingKey) return;
    setRemovingKey(key);
    try {
      const updated = await removeUserHook({
        event: rule.event,
        matcher: rule.matcher,
        command: rule.command,
      });
      client.setQueryData(hooksSettingsQueryKey(projectId), updated);
    } finally {
      setRemovingKey(null);
    }
  }

  return (
    <section aria-labelledby={headingId} className="min-w-0">
      <div className="mb-2.5 flex items-center justify-between gap-3">
        <h2
          id={headingId}
          className="text-[0.9375rem] leading-6 font-semibold tracking-[-0.01em] text-foreground"
        >
          {isProjectScope ? t("settings:hooks.projectSectionTitle") : t("settings:hooks.sectionTitle")}
        </h2>
        {!isProjectScope && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={openAddDialog}
            className="h-7 shrink-0 rounded-lg px-2.5 text-xs"
          >
            <Plus className="size-3.5" aria-hidden="true" />
            {t("settings:hooks.addHook")}
          </Button>
        )}
      </div>

      <div className="divide-y divide-separator overflow-hidden rounded-xl border border-border/85 bg-card">
        {query.isError ? (
          <div className="flex flex-wrap items-center justify-between gap-3 p-4 sm:p-5">
            <p role="alert" className="text-xs text-status-danger">
              {t("settings:hooks.loadFailed")}
            </p>
            <Button type="button" variant="outline" size="sm" onClick={() => void query.refetch()}>
              {t("settings:governance.retry")}
            </Button>
          </div>
        ) : (
          <>
            {scopedHooks.length === 0 ? (
              <div className="px-4 py-6 text-center sm:px-5">
                <p className="text-xs text-muted-foreground">
                  {isProjectScope ? t("settings:hooks.projectEmptyTitle") : t("settings:hooks.emptyTitle")}
                </p>
              </div>
            ) : (
              <div className="space-y-4 p-4 sm:p-5">
                {HOOK_EVENTS.map(event => {
                  const rules = scopedHooks.filter(item => item.event === event);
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
                        {rules.map((rule, index) => {
                          const rowKey = `${rule.event}-${rule.id ?? index}-${rule.command}`;
                          return (
                            <li
                              key={rowKey}
                              className="flex items-start justify-between gap-2 rounded-xl border border-border/80 bg-background px-3 py-2.5 dark:bg-muted/20"
                            >
                              <div className="min-w-0 flex-1 space-y-1.5">
                                <div className="flex flex-wrap items-center gap-1.5 text-[0.6875rem]">
                                  {rule.id && (
                                    <span className="font-medium text-foreground">{rule.id}</span>
                                  )}
                                  {rule.event !== "Stop" && (
                                    <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-foreground">
                                      {rule.matcher ?? "*"}
                                    </code>
                                  )}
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
                              </div>
                              {!isProjectScope && (
                                <Button
                                  type="button"
                                  variant="ghost"
                                  size="icon-xs"
                                  disabled={Boolean(removingKey)}
                                  aria-label={t("settings:hooks.removeAria", { command: rule.command })}
                                  onClick={() => void handleRemove(rule, rowKey)}
                                  className="shrink-0 text-muted-foreground hover:text-status-danger"
                                >
                                  <Trash2 className="size-3.5" aria-hidden="true" />
                                </Button>
                              )}
                            </li>
                          );
                        })}
                      </ul>
                    </div>
                  );
                })}
              </div>
            )}

            {scopedDiagnostics.length > 0 && (
              <div className="space-y-1.5 p-4 sm:p-5">
                <ul className="space-y-1.5">
                  {scopedDiagnostics.map((diag, idx) => (
                    <li
                      key={`${diag.code}-${idx}`}
                      className="flex items-start gap-2 rounded-lg border border-status-warning-border bg-status-warning-bg px-3 py-2 text-xs text-status-warning"
                    >
                      <AlertTriangle className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
                      <div className="min-w-0 flex-1">
                        <code className="font-mono font-medium">{diag.code}</code>
                        {diag.detail ? <span> — {diag.detail}</span> : null}
                      </div>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </>
        )}
      </div>

      {!isProjectScope && (
        <Dialog open={dialogOpen} onOpenChange={setDialogOpen}>
          <DialogContent className="sm:max-w-md">
            <DialogHeader>
              <DialogTitle>{t("settings:hooks.addDialogTitle")}</DialogTitle>
            </DialogHeader>
            <form onSubmit={handleAddSubmit} noValidate className="space-y-3.5">
              <div className="space-y-1">
                <label htmlFor={eventId} className="block text-xs font-medium text-foreground">
                  {t("settings:hooks.fieldEvent")}
                </label>
                <Select value={hookEvent} onValueChange={value => { if (isHookEvent(value)) setHookEvent(value); }}>
                  <SelectTrigger id={eventId} size="sm" className="h-8 w-full rounded-lg font-mono text-xs">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {HOOK_EVENTS.map(ev => (
                      <SelectItem key={ev} value={ev} className="font-mono text-xs">{ev}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>

              {hookEvent !== "Stop" && (
                <div className="space-y-1">
                  <label htmlFor={matcherId} className="block text-xs font-medium text-foreground">
                    {t("settings:hooks.fieldMatcher")}
                  </label>
                  <Input
                    id={matcherId}
                    value={matcher}
                    onChange={event => setMatcher(event.target.value)}
                    placeholder={t("settings:hooks.fieldMatcherPlaceholder")}
                    className="h-8 rounded-lg font-mono text-xs"
                  />
                </div>
              )}

              <div className="space-y-1">
                <label htmlFor={commandId} className="block text-xs font-medium text-foreground">
                  {t("settings:hooks.fieldCommand")}
                </label>
                <Input
                  id={commandId}
                  value={command}
                  onChange={event => { setCommand(event.target.value); setFormError(null); }}
                  placeholder={t("settings:hooks.fieldCommandPlaceholder")}
                  className="h-8 rounded-lg font-mono text-xs"
                />
              </div>

              <div className="flex items-center justify-between gap-3 pt-0.5">
                <label htmlFor={failClosedId} className="text-xs font-medium text-foreground">
                  {t("settings:hooks.failClosed")}
                </label>
                <Switch id={failClosedId} checked={failClosed} onCheckedChange={setFailClosed} />
              </div>

              {formError && (
                <p role="alert" className="text-xs text-status-danger">{formError}</p>
              )}

              <DialogFooter>
                <Button type="button" variant="ghost" size="sm" onClick={() => setDialogOpen(false)}>
                  {t("settings:providers.cancel")}
                </Button>
                <Button type="submit" size="sm" disabled={saving}>
                  {saving && <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />}
                  {t("settings:hooks.saveHook")}
                </Button>
              </DialogFooter>
            </form>
          </DialogContent>
        </Dialog>
      )}
    </section>
  );
}
