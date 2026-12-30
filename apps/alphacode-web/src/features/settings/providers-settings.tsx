import { Fragment, useId, useMemo, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Activity,
  Check,
  Hand,
  KeyRound,
  LoaderCircle,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  ShieldAlert,
  ShieldCheck,
  Star,
  Trash2,
  X,
} from "lucide-react";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import type { PermissionMode, ReasoningEffort } from "@/features/sessions/api";
import {
  extractModelPrefix,
  formatShortModelName,
  groupModelIdsByUpstream,
  groupProviderModels,
  inferModelIconHint,
  type ProviderModelGroup,
  type ProviderModelGroupItem,
} from "@/features/sessions/model-picker-groups";
import { ProviderIcon } from "@/features/sessions/provider-icon";
import { useTranslation } from "@/i18n/react";
import { cn } from "@/lib/utils";
import {
  addProviderModel,
  deleteCustomProvider,
  discoverProviderModels,
  getProviderCatalog,
  providerCatalogQueryKey,
  removeProviderModel,
  saveCustomProvider,
  setDefaultModel,
  testProviderConnection,
  updateGlobalDefaults,
  type CustomProviderSummary,
  type ProviderAdapterKind,
  type ProviderAuthKind,
  type ProviderConnectionTestResult,
  type ProviderModelSummary,
  type UpdateGlobalDefaultsInput,
} from "./providers-api";

const PROVIDER_TEMPLATES = [
  {
    id: "deepseek",
    labelKey: "settings:providers.templates.deepseek",
    name: "DeepSeek",
    adapter: "openai-completions",
    baseURL: "https://api.deepseek.com/v1",
    authKind: "stored",
    apiKeyEnv: "DEEPSEEK_API_KEY",
    defaultModelId: "deepseek-chat",
  },
  {
    id: "openrouter",
    labelKey: "settings:providers.templates.openrouter",
    name: "OpenRouter",
    adapter: "openai-completions",
    baseURL: "https://openrouter.ai/api/v1",
    authKind: "stored",
    apiKeyEnv: "OPENROUTER_API_KEY",
    defaultModelId: "anthropic/claude-sonnet-4",
  },
  {
    id: "ollama",
    labelKey: "settings:providers.templates.ollama",
    name: "Ollama",
    adapter: "openai-completions",
    baseURL: "http://127.0.0.1:11434/v1",
    authKind: "none",
    apiKeyEnv: "",
    defaultModelId: "qwen2.5-coder:14b",
  },
  {
    id: "anthropic",
    labelKey: "settings:providers.templates.anthropic",
    name: "Anthropic",
    adapter: "anthropic-messages",
    baseURL: "https://api.anthropic.com/v1",
    authKind: "stored",
    apiKeyEnv: "ANTHROPIC_API_KEY",
    defaultModelId: "claude-sonnet-4-20250514",
  },
  {
    id: "openai",
    labelKey: "settings:providers.templates.openai",
    name: "OpenAI",
    adapter: "openai-responses",
    baseURL: "https://api.openai.com/v1",
    authKind: "stored",
    apiKeyEnv: "OPENAI_API_KEY",
    defaultModelId: "gpt-5.4",
  },
  {
    id: "custom",
    labelKey: "settings:providers.templates.custom",
    name: "",
    adapter: "openai-completions",
    baseURL: "https://api.example.com/v1",
    authKind: "stored",
    apiKeyEnv: "CUSTOM_API_KEY",
    defaultModelId: "",
  },
] as const;

type TemplateItem = (typeof PROVIDER_TEMPLATES)[number];

interface FormState {
  id: string;
  name: string;
  adapter: ProviderAdapterKind;
  baseURL: string;
  authKind: ProviderAuthKind;
  apiKey: string;
  existingMaskedKey?: string;
  apiKeyEnv: string;
  defaultModelId: string;
  setAsDefault: boolean;
}

const emptyForm: FormState = {
  id: "deepseek",
  name: "DeepSeek",
  adapter: "openai-completions",
  baseURL: "https://api.deepseek.com/v1",
  authKind: "stored",
  apiKey: "",
  apiKeyEnv: "DEEPSEEK_API_KEY",
  defaultModelId: "deepseek-chat",
  setAsDefault: true,
};

function isAdapter(value: string): value is ProviderAdapterKind {
  return value === "openai-completions" || value === "openai-responses" || value === "anthropic-messages";
}

function isAuthKind(value: string): value is ProviderAuthKind {
  return value === "stored" || value === "env" || value === "none";
}

function isReasoningEffort(value: string): value is ReasoningEffort {
  return value === "off" || value === "minimal" || value === "low" || value === "medium" || value === "high" || value === "xhigh";
}

function isPermissionMode(value: string): value is PermissionMode {
  return value === "ask" || value === "auto" || value === "full";
}

const DEFAULT_EFFORT_OPTIONS: readonly {
  readonly value: ReasoningEffort;
  readonly labelKey:
    | "settings:providers.effortOff"
    | "settings:providers.effortMinimal"
    | "settings:providers.effortLow"
    | "settings:providers.effortMedium"
    | "settings:providers.effortHigh"
    | "settings:providers.effortXhigh";
}[] = [
  { value: "off", labelKey: "settings:providers.effortOff" },
  { value: "minimal", labelKey: "settings:providers.effortMinimal" },
  { value: "low", labelKey: "settings:providers.effortLow" },
  { value: "medium", labelKey: "settings:providers.effortMedium" },
  { value: "high", labelKey: "settings:providers.effortHigh" },
  { value: "xhigh", labelKey: "settings:providers.effortXhigh" },
];

const DEFAULT_PERMISSION_OPTIONS = [
  { value: "ask" as const, Icon: Hand },
  { value: "auto" as const, Icon: ShieldCheck },
  { value: "full" as const, Icon: ShieldAlert },
] as const;

function handleHorizontalTabKeyDown<T extends string>(
  event: KeyboardEvent<HTMLDivElement>,
  tabIds: readonly T[],
  activeId: T,
  tabRefs: React.RefObject<Array<HTMLButtonElement | null>>,
  onSelect: (id: T) => void,
) {
  const total = tabIds.length;
  if (total <= 1) return;
  const currentIndex = Math.max(0, tabIds.indexOf(activeId));
  let nextIndex: number | undefined;
  if (event.key === "ArrowRight") {
    nextIndex = (currentIndex + 1) % total;
  } else if (event.key === "ArrowLeft") {
    nextIndex = (currentIndex - 1 + total) % total;
  } else if (event.key === "Home") {
    nextIndex = 0;
  } else if (event.key === "End") {
    nextIndex = total - 1;
  }
  if (nextIndex === undefined) return;
  event.preventDefault();
  const nextId = tabIds[nextIndex];
  if (!nextId) return;
  onSelect(nextId);
  tabRefs.current[nextIndex]?.focus();
}

function ModelRow({
  providerId,
  group,
  entry,
  isDefault,
  busyAction,
  onSetDefault,
  onRemoveModel,
}: {
  readonly providerId: string;
  readonly group: ProviderModelGroup;
  readonly entry: ProviderModelGroupItem;
  readonly isDefault: boolean;
  readonly busyAction: string | null;
  readonly onSetDefault: (modelId: string, providerId: string) => void;
  readonly onRemoveModel: (providerId: string, modelId: string) => void;
}) {
  const { t } = useTranslation();
  const shownId = group.prefix ? entry.shortName : entry.model.id;

  return (
    <div
      className={cn(
        "group/row flex items-center justify-between gap-3 px-3 py-2 transition-colors",
        isDefault
          ? "bg-surface-sunken/65 dark:bg-accent/35"
          : "hover:bg-surface-sunken/50 dark:hover:bg-muted/25",
      )}
    >
      <div className="flex min-w-0 flex-1 items-center gap-2.5">
        <ProviderIcon
          hint={entry.iconHint}
          label={group.label}
          className="size-4 shrink-0 text-muted-foreground"
        />
        <div className="min-w-0 flex-1">
          {entry.displayName ? (
            <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
              <span className="truncate text-[0.8125rem] leading-5 font-medium text-foreground">
                {entry.displayName}
              </span>
              <Tooltip>
                <TooltipTrigger asChild>
                  <code className="truncate font-mono text-[0.75rem] leading-5 text-muted-foreground">
                    {shownId}
                  </code>
                </TooltipTrigger>
                <TooltipContent className="font-mono text-xs">{entry.model.id}</TooltipContent>
              </Tooltip>
              {entry.sourceTag && (
                <span className="truncate text-[0.6875rem] leading-4 text-muted-foreground/80">
                  · {entry.sourceTag}
                </span>
              )}
            </div>
          ) : (
            <Tooltip>
              <TooltipTrigger asChild>
                <code className="block truncate font-mono text-[0.8125rem] leading-5 font-medium text-foreground">
                  {shownId}
                </code>
              </TooltipTrigger>
              <TooltipContent className="font-mono text-xs">{entry.model.id}</TooltipContent>
            </Tooltip>
          )}
        </div>
      </div>

      <div className="flex shrink-0 items-center gap-1">
        {isDefault ? (
          <span
            className="inline-flex h-7 items-center gap-1 rounded-md border border-foreground/20 bg-background px-2 text-[0.6875rem] font-medium text-foreground shadow-2xs dark:bg-card"
            aria-label={t("settings:providers.isDefault")}
          >
            <Star className="size-3 shrink-0 fill-current" aria-hidden="true" />
            <span>{t("settings:providers.defaultBadgeShort")}</span>
          </span>
        ) : (
          <Tooltip>
            <TooltipTrigger asChild>
              <button
                type="button"
                className="inline-flex h-7 items-center gap-1 rounded-md px-2 text-[0.6875rem] text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-50"
                disabled={Boolean(busyAction)}
                aria-label={t("settings:providers.setDefaultAria", { modelId: entry.model.id })}
                onClick={() => onSetDefault(entry.model.id, providerId)}
              >
                <Star className="size-3 shrink-0" aria-hidden="true" />
                <span className="hidden sm:inline">{t("settings:providers.setDefaultShort")}</span>
              </button>
            </TooltipTrigger>
            <TooltipContent>{t("settings:providers.setDefault")}</TooltipContent>
          </Tooltip>
        )}

        <Tooltip>
          <TooltipTrigger asChild>
            <button
              type="button"
              className="flex size-7 items-center justify-center rounded-md text-muted-foreground/75 transition-colors hover:bg-status-danger-bg hover:text-status-danger focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-50"
              disabled={Boolean(busyAction)}
              aria-label={t("settings:providers.removeModelAria", { modelId: entry.model.id })}
              onClick={() => onRemoveModel(providerId, entry.model.id)}
            >
              <X className="size-3.5" aria-hidden="true" />
            </button>
          </TooltipTrigger>
          <TooltipContent>{t("settings:providers.removeModelAria", { modelId: entry.model.id })}</TooltipContent>
        </Tooltip>
      </div>
    </div>
  );
}

function ProviderCard({
  provider,
  defaultProviderId,
  defaultModelId,
  testResult,
  isTesting,
  busyAction,
  isAddingModel,
  newModelId,
  newModelLabel,
  focusedModelId,
  onNewModelIdChange,
  onNewModelLabelChange,
  onStartAddModel,
  onCancelAddModel,
  onSubmitAddModel,
  onTestProvider,
  onOpenDiscover,
  onEditProvider,
  onDeleteProvider,
  onSetDefault,
  onRemoveModel,
}: {
  readonly provider: CustomProviderSummary;
  readonly defaultProviderId?: string;
  readonly defaultModelId?: string;
  readonly testResult?: ProviderConnectionTestResult;
  readonly isTesting: boolean;
  readonly busyAction: string | null;
  readonly isAddingModel: boolean;
  readonly newModelId: string;
  readonly newModelLabel: string;
  readonly focusedModelId?: string;
  readonly onNewModelIdChange: (value: string) => void;
  readonly onNewModelLabelChange: (value: string) => void;
  readonly onStartAddModel: () => void;
  readonly onCancelAddModel: () => void;
  readonly onSubmitAddModel: (event: FormEvent) => void;
  readonly onTestProvider: () => void;
  readonly onOpenDiscover: () => void;
  readonly onEditProvider: () => void;
  readonly onDeleteProvider: () => void;
  readonly onSetDefault: (modelId: string, providerId: string) => void;
  readonly onRemoveModel: (providerId: string, modelId: string) => void;
}) {
  const { t } = useTranslation();
  const baseId = useId();
  const vendorTabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const [selectedVendor, setSelectedVendor] = useState<string | null>(null);
  const [modelFilter, setModelFilter] = useState("");
  const [lastFocusedModelId, setLastFocusedModelId] = useState<string | undefined>(undefined);

  const groups = useMemo(() => groupProviderModels(provider), [provider]);
  const hasMultipleVendors = groups.length > 1;
  const providerIconHint = useMemo(() => inferModelIconHint("", provider), [provider]);

  // If a model was just added to this provider, focus its vendor tab automatically.
  if (focusedModelId && focusedModelId !== lastFocusedModelId) {
    setLastFocusedModelId(focusedModelId);
    if (hasMultipleVendors && selectedVendor !== "all") {
      const targetGroup = groups.find(group => group.items.some(item => item.model.id === focusedModelId));
      if (targetGroup) {
        setSelectedVendor(targetGroup.key);
      }
    }
  }

  const defaultVendorKey = useMemo(() => {
    if (!hasMultipleVendors) return groups[0]?.key ?? "all";
    if (defaultProviderId === provider.id && defaultModelId) {
      const matched = groups.find(group => group.items.some(item => item.model.id === defaultModelId));
      if (matched) return matched.key;
    }
    return groups[0]?.key ?? "all";
  }, [defaultModelId, defaultProviderId, groups, hasMultipleVendors, provider.id]);

  const effectiveVendor = useMemo(() => {
    if (!hasMultipleVendors) return groups[0]?.key ?? "all";
    if (selectedVendor === "all") return "all";
    if (selectedVendor && groups.some(group => group.key === selectedVendor)) {
      return selectedVendor;
    }
    return defaultVendorKey;
  }, [defaultVendorKey, groups, hasMultipleVendors, selectedVendor]);

  const filterTokens = useMemo(
    () => modelFilter.trim().toLowerCase().split(/\s+/).filter(Boolean),
    [modelFilter],
  );
  const isFiltering = filterTokens.length > 0;

  const visibleGroups = useMemo(() => {
    if (isFiltering) {
      return groups
        .map(group => ({
          ...group,
          items: group.items.filter(item => {
            const haystack = [
              item.model.id,
              item.shortName,
              item.model.label ?? "",
              group.label,
            ].join(" ").toLowerCase();
            return filterTokens.every(token => haystack.includes(token));
          }),
        }))
        .filter(group => group.items.length > 0);
    }
    if (hasMultipleVendors && effectiveVendor !== "all") {
      const activeGroup = groups.find(group => group.key === effectiveVendor);
      return activeGroup ? [activeGroup] : groups;
    }
    return groups;
  }, [effectiveVendor, filterTokens, groups, hasMultipleVendors, isFiltering]);

  const authBadge = provider.authKind === "none"
    ? { label: t("settings:providers.authNoneShort"), tone: "text-muted-foreground border-border/80 bg-muted/40" }
    : provider.authKind === "stored"
      ? provider.authConfigured
        ? {
          label: provider.maskedKey
            ? t("settings:providers.authStoredMasked", { masked: provider.maskedKey })
            : t("settings:providers.authStoredSet"),
          tone: "text-status-success border-status-success-border bg-status-success-bg",
        }
        : { label: t("settings:providers.authMissing"), tone: "text-status-warning border-status-warning-border bg-status-warning-bg" }
      : provider.authConfigured
        ? { label: `$${provider.apiKeyEnv ?? "ENV"}`, tone: "text-status-success border-status-success-border bg-status-success-bg" }
        : { label: t("settings:providers.authEnvMissing", { env: provider.apiKeyEnv ?? "ENV" }), tone: "text-status-warning border-status-warning-border bg-status-warning-bg" };

  const vendorTabIds = useMemo(
    () => (hasMultipleVendors ? [...groups.map(group => group.key), "all"] : []),
    [groups, hasMultipleVendors],
  );
  const showSearch = provider.models.length > 6;
  const panelId = `${baseId}-panel`;
  const tabIdFor = (key: string) => `${baseId}-vendor-${key}`;
  const activeTabForAria = isFiltering ? "all" : effectiveVendor;
  const showGroupHeaders = hasMultipleVendors && (isFiltering || effectiveVendor === "all");

  return (
    <article className="overflow-hidden rounded-xl border border-border/85 bg-card">
      {/* Provider header */}
      <div className="flex flex-col gap-3 px-4 py-3.5 sm:flex-row sm:items-start sm:justify-between sm:px-5 sm:py-4">
        <div className="flex min-w-0 items-start gap-3">
          <div className="flex size-9 shrink-0 items-center justify-center rounded-lg border border-border/75 bg-surface-sunken/70 text-foreground">
            <ProviderIcon hint={providerIconHint} label={provider.name} className="size-[18px]" />
          </div>
          <div className="min-w-0 space-y-1">
            <div className="flex flex-wrap items-center gap-1.5">
              <h3 className="text-[0.875rem] leading-5 font-semibold text-foreground">{provider.name}</h3>
              <span className="rounded-md bg-muted px-1.5 py-0.5 font-mono text-[0.6875rem] text-muted-foreground">
                {provider.adapter}
              </span>
              <span className={cn("inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 text-[0.6875rem]", authBadge.tone)}>
                {provider.authKind !== "none" && <KeyRound className="size-2.5" aria-hidden="true" />}
                {authBadge.label}
              </span>
              {testResult && (
                <span
                  role="status"
                  className={cn(
                    "inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 font-mono text-[0.6875rem] tabular-nums",
                    testResult.ok
                      ? "border-status-success-border bg-status-success-bg text-status-success"
                      : "border-status-danger-border bg-status-danger-bg text-status-danger",
                  )}
                >
                  {testResult.ok
                    ? t("settings:providers.testOk", { ms: testResult.latencyMs, count: testResult.modelCount ?? 0 })
                    : t("settings:providers.testFailed", { ms: testResult.latencyMs })}
                </span>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted-foreground">
              <span className="max-w-full truncate font-mono text-[0.75rem]" title={provider.baseURL}>
                {provider.baseURL}
              </span>
              {provider.models.length > 0 && (
                <>
                  <span aria-hidden="true" className="text-muted-foreground/45">·</span>
                  <span className="shrink-0 tabular-nums">
                    {t("settings:providers.modelCount", { count: provider.models.length })}
                  </span>
                  {hasMultipleVendors && (
                    <>
                      <span aria-hidden="true" className="text-muted-foreground/45">·</span>
                      <span className="shrink-0 tabular-nums">
                        {t("settings:providers.vendorCount", { count: groups.length })}
                      </span>
                    </>
                  )}
                </>
              )}
            </div>
          </div>
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-1.5">
          <Button
            size="sm"
            variant="outline"
            className="h-7 gap-1 rounded-lg px-2.5 text-xs"
            disabled={Boolean(busyAction) || isTesting}
            onClick={onTestProvider}
          >
            {isTesting
              ? <LoaderCircle className="size-3 motion-safe:animate-spin" aria-hidden="true" />
              : <Activity className="size-3" aria-hidden="true" />}
            {isTesting ? t("settings:providers.testingConnection") : t("settings:providers.testConnection")}
          </Button>
          <Button
            size="sm"
            variant="outline"
            className="h-7 gap-1 rounded-lg px-2.5 text-xs"
            disabled={Boolean(busyAction)}
            onClick={onOpenDiscover}
          >
            <RefreshCw className="size-3" aria-hidden="true" />
            {t("settings:providers.fetchModels")}
          </Button>
          <Button
            size="sm"
            variant="outline"
            className="h-7 gap-1 rounded-lg px-2.5 text-xs"
            disabled={Boolean(busyAction)}
            onClick={onEditProvider}
          >
            <Pencil className="size-3" aria-hidden="true" />
            {t("settings:providers.edit")}
          </Button>
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                size="icon-xs"
                variant="ghost"
                className="size-7 rounded-lg text-muted-foreground hover:text-status-danger"
                disabled={Boolean(busyAction)}
                aria-label={t("settings:providers.deleteProviderAria", { name: provider.name })}
                onClick={onDeleteProvider}
              >
                <Trash2 className="size-3.5" aria-hidden="true" />
              </Button>
            </TooltipTrigger>
            <TooltipContent>{t("settings:providers.deleteProviderAria", { name: provider.name })}</TooltipContent>
          </Tooltip>
        </div>
      </div>

      {/* Isolated vendor tabs & structured model list */}
      <div className="border-t border-separator/80 bg-surface-sunken/30 px-4 py-3.5 sm:px-5 sm:py-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          {hasMultipleVendors ? (
            <div
              role="tablist"
              aria-label={t("settings:providers.vendorTabsAria", { name: provider.name })}
              onKeyDown={event => {
                handleHorizontalTabKeyDown(event, vendorTabIds, activeTabForAria, vendorTabRefs, next => {
                  setSelectedVendor(next);
                  if (modelFilter) setModelFilter("");
                });
              }}
              className="flex min-w-0 flex-wrap items-center gap-1"
            >
              {groups.map((group, index) => {
                const selected = !isFiltering && effectiveVendor === group.key;
                const containsDefault = defaultProviderId === provider.id
                  && group.items.some(item => item.model.id === defaultModelId);
                return (
                  <button
                    key={group.key}
                    ref={el => { vendorTabRefs.current[index] = el; }}
                    id={tabIdFor(group.key)}
                    type="button"
                    role="tab"
                    aria-selected={selected}
                    aria-controls={panelId}
                    tabIndex={selected ? 0 : -1}
                    onClick={() => {
                      setSelectedVendor(group.key);
                      if (modelFilter) setModelFilter("");
                    }}
                    className={cn(
                      "inline-flex h-7.5 items-center gap-1.5 rounded-lg border px-2.5 text-xs transition-colors focus-visible:outline-2 focus-visible:outline-ring",
                      selected
                        ? "border-border bg-background font-medium text-foreground shadow-2xs dark:bg-card"
                        : "border-transparent bg-transparent text-muted-foreground hover:bg-background/70 hover:text-foreground",
                    )}
                  >
                    <ProviderIcon hint={group.iconHint} label={group.label} className="size-3.5" />
                    <span>{group.label}</span>
                    {containsDefault && (
                      <Star className="size-2.5 shrink-0 fill-current text-foreground/75" aria-hidden="true" />
                    )}
                    <span className="rounded-full bg-muted/85 px-1.5 py-px text-[0.6875rem] leading-tight text-muted-foreground tabular-nums">
                      {group.items.length}
                    </span>
                  </button>
                );
              })}

              <span aria-hidden="true" className="mx-0.5 h-4 w-px bg-separator/90" />

              <button
                ref={el => { vendorTabRefs.current[groups.length] = el; }}
                id={tabIdFor("all")}
                type="button"
                role="tab"
                aria-selected={isFiltering || effectiveVendor === "all"}
                aria-controls={panelId}
                tabIndex={isFiltering || effectiveVendor === "all" ? 0 : -1}
                onClick={() => {
                  setSelectedVendor("all");
                  if (modelFilter) setModelFilter("");
                }}
                className={cn(
                  "inline-flex h-7.5 items-center gap-1.5 rounded-lg border px-2.5 text-xs transition-colors focus-visible:outline-2 focus-visible:outline-ring",
                  isFiltering || effectiveVendor === "all"
                    ? "border-border bg-background font-medium text-foreground shadow-2xs dark:bg-card"
                    : "border-transparent bg-transparent text-muted-foreground hover:bg-background/70 hover:text-foreground",
                )}
              >
                <span>{t("settings:providers.allVendors")}</span>
                <span className="rounded-full bg-muted/85 px-1.5 py-px text-[0.6875rem] leading-tight text-muted-foreground tabular-nums">
                  {provider.models.length}
                </span>
              </button>
            </div>
          ) : (
            <div className="flex items-center gap-2">
              <span className="text-xs font-medium text-muted-foreground">
                {t("settings:providers.configuredModels")}
              </span>
              {provider.models.length > 0 && (
                <span className="rounded-full bg-muted px-1.5 py-px text-[0.6875rem] text-muted-foreground tabular-nums">
                  {provider.models.length}
                </span>
              )}
            </div>
          )}

          {!isAddingModel && (
            <button
              type="button"
              className="inline-flex h-7 shrink-0 items-center gap-1 rounded-lg border border-dashed border-border bg-background/70 px-2.5 text-xs text-muted-foreground transition-colors hover:border-input hover:bg-background hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
              onClick={onStartAddModel}
            >
              <Plus className="size-3" aria-hidden="true" />
              {t("settings:providers.addModel")}
            </button>
          )}
        </div>

        {showSearch && (
          <div className="relative mt-2.5 flex items-center">
            <Search aria-hidden="true" className="pointer-events-none absolute start-2.5 size-3.5 text-muted-foreground/75" />
            <Input
              type="search"
              value={modelFilter}
              onChange={event => setModelFilter(event.target.value)}
              placeholder={t("settings:providers.filterModelsPlaceholder", { name: provider.name })}
              aria-label={t("settings:providers.filterModelsAria", { name: provider.name })}
              className="h-8 rounded-lg border-border/80 bg-background pe-8 ps-8 text-xs shadow-none [&::-webkit-search-cancel-button]:appearance-none"
            />
            {modelFilter && (
              <button
                type="button"
                aria-label={t("settings:providers.clearFilter")}
                onClick={() => setModelFilter("")}
                className="absolute end-1.5 flex size-5 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
              >
                <X className="size-3" aria-hidden="true" />
              </button>
            )}
          </div>
        )}

        {isAddingModel && (
          <form
            className="mt-3 flex flex-wrap items-center gap-1.5 rounded-lg border border-border/80 bg-background p-2.5"
            onSubmit={onSubmitAddModel}
          >
            <Input
              value={newModelId}
              onChange={event => onNewModelIdChange(event.target.value)}
              placeholder={t("settings:providers.modelIdPlaceholder")}
              aria-label={t("settings:providers.fieldModelId")}
              className="h-7.5 min-w-44 flex-1 rounded-lg font-mono text-xs"
              autoFocus
            />
            <Input
              value={newModelLabel}
              onChange={event => onNewModelLabelChange(event.target.value)}
              placeholder={t("settings:providers.modelLabelPlaceholder")}
              aria-label={t("settings:providers.fieldModelLabel")}
              className="h-7.5 w-32 rounded-lg text-xs"
            />
            <Button
              type="submit"
              size="sm"
              className="h-7.5 rounded-lg px-2.5 text-xs"
              disabled={!newModelId.trim() || Boolean(busyAction)}
            >
              {t("settings:providers.add")}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="h-7.5 rounded-lg px-2 text-xs"
              onClick={onCancelAddModel}
            >
              {t("settings:providers.cancel")}
            </Button>
          </form>
        )}

        <div
          id={hasMultipleVendors ? panelId : undefined}
          role={hasMultipleVendors ? "tabpanel" : undefined}
          aria-labelledby={hasMultipleVendors ? tabIdFor(activeTabForAria) : undefined}
          className="mt-3"
        >
          {provider.models.length === 0 ? (
            <p className="rounded-lg border border-dashed border-border/80 bg-background/60 px-3 py-3 text-xs text-muted-foreground">
              {t("settings:providers.noModelsYet")}
            </p>
          ) : visibleGroups.length === 0 ? (
            <div className="flex items-center justify-between gap-2 rounded-lg border border-dashed border-border/80 bg-background/60 px-3 py-3 text-xs text-muted-foreground">
              <span>{t("settings:providers.noMatchingModels")}</span>
              <Button type="button" size="sm" variant="ghost" className="h-6 rounded-md px-2 text-xs" onClick={() => setModelFilter("")}>
                {t("settings:providers.clearFilter")}
              </Button>
            </div>
          ) : showGroupHeaders ? (
            <div className="space-y-3">
              {visibleGroups.map(group => (
                <div key={group.key} className="space-y-1.5">
                  <div className="flex items-center justify-between gap-2 px-0.5">
                    <span className="flex min-w-0 items-center gap-1.5 text-xs font-medium text-foreground">
                      <ProviderIcon hint={group.iconHint} label={group.label} className="size-3.5" />
                      <span className="truncate">{group.label}</span>
                    </span>
                    <span className="shrink-0 text-[0.6875rem] text-muted-foreground tabular-nums">
                      {t("settings:providers.modelCount", { count: group.items.length })}
                    </span>
                  </div>
                  <div className="divide-y divide-separator/70 overflow-hidden rounded-lg border border-border/80 bg-background">
                    {group.items.map(entry => (
                      <ModelRow
                        key={entry.model.id}
                        providerId={provider.id}
                        group={group}
                        entry={entry}
                        isDefault={defaultProviderId === provider.id && defaultModelId === entry.model.id}
                        busyAction={busyAction}
                        onSetDefault={onSetDefault}
                        onRemoveModel={onRemoveModel}
                      />
                    ))}
                  </div>
                </div>
              ))}
            </div>
          ) : visibleGroups[0] ? (
            (() => {
              const singleGroup = visibleGroups[0];
              return (
                <div className="divide-y divide-separator/70 overflow-hidden rounded-lg border border-border/80 bg-background">
                  {singleGroup.items.map(entry => (
                    <ModelRow
                      key={entry.model.id}
                      providerId={provider.id}
                      group={singleGroup}
                      entry={entry}
                      isDefault={defaultProviderId === provider.id && defaultModelId === entry.model.id}
                      busyAction={busyAction}
                      onSetDefault={onSetDefault}
                      onRemoveModel={onRemoveModel}
                    />
                  ))}
                </div>
              );
            })()
          ) : null}
        </div>
      </div>
    </article>
  );
}

export function ProvidersSettingsSection() {
  const { t } = useTranslation();
  const client = useQueryClient();
  const providerTabsId = useId();
  const providerTabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const catalogQuery = useQuery({
    queryKey: providerCatalogQueryKey,
    queryFn: ({ signal }) => getProviderCatalog(signal),
    retry: false,
  });

  const [selectedProviderFilter, setSelectedProviderFilter] = useState<string>("all");
  const [dialogOpen, setDialogOpen] = useState(false);
  const [editingProvider, setEditingProvider] = useState<CustomProviderSummary | null>(null);
  const [selectedTemplateId, setSelectedTemplateId] = useState<string>("deepseek");
  const [form, setForm] = useState<FormState>(emptyForm);
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const [discovering, setDiscovering] = useState(false);
  const [discoveredModels, setDiscoveredModels] = useState<readonly string[]>([]);
  const [discoverError, setDiscoverError] = useState<string | null>(null);

  const [addingModelFor, setAddingModelFor] = useState<string | null>(null);
  const [newModelId, setNewModelId] = useState("");
  const [newModelLabel, setNewModelLabel] = useState("");
  const [focusedModels, setFocusedModels] = useState<Record<string, string>>({});
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [sectionError, setSectionError] = useState<string | null>(null);

  const [discoverDialogProvider, setDiscoverDialogProvider] = useState<CustomProviderSummary | null>(null);
  const [discoverDialogModels, setDiscoverDialogModels] = useState<readonly string[]>([]);
  const [discoverDialogLoading, setDiscoverDialogLoading] = useState(false);
  const [discoverDialogFilter, setDiscoverDialogFilter] = useState("");
  const [discoverDialogError, setDiscoverDialogError] = useState<string | null>(null);

  const [deleteTarget, setDeleteTarget] = useState<CustomProviderSummary | null>(null);
  const [testResults, setTestResults] = useState<Record<string, ProviderConnectionTestResult>>({});
  const [testingProviderId, setTestingProviderId] = useState<string | null>(null);

  const catalog = catalogQuery.data;
  const providers = useMemo(() => catalog?.providers ?? [], [catalog?.providers]);

  const effectiveProviderFilter = useMemo(() => {
    if (selectedProviderFilter === "all") return "all";
    return providers.some(provider => provider.id === selectedProviderFilter)
      ? selectedProviderFilter
      : "all";
  }, [providers, selectedProviderFilter]);

  const visibleProviders = useMemo(
    () => (effectiveProviderFilter === "all"
      ? providers
      : providers.filter(provider => provider.id === effectiveProviderFilter)),
    [effectiveProviderFilter, providers],
  );

  const providerFilterTabIds = useMemo(
    () => ["all", ...providers.map(provider => provider.id)],
    [providers],
  );

  async function handleTestProvider(provider: CustomProviderSummary) {
    if (testingProviderId) return;
    setTestingProviderId(provider.id);
    try {
      const result = await testProviderConnection({ providerId: provider.id });
      setTestResults(previous => ({ ...previous, [provider.id]: result }));
    } catch {
      setTestResults(previous => ({
        ...previous,
        [provider.id]: { ok: false, latencyMs: 0, code: "NETWORK_ERROR" },
      }));
    } finally {
      setTestingProviderId(null);
    }
  }

  function openCreateDialog(template: TemplateItem = PROVIDER_TEMPLATES[0]) {
    setEditingProvider(null);
    setSelectedTemplateId(template.id);
    setForm({
      id: template.id === "custom" ? "" : template.id,
      name: template.name,
      adapter: template.adapter,
      baseURL: template.baseURL,
      authKind: template.authKind,
      apiKey: "",
      existingMaskedKey: undefined,
      apiKeyEnv: template.apiKeyEnv,
      defaultModelId: template.defaultModelId,
      setAsDefault: true,
    });
    setFormError(null);
    setDiscoverError(null);
    setDiscoveredModels([]);
    setDialogOpen(true);
  }

  function applyTemplate(template: TemplateItem) {
    setSelectedTemplateId(template.id);
    setForm(previous => ({
      ...previous,
      id: template.id === "custom" ? "" : template.id,
      name: template.name,
      adapter: template.adapter,
      baseURL: template.baseURL,
      authKind: template.authKind,
      apiKeyEnv: template.apiKeyEnv,
      defaultModelId: template.defaultModelId,
    }));
    setFormError(null);
    setDiscoverError(null);
    setDiscoveredModels([]);
  }

  function openEditDialog(provider: CustomProviderSummary) {
    setEditingProvider(provider);
    setSelectedTemplateId(provider.id);
    setForm({
      id: provider.id,
      name: provider.name,
      adapter: provider.adapter,
      baseURL: provider.baseURL,
      authKind: provider.authKind,
      apiKey: "",
      existingMaskedKey: provider.maskedKey,
      apiKeyEnv: provider.apiKeyEnv ?? "",
      defaultModelId: provider.models[0]?.id ?? "",
      setAsDefault: catalog?.defaultProviderId === provider.id,
    });
    setFormError(null);
    setDiscoverError(null);
    setDiscoveredModels([]);
    setDialogOpen(true);
  }

  async function handleFormDiscover() {
    setDiscovering(true);
    setDiscoverError(null);
    try {
      const list = await discoverProviderModels({
        providerId: editingProvider?.id,
        baseURL: form.baseURL.trim(),
        adapter: form.adapter,
        authKind: form.authKind,
        apiKeyEnv: form.apiKeyEnv.trim() || undefined,
        apiKey: form.apiKey.trim() || undefined,
      });
      setDiscoveredModels(list);
      if (list.length === 0) {
        setDiscoverError(t("settings:providers.discoverEmpty"));
      } else if (!form.defaultModelId.trim() && list[0]) {
        setForm(previous => ({ ...previous, defaultModelId: list[0] ?? "" }));
      }
    } catch {
      setDiscoverError(t("settings:providers.discoverFailed"));
    } finally {
      setDiscovering(false);
    }
  }

  async function handleSaveProvider(event: FormEvent) {
    event.preventDefault();
    const id = form.id.trim();
    if (!id || !/^[A-Za-z0-9._-]+$/.test(id) || id === "default") {
      setFormError(t("settings:providers.invalidId"));
      return;
    }
    const baseURL = form.baseURL.trim();
    try {
      const parsed = new URL(baseURL);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new Error("protocol");
    } catch {
      setFormError(t("settings:providers.invalidUrl"));
      return;
    }
    if (form.adapter === "anthropic-messages" && form.authKind === "none") {
      setFormError(t("settings:providers.anthropicNeedsAuth"));
      return;
    }
    if (form.authKind === "stored" && !form.apiKey.trim() && !form.existingMaskedKey) {
      setFormError(t("settings:providers.apiKeyRequired"));
      return;
    }
    if (form.authKind === "env" && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(form.apiKeyEnv.trim())) {
      setFormError(t("settings:providers.invalidEnv"));
      return;
    }

    const defaultModel = form.defaultModelId.trim();
    const models: ProviderModelSummary[] = editingProvider ? [...editingProvider.models] : [];
    if (defaultModel && !models.some(item => item.id === defaultModel)) {
      models.unshift({ id: defaultModel });
    }

    setSaving(true);
    setFormError(null);
    try {
      const updated = await saveCustomProvider({
        id,
        name: form.name.trim() || id,
        adapter: form.adapter,
        baseURL,
        authKind: form.authKind,
        ...(form.authKind === "env" ? { apiKeyEnv: form.apiKeyEnv.trim() } : {}),
        ...(form.authKind === "stored" && form.apiKey.trim() ? { apiKey: form.apiKey.trim() } : {}),
        models,
        ...(form.setAsDefault && defaultModel ? { setDefaultModelId: defaultModel } : {}),
      });
      client.setQueryData(providerCatalogQueryKey, updated);
      setDialogOpen(false);
    } catch {
      setFormError(t("settings:providers.saveFailed"));
    } finally {
      setSaving(false);
    }
  }

  async function handleDeleteProvider(provider: CustomProviderSummary) {
    setBusyAction(`delete:${provider.id}`);
    setSectionError(null);
    try {
      const updated = await deleteCustomProvider(provider.id);
      client.setQueryData(providerCatalogQueryKey, updated);
      setDeleteTarget(null);
    } catch {
      setSectionError(t("settings:providers.deleteFailed"));
    } finally {
      setBusyAction(null);
    }
  }

  async function handleSetDefault(modelId: string, providerId?: string) {
    setBusyAction(`default:${providerId ?? "default"}:${modelId}`);
    setSectionError(null);
    try {
      const updated = await setDefaultModel(modelId, providerId);
      client.setQueryData(providerCatalogQueryKey, updated);
    } catch {
      setSectionError(t("settings:providers.saveFailed"));
    } finally {
      setBusyAction(null);
    }
  }

  async function handleUpdateGlobalDefaults(patch: UpdateGlobalDefaultsInput) {
    const actionKey = patch.permissionMode
      ? `default-permission:${patch.permissionMode}`
      : patch.reasoningEffort
        ? `default-effort:${patch.reasoningEffort}`
        : "default-settings";
    setBusyAction(actionKey);
    setSectionError(null);
    try {
      const updated = await updateGlobalDefaults(patch);
      client.setQueryData(providerCatalogQueryKey, updated);
      if (patch.permissionMode !== undefined) {
        void client.invalidateQueries({ queryKey: ["session"] });
      }
    } catch {
      setSectionError(t("settings:providers.saveFailed"));
    } finally {
      setBusyAction(null);
    }
  }

  async function handleRemoveModel(providerId: string, modelId: string) {
    setBusyAction(`rm:${providerId}:${modelId}`);
    setSectionError(null);
    try {
      const updated = await removeProviderModel(providerId, modelId);
      client.setQueryData(providerCatalogQueryKey, updated);
    } catch {
      setSectionError(t("settings:providers.saveFailed"));
    } finally {
      setBusyAction(null);
    }
  }

  async function handleAddModelSubmit(providerId: string, event: FormEvent) {
    event.preventDefault();
    const id = newModelId.trim();
    if (!id) return;
    setBusyAction(`add:${providerId}`);
    setSectionError(null);
    try {
      const updated = await addProviderModel(providerId, {
        id,
        ...(newModelLabel.trim() ? { label: newModelLabel.trim() } : {}),
      });
      client.setQueryData(providerCatalogQueryKey, updated);
      setFocusedModels(prev => ({ ...prev, [providerId]: id }));
      setNewModelId("");
      setNewModelLabel("");
      setAddingModelFor(null);
    } catch {
      setSectionError(t("settings:providers.saveFailed"));
    } finally {
      setBusyAction(null);
    }
  }

  async function openDiscoverDialog(provider: CustomProviderSummary) {
    setDiscoverDialogProvider(provider);
    setDiscoverDialogModels([]);
    setDiscoverDialogFilter("");
    setDiscoverDialogError(null);
    setDiscoverDialogLoading(true);
    try {
      const list = await discoverProviderModels({ providerId: provider.id });
      setDiscoverDialogModels(list);
      if (list.length === 0) setDiscoverDialogError(t("settings:providers.discoverEmpty"));
    } catch {
      setDiscoverDialogError(t("settings:providers.discoverFailed"));
    } finally {
      setDiscoverDialogLoading(false);
    }
  }

  async function handleImportDiscoveredModel(provider: CustomProviderSummary, modelId: string) {
    setBusyAction(`import:${provider.id}:${modelId}`);
    try {
      const updated = await addProviderModel(provider.id, { id: modelId });
      client.setQueryData(providerCatalogQueryKey, updated);
      setFocusedModels(prev => ({ ...prev, [provider.id]: modelId }));
      setDiscoverDialogProvider(updated.providers.find(item => item.id === provider.id) ?? provider);
    } catch {
      setDiscoverDialogError(t("settings:providers.saveFailed"));
    } finally {
      setBusyAction(null);
    }
  }

  const defaultDisplay = catalog?.defaultModelId
    ? (catalog.defaultProviderId ? `${catalog.defaultProviderId}/${catalog.defaultModelId}` : catalog.defaultModelId)
    : null;
  const defaultReasoningEffort: ReasoningEffort = catalog?.defaultReasoningEffort ?? "off";
  const defaultPermissionMode: PermissionMode = catalog?.defaultPermissionMode ?? "ask";

  const groupedDefaultOptions = useMemo(() => {
    return providers.flatMap(provider => {
      const providerGroups = groupProviderModels(provider);
      const multiple = providerGroups.length > 1;
      return providerGroups.map(group => ({
        key: `${provider.id}::${group.key}`,
        heading: multiple ? `${group.label} · ${provider.name}` : provider.name,
        iconHint: group.iconHint,
        items: group.items.map(entry => ({
          value: `${provider.id}::${entry.model.id}`,
          providerId: provider.id,
          providerName: provider.name,
          modelId: entry.model.id,
          shortName: group.prefix ? entry.shortName : entry.model.id,
          displayName: entry.displayName,
          iconHint: entry.iconHint,
          fullLabel: `${provider.name} / ${entry.model.id}`,
        })),
      }));
    }).filter(group => group.items.length > 0);
  }, [providers]);

  const selectableDefaultModels = useMemo(
    () => groupedDefaultOptions.flatMap(group => group.items),
    [groupedDefaultOptions],
  );

  const currentDefaultValue = catalog?.defaultProviderId && catalog.defaultModelId
    ? `${catalog.defaultProviderId}::${catalog.defaultModelId}`
    : undefined;
  const currentDefaultOption = useMemo(
    () => (currentDefaultValue ? selectableDefaultModels.find(item => item.value === currentDefaultValue) : undefined),
    [currentDefaultValue, selectableDefaultModels],
  );

  const filteredDiscoverList = useMemo(
    () => (discoverDialogFilter.trim()
      ? discoverDialogModels.filter(id => id.toLowerCase().includes(discoverDialogFilter.trim().toLowerCase()))
      : discoverDialogModels),
    [discoverDialogFilter, discoverDialogModels],
  );

  const groupedDiscoverList = useMemo(() => {
    const providerName = discoverDialogProvider?.name ?? "";
    const fallbackIcon = discoverDialogProvider ? inferModelIconHint("", discoverDialogProvider) : "default";
    return groupModelIdsByUpstream(filteredDiscoverList, providerName, fallbackIcon);
  }, [discoverDialogProvider, filteredDiscoverList]);

  return (
    <section aria-labelledby="settings-providers" className="min-w-0">
      <div className="mb-2.5 flex items-center justify-between gap-3">
        <h2 id="settings-providers" className="text-[0.9375rem] leading-6 font-semibold tracking-[-0.01em] text-foreground">
          {t("settings:providers.sectionTitle")}
        </h2>
        {providers.length > 0 && (
          <Button size="sm" variant="outline" className="h-8 gap-1.5 rounded-lg px-3 text-xs font-medium" onClick={() => openCreateDialog()}>
            <Plus className="size-3.5" aria-hidden="true" />
            {t("settings:providers.addProvider")}
          </Button>
        )}
      </div>

      <div className="space-y-3.5">
        {/* Global Default Model & Session Defaults card */}
        <div className="divide-y divide-separator overflow-hidden rounded-xl border border-border/85 bg-card">
          <div className="flex flex-col gap-3 px-4 py-3.5 sm:flex-row sm:items-center sm:justify-between sm:gap-6 sm:px-5 sm:py-4">
            <div className="min-w-0 flex-1 space-y-0.5">
              <p className="text-[0.875rem] leading-5 font-medium text-foreground">
                {t("settings:providers.defaultModelLabel")}
              </p>
              <p className="text-xs leading-[1.5] text-pretty text-muted-foreground">
                {t("settings:providers.syncHint")}
              </p>
            </div>
            {selectableDefaultModels.length > 1 && currentDefaultOption ? (
              <Select
                value={currentDefaultValue}
                disabled={Boolean(busyAction)}
                onValueChange={value => {
                  const matched = selectableDefaultModels.find(item => item.value === value);
                  if (matched) void handleSetDefault(matched.modelId, matched.providerId);
                }}
              >
                <Tooltip>
                  <TooltipTrigger asChild>
                    <SelectTrigger
                      aria-label={t("settings:providers.switchDefaultPlaceholder")}
                      size="sm"
                      className="h-8 w-full min-w-0 max-w-full shrink-0 rounded-lg border-border/85 bg-background px-3 font-mono text-xs font-medium text-foreground sm:w-auto sm:max-w-[56%]"
                    >
                      <Star className="size-3 shrink-0 fill-current text-foreground" aria-hidden="true" />
                      <span className="shrink-0 rounded bg-muted px-1.5 py-px font-sans text-[0.6875rem] font-medium text-muted-foreground">
                        {currentDefaultOption.providerName}
                      </span>
                      <SelectValue placeholder={t("settings:providers.switchDefaultPlaceholder")} />
                    </SelectTrigger>
                  </TooltipTrigger>
                  <TooltipContent className="font-mono text-xs">{currentDefaultOption.fullLabel}</TooltipContent>
                </Tooltip>
                <SelectContent align="end" className="max-h-72">
                  {groupedDefaultOptions.map((group, groupIndex) => (
                    <Fragment key={group.key}>
                      {groupIndex > 0 && <SelectSeparator />}
                      <SelectGroup>
                        <SelectLabel className="flex items-center gap-1.5 px-2 py-1 text-[0.6875rem] font-medium text-muted-foreground">
                          <ProviderIcon hint={group.iconHint} label={group.heading} className="size-3.5" />
                          <span>{group.heading}</span>
                        </SelectLabel>
                        {group.items.map(item => (
                          <SelectItem key={item.value} value={item.value} className="font-mono text-xs">
                            {item.modelId}
                          </SelectItem>
                        ))}
                      </SelectGroup>
                    </Fragment>
                  ))}
                </SelectContent>
              </Select>
            ) : defaultDisplay ? (
              <Tooltip>
                <TooltipTrigger asChild>
                  <span className="inline-flex min-w-0 max-w-full shrink-0 items-center gap-1.5 rounded-lg border border-border/85 bg-surface-sunken px-3 py-1 font-mono text-xs font-medium text-foreground sm:max-w-[54%]">
                    <Star className="size-3 shrink-0 fill-current text-foreground" aria-hidden="true" />
                    <span className="truncate">{defaultDisplay}</span>
                  </span>
                </TooltipTrigger>
                <TooltipContent className="font-mono text-xs">{defaultDisplay}</TooltipContent>
              </Tooltip>
            ) : null}
          </div>

          <div className="flex flex-col gap-3 px-4 py-3.5 sm:flex-row sm:items-center sm:justify-between sm:gap-6 sm:px-5 sm:py-4">
            <div className="min-w-0 flex-1 space-y-0.5">
              <label
                htmlFor="settings-default-reasoning-effort"
                className="block text-[0.875rem] leading-5 font-medium text-foreground"
              >
                {t("settings:providers.defaultReasoningEffortLabel")}
              </label>
              <p className="text-xs leading-[1.5] text-pretty text-muted-foreground">
                {t("settings:providers.defaultReasoningEffortDescription")}
              </p>
            </div>
            <Select
              value={defaultReasoningEffort}
              disabled={catalogQuery.isPending || Boolean(busyAction)}
              onValueChange={value => {
                if (isReasoningEffort(value) && value !== defaultReasoningEffort) {
                  void handleUpdateGlobalDefaults({ reasoningEffort: value });
                }
              }}
            >
              <SelectTrigger
                id="settings-default-reasoning-effort"
                size="sm"
                className="h-8 w-full shrink-0 rounded-lg border-border/85 bg-background text-base font-medium text-foreground sm:w-44 md:text-xs"
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent align="end">
                {DEFAULT_EFFORT_OPTIONS.map(option => (
                  <SelectItem key={option.value} value={option.value}>
                    {t(option.labelKey)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          <div className="px-4 py-4 sm:px-5">
            <div className="min-w-0 space-y-0.5">
              <span
                id="settings-default-permission-mode-label"
                className="block text-[0.875rem] leading-5 font-medium text-foreground"
              >
                {t("settings:providers.defaultPermissionModeLabel")}
              </span>
              <p className="text-xs leading-[1.5] text-pretty text-muted-foreground">
                {t("settings:providers.defaultPermissionModeDescription")}
              </p>
            </div>
            <RadioGroup
              value={defaultPermissionMode}
              disabled={catalogQuery.isPending || Boolean(busyAction)}
              onValueChange={value => {
                if (isPermissionMode(value) && value !== defaultPermissionMode) {
                  void handleUpdateGlobalDefaults({ permissionMode: value });
                }
              }}
              aria-labelledby="settings-default-permission-mode-label"
              className="mt-3 grid grid-cols-1 gap-2 sm:grid-cols-3"
            >
              {DEFAULT_PERMISSION_OPTIONS.map(({ value, Icon }) => {
                const selected = defaultPermissionMode === value;
                const isFull = value === "full";
                const name = t(`settings:permissions.${value}.name`);
                const description = t(`settings:permissions.${value}.description`);
                return (
                  <label
                    key={value}
                    htmlFor={`settings-default-permission-${value}`}
                    className={cn(
                      "group relative flex cursor-pointer flex-col rounded-xl border p-3 transition-[background-color,border-color,box-shadow] duration-150 ease-out has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-ring has-[:disabled]:pointer-events-none has-[:disabled]:opacity-50 motion-reduce:transition-none",
                      selected
                        ? isFull
                          ? "border-status-warning-border bg-status-warning-bg/60 ring-1 ring-status-warning-border/40 shadow-xs"
                          : "border-foreground bg-background ring-1 ring-foreground/10 shadow-xs dark:bg-card"
                        : isFull
                          ? "border-border/85 bg-background hover:border-status-warning-border/75 hover:bg-status-warning-bg/35 dark:bg-card"
                          : "border-border/85 bg-background hover:border-input hover:bg-surface-sunken dark:bg-card dark:hover:bg-muted/40",
                    )}
                  >
                    <RadioGroupItem
                      id={`settings-default-permission-${value}`}
                      value={value}
                      aria-label={name}
                      className="sr-only"
                    />
                    <span className="flex items-center justify-between gap-2">
                      <span className={cn(
                        "flex min-w-0 items-center gap-1.5 text-xs leading-[1.35]",
                        selected
                          ? isFull
                            ? "font-medium text-status-warning"
                            : "font-medium text-foreground"
                          : isFull
                            ? "text-muted-foreground group-hover:text-status-warning"
                            : "text-muted-foreground group-hover:text-foreground",
                      )}>
                        <Icon aria-hidden="true" className="size-3.5 shrink-0" />
                        <span className="truncate">{name}</span>
                      </span>
                      <span
                        aria-hidden="true"
                        className={cn(
                          "flex size-4 shrink-0 items-center justify-center rounded-full transition-colors duration-150 ease-out",
                          selected
                            ? isFull
                              ? "bg-status-warning text-background"
                              : "bg-primary text-primary-foreground"
                            : "border border-input bg-background",
                        )}
                      >
                        {selected && <Check className="size-2.5" strokeWidth={2.5} />}
                      </span>
                    </span>
                    <span className="mt-1.5 text-[0.6875rem] leading-[1.45] text-pretty text-muted-foreground">
                      {description}
                    </span>
                  </label>
                );
              })}
            </RadioGroup>
          </div>

          {sectionError && (
            <div role="alert" className="px-4 py-2.5 text-xs text-status-danger sm:px-5">
              {sectionError}
            </div>
          )}

          {providers.length === 0 && !catalogQuery.isPending && (
            <div className="flex flex-col items-start justify-between gap-3 px-4 py-4 sm:flex-row sm:items-center sm:px-5">
              <p className="text-xs leading-[1.5] text-muted-foreground">
                {t("settings:providers.empty")}
              </p>
              <Button size="sm" className="h-8 gap-1.5 rounded-lg px-3.5 text-xs font-medium" onClick={() => openCreateDialog()}>
                <Plus className="size-3.5" aria-hidden="true" />
                {t("settings:providers.addProvider")}
              </Button>
            </div>
          )}
        </div>

        {/* Top-level provider filter tabs when multiple providers are configured */}
        {providers.length > 1 && (
          <div
            role="tablist"
            aria-label={t("settings:providers.providerFilterLabel")}
            onKeyDown={event => {
              handleHorizontalTabKeyDown(
                event,
                providerFilterTabIds,
                effectiveProviderFilter,
                providerTabRefs,
                setSelectedProviderFilter,
              );
            }}
            className="flex flex-wrap items-center gap-1.5"
          >
            <button
              ref={el => { providerTabRefs.current[0] = el; }}
              id={`${providerTabsId}-all`}
              type="button"
              role="tab"
              aria-selected={effectiveProviderFilter === "all"}
              tabIndex={effectiveProviderFilter === "all" ? 0 : -1}
              onClick={() => setSelectedProviderFilter("all")}
              className={cn(
                "inline-flex h-8 items-center gap-1.5 rounded-lg border px-2.5 text-xs transition-colors focus-visible:outline-2 focus-visible:outline-ring",
                effectiveProviderFilter === "all"
                  ? "border-border bg-card font-medium text-foreground shadow-2xs"
                  : "border-transparent bg-transparent text-muted-foreground hover:bg-muted/60 hover:text-foreground",
              )}
            >
              <span>{t("settings:providers.allProviders")}</span>
              <span className="rounded-full bg-muted px-1.5 py-px text-[0.6875rem] text-muted-foreground tabular-nums">
                {providers.length}
              </span>
            </button>

            {providers.map((provider, offset) => {
              const index = offset + 1;
              const selected = effectiveProviderFilter === provider.id;
              return (
                <button
                  key={provider.id}
                  ref={el => { providerTabRefs.current[index] = el; }}
                  id={`${providerTabsId}-${provider.id}`}
                  type="button"
                  role="tab"
                  aria-selected={selected}
                  tabIndex={selected ? 0 : -1}
                  onClick={() => setSelectedProviderFilter(provider.id)}
                  className={cn(
                    "inline-flex h-8 items-center gap-1.5 rounded-lg border px-2.5 text-xs transition-colors focus-visible:outline-2 focus-visible:outline-ring",
                    selected
                      ? "border-border bg-card font-medium text-foreground shadow-2xs"
                      : "border-transparent bg-transparent text-muted-foreground hover:bg-muted/60 hover:text-foreground",
                  )}
                >
                  <ProviderIcon hint={inferModelIconHint("", provider)} label={provider.name} className="size-3.5" />
                  <span>{provider.name}</span>
                  <span className="rounded-full bg-muted px-1.5 py-px text-[0.6875rem] text-muted-foreground tabular-nums">
                    {provider.models.length}
                  </span>
                </button>
              );
            })}
          </div>
        )}

        {/* Separated provider cards */}
        {visibleProviders.map(provider => (
          <ProviderCard
            key={provider.id}
            provider={provider}
            defaultProviderId={catalog?.defaultProviderId}
            defaultModelId={catalog?.defaultModelId}
            testResult={testResults[provider.id]}
            isTesting={testingProviderId === provider.id}
            busyAction={busyAction}
            isAddingModel={addingModelFor === provider.id}
            newModelId={newModelId}
            newModelLabel={newModelLabel}
            focusedModelId={focusedModels[provider.id]}
            onNewModelIdChange={setNewModelId}
            onNewModelLabelChange={setNewModelLabel}
            onStartAddModel={() => {
              setAddingModelFor(provider.id);
              setNewModelId("");
              setNewModelLabel("");
            }}
            onCancelAddModel={() => {
              setAddingModelFor(null);
              setNewModelId("");
              setNewModelLabel("");
            }}
            onSubmitAddModel={event => { void handleAddModelSubmit(provider.id, event); }}
            onTestProvider={() => { void handleTestProvider(provider); }}
            onOpenDiscover={() => { void openDiscoverDialog(provider); }}
            onEditProvider={() => openEditDialog(provider)}
            onDeleteProvider={() => setDeleteTarget(provider)}
            onSetDefault={(modelId, providerId) => { void handleSetDefault(modelId, providerId); }}
            onRemoveModel={(providerId, modelId) => { void handleRemoveModel(providerId, modelId); }}
          />
        ))}
      </div>

      {/* Add / Edit Provider Dialog */}
      <Dialog open={dialogOpen} onOpenChange={setDialogOpen}>
        <DialogContent className="sm:max-w-xl">
          <DialogHeader>
            <DialogTitle>
              {editingProvider
                ? t("settings:providers.editTitle", { name: editingProvider.name })
                : t("settings:providers.createTitle")}
            </DialogTitle>
            <DialogDescription>
              {t("settings:providers.dialogDescription")}
            </DialogDescription>
          </DialogHeader>

          <form className="space-y-4" onSubmit={event => { void handleSaveProvider(event); }}>
            {!editingProvider && (
              <div className="space-y-1.5">
                <span className="block text-xs font-medium text-muted-foreground">
                  {t("settings:providers.quickTemplates")}
                </span>
                <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-3">
                  {PROVIDER_TEMPLATES.map(template => {
                    const active = selectedTemplateId === template.id;
                    return (
                      <button
                        key={template.id}
                        type="button"
                        onClick={() => applyTemplate(template)}
                        className={cn(
                          "rounded-lg border px-2.5 py-1.5 text-start text-xs transition-colors",
                          active
                            ? "border-foreground bg-background font-medium text-foreground"
                            : "border-border bg-background/60 text-muted-foreground hover:border-input hover:text-foreground",
                        )}
                      >
                        {t(template.labelKey)}
                      </button>
                    );
                  })}
                </div>
              </div>
            )}

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <label htmlFor="provider-id" className="block text-xs font-medium text-foreground">
                  {t("settings:providers.fieldId")}
                </label>
                <Input
                  id="provider-id"
                  value={form.id}
                  disabled={Boolean(editingProvider)}
                  onChange={event => setForm(prev => ({ ...prev, id: event.target.value }))}
                  placeholder={t("settings:providers.idPlaceholder")}
                  className="h-9 rounded-lg font-mono text-xs"
                />
              </div>
              <div className="space-y-1.5">
                <label htmlFor="provider-name" className="block text-xs font-medium text-foreground">
                  {t("settings:providers.fieldName")}
                </label>
                <Input
                  id="provider-name"
                  value={form.name}
                  onChange={event => setForm(prev => ({ ...prev, name: event.target.value }))}
                  placeholder={t("settings:providers.namePlaceholder")}
                  className="h-9 rounded-lg text-xs"
                />
              </div>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <label htmlFor="provider-adapter" className="block text-xs font-medium text-foreground">
                  {t("settings:providers.fieldAdapter")}
                </label>
                <Select
                  value={form.adapter}
                  onValueChange={value => {
                    if (!isAdapter(value)) return;
                    setForm(prev => ({
                      ...prev,
                      adapter: value,
                      authKind: value === "anthropic-messages" && prev.authKind === "none" ? "stored" : prev.authKind,
                    }));
                  }}
                >
                  <SelectTrigger id="provider-adapter" className="h-9 w-full rounded-lg font-mono text-xs">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="openai-completions">{t("settings:providers.adapterCompletions")}</SelectItem>
                    <SelectItem value="openai-responses">{t("settings:providers.adapterResponses")}</SelectItem>
                    <SelectItem value="anthropic-messages">{t("settings:providers.adapterAnthropic")}</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-1.5">
                <label htmlFor="provider-auth" className="block text-xs font-medium text-foreground">
                  {t("settings:providers.fieldAuth")}
                </label>
                <Select
                  value={form.authKind}
                  onValueChange={value => { if (isAuthKind(value)) setForm(prev => ({ ...prev, authKind: value })); }}
                >
                  <SelectTrigger id="provider-auth" className="h-9 w-full rounded-lg text-xs">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="stored">{t("settings:providers.authStored")}</SelectItem>
                    <SelectItem value="env">{t("settings:providers.authEnv")}</SelectItem>
                    {form.adapter !== "anthropic-messages" && (
                      <SelectItem value="none">{t("settings:providers.authNone")}</SelectItem>
                    )}
                  </SelectContent>
                </Select>
              </div>
            </div>

            <div className="space-y-1.5">
              <label htmlFor="provider-baseurl" className="block text-xs font-medium text-foreground">
                {t("settings:providers.fieldBaseUrl")}
              </label>
              <Input
                id="provider-baseurl"
                value={form.baseURL}
                onChange={event => setForm(prev => ({ ...prev, baseURL: event.target.value }))}
                placeholder="https://api.deepseek.com/v1"
                className="h-9 rounded-lg font-mono text-xs"
              />
            </div>

            {form.authKind === "stored" && (
              <div className="space-y-1.5">
                <label htmlFor="provider-apikey" className="block text-xs font-medium text-foreground">
                  {t("settings:providers.fieldApiKey")}
                </label>
                <Input
                  id="provider-apikey"
                  type="password"
                  autoComplete="off"
                  value={form.apiKey}
                  onChange={event => setForm(prev => ({ ...prev, apiKey: event.target.value }))}
                  placeholder={form.existingMaskedKey
                    ? t("settings:providers.keepSavedKey", { masked: form.existingMaskedKey })
                    : t("settings:providers.apiKeyPlaceholder")}
                  className="h-9 rounded-lg font-mono text-xs"
                />
              </div>
            )}

            {form.authKind === "env" && (
              <div className="space-y-1.5">
                <label htmlFor="provider-apikey-env" className="block text-xs font-medium text-foreground">
                  {t("settings:providers.fieldApiKeyEnv")}
                </label>
                <Input
                  id="provider-apikey-env"
                  value={form.apiKeyEnv}
                  onChange={event => setForm(prev => ({ ...prev, apiKeyEnv: event.target.value }))}
                  placeholder={t("settings:providers.envPlaceholder")}
                  className="h-9 rounded-lg font-mono text-xs"
                />
              </div>
            )}

            <div className="space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <label htmlFor="provider-default-model" className="block text-xs font-medium text-foreground">
                  {t("settings:providers.fieldDefaultModel")}
                </label>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className="h-6 gap-1 px-2 text-xs text-muted-foreground hover:text-foreground"
                  disabled={discovering || !form.baseURL.trim()}
                  onClick={() => { void handleFormDiscover(); }}
                >
                  {discovering
                    ? <LoaderCircle className="size-3 animate-spin" aria-hidden="true" />
                    : <RefreshCw className="size-3" aria-hidden="true" />}
                  {t("settings:providers.fetchModels")}
                </Button>
              </div>
              <Input
                id="provider-default-model"
                value={form.defaultModelId}
                onChange={event => setForm(prev => ({ ...prev, defaultModelId: event.target.value }))}
                placeholder={t("settings:providers.modelIdPlaceholder")}
                className="h-9 rounded-lg font-mono text-xs"
              />
              {discoverError && <p role="alert" className="text-xs text-status-danger">{discoverError}</p>}
              {discoveredModels.length > 0 && (
                <div className="max-h-28 overflow-y-auto overscroll-contain rounded-lg border border-border bg-background p-2">
                  <div className="flex flex-wrap gap-1.5">
                    {discoveredModels.map(id => {
                      const picked = form.defaultModelId === id;
                      return (
                        <button
                          key={id}
                          type="button"
                          onClick={() => setForm(prev => ({ ...prev, defaultModelId: id }))}
                          className={cn(
                            "rounded-full border px-2 py-0.5 font-mono text-[0.6875rem] transition-colors",
                            picked
                              ? "border-foreground bg-primary text-primary-foreground"
                              : "border-border bg-card text-foreground hover:bg-muted",
                          )}
                        >
                          {id}
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}
            </div>

            {formError && <p role="alert" className="text-xs text-status-danger">{formError}</p>}

            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => setDialogOpen(false)} disabled={saving}>
                {t("settings:providers.cancel")}
              </Button>
              <Button type="submit" disabled={saving}>
                {saving && <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />}
                {t("settings:providers.save")}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* Live Discover Models Dialog for an existing provider */}
      <Dialog open={Boolean(discoverDialogProvider)} onOpenChange={open => { if (!open) setDiscoverDialogProvider(null); }}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>
              {t("settings:providers.discoverDialogTitle", { name: discoverDialogProvider?.name ?? "" })}
            </DialogTitle>
            <DialogDescription>
              {t("settings:providers.discoverDialogDescription")}
            </DialogDescription>
          </DialogHeader>
          <Input
            value={discoverDialogFilter}
            onChange={event => setDiscoverDialogFilter(event.target.value)}
            placeholder={t("settings:providers.discoverFilterPlaceholder")}
            className="h-8 rounded-lg text-xs"
          />
          {discoverDialogLoading ? (
            <div className="flex items-center gap-2 py-6 text-xs text-muted-foreground">
              <LoaderCircle className="size-4 animate-spin" aria-hidden="true" />
              {t("settings:providers.discovering")}
            </div>
          ) : discoverDialogError ? (
            <p role="alert" className="py-4 text-xs text-status-danger">{discoverDialogError}</p>
          ) : groupedDiscoverList.length === 0 ? (
            <p className="py-4 text-xs text-muted-foreground">{t("settings:providers.noMatchingModels")}</p>
          ) : (
            <div className="max-h-64 overflow-y-auto overscroll-contain rounded-xl border border-border bg-background">
              {groupedDiscoverList.map((group, groupIndex) => (
                <div key={group.key} className={cn(groupIndex > 0 && "border-t border-separator")}>
                  {groupedDiscoverList.length > 1 && (
                    <div className="sticky top-0 z-10 flex items-center justify-between gap-2 border-b border-separator/80 bg-surface-sunken/95 px-3 py-1.5 text-[0.6875rem] font-medium text-muted-foreground backdrop-blur-xs">
                      <span className="flex min-w-0 items-center gap-1.5">
                        <ProviderIcon hint={group.iconHint} label={group.label} className="size-3.5" />
                        <span className="truncate">{group.label}</span>
                      </span>
                      <span className="shrink-0 tabular-nums">{group.ids.length}</span>
                    </div>
                  )}
                  <div className="divide-y divide-separator/70">
                    {group.ids.map(id => {
                      const alreadyAdded = Boolean(discoverDialogProvider?.models.some(item => item.id === id));
                      const prefix = extractModelPrefix(id);
                      const displayId = groupedDiscoverList.length > 1 && prefix ? formatShortModelName(id) : id;
                      return (
                        <div key={id} className="flex items-center justify-between gap-2 px-3 py-2">
                          <span className="min-w-0 truncate font-mono text-xs text-foreground" title={id}>
                            {displayId}
                          </span>
                          {alreadyAdded ? (
                            <span className="inline-flex shrink-0 items-center gap-1 text-xs text-status-success">
                              <Check className="size-3" aria-hidden="true" />
                              {t("settings:providers.added")}
                            </span>
                          ) : (
                            <Button
                              size="sm"
                              variant="outline"
                              className="h-6 shrink-0 rounded-md px-2 text-xs"
                              disabled={Boolean(busyAction)}
                              onClick={() => { if (discoverDialogProvider) void handleImportDiscoveredModel(discoverDialogProvider, id); }}
                            >
                              {t("settings:providers.add")}
                            </Button>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </div>
              ))}
            </div>
          )}
          <DialogFooter>
            <Button variant="outline" onClick={() => setDiscoverDialogProvider(null)}>
              {t("common:close")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Delete Provider Confirmation */}
      <AlertDialog open={Boolean(deleteTarget)} onOpenChange={open => { if (!open) setDeleteTarget(null); }}>
        <AlertDialogContent size="sm">
          <AlertDialogHeader>
            <AlertDialogTitle>{t("settings:providers.deleteTitle")}</AlertDialogTitle>
            <AlertDialogDescription>
              {t("settings:providers.deleteDescription", { name: deleteTarget?.name ?? "" })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("settings:providers.cancel")}</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              onClick={() => { if (deleteTarget) void handleDeleteProvider(deleteTarget); }}
            >
              {t("settings:providers.deleteConfirm")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  );
}
