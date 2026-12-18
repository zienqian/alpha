import { useCallback, useDeferredValue, useEffect, useId, useMemo, useRef, useState, type FormEvent } from "react";
import {
  AlertCircle,
  CalendarClock,
  ChevronDown,
  Clock,
  FolderGit2,
  LoaderCircle,
  MessageSquare,
  Pencil,
  Play,
  Plus,
  Search,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import { useTranslation } from "@/i18n/react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import { SessionApiError } from "@/features/sessions/api";
import { cn } from "@/lib/utils";
import {
  createAlfiSchedule,
  deleteAlfiSchedule,
  fetchAlfiSchedules,
  runAlfiScheduleNow,
  subscribeSchedules,
  updateAlfiSchedule,
  type PersonalScheduleProjectOption,
  type PersonalScheduleRunRecord,
  type PersonalScheduleView,
} from "./api";
import {
  formatScheduleTime,
  SCHEDULE_PRESETS,
  ScheduleStatusBadge,
} from "./schedules-dialog";

type FilterKind = "all" | "active" | "paused" | "attention";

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

export interface SchedulesPageProps {
  readonly defaultProjectId?: string;
  readonly onOpenSession?: (sessionId: string) => void;
  readonly onOpenAlfi?: () => void;
  readonly onDiagnoseSchedule?: (prompt: string, projectId?: string) => void;
}

function runStatusDotClass(status: PersonalScheduleRunRecord["status"]): string {
  switch (status) {
    case "running": return "bg-foreground motion-safe:animate-pulse";
    case "completed": return "bg-status-success";
    case "noop": return "bg-status-success/65";
    case "failed": return "bg-status-danger";
    default: return "bg-muted-foreground/50";
  }
}

export function SchedulesPage({
  defaultProjectId,
  onOpenSession,
  onOpenAlfi,
  onDiagnoseSchedule,
}: SchedulesPageProps) {
  const { t, i18n } = useTranslation();
  const [schedules, setSchedules] = useState<PersonalScheduleView[]>([]);
  const [projects, setProjects] = useState<PersonalScheduleProjectOption[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  const [filter, setFilter] = useState<FilterKind>("all");
  const [search, setSearch] = useState("");
  const deferredSearch = useDeferredValue(search);
  const [editor, setEditor] = useState<EditorState | null>(null);
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({});
  const [saving, setSaving] = useState(false);
  const [runningId, setRunningId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [expandedRuns, setExpandedRuns] = useState<Set<string>>(() => new Set());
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

  const loadSchedules = useCallback(async () => {
    setLoadError(false);
    try {
      const result = await fetchAlfiSchedules();
      setSchedules(result.schedules);
      setProjects(result.projects);
    } catch {
      setLoadError(true);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    let active = true;

    void (async () => {
      try {
        const result = await fetchAlfiSchedules();
        if (!active) return;
        setSchedules(result.schedules);
        setProjects(result.projects);
        setLoadError(false);
        setLoading(false);
      } catch {
        if (!active) return;
        setLoadError(true);
        setLoading(false);
      }

      if (!active || controller.signal.aborted) return;
      try {
        await subscribeSchedules(
          snapshot => {
            if (!active) return;
            setSchedules(snapshot.schedules);
            setProjects(snapshot.projects);
            setLoadError(false);
          },
          controller.signal,
        );
      } catch {
        // Subscription reconnects or reloads automatically when re-entering the page.
      }
    })();

    return () => {
      active = false;
      controller.abort();
    };
  }, []);

  const counts = useMemo(() => {
    let active = 0;
    let paused = 0;
    let attention = 0;
    let running = 0;
    for (const item of schedules) {
      if (item.running) running++;
      if (item.enabled) active++;
      else paused++;
      if (!item.valid || item.lastRunStatus === "failed") attention++;
    }
    return { all: schedules.length, active, paused, attention, running };
  }, [schedules]);

  const filteredSchedules = useMemo(() => {
    const query = deferredSearch.trim().toLocaleLowerCase();
    return schedules.filter(item => {
      if (filter === "active" && !item.enabled) return false;
      if (filter === "paused" && item.enabled) return false;
      if (filter === "attention" && item.valid && item.lastRunStatus !== "failed") return false;
      if (!query) return true;
      return (
        item.name.toLocaleLowerCase().includes(query)
        || item.prompt.toLocaleLowerCase().includes(query)
        || item.expression.toLocaleLowerCase().includes(query)
        || (item.projectName?.toLocaleLowerCase().includes(query) ?? false)
        || (item.sourceSessionTitle?.toLocaleLowerCase().includes(query) ?? false)
      );
    });
  }, [schedules, filter, deferredSearch]);

  function openCreateForm() {
    setErrorBanner(null);
    setFieldErrors({});
    setConfirmDeleteId(null);
    const initialProject = defaultProjectId && projects.some(p => p.id === defaultProjectId) ? defaultProjectId : "";
    setEditor({
      name: "",
      expression: "weekdays 09:00",
      prompt: "",
      projectId: initialProject,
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
        setSchedules(prev => prev.map(item => (item.id === result.schedule.id ? result.schedule : item)));
        setAnnouncement(t("workspace:alfiScheduleAnnounceUpdated", { name: result.schedule.name }));
      } else {
        const result = await createAlfiSchedule({
          name: trimmedName,
          expression: trimmedExpression,
          prompt: trimmedPrompt,
          projectId: editor.projectId || undefined,
          autoArchiveNoop: editor.autoArchiveNoop,
        });
        setSchedules(prev => [result.schedule, ...prev.filter(item => item.id !== result.schedule.id)]);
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
      setSchedules(prev => prev.map(existing => (existing.id === item.id ? result.schedule : existing)));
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
        setSchedules(prev => prev.map(existing => (existing.id === item.id ? updatedSchedule : existing)));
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
      setSchedules(prev => prev.filter(existing => existing.id !== item.id));
      setConfirmDeleteId(null);
      setAnnouncement(t("workspace:alfiScheduleAnnounceDeleted", { name: item.name }));
    } catch {
      setErrorBanner(t("workspace:alfiScheduleSaveFailed"));
    }
  }

  function toggleRunsExpanded(id: string) {
    setExpandedRuns(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function openSourceConversation(item: PersonalScheduleView) {
    if (!item.sourceSessionId) return;
    if (item.sourceSessionId === "alfi") {
      onOpenAlfi?.();
      return;
    }
    onOpenSession?.(item.sourceSessionId);
  }

  const filterTabs: readonly { key: FilterKind; label: string; count: number }[] = [
    { key: "all", label: t("workspace:schedulesFilterAll"), count: counts.all },
    { key: "active", label: t("workspace:schedulesFilterActive"), count: counts.active },
    { key: "paused", label: t("workspace:schedulesFilterPaused"), count: counts.paused },
    ...(counts.attention > 0
      ? [{ key: "attention" as const, label: t("workspace:schedulesFilterAttention"), count: counts.attention }]
      : []),
  ];

  return (
    <section
      id="schedules-content"
      aria-label={t("workspace:schedulesTitle")}
      tabIndex={-1}
      className="flex min-h-0 flex-1 flex-col overflow-hidden bg-background outline-none"
    >
      <div role="status" aria-live="polite" className="sr-only">
        {announcement}
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 py-6 [scrollbar-width:thin] sm:px-8">
        <div className="mx-auto flex w-full max-w-[820px] flex-col gap-5">
          {/* Page Header */}
          <div className="space-y-1.5 border-b border-separator pb-4">
            <div className="flex items-center justify-between gap-3">
              <div className="flex min-w-0 flex-wrap items-center gap-2.5">
                <h1 className="text-lg leading-7 font-semibold tracking-[-0.02em] text-foreground">
                  {t("workspace:schedulesTitle")}
                </h1>
                {!loading && counts.active > 0 && (
                  <span className="inline-flex items-center rounded-full border border-status-success-border bg-status-success-bg px-2 py-0.5 text-[0.6875rem] font-medium tabular-nums text-status-success">
                    {t("workspace:schedulesActiveCount", { count: counts.active })}
                  </span>
                )}
                {!loading && counts.running > 0 && (
                  <span className="inline-flex items-center gap-1 rounded-full border border-border bg-muted px-2 py-0.5 text-[0.6875rem] font-medium tabular-nums text-foreground">
                    <LoaderCircle className="size-3 motion-safe:animate-spin" aria-hidden="true" />
                    {t("workspace:schedulesRunningCount", { count: counts.running })}
                  </span>
                )}
              </div>

              {!editor && (
                <Button type="button" size="sm" onClick={openCreateForm} className="shrink-0">
                  <Plus className="size-3.5" aria-hidden="true" />
                  {t("workspace:alfiScheduleCreate")}
                </Button>
              )}
            </div>
            <p className="text-xs leading-relaxed text-muted-foreground">
              {t("workspace:schedulesSubtitle")}
            </p>
          </div>

          {errorBanner && (
            <div
              role="alert"
              className="flex items-center justify-between gap-2 rounded-xl border border-status-danger-border bg-status-danger-bg px-3.5 py-2.5 text-xs text-status-danger"
            >
              <div className="flex items-center gap-2">
                <AlertCircle className="size-3.5 shrink-0" aria-hidden="true" />
                <span>{errorBanner}</span>
              </div>
              <button
                type="button"
                onClick={() => setErrorBanner(null)}
                aria-label={t("workspace:closeDialog")}
                className="rounded-md p-0.5 text-status-danger/80 hover:bg-status-danger/10 hover:text-status-danger"
              >
                <X className="size-3.5" aria-hidden="true" />
              </button>
            </div>
          )}

          {loadError && !loading && (
            <div
              role="alert"
              className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-status-danger-border bg-status-danger-bg px-4 py-3 text-xs text-status-danger"
            >
              <div className="flex items-center gap-2">
                <AlertCircle className="size-4 shrink-0" aria-hidden="true" />
                <span>{t("workspace:schedulesLoadFailed")}</span>
              </div>
              <Button type="button" variant="outline" size="sm" onClick={() => void loadSchedules()}>
                {t("workspace:alfiRetry")}
              </Button>
            </div>
          )}

          {/* Create / Edit Form */}
          {editor && (
            <form
              onSubmit={event => void handleSave(event)}
              onKeyDown={event => {
                if (event.key === "Escape") {
                  event.stopPropagation();
                  setEditor(null);
                  setFieldErrors({});
                }
              }}
              noValidate
              className="space-y-3.5 rounded-2xl border border-border/80 bg-card p-4 shadow-xs"
            >
              <div className="flex items-center justify-between gap-2">
                <h2 className="text-sm font-medium text-foreground">
                  {editor.id ? t("workspace:schedulesEditTitle") : t("workspace:alfiScheduleCreate")}
                </h2>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  aria-label={t("workspace:alfiScheduleCancel")}
                  onClick={() => {
                    setEditor(null);
                    setFieldErrors({});
                  }}
                >
                  <X className="size-3.5" aria-hidden="true" />
                </Button>
              </div>

              <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2">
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
                  <label htmlFor={projectSelectId} className="block text-xs font-medium text-foreground">
                    {t("workspace:alfiScheduleProjectLabel")}
                  </label>
                  <select
                    id={projectSelectId}
                    name="scheduleProject"
                    value={editor.projectId}
                    onChange={event => setEditor({ ...editor, projectId: event.target.value })}
                    className="flex h-8 w-full rounded-lg border border-input bg-background px-2.5 text-xs text-foreground shadow-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <option value="">{t("workspace:alfiScheduleScopePersonal")}</option>
                    {projects.map(project => (
                      <option key={project.id} value={project.id}>
                        {project.name}
                      </option>
                    ))}
                  </select>
                </div>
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
                  {saving && <LoaderCircle className="size-3.5 animate-spin motion-reduce:animate-none" aria-hidden="true" />}
                  {editor.id ? t("workspace:alfiScheduleSave") : t("workspace:alfiScheduleCreate")}
                </Button>
              </div>
            </form>
          )}

          {/* Filter & Search Bar */}
          {!loading && schedules.length > 0 && (
            <div className="flex flex-wrap items-center justify-between gap-2.5">
              <div className="inline-flex items-center gap-0.5 rounded-lg bg-muted/65 p-0.5" role="tablist" aria-label={t("workspace:schedulesFilterLabel")}>
                {filterTabs.map(tab => {
                  const selected = filter === tab.key;
                  return (
                    <button
                      key={tab.key}
                      type="button"
                      role="tab"
                      aria-selected={selected}
                      onClick={() => setFilter(tab.key)}
                      className={cn(
                        "inline-flex h-7 items-center gap-1.5 rounded-md px-2.5 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                        selected
                          ? "bg-background text-foreground shadow-xs"
                          : "text-muted-foreground hover:text-foreground",
                      )}
                    >
                      <span>{tab.label}</span>
                      <span className="tabular-nums opacity-70">{tab.count}</span>
                    </button>
                  );
                })}
              </div>

              <div className="relative min-w-[200px] flex-1 sm:max-w-[260px]">
                <Search className="pointer-events-none absolute start-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" aria-hidden="true" />
                <Input
                  value={search}
                  onChange={event => setSearch(event.target.value)}
                  placeholder={t("workspace:schedulesSearchPlaceholder")}
                  aria-label={t("workspace:schedulesSearchPlaceholder")}
                  className="h-8 ps-8 pe-7 text-xs"
                />
                {search && (
                  <button
                    type="button"
                    onClick={() => setSearch("")}
                    aria-label={t("sessions:clearSearch")}
                    className="absolute end-1.5 top-1/2 flex size-5 -translate-y-1/2 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground"
                  >
                    <X className="size-3" aria-hidden="true" />
                  </button>
                )}
              </div>
            </div>
          )}

          {/* Loading Skeleton */}
          {loading && (
            <div role="status" aria-label={t("common:loading")} className="space-y-3">
              {Array.from({ length: 3 }, (_, index) => (
                <div key={index} className="space-y-2.5 rounded-2xl border border-border/80 bg-card p-4">
                  <div className="flex items-center justify-between gap-3">
                    <Skeleton className="h-4 w-40 rounded-md" />
                    <Skeleton className="h-5 w-9 rounded-full" />
                  </div>
                  <Skeleton className="h-3.5 w-3/4 rounded-md" />
                  <Skeleton className="h-3 w-48 rounded-md" />
                </div>
              ))}
            </div>
          )}

          {/* Empty State */}
          {!loading && !loadError && schedules.length === 0 && !editor && (
            <div className="flex flex-col items-center justify-center rounded-2xl border border-dashed border-border/80 bg-card/40 px-6 py-12 text-center">
              <div className="mb-3 flex size-10 items-center justify-center rounded-xl border border-border/80 bg-background text-muted-foreground shadow-xs">
                <CalendarClock className="size-5" aria-hidden="true" />
              </div>
              <p className="text-sm font-medium text-foreground">{t("workspace:schedulesEmptyTitle")}</p>
              <p className="mt-1.5 max-w-[440px] text-xs leading-relaxed text-muted-foreground">
                {t("workspace:schedulesEmptyBody")}
              </p>
              <div className="mt-5 flex flex-wrap items-center justify-center gap-2">
                <Button type="button" size="sm" onClick={openCreateForm}>
                  <Plus className="size-3.5" aria-hidden="true" />
                  {t("workspace:alfiScheduleCreate")}
                </Button>
              </div>
            </div>
          )}

          {/* Filtered Empty State */}
          {!loading && schedules.length > 0 && filteredSchedules.length === 0 && (
            <div className="rounded-2xl border border-dashed border-border/80 px-6 py-10 text-center">
              <p className="text-xs text-muted-foreground">{t("workspace:schedulesNoMatches")}</p>
            </div>
          )}

          {/* Schedule Cards */}
          <div className="space-y-3">
            {filteredSchedules.map(item => {
              const nextRunText = formatScheduleTime(item.nextRunAt, i18n.language);
              const lastRunText = formatScheduleTime(item.lastRunAt, i18n.language);
              const confirmingDelete = confirmDeleteId === item.id;
              const isStarting = runningId === item.id;
              const recentRuns = item.recentRuns ?? [];
              const runsOpen = expandedRuns.has(item.id);
              const hasSourceLink = Boolean(
                item.sourceSessionId && (item.sourceSessionId === "alfi" ? onOpenAlfi : onOpenSession),
              );

              return (
                <article
                  key={item.id}
                  aria-label={item.name}
                  className="space-y-3 rounded-2xl border border-border/80 bg-card p-4 transition-colors hover:border-border"
                >
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0 space-y-1.5">
                      <div className="flex flex-wrap items-center gap-2">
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
                        {item.sourceSessionId && (
                          hasSourceLink ? (
                            <button
                              type="button"
                              onClick={() => openSourceConversation(item)}
                              className="inline-flex items-center gap-1 rounded-md border border-border/70 bg-background px-1.5 py-0.5 text-[11px] text-muted-foreground transition-colors hover:border-foreground/25 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                            >
                              {item.sourceSessionId === "alfi"
                                ? <Sparkles className="size-3" aria-hidden="true" />
                                : <MessageSquare className="size-3" aria-hidden="true" />}
                              <span className="max-w-[180px] truncate">
                                {item.sourceSessionId === "alfi"
                                  ? t("workspace:schedulesSourceAlfi")
                                  : t("workspace:schedulesSourceChat", {
                                      title: item.sourceSessionTitle || t("sessions:new"),
                                    })}
                              </span>
                            </button>
                          ) : (
                            <span className="inline-flex items-center gap-1 rounded-md bg-muted/60 px-1.5 py-0.5 text-[11px] text-muted-foreground">
                              {item.sourceSessionId === "alfi"
                                ? <Sparkles className="size-3" aria-hidden="true" />
                                : <MessageSquare className="size-3" aria-hidden="true" />}
                              <span className="max-w-[180px] truncate">
                                {item.sourceSessionId === "alfi"
                                  ? t("workspace:schedulesSourceAlfi")
                                  : t("workspace:schedulesSourceChat", {
                                      title: item.sourceSessionTitle || t("sessions:new"),
                                    })}
                              </span>
                            </span>
                          )
                        )}
                      </div>
                    </div>
                    <Switch
                      checked={item.enabled}
                      onCheckedChange={checked => void handleToggleEnabled(item, checked)}
                      aria-label={t("workspace:alfiScheduleToggleLabel", { name: item.name })}
                    />
                  </div>

                  <p className="text-xs leading-relaxed whitespace-pre-wrap text-muted-foreground">
                    {item.prompt}
                  </p>

                  {(item.lastResultSummary || (item.lastRunStatus === "failed" && onDiagnoseSchedule)) && (
                    <div
                      className={cn(
                        "flex flex-wrap items-start justify-between gap-2 rounded-xl border px-3 py-2 text-xs leading-relaxed",
                        item.lastRunStatus === "failed"
                          ? "border-status-danger-border/70 bg-status-danger-bg/50 text-foreground/90"
                          : "border-border/60 bg-muted/30 text-foreground/85",
                      )}
                    >
                      <div className="min-w-0 flex-1">
                        {item.lastResultSummary ? (
                          <>
                            <span className="me-1.5 font-medium text-muted-foreground">
                              {t("workspace:schedulesLatestResult")}
                            </span>
                            <span className="line-clamp-2">{item.lastResultSummary}</span>
                          </>
                        ) : (
                          <span className="font-medium text-status-danger">
                            {t("workspace:alfiScheduleStatusFailed")}
                          </span>
                        )}
                      </div>
                      {item.lastRunStatus === "failed" && onDiagnoseSchedule && (
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          className="h-6 shrink-0 border-status-danger-border/80 bg-background px-2 text-[11px] text-status-danger hover:bg-status-danger-bg hover:text-status-danger"
                          onClick={() => onDiagnoseSchedule(
                            t("workspace:schedulesDiagnosePrompt", {
                              name: item.name,
                              expression: item.expression,
                              prompt: item.prompt,
                              summary: item.lastResultSummary?.trim() || t("workspace:alfiScheduleStatusFailed"),
                            }),
                            item.projectId ?? undefined,
                          )}
                        >
                          <MessageSquare className="size-3" aria-hidden="true" />
                          {t("workspace:schedulesDiagnoseInChat")}
                        </Button>
                      )}
                    </div>
                  )}

                  {recentRuns.length > 0 && (
                    <div>
                      <button
                        type="button"
                        aria-expanded={runsOpen}
                        onClick={() => toggleRunsExpanded(item.id)}
                        className="inline-flex items-center gap-1 text-[11px] font-medium text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      >
                        <ChevronDown className={cn("size-3 transition-transform duration-150", runsOpen && "rotate-180")} aria-hidden="true" />
                        <span>{t("workspace:schedulesRecentRuns", { count: recentRuns.length })}</span>
                      </button>
                      {runsOpen && (
                        <ul className="mt-2 space-y-1.5 border-s border-border/70 ps-3">
                          {recentRuns.map(run => {
                            const runTime = formatScheduleTime(run.updatedAt || run.createdAt, i18n.language);
                            return (
                              <li key={run.taskId} className="flex items-start gap-2 text-[11px] leading-relaxed">
                                <span
                                  aria-hidden="true"
                                  className={cn("mt-1.5 size-1.5 shrink-0 rounded-full", runStatusDotClass(run.status))}
                                />
                                <div className="min-w-0 flex-1">
                                  <div className="flex flex-wrap items-center gap-2 text-muted-foreground">
                                    {runTime && <span className="tabular-nums">{runTime}</span>}
                                    <span className="font-medium text-foreground/80">
                                      {t(
                                        run.status === "running"
                                          ? "workspace:alfiScheduleStatusRunning"
                                          : run.status === "failed"
                                            ? "workspace:alfiScheduleStatusFailed"
                                            : run.status === "noop"
                                              ? "workspace:alfiScheduleStatusNoop"
                                              : "workspace:schedulesRunCompleted",
                                      )}
                                    </span>
                                    {run.status === "failed" && onDiagnoseSchedule && (
                                      <button
                                        type="button"
                                        onClick={() => onDiagnoseSchedule(
                                          t("workspace:schedulesDiagnosePrompt", {
                                            name: item.name,
                                            expression: item.expression,
                                            prompt: item.prompt,
                                            summary: run.summary?.trim() || item.lastResultSummary?.trim() || t("workspace:alfiScheduleStatusFailed"),
                                          }),
                                          item.projectId ?? undefined,
                                        )}
                                        className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] font-medium text-status-danger transition-colors hover:bg-status-danger-bg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                                      >
                                        <MessageSquare className="size-3" aria-hidden="true" />
                                        {t("workspace:schedulesDiagnoseInChat")}
                                      </button>
                                    )}
                                  </div>
                                  {run.summary && (
                                    <p className="line-clamp-2 text-muted-foreground">{run.summary}</p>
                                  )}
                                </div>
                              </li>
                            );
                          })}
                        </ul>
                      )}
                    </div>
                  )}

                  <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/60 pt-2.5">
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
                            ? <LoaderCircle className="size-3 animate-spin motion-reduce:animate-none" aria-hidden="true" />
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
        </div>
      </div>
    </section>
  );
}
