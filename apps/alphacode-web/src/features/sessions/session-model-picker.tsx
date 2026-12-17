import { useMemo, useState } from "react";
import { useNavigate } from "react-router";
import { useQuery } from "@tanstack/react-query";
import { Check, ChevronDown, ChevronRight, LoaderCircle, Settings2, Star } from "lucide-react";
import { InputGroupButton } from "@/components/ui/input-group";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import type { ReasoningEffort } from "@/features/sessions/api";
import {
  formatResetTimeRemaining,
  getMagpieOverview,
  magpieOverviewQueryKey,
  matchQuotaProviderForModel,
  pickPrimaryQuotaWindow,
} from "@/features/settings/magpie-api";
import { getProviderCatalog, providerCatalogQueryKey } from "@/features/settings/providers-api";
import { useTranslation } from "@/i18n/react";
import { cn } from "@/lib/utils";

const EFFORT_LEVELS: readonly ReasoningEffort[] = ["off", "minimal", "low", "medium", "high", "xhigh"];

interface PickerModelItem {
  readonly key: string;
  readonly id: string;
  readonly providerId?: string;
  readonly group: string;
  readonly label?: string;
  readonly reasoningEffort?: ReasoningEffort;
  readonly isDefault: boolean;
}

export function SessionModelPicker({
  modelId,
  providerId,
  reasoningEffort = "off",
  disabled,
  saving,
  busy,
  onSelectModel,
  onSelectEffort,
}: {
  modelId?: string;
  providerId?: string;
  reasoningEffort?: ReasoningEffort;
  disabled: boolean;
  saving: boolean;
  busy: boolean;
  onSelectModel: (modelId: string, providerId?: string, presetEffort?: ReasoningEffort) => void;
  onSelectEffort: (effort: ReasoningEffort) => void;
}) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const [tooltipOpen, setTooltipOpen] = useState(false);

  const catalogQuery = useQuery({
    queryKey: providerCatalogQueryKey,
    queryFn: ({ signal }) => getProviderCatalog(signal),
    enabled: open,
    retry: false,
    staleTime: 30_000,
  });
  const catalog = catalogQuery.data;
  const hasMagpieProvider = Boolean(catalog?.providers.some(item => item.id === "magpie"));

  const magpieOverviewQuery = useQuery({
    queryKey: magpieOverviewQueryKey,
    queryFn: ({ signal }) => getMagpieOverview(signal),
    enabled: open && hasMagpieProvider,
    retry: false,
    staleTime: 60_000,
  });
  const magpieQuotaProviders = magpieOverviewQuery.data?.providers ?? [];

  const effectiveModelId = modelId ?? catalog?.defaultModelId;
  const effectiveProviderId = modelId !== undefined ? providerId : catalog?.defaultProviderId;

  const groups = useMemo(() => {
    const items: PickerModelItem[] = [];
    const seen = new Set<string>();
    const push = (item: Omit<PickerModelItem, "key">) => {
      const key = `${item.providerId ?? ""}::${item.id}`;
      if (!item.id || seen.has(key)) return;
      seen.add(key);
      items.push({ ...item, key });
    };

    for (const provider of catalog?.providers ?? []) {
      for (const model of provider.models) {
        push({
          id: model.id,
          providerId: provider.id,
          group: provider.name,
          label: model.label,
          reasoningEffort: model.reasoningEffort,
          isDefault: catalog?.defaultProviderId === provider.id && catalog?.defaultModelId === model.id,
        });
      }
    }

    const defaultGroup = t("sessions:modelPicker.defaultGroup");
    for (const preset of catalog?.presetModels ?? []) {
      push({
        id: preset.id,
        providerId: undefined,
        group: defaultGroup,
        label: preset.label,
        reasoningEffort: preset.reasoningEffort,
        isDefault: !catalog?.defaultProviderId && catalog?.defaultModelId === preset.id,
      });
    }

    if (effectiveModelId) {
      const activeProvider = effectiveProviderId
        ? catalog?.providers.find(item => item.id === effectiveProviderId)
        : undefined;
      push({
        id: effectiveModelId,
        providerId: effectiveProviderId,
        group: activeProvider?.name ?? effectiveProviderId ?? defaultGroup,
        isDefault: (catalog?.defaultProviderId ?? "") === (effectiveProviderId ?? "") && catalog?.defaultModelId === effectiveModelId,
      });
    }

    const grouped = new Map<string, PickerModelItem[]>();
    for (const item of items) {
      const bucket = grouped.get(item.group) ?? [];
      bucket.push(item);
      grouped.set(item.group, bucket);
    }
    return [...grouped.entries()];
  }, [catalog, effectiveModelId, effectiveProviderId, t]);

  const displayLabel = effectiveModelId ?? t("sessions:modelPicker.placeholder");
  const title = saving
    ? t("sessions:modelPicker.saving")
    : busy
      ? t("sessions:modelPicker.busy")
      : disabled
        ? t("sessions:modelPicker.unavailable")
        : t("sessions:modelPicker.change", { model: displayLabel });

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <Tooltip open={!open && tooltipOpen} onOpenChange={setTooltipOpen}>
        <TooltipTrigger asChild>
          <PopoverTrigger asChild disabled={disabled}>
            <InputGroupButton
              size="sm"
              disabled={disabled}
              aria-label={title}
              aria-busy={saving}
              className={cn(
                "h-7.5 min-w-0 max-w-56 shrink gap-1 rounded-full px-2.5 text-xs text-muted-foreground transition-colors hover:text-foreground",
                open && "bg-accent text-foreground",
              )}
            >
              {saving && <LoaderCircle className="size-3.5 shrink-0 motion-safe:animate-spin" aria-hidden="true" />}
              <span className="truncate font-normal">
                {saving ? t("sessions:modelPicker.saving") : displayLabel}
              </span>
              {!saving && reasoningEffort !== "off" && (
                <span className="shrink-0 opacity-80">· {reasoningEffort}</span>
              )}
              <ChevronDown className="size-3 shrink-0 opacity-60" aria-hidden="true" />
            </InputGroupButton>
          </PopoverTrigger>
        </TooltipTrigger>
        <TooltipContent>{title}</TooltipContent>
      </Tooltip>
      <PopoverContent
        side="top"
        align="end"
        sideOffset={8}
        collisionPadding={12}
        className="w-80 max-w-[calc(100vw-24px)] rounded-2xl p-1.5"
      >
        <div className="max-h-56 space-y-1.5 overflow-y-auto overscroll-contain [scrollbar-gutter:auto]">
          {groups.map(([groupName, items], groupIndex) => (
            <div key={groupName} className={cn(groupIndex > 0 && "border-t border-separator/80 pt-1.5")}>
              <div className="px-2.5 pt-1 pb-1 text-xs font-medium text-muted-foreground">
                {groupName}
              </div>
              <div className="space-y-0.5">
                {items.map(item => {
                  const active = item.id === effectiveModelId && (item.providerId ?? "") === (effectiveProviderId ?? "");
                  const quotaProvider = item.providerId === "magpie"
                    ? matchQuotaProviderForModel(item.id, magpieQuotaProviders)
                    : undefined;
                  const primaryWindow = quotaProvider ? pickPrimaryQuotaWindow(quotaProvider) : undefined;
                  const resetIn = primaryWindow ? formatResetTimeRemaining(primaryWindow.resetsAt ?? primaryWindow.runsOutAt) : undefined;
                  const quotaBadgeText = quotaProvider?.status === "limited"
                    ? t("settings:magpie.quotaStatusLimited")
                    : primaryWindow?.remainingPercent !== undefined
                      ? `${primaryWindow.remainingPercent}%`
                      : undefined;
                  return (
                    <button
                      key={item.key}
                      type="button"
                      disabled={disabled}
                      onClick={() => {
                        onSelectModel(item.id, item.providerId ?? "", item.reasoningEffort);
                        setOpen(false);
                      }}
                      title={quotaBadgeText && resetIn ? `${quotaBadgeText} · ${t("settings:magpie.resetsIn", { time: resetIn })}` : undefined}
                      className={cn(
                        "flex w-full items-center justify-between gap-2 rounded-xl px-2.5 py-2 text-start text-[13px] leading-snug transition-colors hover:bg-accent",
                        active ? "bg-accent/70 font-medium text-foreground" : "text-foreground/90",
                      )}
                    >
                      <span className="flex min-w-0 items-center gap-1.5">
                        <span className="truncate">{item.id}</span>
                        {item.isDefault && <Star className="size-3 shrink-0 fill-current text-muted-foreground/80" aria-hidden="true" />}
                        {item.label && <span className="truncate text-xs font-normal text-muted-foreground">{item.label}</span>}
                      </span>
                      <span className="flex shrink-0 items-center gap-1.5">
                        {quotaBadgeText && (
                          <span
                            className={cn(
                              "rounded-full border px-1.5 py-0.5 text-[0.625rem] font-medium tabular-nums",
                              quotaProvider?.status === "limited" || (primaryWindow?.remainingPercent !== undefined && primaryWindow.remainingPercent <= 10)
                                ? "border-status-danger-border bg-status-danger-bg text-status-danger"
                                : primaryWindow?.remainingPercent !== undefined && primaryWindow.remainingPercent <= 25
                                  ? "border-status-warning-border bg-status-warning-bg text-status-warning"
                                  : "border-border/80 bg-muted/45 text-muted-foreground",
                            )}
                          >
                            {quotaBadgeText}
                          </span>
                        )}
                        {active && <Check className="size-4 shrink-0 text-foreground" aria-hidden="true" />}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>
          ))}
        </div>

        <div className="mt-1.5 border-t border-separator/80 px-1.5 pt-2 pb-1">
          <div className="mb-1.5 px-1 text-xs font-medium text-muted-foreground">
            {t("sessions:modelPicker.effortTitle")}
          </div>
          <div
            className="flex items-center gap-0.5 rounded-xl bg-muted/80 p-0.5 dark:bg-background/60"
            role="radiogroup"
            aria-label={t("sessions:modelPicker.effortTitle")}
          >
            {EFFORT_LEVELS.map(level => {
              const active = level === reasoningEffort;
              return (
                <button
                  key={level}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  disabled={disabled}
                  onClick={() => onSelectEffort(level)}
                  className={cn(
                    "flex-auto whitespace-nowrap rounded-[10px] px-1.5 py-1 text-center text-[11.5px] leading-4 transition-all",
                    active
                      ? "bg-background font-medium text-foreground shadow-xs dark:bg-accent"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  {level}
                </button>
              );
            })}
          </div>
        </div>

        <div className="mt-1.5 border-t border-separator/80 pt-1">
          <button
            type="button"
            className="flex w-full items-center gap-2 rounded-xl px-2.5 py-2 text-start text-[13px] text-foreground transition-colors hover:bg-accent"
            onClick={() => {
              setOpen(false);
              void navigate("/settings");
            }}
          >
            <Settings2 className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
            <span>{t("sessions:modelPicker.manageProviders")}</span>
            <ChevronRight className="ms-auto size-3.5 shrink-0 text-muted-foreground/75" aria-hidden="true" />
          </button>
        </div>
      </PopoverContent>
    </Popover>
  );
}
