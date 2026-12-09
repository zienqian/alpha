import { useId, useRef, useState, type FormEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronRight,
  FlaskConical,
  LoaderCircle,
  Plus,
  RefreshCw,
  Shield,
  ShieldAlert,
  ShieldBan,
  ShieldCheck,
  Trash2,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { SessionApiError } from "@/features/sessions/api";
import { useTranslation } from "@/i18n/react";
import { cn } from "@/lib/utils";
import {
  addPermissionRule,
  getPermissionsSettings,
  permissionsSettingsQueryKey,
  removePermissionRule,
  simulatePermissionRule,
  type PermissionRuleBucket,
  type PermissionSimulationResult,
} from "./governance-api";

interface RulePreset {
  readonly id: string;
  readonly bucket: PermissionRuleBucket;
  readonly rule: string;
  readonly labelKey:
    | "settings:governance.presetProtectEnv"
    | "settings:governance.presetBlockForcePush"
    | "settings:governance.presetBlockRmRf"
    | "settings:governance.presetAllowTests"
    | "settings:governance.presetAllowGitDiff";
}

const RULE_PRESETS: readonly RulePreset[] = [
  { id: "deny-env", bucket: "deny", rule: "edit_file(.env*)", labelKey: "settings:governance.presetProtectEnv" },
  { id: "deny-force-push", bucket: "deny", rule: "run_command(git push --force *)", labelKey: "settings:governance.presetBlockForcePush" },
  { id: "deny-rm-rf", bucket: "deny", rule: "run_command(rm -rf *)", labelKey: "settings:governance.presetBlockRmRf" },
  { id: "allow-bun-test", bucket: "allow", rule: "run_command(bun test *)", labelKey: "settings:governance.presetAllowTests" },
  { id: "allow-git-diff", bucket: "allow", rule: "run_command(git diff *)", labelKey: "settings:governance.presetAllowGitDiff" },
];

const SIMULATOR_TOOLS = [
  "run_command",
  "edit_file",
  "create_file",
  "read_file",
  "search",
] as const;

type SimModeChoice = "ask" | "auto" | "full" | "plan";

const BUCKETS: readonly {
  id: PermissionRuleBucket;
  labelKey: "settings:governance.bucketDeny" | "settings:governance.bucketAsk" | "settings:governance.bucketAllow";
  hintKey: "settings:governance.bucketDenyHint" | "settings:governance.bucketAskHint" | "settings:governance.bucketAllowHint";
  Icon: typeof ShieldBan;
  badgeClass: string;
}[] = [
  {
    id: "deny",
    labelKey: "settings:governance.bucketDeny",
    hintKey: "settings:governance.bucketDenyHint",
    Icon: ShieldBan,
    badgeClass: "border-status-danger/30 bg-status-danger/10 text-status-danger",
  },
  {
    id: "ask",
    labelKey: "settings:governance.bucketAsk",
    hintKey: "settings:governance.bucketAskHint",
    Icon: ShieldAlert,
    badgeClass: "border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300",
  },
  {
    id: "allow",
    labelKey: "settings:governance.bucketAllow",
    hintKey: "settings:governance.bucketAllowHint",
    Icon: ShieldCheck,
    badgeClass: "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300",
  },
];

function isRuleBucket(value: string): value is PermissionRuleBucket {
  return value === "allow" || value === "ask" || value === "deny";
}

function isSimMode(value: string): value is SimModeChoice {
  return value === "ask" || value === "auto" || value === "full" || value === "plan";
}

export function PermissionsSettingsSection() {
  const { t } = useTranslation();
  const client = useQueryClient();
  const headingId = useId();
  const bucketSelectId = useId();
  const patternInputId = useId();
  const patternHintId = useId();
  const patternErrorId = useId();
  const projectSelectId = useId();
  const simToolId = useId();
  const simTargetId = useId();
  const simModeId = useId();
  const simPanelId = useId();
  const patternInputRef = useRef<HTMLInputElement>(null);

  const [selectedProjectId, setSelectedProjectId] = useState<string | undefined>(undefined);
  const [bucket, setBucket] = useState<PermissionRuleBucket>("deny");
  const [pattern, setPattern] = useState("");
  const [formError, setFormError] = useState<string | null>(null);
  const [mutatingKey, setMutatingKey] = useState<string | null>(null);
  const [announcement, setAnnouncement] = useState("");

  const [simulatorOpen, setSimulatorOpen] = useState(false);
  const [simTool, setSimTool] = useState<string>("run_command");
  const [simTarget, setSimTarget] = useState("");
  const [simMode, setSimMode] = useState<SimModeChoice>("ask");
  const [simRunning, setSimRunning] = useState(false);
  const [simError, setSimError] = useState<string | null>(null);
  const [simResult, setSimResult] = useState<PermissionSimulationResult | null>(null);

  const query = useQuery({
    queryKey: permissionsSettingsQueryKey(selectedProjectId),
    queryFn: ({ signal }) => getPermissionsSettings(signal, selectedProjectId),
    retry: false,
  });

  const data = query.data;
  const activeProjectId = selectedProjectId ?? data?.projectId;

  function bucketLabel(value: PermissionRuleBucket): string {
    if (value === "deny") return t("settings:governance.bucketDeny");
    if (value === "ask") return t("settings:governance.bucketAsk");
    return t("settings:governance.bucketAllow");
  }

  function originLabel(value?: "user" | "project" | "session"): string {
    if (value === "project") return t("settings:governance.originProject");
    if (value === "session") return t("settings:governance.originSession");
    return t("settings:governance.originUser");
  }

  function mapRuleError(error: unknown): string {
    if (error instanceof SessionApiError) {
      if (error.code === "INVALID_PERMISSION_RULE") return t("settings:governance.errorInvalidRule");
      if (error.code === "PERMISSION_RULE_LIMIT_EXCEEDED") return t("settings:governance.errorLimitReached");
    }
    return t("settings:governance.errorSaveFailed");
  }

  async function handleAddRule(targetBucket: PermissionRuleBucket, rawRule: string, key: string) {
    const trimmed = rawRule.trim();
    if (!trimmed) {
      setFormError(t("settings:governance.errorEmptyRule"));
      patternInputRef.current?.focus();
      return;
    }
    if (mutatingKey) return;
    setMutatingKey(key);
    setFormError(null);
    try {
      const response = await addPermissionRule({
        bucket: targetBucket,
        rule: trimmed,
        projectId: activeProjectId,
      });
      client.setQueryData(permissionsSettingsQueryKey(selectedProjectId), response);
      if (key === "form") setPattern("");
      setAnnouncement(
        response.changed
          ? t("settings:governance.announcedRuleAdded", {
              bucket: bucketLabel(targetBucket),
              rule: response.canonical,
            })
          : t("settings:governance.announcedRuleAlreadyExists", {
              bucket: bucketLabel(targetBucket),
              rule: response.canonical,
            }),
      );
    } catch (error) {
      setFormError(mapRuleError(error));
      if (key === "form") patternInputRef.current?.focus();
    } finally {
      setMutatingKey(null);
    }
  }

  function handleFormSubmit(event: FormEvent) {
    event.preventDefault();
    void handleAddRule(bucket, pattern, "form");
  }

  async function handleRemoveRule(targetBucket: PermissionRuleBucket, rule: string) {
    const key = `remove:${targetBucket}:${rule}`;
    if (mutatingKey) return;
    setMutatingKey(key);
    setFormError(null);
    try {
      const response = await removePermissionRule({
        bucket: targetBucket,
        rule,
        projectId: activeProjectId,
      });
      client.setQueryData(permissionsSettingsQueryKey(selectedProjectId), response);
      setAnnouncement(
        t("settings:governance.announcedRuleRemoved", {
          bucket: bucketLabel(targetBucket),
          rule: response.canonical,
        }),
      );
    } catch (error) {
      setFormError(mapRuleError(error));
    } finally {
      setMutatingKey(null);
    }
  }

  async function handleSimulate(event: FormEvent) {
    event.preventDefault();
    if (simRunning) return;
    setSimRunning(true);
    setSimError(null);
    try {
      const result = await simulatePermissionRule({
        tool: simTool,
        target: simTarget.trim() || undefined,
        mode: simMode === "plan" ? "ask" : simMode,
        interactionMode: simMode === "plan" ? "plan" : "default",
        projectId: activeProjectId,
      });
      setSimResult(result);
    } catch {
      setSimError(t("settings:governance.simFailed"));
    } finally {
      setSimRunning(false);
    }
  }

  const userRules = data?.user ?? { allow: [], ask: [], deny: [] };

  return (
    <section aria-labelledby={headingId} className="mt-8">
      <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2 px-0.5">
        <h2
          id={headingId}
          className="text-[0.6875rem] font-medium tracking-[0.04em] text-muted-foreground uppercase"
        >
          {t("settings:governance.sectionTitle")}
        </h2>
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
      </div>

      {/* Persistent polite live region for screen-reader announcements (better-accessibility). */}
      <p role="status" className="sr-only">{announcement}</p>

      <div className="divide-y divide-separator overflow-hidden rounded-2xl border border-border bg-card">
        {/* Header summary */}
        <div className="p-4 sm:p-5">
          <div className="flex items-start gap-3">
            <span
              aria-hidden="true"
              className="flex size-8 shrink-0 items-center justify-center rounded-lg border border-border/80 bg-background text-muted-foreground shadow-[0_1px_2px_oklch(0_0_0/0.03)] dark:bg-card"
            >
              <Shield className="size-4" />
            </span>
            <div className="min-w-0 flex-1 space-y-1">
              <p className="text-[0.8125rem] leading-[1.4] font-medium text-foreground">
                {t("settings:governance.sectionTitle")}
              </p>
              <p className="text-xs leading-[1.5] text-muted-foreground">
                {t("settings:governance.sectionSubtitle")}
              </p>
              {data?.configPath && (
                <p className="truncate font-mono text-[0.6875rem] text-muted-foreground/85" title={data.configPath}>
                  {t("settings:governance.configFileLabel")}: {data.configPath}
                </p>
              )}
            </div>
          </div>
        </div>

        {query.isError ? (
          <div className="flex flex-wrap items-center justify-between gap-3 p-4 sm:p-5">
            <p role="alert" className="text-xs text-status-danger">
              {t("settings:governance.loadFailed")}
            </p>
            <Button type="button" variant="outline" size="sm" onClick={() => void query.refetch()}>
              <RefreshCw className="size-3.5" aria-hidden="true" />
              {t("settings:governance.retry")}
            </Button>
          </div>
        ) : (
          <>
            {/* Add global rule form + quick presets */}
            <div className="space-y-4 p-4 sm:p-5">
              <form onSubmit={handleFormSubmit} noValidate className="space-y-2.5">
                <p className="text-xs font-medium text-foreground">{t("settings:governance.addRuleHeading")}</p>
                <div className="flex flex-col gap-2 sm:flex-row sm:items-end">
                  <div className="w-full shrink-0 sm:w-28">
                    <label htmlFor={bucketSelectId} className="mb-1 block text-[0.6875rem] text-muted-foreground">
                      {t("settings:governance.ruleBucketLabel")}
                    </label>
                    <Select
                      value={bucket}
                      onValueChange={value => {
                        if (isRuleBucket(value)) setBucket(value);
                      }}
                    >
                      <SelectTrigger id={bucketSelectId} size="sm" className="h-9 w-full rounded-lg text-xs sm:h-8">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="deny">{t("settings:governance.bucketDeny")}</SelectItem>
                        <SelectItem value="ask">{t("settings:governance.bucketAsk")}</SelectItem>
                        <SelectItem value="allow">{t("settings:governance.bucketAllow")}</SelectItem>
                      </SelectContent>
                    </Select>
                  </div>

                  <div className="min-w-0 flex-1">
                    <label htmlFor={patternInputId} className="mb-1 block text-[0.6875rem] text-muted-foreground">
                      {t("settings:governance.rulePatternLabel")}
                    </label>
                    <Input
                      ref={patternInputRef}
                      id={patternInputId}
                      name="permissionRule"
                      type="text"
                      value={pattern}
                      onChange={event => {
                        setPattern(event.target.value);
                        if (formError) setFormError(null);
                      }}
                      placeholder={t("settings:governance.rulePatternPlaceholder")}
                      aria-invalid={formError ? "true" : undefined}
                      aria-describedby={formError ? `${patternHintId} ${patternErrorId}` : patternHintId}
                      className="h-9 rounded-lg font-mono text-base sm:h-8 md:text-xs"
                    />
                  </div>

                  <Button
                    type="submit"
                    size="sm"
                    disabled={mutatingKey === "form"}
                    className="h-9 shrink-0 rounded-lg sm:h-8"
                  >
                    {mutatingKey === "form"
                      ? <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />
                      : <Plus className="size-3.5" aria-hidden="true" />}
                    {mutatingKey === "form"
                      ? t("settings:governance.addingRule")
                      : t("settings:governance.addRuleButton")}
                  </Button>
                </div>

                <p id={patternHintId} className="text-[0.6875rem] leading-[1.45] text-muted-foreground">
                  {t("settings:governance.ruleSyntaxHint")}
                </p>
                {formError && (
                  <p id={patternErrorId} role="alert" className="text-xs text-status-danger">
                    {formError}
                  </p>
                )}
              </form>

              {/* Curated quick safeguards */}
              <div className="space-y-1.5">
                <p className="text-[0.6875rem] font-medium text-muted-foreground">
                  {t("settings:governance.quickPresetsLabel")}
                </p>
                <div className="flex flex-wrap gap-1.5">
                  {RULE_PRESETS.map(preset => {
                    const added = userRules[preset.bucket].includes(preset.rule);
                    const busy = mutatingKey === `preset:${preset.id}`;
                    return (
                      <button
                        key={preset.id}
                        type="button"
                        disabled={added || Boolean(mutatingKey)}
                        onClick={() => void handleAddRule(preset.bucket, preset.rule, `preset:${preset.id}`)}
                        title={preset.rule}
                        className={cn(
                          "inline-flex min-h-7 items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs transition-colors duration-150 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring motion-reduce:transition-none",
                          added
                            ? "border-border/70 bg-muted/40 text-muted-foreground"
                            : "border-border bg-background text-foreground hover:border-input hover:bg-muted/50",
                        )}
                      >
                        {busy
                          ? <LoaderCircle className="size-3 animate-spin" aria-hidden="true" />
                          : added
                            ? <Check className="size-3 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
                            : <Plus className="size-3 text-muted-foreground" aria-hidden="true" />}
                        <span>{t(preset.labelKey)}</span>
                        <span className="text-[0.6875rem] text-muted-foreground">
                          ({added ? t("settings:governance.presetAdded") : bucketLabel(preset.bucket)})
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>
            </div>

            {/* Active global rules grouped by precedence bucket */}
            <div className="grid grid-cols-1 divide-y divide-separator md:grid-cols-3 md:divide-x md:divide-y-0">
              {BUCKETS.map(({ id, labelKey, hintKey, Icon, badgeClass }) => {
                const rules = userRules[id];
                return (
                  <div key={id} className="flex min-w-0 flex-col gap-2.5 p-4">
                    <div className="flex items-center justify-between gap-2">
                      <span className={cn("inline-flex items-center gap-1.5 rounded-md border px-2 py-0.5 text-[0.6875rem] font-medium", badgeClass)}>
                        <Icon className="size-3" aria-hidden="true" />
                        <span>{t(labelKey)}</span>
                      </span>
                      <span className="font-mono text-[0.6875rem] text-muted-foreground tabular-nums">
                        {rules.length}
                      </span>
                    </div>
                    <p className="text-[0.6875rem] leading-[1.45] text-muted-foreground">
                      {t(hintKey)}
                    </p>
                    {rules.length === 0 ? (
                      <p className="rounded-lg border border-dashed border-border/80 px-2.5 py-2 text-[0.6875rem] text-muted-foreground/80">
                        {t("settings:governance.emptyBucket")}
                      </p>
                    ) : (
                      <ul className="max-h-48 space-y-1.5 overflow-y-auto overscroll-contain pe-0.5">
                        {rules.map(rule => {
                          const removing = mutatingKey === `remove:${id}:${rule}`;
                          return (
                            <li
                              key={rule}
                              className="flex min-w-0 items-center justify-between gap-1.5 rounded-lg border border-border/80 bg-background px-2.5 py-1.5 dark:bg-muted/20"
                            >
                              <code className="min-w-0 flex-1 break-all font-mono text-[0.6875rem] text-foreground">
                                {rule}
                              </code>
                              <Button
                                type="button"
                                variant="ghost"
                                size="icon-xs"
                                disabled={Boolean(mutatingKey)}
                                aria-label={t("settings:governance.removeRuleAria", { rule })}
                                title={t("settings:governance.removeRuleAria", { rule })}
                                onClick={() => void handleRemoveRule(id, rule)}
                                className="shrink-0 text-muted-foreground hover:text-status-danger"
                              >
                                {removing
                                  ? <LoaderCircle className="size-3 animate-spin" aria-hidden="true" />
                                  : <Trash2 className="size-3" aria-hidden="true" />}
                              </Button>
                            </li>
                          );
                        })}
                      </ul>
                    )}
                  </div>
                );
              })}
            </div>

            {/* Project-level permission rules & diagnostics */}
            {data?.project && (
              <div className="space-y-2.5 p-4 sm:p-5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="min-w-0">
                    <p className="text-xs font-medium text-foreground">
                      {t("settings:governance.projectRulesTitle")} · {data.project.name}
                    </p>
                    <p className="truncate font-mono text-[0.6875rem] text-muted-foreground" title={data.project.path}>
                      {data.project.path}
                    </p>
                  </div>
                  <span
                    className={cn(
                      "inline-flex shrink-0 items-center gap-1 rounded-md border px-2 py-0.5 text-[0.6875rem] font-medium",
                      data.project.trusted
                        ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
                        : "border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300",
                    )}
                  >
                    {data.project.trusted
                      ? <ShieldCheck className="size-3" aria-hidden="true" />
                      : <ShieldAlert className="size-3" aria-hidden="true" />}
                    <span>
                      {data.project.trusted
                        ? t("settings:governance.projectTrusted")
                        : t("settings:governance.projectUntrusted")}
                    </span>
                  </span>
                </div>

                {!data.project.exists ? (
                  <p className="text-xs text-muted-foreground">
                    {t("settings:governance.projectRulesNone")}
                  </p>
                ) : !data.project.trusted ? (
                  <p className="flex items-start gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-800 dark:text-amber-200">
                    <AlertTriangle className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
                    <span>{t("settings:governance.projectUntrustedHint")}</span>
                  </p>
                ) : (
                  <div className="flex flex-wrap gap-1.5">
                    {(["deny", "ask", "allow"] as const).flatMap(targetBucket =>
                      data.project!.rules[targetBucket].map(rule => (
                        <span
                          key={`${targetBucket}:${rule}`}
                          className="inline-flex items-center gap-1.5 rounded-md border border-border bg-background px-2 py-0.5 font-mono text-[0.6875rem] text-foreground"
                        >
                          <span className="text-muted-foreground">{bucketLabel(targetBucket)}:</span>
                          <span>{rule}</span>
                        </span>
                      )),
                    )}
                  </div>
                )}

                {data.diagnostics.length > 0 && (
                  <ul className="space-y-1">
                    {data.diagnostics.map((diag, idx) => (
                      <li
                        key={`${diag.code}-${idx}`}
                        className="flex items-start gap-2 rounded-lg border border-amber-500/30 bg-amber-500/5 px-2.5 py-1.5 text-[0.6875rem] text-muted-foreground"
                      >
                        <AlertTriangle className="mt-0.5 size-3 shrink-0 text-amber-600 dark:text-amber-400" aria-hidden="true" />
                        <span className="min-w-0 break-words">
                          <code className="font-mono text-foreground">{diag.code}</code>
                          {diag.detail ? ` — ${diag.detail}` : ""}
                        </span>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}

            {/* Collapsible Policy Simulator */}
            <div className="p-4 sm:p-5">
              <button
                type="button"
                aria-expanded={simulatorOpen}
                aria-controls={simPanelId}
                onClick={() => setSimulatorOpen(open => !open)}
                className="flex w-full items-center justify-between gap-2 rounded-lg py-0.5 text-start focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
              >
                <span className="flex min-w-0 items-center gap-2 text-xs font-medium text-foreground">
                  <FlaskConical className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                  <span>{t("settings:governance.simulatorToggle")}</span>
                </span>
                {simulatorOpen
                  ? <ChevronDown className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                  : <ChevronRight className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />}
              </button>

              {simulatorOpen && (
                <div id={simPanelId} className="mt-3 space-y-3">
                  <p className="text-xs text-muted-foreground">
                    {t("settings:governance.simulatorDescription")}
                  </p>
                  <form onSubmit={handleSimulate} className="grid grid-cols-1 gap-2.5 sm:grid-cols-12 sm:items-end">
                    <div className="sm:col-span-3">
                      <label htmlFor={simToolId} className="mb-1 block text-[0.6875rem] text-muted-foreground">
                        {t("settings:governance.simToolLabel")}
                      </label>
                      <Select value={simTool} onValueChange={setSimTool}>
                        <SelectTrigger id={simToolId} size="sm" className="h-9 w-full rounded-lg font-mono text-xs sm:h-8">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          {SIMULATOR_TOOLS.map(tool => (
                            <SelectItem key={tool} value={tool} className="font-mono text-xs">
                              {tool}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </div>

                    <div className="sm:col-span-4">
                      <label htmlFor={simTargetId} className="mb-1 block text-[0.6875rem] text-muted-foreground">
                        {t("settings:governance.simTargetLabel")}
                      </label>
                      <Input
                        id={simTargetId}
                        type="text"
                        value={simTarget}
                        onChange={event => setSimTarget(event.target.value)}
                        placeholder={
                          simTool === "run_command"
                            ? t("settings:governance.simTargetCommandPlaceholder")
                            : t("settings:governance.simTargetPathPlaceholder")
                        }
                        className="h-9 rounded-lg font-mono text-base sm:h-8 md:text-xs"
                      />
                    </div>

                    <div className="sm:col-span-3">
                      <label htmlFor={simModeId} className="mb-1 block text-[0.6875rem] text-muted-foreground">
                        {t("settings:governance.simModeLabel")}
                      </label>
                      <Select
                        value={simMode}
                        onValueChange={value => {
                          if (isSimMode(value)) setSimMode(value);
                        }}
                      >
                        <SelectTrigger id={simModeId} size="sm" className="h-9 w-full rounded-lg text-xs sm:h-8">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="ask">{t("settings:governance.simModeAsk")}</SelectItem>
                          <SelectItem value="auto">{t("settings:governance.simModeAuto")}</SelectItem>
                          <SelectItem value="full">{t("settings:governance.simModeFull")}</SelectItem>
                          <SelectItem value="plan">{t("settings:governance.simModePlan")}</SelectItem>
                        </SelectContent>
                      </Select>
                    </div>

                    <div className="sm:col-span-2">
                      <Button type="submit" size="sm" variant="secondary" disabled={simRunning} className="h-9 w-full rounded-lg sm:h-8">
                        {simRunning && <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />}
                        {simRunning ? t("settings:governance.simTesting") : t("settings:governance.simRunButton")}
                      </Button>
                    </div>
                  </form>

                  {simError && (
                    <p role="alert" className="text-xs text-status-danger">{simError}</p>
                  )}

                  {simResult && (
                    <div
                      role="status"
                      className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border bg-background px-3 py-2.5 dark:bg-muted/20"
                    >
                      <div className="flex min-w-0 flex-wrap items-center gap-2">
                        <span
                          className={cn(
                            "inline-flex items-center gap-1.5 rounded-md border px-2 py-0.5 text-xs font-medium",
                            simResult.decision === "deny"
                              ? "border-status-danger/30 bg-status-danger/10 text-status-danger"
                              : simResult.decision === "ask"
                                ? "border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300"
                                : "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300",
                          )}
                        >
                          {simResult.decision === "deny"
                            ? <ShieldBan className="size-3.5" aria-hidden="true" />
                            : simResult.decision === "ask"
                              ? <ShieldAlert className="size-3.5" aria-hidden="true" />
                              : <ShieldCheck className="size-3.5" aria-hidden="true" />}
                          <span>
                            {simResult.decision === "deny"
                              ? t("settings:governance.simVerdictDeny")
                              : simResult.decision === "ask"
                                ? t("settings:governance.simVerdictAsk")
                                : t("settings:governance.simVerdictAllow")}
                          </span>
                        </span>

                        <span className="text-xs text-muted-foreground">
                          {simResult.source === "plan"
                            ? t("settings:governance.simSourcePlan")
                            : simResult.source === "mode"
                              ? t("settings:governance.simSourceMode", { mode: simResult.mode })
                              : t("settings:governance.simSourceMatched", {
                                  origin: originLabel(simResult.ruleOrigin),
                                  source: bucketLabel(simResult.source),
                                })}
                        </span>

                        {simResult.matchedRule && (
                          <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-[0.6875rem] text-foreground">
                            {simResult.matchedRule}
                          </code>
                        )}
                      </div>
                    </div>
                  )}
                </div>
              )}
            </div>
          </>
        )}
      </div>
    </section>
  );
}
