import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import {
  AlertCircle,
  CalendarClock,
  CheckCircle2,
  Clock,
  FolderGit2,
  LoaderCircle,
  PauseCircle,
  Pencil,
  Play,
  Plus,
  Trash2,
} from "lucide-react";
import { useTranslation } from "@/i18n/react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { SessionApiError } from "@/features/sessions/api";
import { cn } from "@/lib/utils";
import {
  createAlfiSchedule,
  deleteAlfiSchedule,
  fetchAlfiSchedules,
  runAlfiScheduleNow,
  updateAlfiSchedule,
  type PersonalScheduleProjectOption,
  type PersonalScheduleView,
} from "./api";

export interface SchedulePreset {
  readonly expression: string;
  readonly labelKey:
    | "workspace:alfiSchedulePresetEvery30m"
    | "workspace:alfiSchedulePresetDaily9"
    | "workspace:alfiSchedulePresetWeekdays9"
    | "workspace:alfiSchedulePresetWeeklyMon";
}

export const SCHEDULE_PRESETS: readonly SchedulePreset[] = [
  { expression: "every 30m", labelKey: "workspace:alfiSchedulePresetEvery30m" },
  { expression: "daily 09:00", labelKey: "workspace:alfiSchedulePresetDaily9" },
  { expression: "weekdays 09:00", labelKey: "workspace:alfiSchedulePresetWeekdays9" },
  { expression: "weekly mon 09:00", labelKey: "workspace:alfiSchedulePresetWeeklyMon" },
];

interface EditorState {
  readonly id?: string;
  readonly name: string;
  readonly expression: string;
  readonly prompt: string;
  readonly projectId: string;
  readonly autoArchiveNoop: boolean;
}

interface FieldErrors {
  readonly name?: string;
  readonly expression?: string;
  readonly prompt?: string;
}

export function formatScheduleTime(iso: string | undefined, locale: string): string | null {
  if (!iso) return null;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return null;
  try {
    return new Intl.DateTimeFormat(locale, {
      ...(date.getFullYear() !== new Date().getFullYear() ? { year: "numeric" as const } : {}),
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).format(date);
  } catch {
    return null;
  }
}

export function ScheduleStatusBadge({ item }: { item: PersonalScheduleView }) {
  const { t } = useTranslation();

  if (item.running) {
    return (
      <span className="inline-flex items-center gap-1 rounded-full border border-border bg-muted px-2 py-0.5 text-[0.6875rem] font-medium text-foreground">
        <LoaderCircle className="size-3 motion-safe:animate-spin" aria-hidden="true" />
        {t("workspace:alfiScheduleStatusRunning")}
      </span>
    );
  }
  if (!item.valid) {
    return (
      <span className="inline-flex items-center gap-1 rounded-full border border-status-danger-border bg-status-danger-bg px-2 py-0.5 text-[0.6875rem] font-medium text-status-danger">
        <AlertCircle className="size-3" aria-hidden="true" />
        {t("workspace:alfiScheduleStatusInvalid")}
      </span>
    );
  }
  if (!item.enabled) {
    return (
      <span className="inline-flex items-center gap-1 rounded-full bg-muted px-2 py-0.5 text-[0.6875rem] font-medium text-muted-foreground">
        <PauseCircle className="size-3" aria-hidden="true" />
        {t("workspace:alfiScheduleStatusPaused")}
      </span>
    );
  }
  if (item.lastRunStatus === "failed") {
    return (
      <span className="inline-flex items-center gap-1 rounded-full border border-status-danger-border bg-status-danger-bg px-2 py-0.5 text-[0.6875rem] font-medium text-status-danger">
        <AlertCircle className="size-3" aria-hidden="true" />
        {t("workspace:alfiScheduleStatusFailed")}
      </span>
    );
  }
  if (item.lastRunStatus === "noop") {
    return (
      <span className="inline-flex items-center gap-1 rounded-full border border-status-success-border bg-status-success-bg px-2 py-0.5 text-[0.6875rem] font-medium text-status-success">
        <CheckCircle2 className="size-3" aria-hidden="true" />
        {t("workspace:alfiScheduleStatusNoop")}
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-1 rounded-full border border-status-success-border bg-status-success-bg px-2 py-0.5 text-[0.6875rem] font-medium text-status-success">
      <CheckCircle2 className="size-3" aria-hidden="true" />
      {t("workspace:alfiScheduleStatusActive")}
    </span>
  );
}

export function AlfiSchedulesDialog({
  open,
  onOpenChange,
  initialSchedules,
  onSchedulesChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  initialSchedules?: readonly PersonalScheduleView[];
  onSchedulesChange?: (schedules: PersonalScheduleView[]) => void;
}) {
  const { t, i18n } = useTranslation();
  const [schedules, setSchedules] = useState<PersonalScheduleView[]>(() => [...(initialSchedules ?? [])]);
  const [projects, setProjects] = useState<PersonalScheduleProjectOption[]>([]);
  const schedulesRef = useRef<PersonalScheduleView[]>(schedules);
  const [editor, setEditor] = useState<EditorState | null>(null);
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({});
  const [saving, setSaving] = useState(false);
  const [runningId, setRunningId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);
  const [announcement, setAnnouncement] = useState("");

  const nameId = useId();
  const exprId = useId();
  const exprHintId = useId();
  const exprErrId = useId();
  const nameErrId = useId();
  const promptId = useId();
  const promptErrId = useId();
  const projectSelectId = useId();
  const quietSwitchId = useId();

  const nameInputRef = useRef<HTMLInputElement>(null);
  const exprInputRef = useRef<HTMLInputElement>(null);
  const promptInputRef = useRef<HTMLTextAreaElement>(null);

  function commitSchedules(updater: (prev: PersonalScheduleView[]) => PersonalScheduleView[]) {
    const next = updater(schedulesRef.current);
    schedulesRef.current = next;
    setSchedules(next);
    onSchedulesChange?.(next);
  }

  useEffect(() => {
    if (!open) {
      setEditor(null);
      setFieldErrors({});
      setConfirmDeleteId(null);
      setErrorBanner(null);
      return;
    }
    let active = true;
    void fetchAlfiSchedules()
      .then(result => {
        if (!active) return;
        schedulesRef.current = result.schedules;
        setSchedules(result.schedules);
        setProjects(result.projects);
        onSchedulesChange?.(result.schedules);
      })
      .catch(() => undefined);
    return () => { active = false; };
  }, [open, onSchedulesChange]);

  function openCreateForm() {
    setErrorBanner(null);
    setFieldErrors({});
    setConfirmDeleteId(null);
    setEditor({
      name: "",
      expression: "weekdays 09:00",
      prompt: "",
      projectId: "",
      autoArchiveNoop: true,
    });
    requestAnimationFrame(() => nameInputRef.current?.focus());
  }

  function openEditForm(item: PersonalScheduleView) {
    setErrorBanner(null);
    setFieldErrors({});
    setConfirmDeleteId(null);
    setEditor({
      id: item.id,
      name: item.name,
      expression: item.expression,
      prompt: item.prompt,
      projectId: item.projectId ?? "",
      autoArchiveNoop: item.autoArchiveNoop,
    });
    requestAnimationFrame(() => nameInputRef.current?.focus());
  }

  async function handleSave(event: FormEvent) {
    event.preventDefault();
    if (!editor || saving) return;

    const trimmedName = editor.name.trim();
    const trimmedExpression = editor.expression.trim();
    const trimmedPrompt = editor.prompt.trim();

    const nextErrors: FieldErrors = {
      ...(!trimmedName ? { name: t("workspace:alfiScheduleNameRequired") } : {}),
      ...(!trimmedExpression ? { expression: t("workspace:alfiScheduleExpressionInvalid") } : {}),
      ...(!trimmedPrompt ? { prompt: t("workspace:alfiSchedulePromptRequired") } : {}),
    };
    if (nextErrors.name || nextErrors.expression || nextErrors.prompt) {
      setFieldErrors(nextErrors);
      if (nextErrors.name) nameInputRef.current?.focus();
      else if (nextErrors.expression) exprInputRef.current?.focus();
      else promptInputRef.current?.focus();
      return;
    }

    setSaving(true);
    setFieldErrors({});
    setErrorBanner(null);
    try {
      if (editor.id) {
        const result = await updateAlfiSchedule(editor.id, {
          name: trimmedName,
          expression: trimmedExpression,
          prompt: trimmedPrompt,
          projectId: editor.projectId ? editor.projectId : null,
          autoArchiveNoop: editor.autoArchiveNoop,
        });
        commitSchedules(prev => prev.map(item => (item.id === result.schedule.id ? result.schedule : item)));
        setAnnouncement(t("workspace:alfiScheduleAnnounceUpdated", { name: result.schedule.name }));
      } else {
        const result = await createAlfiSchedule({
          name: trimmedName,
          expression: trimmedExpression,
          prompt: trimmedPrompt,
          projectId: editor.projectId || undefined,
          autoArchiveNoop: editor.autoArchiveNoop,
        });
        commitSchedules(prev => [result.schedule, ...prev]);
        setAnnouncement(t("workspace:alfiScheduleAnnounceCreated", { name: result.schedule.name }));
      }
      setEditor(null);
    } catch (error) {
      if (error instanceof SessionApiError && error.code === "INVALID_SCHEDULE_EXPRESSION") {
        setFieldErrors({ expression: t("workspace:alfiScheduleExpressionInvalid") });
        exprInputRef.current?.focus();
      } else {
        setErrorBanner(t("workspace:alfiScheduleSaveFailed"));
      }
    } finally {
      setSaving(false);
    }
  }

  async function handleToggleEnabled(item: PersonalScheduleView, enabled: boolean) {
    setErrorBanner(null);
    try {
      const result = await updateAlfiSchedule(item.id, { enabled });
      commitSchedules(prev => prev.map(existing => (existing.id === item.id ? result.schedule : existing)));
      setAnnouncement(
        enabled
          ? t("workspace:alfiScheduleAnnounceResumed", { name: item.name })
          : t("workspace:alfiScheduleAnnouncePaused", { name: item.name }),
      );
    } catch {
      setErrorBanner(t("workspace:alfiScheduleSaveFailed"));
    }
  }

  async function handleRunNow(item: PersonalScheduleView) {
    if (runningId) return;
    setRunningId(item.id);
    setErrorBanner(null);
    try {
      const result = await runAlfiScheduleNow(item.id);
      if (result.schedule) {
        const updatedSchedule = result.schedule;
        commitSchedules(prev => prev.map(existing => (existing.id === item.id ? updatedSchedule : existing)));
      }
      setAnnouncement(t("workspace:alfiScheduleAnnounceStarted", { name: item.name }));
    } catch (error) {
      if (error instanceof SessionApiError && error.code === "SCHEDULE_ALREADY_RUNNING") {
        setErrorBanner(t("workspace:alfiScheduleAlreadyRunning"));
      } else {
        setErrorBanner(t("workspace:alfiScheduleRunFailed"));
      }
    } finally {
      setRunningId(null);
    }
  }

  async function handleDelete(item: PersonalScheduleView) {
    setErrorBanner(null);
    try {
      await deleteAlfiSchedule(item.id);
      commitSchedules(prev => prev.filter(existing => existing.id !== item.id));
      setConfirmDeleteId(null);
      setAnnouncement(t("workspace:alfiScheduleAnnounceDeleted", { name: item.name }));
    } catch {
      setErrorBanner(t("workspace:alfiScheduleSaveFailed"));
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        onEscapeKeyDown={event => {
          if (confirmDeleteId) {
            event.preventDefault();
            setConfirmDeleteId(null);
            return;
          }
          if (editor) {
            event.preventDefault();
            setEditor(null);
            setFieldErrors({});
          }
        }}
        className="flex max-h-[85vh] flex-col gap-4 overflow-hidden sm:max-w-[540px]"
      >
        <DialogHeader className="shrink-0">
          <div className="flex items-start justify-between gap-3 pe-6">
            <div className="space-y-1">
              <DialogTitle className="flex items-center gap-2">
                <CalendarClock className="size-4 text-muted-foreground" aria-hidden="true" />
                {t("workspace:alfiSchedules")}
              </DialogTitle>
              <DialogDescription>{t("workspace:alfiSchedulesSubtitle")}</DialogDescription>
            </div>
            {!editor && (
              <Button type="button" size="sm" onClick={openCreateForm} className="shrink-0">
                <Plus className="size-3.5" aria-hidden="true" />
                {t("workspace:alfiScheduleCreate")}
              </Button>
            )}
          </div>
        </DialogHeader>

        {/* Persistent polite live region mounted before updates */}
        <div role="status" aria-live="polite" className="sr-only">
          {announcement}
        </div>

        {errorBanner && (
          <div
            role="alert"
            className="flex shrink-0 items-center gap-2 rounded-xl border border-destructive/30 bg-destructive/8 px-3 py-2 text-xs text-destructive"
          >
            <AlertCircle className="size-3.5 shrink-0" aria-hidden="true" />
            <span>{errorBanner}</span>
          </div>
        )}

        <div className="min-h-0 flex-1 space-y-3 overflow-y-auto overscroll-contain pe-0.5 [scrollbar-width:thin]">
          {editor && (
            <form
              onSubmit={event => void handleSave(event)}
              noValidate
              className="space-y-3 rounded-xl border border-border/80 bg-muted/25 p-3.5"
            >
              <div className="space-y-1.5">
                <label htmlFor={nameId} className="block text-xs font-medium text-foreground">
                  {t("workspace:alfiScheduleNameLabel")}
                </label>
                <Input
                  ref={nameInputRef}
                  id={nameId}
                  name="scheduleName"
                  value={editor.name}
                  onChange={event => {
                    setEditor({ ...editor, name: event.target.value });
                    if (fieldErrors.name) setFieldErrors({ ...fieldErrors, name: undefined });
                  }}
                  placeholder={t("workspace:alfiScheduleNamePlaceholder")}
                  aria-invalid={Boolean(fieldErrors.name) || undefined}
                  aria-describedby={fieldErrors.name ? nameErrId : undefined}
                />
                {fieldErrors.name && (
                  <p id={nameErrId} className="text-xs text-destructive">
                    {fieldErrors.name}
                  </p>
                )}
              </div>

              <div className="space-y-1.5">
                <label htmlFor={exprId} className="block text-xs font-medium text-foreground">
                  {t("workspace:alfiScheduleExpressionLabel")}
                </label>
                <Input
                  ref={exprInputRef}
                  id={exprId}
                  name="scheduleExpression"
                  value={editor.expression}
                  onChange={event => {
                    setEditor({ ...editor, expression: event.target.value });
                    if (fieldErrors.expression) setFieldErrors({ ...fieldErrors, expression: undefined });
                  }}
                  placeholder={t("workspace:alfiScheduleExpressionPlaceholder")}
                  aria-invalid={Boolean(fieldErrors.expression) || undefined}
                  aria-describedby={fieldErrors.expression ? `${exprHintId} ${exprErrId}` : exprHintId}
                  className="font-mono text-xs"
                />
                <div className="flex flex-wrap gap-1.5 pt-0.5">
                  {SCHEDULE_PRESETS.map(preset => {
                    const selected = editor.expression.trim().toLowerCase() === preset.expression;
                    return (
                      <button
                        key={preset.expression}
                        type="button"
                        aria-pressed={selected}
                        onClick={() => {
                          setEditor({ ...editor, expression: preset.expression });
                          if (fieldErrors.expression) setFieldErrors({ ...fieldErrors, expression: undefined });
                        }}
                        className={cn(
                          "rounded-md border px-2 py-1 text-[11px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                          selected
                            ? "border-foreground/30 bg-foreground text-background"
                            : "border-border/80 bg-background text-muted-foreground hover:bg-muted hover:text-foreground",
                        )}
                      >
                        {t(preset.labelKey)}
                      </button>
                    );
                  })}
                </div>
                <p id={exprHintId} className="text-[11px] text-muted-foreground">
                  {t("workspace:alfiScheduleExpressionHint")}
                </p>
                {fieldErrors.expression && (
                  <p id={exprErrId} className="text-xs text-destructive">
                    {fieldErrors.expression}
                  </p>
                )}
              </div>

              <div className="space-y-1.5">
                <label htmlFor={promptId} className="block text-xs font-medium text-foreground">
                  {t("workspace:alfiSchedulePromptLabel")}
                </label>
                <textarea
                  ref={promptInputRef}
                  id={promptId}
                  name="schedulePrompt"
                  rows={3}
                  value={editor.prompt}
                  onChange={event => {
                    setEditor({ ...editor, prompt: event.target.value });
                    if (fieldErrors.prompt) setFieldErrors({ ...fieldErrors, prompt: undefined });
                  }}
                  placeholder={t("workspace:alfiSchedulePromptPlaceholder")}
                  aria-invalid={Boolean(fieldErrors.prompt) || undefined}
                  aria-describedby={fieldErrors.prompt ? promptErrId : undefined}
                  className="flex w-full rounded-lg border border-input bg-background px-3 py-2 text-xs leading-relaxed text-foreground shadow-xs transition-colors placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                />
                {fieldErrors.prompt && (
                  <p id={promptErrId} className="text-xs text-destructive">
                    {fieldErrors.prompt}
                  </p>
                )}
              </div>

              {projects.length > 0 && (
                <div className="space-y-1.5">
                  <label htmlFor={projectSelectId} className="block text-xs font-medium text-foreground">
                    {t("workspace:alfiScheduleProjectLabel")}
                  </label>
                  <select
                    id={projectSelectId}
                    name="scheduleProject"
                    value={editor.projectId}
                    onChange={event => setEditor({ ...editor, projectId: event.target.value })}
                    className="flex h-9 w-full rounded-lg border border-input bg-background px-2.5 text-xs text-foreground shadow-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <option value="">{t("workspace:alfiScheduleScopePersonal")}</option>
                    {projects.map(project => (
                      <option key={project.id} value={project.id}>
                        {project.name}
                      </option>
                    ))}
                  </select>
                </div>
              )}

              <div className="flex items-start justify-between gap-3 rounded-lg border border-border/60 bg-background/70 px-3 py-2">
                <label htmlFor={quietSwitchId} className="min-w-0 cursor-pointer space-y-0.5">
                  <span className="block text-xs font-medium text-foreground">
                    {t("workspace:alfiScheduleAutoArchiveLabel")}
                  </span>
                  <span className="block text-[11px] text-muted-foreground">
                    {t("workspace:alfiScheduleAutoArchiveHint")}
                  </span>
                </label>
                <Switch
                  id={quietSwitchId}
                  checked={editor.autoArchiveNoop}
                  onCheckedChange={checked => setEditor({ ...editor, autoArchiveNoop: checked })}
                />
              </div>

              <div className="flex items-center justify-end gap-2 pt-1">
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => {
                    setEditor(null);
                    setFieldErrors({});
                  }}
                >
                  {t("workspace:alfiScheduleCancel")}
                </Button>
                <Button type="submit" size="sm" disabled={saving}>
                  {saving && <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />}
                  {editor.id ? t("workspace:alfiScheduleSave") : t("workspace:alfiScheduleCreate")}
                </Button>
              </div>
            </form>
          )}

          {schedules.length === 0 && !editor && (
            <div className="flex flex-col items-center justify-center rounded-xl border border-dashed border-border/80 px-6 py-10 text-center">
              <Clock className="mb-2.5 size-7 text-muted-foreground/70" aria-hidden="true" />
              <p className="text-sm font-medium text-foreground">{t("workspace:alfiSchedulesEmptyTitle")}</p>
              <p className="mt-1 max-w-[340px] text-xs leading-relaxed text-muted-foreground">
                {t("workspace:alfiSchedulesEmptyBody")}
              </p>
              <Button type="button" size="sm" onClick={openCreateForm} className="mt-4">
                <Plus className="size-3.5" aria-hidden="true" />
                {t("workspace:alfiScheduleCreate")}
              </Button>
            </div>
          )}

          {schedules.map(item => {
            const nextRunText = formatScheduleTime(item.nextRunAt, i18n.language);
            const lastRunText = formatScheduleTime(item.lastRunAt, i18n.language);
            const confirmingDelete = confirmDeleteId === item.id;
            const isStarting = runningId === item.id;

            return (
              <article
                key={item.id}
                aria-label={item.name}
                className="space-y-2.5 rounded-xl border border-border/80 bg-background p-3.5"
              >
                <div className="flex items-start justify-between gap-2.5">
                  <div className="min-w-0 space-y-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <h3 className="truncate text-sm font-medium text-foreground">{item.name}</h3>
                      <ScheduleStatusBadge item={item} />
                    </div>
                    <div className="flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground">
                      <span className="inline-flex items-center gap-1 rounded-md bg-muted px-1.5 py-0.5 font-mono text-[11px] text-foreground/85">
                        <Clock className="size-3 text-muted-foreground" aria-hidden="true" />
                        {item.expression}
                      </span>
                      <span className="inline-flex items-center gap-1">
                        <FolderGit2 className="size-3" aria-hidden="true" />
                        {item.projectName ?? t("workspace:alfiScheduleScopePersonal")}
                      </span>
                    </div>
                  </div>
                  <Switch
                    checked={item.enabled}
                    onCheckedChange={checked => void handleToggleEnabled(item, checked)}
                    aria-label={t("workspace:alfiScheduleToggleLabel", { name: item.name })}
                  />
                </div>

                <p className="line-clamp-2 text-xs leading-relaxed text-muted-foreground">
                  {item.prompt}
                </p>

                <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/60 pt-2">
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] tabular-nums text-muted-foreground">
                    {item.enabled && nextRunText && (
                      <span>{t("workspace:alfiScheduleNextRun", { time: nextRunText })}</span>
                    )}
                    <span>
                      {lastRunText
                        ? t("workspace:alfiScheduleLastRun", { time: lastRunText })
                        : t("workspace:alfiScheduleNeverRun")}
                    </span>
                  </div>

                  {!confirmingDelete ? (
                    <div className="flex items-center gap-1">
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        disabled={!item.valid || item.running || isStarting}
                        onClick={() => void handleRunNow(item)}
                        className="h-7 px-2 text-xs"
                      >
                        {item.running || isStarting
                          ? <LoaderCircle className="size-3 animate-spin" aria-hidden="true" />
                          : <Play className="size-3" aria-hidden="true" />}
                        {item.running || isStarting
                          ? t("workspace:alfiScheduleRunning")
                          : t("workspace:alfiScheduleRunNow")}
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        onClick={() => openEditForm(item)}
                        aria-label={`${t("workspace:alfiScheduleEdit")} ${item.name}`}
                        className="h-7 px-2 text-xs"
                      >
                        <Pencil className="size-3" aria-hidden="true" />
                        {t("workspace:alfiScheduleEdit")}
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        onClick={() => setConfirmDeleteId(item.id)}
                        aria-label={`${t("workspace:alfiScheduleDelete")} ${item.name}`}
                        className="h-7 px-2 text-xs text-muted-foreground hover:text-destructive"
                      >
                        <Trash2 className="size-3" aria-hidden="true" />
                      </Button>
                    </div>
                  ) : (
                    <div
                      className="flex flex-wrap items-center gap-2 rounded-lg border border-destructive/30 bg-destructive/8 px-2.5 py-1.5"
                      onKeyDown={event => {
                        if (event.key === "Escape") {
                          event.stopPropagation();
                          setConfirmDeleteId(null);
                        }
                      }}
                    >
                      <span className="text-[11px] text-destructive">
                        {t("workspace:alfiScheduleDeleteConfirm", { name: item.name })}
                      </span>
                      <Button
                        type="button"
                        variant="destructive"
                        size="sm"
                        onClick={() => void handleDelete(item)}
                        className="h-6 px-2 text-[11px]"
                      >
                        {t("workspace:alfiScheduleDeleteAction")}
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        onClick={() => setConfirmDeleteId(null)}
                        className="h-6 px-2 text-[11px]"
                      >
                        {t("workspace:alfiScheduleCancel")}
                      </Button>
                    </div>
                  )}
                </div>
              </article>
            );
          })}
        </div>
      </DialogContent>
    </Dialog>
  );
}
