import { useCallback, useMemo, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertCircle,
  ChevronDown,
  Info,
  LoaderCircle,
  RefreshCw,
  X,
} from "lucide-react";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Skeleton } from "@/components/ui/skeleton";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { ProviderIcon } from "@/features/sessions/provider-icon";
import { useTranslation } from "@/i18n/react";
import { cn } from "@/lib/utils";
import {
  USAGE_SCOPE_PERSONAL,
  USAGE_SCOPE_SYSTEM,
  USAGE_SCOPE_TEAM,
  formatBucketTableDate,
  formatCompactTokens,
  formatSharePercent,
  formatUsageUsd,
  getUsageSummary,
  usageSummaryQueryKey,
  type UsageRange,
} from "./api";
import { UsageAreaChart, getProviderSeriesColor } from "./usage-chart";

type UsageTab = "cost" | "tokens";
type BreakdownTab = "model" | "day";

const RANGES: readonly UsageRange[] = ["24h", "7d", "30d", "90d"];

export function UsageDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { t, i18n } = useTranslation();
  const queryClient = useQueryClient();
  const [range, setRange] = useState<UsageRange>("30d");
  const [tab, setTab] = useState<UsageTab>("cost");
  const [breakdownTab, setBreakdownTab] = useState<BreakdownTab>("model");
  const [projectId, setProjectId] = useState<string | undefined>(undefined);
  const [providerId, setProviderId] = useState<string | undefined>(undefined);
  const [syncing, setSyncing] = useState(false);

  const usageQuery = useQuery({
    queryKey: usageSummaryQueryKey({ range, projectId, providerId }),
    queryFn: ({ signal }) => getUsageSummary({ range, projectId, providerId }, signal),
    enabled: open,
    staleTime: 15_000,
    retry: 1,
  });

  const data = usageQuery.data;
  const language = i18n.language || "zh-CN";

  const scopeLabel = useCallback((id: string, fallbackName: string): string => {
    if (id === USAGE_SCOPE_PERSONAL) return t("workspace:usage.scopePersonal");
    if (id === USAGE_SCOPE_TEAM) return t("workspace:usage.scopeTeam");
    if (id === USAGE_SCOPE_SYSTEM) return t("workspace:usage.scopeSystem");
    return fallbackName;
  }, [t]);

  const selectedProjectLabel = useMemo(() => {
    if (!projectId) return t("workspace:usage.allProjects");
    const found = data?.availableProjects.find(item => item.id === projectId);
    return found ? scopeLabel(found.id, found.name) : projectId;
  }, [projectId, data?.availableProjects, scopeLabel, t]);

  const providerDisplayName = useCallback((id: string, name: string): string => {
    if (id === "other") return t("workspace:usage.otherProvider");
    return name;
  }, [t]);

  const modelDisplayName = (modelId: string): string => {
    if (modelId === "unknown") return t("workspace:usage.unknownModel");
    return modelId;
  };

  const selectedProviderLabel = useMemo(() => {
    if (!providerId) return t("workspace:usage.allProviders");
    const found = data?.availableProviders.find(item => item.id === providerId);
    return found ? providerDisplayName(found.id, found.name) : providerId;
  }, [providerId, data?.availableProviders, providerDisplayName, t]);

  const providerColorMap = useMemo(() => {
    const map = new Map<string, ReturnType<typeof getProviderSeriesColor>>();
    (data?.providers ?? []).forEach((prov, idx) => {
      map.set(prov.id, getProviderSeriesColor(idx));
    });
    return map;
  }, [data?.providers]);

  async function handleRefresh() {
    setSyncing(true);
    try {
      const fresh = await getUsageSummary(
        { range, projectId, providerId, refresh: true },
        AbortSignal.timeout(15_000),
      );
      queryClient.setQueryData(usageSummaryQueryKey({ range, projectId, providerId }), fresh);
      await queryClient.invalidateQueries({ queryKey: ["usage", "summary"] });
    } catch {
      await usageQuery.refetch();
    } finally {
      setSyncing(false);
    }
  }

  const isRefreshing = syncing || usageQuery.isFetching;
  const totals = data?.totals;
  const mode: "cost" | "tokens" = tab;

  const breakdownSegments = useMemo(() => {
    if (!totals) return [];
    if (mode === "cost") {
      const total = totals.inputUsd + totals.cacheReadUsd + totals.cacheWriteUsd + totals.outputUsd;
      return [
        {
          key: "input",
          label: t("workspace:usage.typeInput"),
          value: totals.inputUsd,
          display: formatUsageUsd(totals.inputUsd, language),
          ratio: total > 0 ? totals.inputUsd / total : 0,
          barClass: "bg-foreground/55",
        },
        {
          key: "cacheRead",
          label: t("workspace:usage.typeCacheRead"),
          value: totals.cacheReadUsd,
          display: formatUsageUsd(totals.cacheReadUsd, language),
          ratio: total > 0 ? totals.cacheReadUsd / total : 0,
          barClass: "bg-foreground/28",
        },
        ...(totals.cacheWriteUsd > 0 ? [{
          key: "cacheWrite",
          label: t("workspace:usage.typeCacheWrite"),
          value: totals.cacheWriteUsd,
          display: formatUsageUsd(totals.cacheWriteUsd, language),
          ratio: total > 0 ? totals.cacheWriteUsd / total : 0,
          barClass: "bg-[#7c6fe6]/75 dark:bg-[#9589ff]/75",
        }] : []),
        {
          key: "output",
          label: t("workspace:usage.typeOutput"),
          value: totals.outputUsd,
          display: formatUsageUsd(totals.outputUsd, language),
          ratio: total > 0 ? totals.outputUsd / total : 0,
          barClass: "bg-foreground",
        },
      ];
    }

    const total = totals.uncachedInputTokens + totals.cacheReadTokens + totals.cacheWriteTokens + totals.outputTokens;
    return [
      {
        key: "input",
        label: t("workspace:usage.typeInput"),
        value: totals.uncachedInputTokens,
        display: formatCompactTokens(totals.uncachedInputTokens),
        ratio: total > 0 ? totals.uncachedInputTokens / total : 0,
        barClass: "bg-foreground/55",
      },
      {
        key: "cacheRead",
        label: t("workspace:usage.typeCacheRead"),
        value: totals.cacheReadTokens,
        display: formatCompactTokens(totals.cacheReadTokens),
        ratio: total > 0 ? totals.cacheReadTokens / total : 0,
        barClass: "bg-foreground/28",
      },
      ...(totals.cacheWriteTokens > 0 ? [{
        key: "cacheWrite",
        label: t("workspace:usage.typeCacheWrite"),
        value: totals.cacheWriteTokens,
        display: formatCompactTokens(totals.cacheWriteTokens),
        ratio: total > 0 ? totals.cacheWriteTokens / total : 0,
        barClass: "bg-[#7c6fe6]/75 dark:bg-[#9589ff]/75",
      }] : []),
      {
        key: "output",
        label: t("workspace:usage.typeOutput"),
        value: totals.outputTokens,
        display: formatCompactTokens(totals.outputTokens),
        ratio: total > 0 ? totals.outputTokens / total : 0,
        barClass: "bg-foreground",
      },
    ];
  }, [totals, mode, language, t]);

  const sortedModels = useMemo(() => {
    const items = [...(data?.models ?? [])];
    if (mode === "tokens") {
      items.sort((a, b) => b.totalTokens - a.totalTokens);
    } else {
      items.sort((a, b) => (b.totalUsd - a.totalUsd) || (b.totalTokens - a.totalTokens));
    }
    return items;
  }, [data?.models, mode]);

  const maxModelValue = useMemo(() => {
    let max = 0;
    for (const item of sortedModels) {
      const val = mode === "cost" ? item.totalUsd : item.totalTokens;
      if (val > max) max = val;
    }
    return max;
  }, [sortedModels, mode]);

  const rangeLabel = (value: UsageRange): string => {
    switch (value) {
      case "24h": return t("workspace:usage.range24h");
      case "7d": return t("workspace:usage.range7d");
      case "30d": return t("workspace:usage.range30d");
      case "90d": return t("workspace:usage.range90d");
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        showCloseButton={false}
        className="flex h-[min(780px,calc(100dvh-2.5rem))] w-[min(920px,calc(100vw-2rem))] max-w-none flex-col gap-0 overflow-hidden rounded-2xl border border-border/80 bg-popover p-0 sm:max-w-[920px]"
      >
        <DialogTitle className="sr-only">{t("workspace:usage.title")}</DialogTitle>
        <DialogDescription className="sr-only">{t("workspace:usage.description")}</DialogDescription>

        {/* Top control bar */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-separator px-5 py-3">
          <div className="flex min-w-0 items-center gap-1.5 text-[0.8125rem]">
            <span className="font-medium text-foreground">{t("workspace:usage.title")}</span>
            <span aria-hidden="true" className="text-muted-foreground/50">/</span>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <button
                  type="button"
                  className="inline-flex max-w-[160px] items-center gap-1 rounded-md px-1.5 py-0.5 text-[0.8125rem] font-medium text-foreground transition-colors hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring"
                >
                  <span className="truncate">{selectedProjectLabel}</span>
                  <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                </button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="start" className="max-h-64 min-w-[180px] overflow-y-auto">
                <DropdownMenuItem
                  onClick={() => setProjectId(undefined)}
                  className={cn(!projectId && "font-medium")}
                >
                  {t("workspace:usage.allProjects")}
                </DropdownMenuItem>
                {(data?.availableProjects ?? []).map(proj => (
                  <DropdownMenuItem
                    key={proj.id}
                    onClick={() => setProjectId(proj.id)}
                    className={cn(projectId === proj.id && "font-medium")}
                  >
                    <span className="truncate">{scopeLabel(proj.id, proj.name)}</span>
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>

            <span aria-hidden="true" className="text-muted-foreground/50">/</span>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <button
                  type="button"
                  className="inline-flex max-w-[150px] items-center gap-1 rounded-md px-1.5 py-0.5 text-[0.8125rem] font-medium text-foreground transition-colors hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring"
                >
                  <span className="truncate">{selectedProviderLabel}</span>
                  <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                </button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="start" className="max-h-64 min-w-[160px] overflow-y-auto">
                <DropdownMenuItem
                  onClick={() => setProviderId(undefined)}
                  className={cn(!providerId && "font-medium")}
                >
                  {t("workspace:usage.allProviders")}
                </DropdownMenuItem>
                {(data?.availableProviders ?? []).map(prov => (
                  <DropdownMenuItem
                    key={prov.id}
                    onClick={() => setProviderId(prov.id)}
                    className={cn(providerId === prov.id && "font-medium")}
                  >
                    <span className="truncate">{providerDisplayName(prov.id, prov.name)}</span>
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {/* Time range segmented control */}
            <div
              className="inline-flex items-center rounded-lg bg-muted/80 p-0.5 text-xs"
              role="group"
              aria-label={t("workspace:usage.timeRangeLabel")}
            >
              {RANGES.map(item => (
                <button
                  key={item}
                  type="button"
                  aria-pressed={range === item}
                  onClick={() => setRange(item)}
                  className={cn(
                    "rounded-md px-2.5 py-1 text-xs transition-colors",
                    range === item
                      ? "bg-background font-medium text-foreground shadow-xs"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  {rangeLabel(item)}
                </button>
              ))}
            </div>

            {/* Mode segmented control: Cost | Tokens */}
            <div
              className="inline-flex items-center rounded-lg bg-muted/80 p-0.5 text-xs"
              role="tablist"
              aria-label={t("workspace:usage.viewModeLabel")}
            >
              {([
                { id: "cost", label: t("workspace:usage.tabCost") },
                { id: "tokens", label: t("workspace:usage.tabTokens") },
              ] as const).map(item => (
                <button
                  key={item.id}
                  type="button"
                  role="tab"
                  aria-selected={tab === item.id}
                  onClick={() => setTab(item.id)}
                  className={cn(
                    "rounded-md px-2.5 py-1 text-xs transition-colors",
                    tab === item.id
                      ? "bg-background font-medium text-foreground shadow-xs"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  {item.label}
                </button>
              ))}
            </div>

            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  disabled={isRefreshing}
                  onClick={() => void handleRefresh()}
                  aria-label={t("workspace:usage.refresh")}
                  className="size-7 rounded-md text-muted-foreground hover:text-foreground"
                >
                  <RefreshCw className={cn("size-3.5", isRefreshing && "motion-safe:animate-spin")} aria-hidden="true" />
                </Button>
              </TooltipTrigger>
              <TooltipContent side="bottom">{t("workspace:usage.refresh")}</TooltipContent>
            </Tooltip>

            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              onClick={() => onOpenChange(false)}
              aria-label={t("common:close")}
              className="size-7 rounded-md text-muted-foreground hover:text-foreground"
            >
              <X className="size-4" aria-hidden="true" />
            </Button>
          </div>
        </div>

        {/* Scrollable Body */}
        <ScrollArea type="auto" className="min-h-0 flex-1" viewportClassName="[&>div]:block!">
          <div className="space-y-7 px-6 py-6">
            {usageQuery.isPending ? (
              <div className="space-y-6">
                <div className="grid gap-6 md:grid-cols-[260px_1fr]">
                  <div className="space-y-3">
                    <Skeleton className="h-10 w-44 rounded-lg" />
                    <Skeleton className="h-4 w-32 rounded-md" />
                    <Skeleton className="h-12 w-full rounded-lg" />
                    <Skeleton className="h-12 w-full rounded-lg" />
                  </div>
                  <Skeleton className="h-[236px] w-full rounded-xl" />
                </div>
                <Skeleton className="h-20 w-full rounded-xl" />
                <Skeleton className="h-36 w-full rounded-xl" />
              </div>
            ) : usageQuery.error ? (
              <div role="alert" className="flex flex-col items-center justify-center rounded-2xl border border-status-danger-border bg-status-danger-bg/60 px-6 py-10 text-center">
                <AlertCircle className="mb-2 size-6 text-status-danger" aria-hidden="true" />
                <p className="text-sm font-medium text-status-danger">{t("workspace:usage.loadFailed")}</p>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="mt-3 h-8 rounded-lg text-xs"
                  onClick={() => void usageQuery.refetch()}
                >
                  {t("workspace:usage.retry")}
                </Button>
              </div>
            ) : data && totals ? (
              <>
                {/* Top section: Hero + Providers on left, Area Chart on right */}
                <div className="grid gap-6 md:grid-cols-[260px_minmax(0,1fr)]">
                  {/* Left Hero & Providers */}
                  <div className="min-w-0 space-y-5">
                    <div>
                      <div className="text-[2rem] leading-[1.12] font-semibold tracking-[-0.03em] text-foreground tabular-nums">
                        {mode === "cost"
                          ? formatUsageUsd(totals.totalUsd, language)
                          : formatCompactTokens(totals.totalTokens)}
                      </div>
                      <div className="mt-1.5 flex items-center gap-1.5 text-xs text-muted-foreground tabular-nums">
                        <span>
                          {t("workspace:usage.sessionsCount", { count: totals.sessions })}
                        </span>
                        <span aria-hidden="true">·</span>
                        <span>
                          {mode === "cost"
                            ? t("workspace:usage.apiEstimate")
                            : t("workspace:usage.callsCount", { count: totals.calls })}
                        </span>
                        <Tooltip>
                          <TooltipTrigger asChild>
                            <button
                              type="button"
                              aria-label={t("workspace:usage.estimateInfoLabel")}
                              className="inline-flex text-muted-foreground/75 transition-colors hover:text-foreground"
                            >
                              <Info className="size-3.5" aria-hidden="true" />
                            </button>
                          </TooltipTrigger>
                          <TooltipContent side="bottom" className="max-w-xs text-xs leading-relaxed">
                            {t("workspace:usage.estimateInfoBody")}
                            {totals.unpricedCalls > 0 && (
                              <span className="mt-1 block text-muted-foreground">
                                {t("workspace:usage.unpricedNotice", {
                                  calls: totals.unpricedCalls,
                                  tokens: formatCompactTokens(totals.unpricedTokens),
                                })}
                              </span>
                            )}
                          </TooltipContent>
                        </Tooltip>
                      </div>
                    </div>

                    {/* Provider breakdown list */}
                    {data.providers.length > 0 ? (
                      <div className="space-y-3">
                        {data.providers.map((prov, idx) => {
                          const color = getProviderSeriesColor(idx);
                          const active = providerId === prov.id;
                          return (
                            <button
                              key={prov.id}
                              type="button"
                              onClick={() => setProviderId(prev => (prev === prov.id ? undefined : prov.id))}
                              className={cn(
                                "group block w-full rounded-xl px-2 py-1.5 text-start transition-colors hover:bg-accent/60 focus-visible:outline-2 focus-visible:outline-ring",
                                active && "bg-accent",
                              )}
                            >
                              <div className="flex items-center justify-between gap-2">
                                <div className="flex min-w-0 items-center gap-1.5">
                                  <span className={cn("size-2 shrink-0 rounded-full", color.dotClass)} aria-hidden="true" />
                                  <ProviderIcon hint={prov.id} label={providerDisplayName(prov.id, prov.name)} className="size-3.5 text-foreground/80" />
                                  <span className="truncate text-[0.8125rem] font-medium text-foreground">
                                    {providerDisplayName(prov.id, prov.name)}
                                  </span>
                                  <span className="shrink-0 text-[11px] text-muted-foreground tabular-nums">
                                    {t("workspace:usage.sessionsCount", { count: prov.sessions })}
                                  </span>
                                </div>
                                <span className="shrink-0 text-[0.8125rem] font-medium text-foreground tabular-nums">
                                  {mode === "cost"
                                    ? formatUsageUsd(prov.totalUsd, language)
                                    : formatCompactTokens(prov.totalTokens)}
                                </span>
                              </div>
                              <div className="mt-0.5 ps-3.5 text-[11px] text-muted-foreground tabular-nums">
                                {mode === "cost"
                                  ? t("workspace:usage.providerCostMeta", {
                                      share: formatSharePercent(prov.shareOfCost),
                                      tokens: formatCompactTokens(prov.totalTokens),
                                    })
                                  : t("workspace:usage.providerTokenMeta", {
                                      share: formatSharePercent(prov.shareOfTokens),
                                      cost: formatUsageUsd(prov.totalUsd, language),
                                    })}
                              </div>
                            </button>
                          );
                        })}
                      </div>
                    ) : (
                      <p className="text-xs text-muted-foreground">{t("workspace:usage.emptyRange")}</p>
                    )}
                  </div>

                  {/* Right Chart */}
                  <div className="min-w-0">
                    <div className="mb-2 flex items-center justify-between gap-2">
                      <h2 className="text-xs font-medium text-foreground">
                        {mode === "cost"
                          ? data.bucketKind === "hour"
                            ? t("workspace:usage.chartHourlyCost")
                            : t("workspace:usage.chartDailyCost")
                          : data.bucketKind === "hour"
                            ? t("workspace:usage.chartHourlyTokens")
                            : t("workspace:usage.chartDailyTokens")}
                      </h2>
                      {isRefreshing && (
                        <LoaderCircle className="size-3.5 text-muted-foreground motion-safe:animate-spin" aria-hidden="true" />
                      )}
                    </div>
                    <UsageAreaChart
                      series={data.series}
                      providers={data.providers}
                      mode={mode}
                      bucketKind={data.bucketKind}
                      language={language}
                      ariaLabel={t("workspace:usage.chartAriaLabel")}
                      totalLabel={t("workspace:usage.totalsHeading")}
                    />
                  </div>
                </div>

                {/* Totals 5-column KPI row */}
                <section className="space-y-3 border-t border-separator pt-5">
                  <h2 className="text-xs font-medium text-foreground">{t("workspace:usage.totalsHeading")}</h2>
                  <div className="grid grid-cols-2 gap-4 sm:grid-cols-5">
                    <div>
                      <div className="text-[11px] text-muted-foreground">{t("workspace:usage.processedTokens")}</div>
                      <div className="mt-1 text-base font-semibold tracking-[-0.015em] text-foreground tabular-nums">
                        {formatCompactTokens(totals.totalTokens)}
                      </div>
                    </div>
                    <div>
                      <div className="text-[11px] text-muted-foreground">{t("workspace:usage.cachedInput")}</div>
                      <div className="mt-1 text-base font-semibold tracking-[-0.015em] text-foreground tabular-nums">
                        {formatCompactTokens(totals.cacheReadTokens)}
                      </div>
                    </div>
                    <div>
                      <div className="text-[11px] text-muted-foreground">{t("workspace:usage.uncachedInput")}</div>
                      <div className="mt-1 text-base font-semibold tracking-[-0.015em] text-foreground tabular-nums">
                        {formatCompactTokens(totals.uncachedInputTokens)}
                      </div>
                      {totals.cacheWriteTokens > 0 && (
                        <div className="mt-0.5 text-[10.5px] text-muted-foreground tabular-nums">
                          {t("workspace:usage.cacheWriteInline", { tokens: formatCompactTokens(totals.cacheWriteTokens) })}
                        </div>
                      )}
                    </div>
                    <div>
                      <div className="text-[11px] text-muted-foreground">{t("workspace:usage.outputTokens")}</div>
                      <div className="mt-1 text-base font-semibold tracking-[-0.015em] text-foreground tabular-nums">
                        {formatCompactTokens(totals.outputTokens)}
                      </div>
                    </div>
                    <div>
                      <div className="text-[11px] text-muted-foreground">{t("workspace:usage.cacheSavings")}</div>
                      <div className="mt-1 text-base font-semibold tracking-[-0.015em] text-foreground tabular-nums">
                        {totals.cacheSavingsUsd > 0 ? formatUsageUsd(totals.cacheSavingsUsd, language) : "—"}
                      </div>
                    </div>
                  </div>
                </section>

                {/* Breakdown by type stacked bar */}
                <section className="space-y-2.5">
                  <h2 className="text-xs font-medium text-foreground">
                    {mode === "cost"
                      ? t("workspace:usage.costByType")
                      : t("workspace:usage.tokensByType")}
                  </h2>
                  <div className="flex h-2 w-full max-w-[460px] gap-0.5 overflow-hidden rounded-full bg-muted">
                    {breakdownSegments.map(seg => (
                      seg.ratio > 0 ? (
                        <div
                          key={seg.key}
                          className={cn("h-full rounded-full transition-[width] duration-300", seg.barClass)}
                          style={{ width: `${Math.max(seg.ratio * 100, 1.5)}%` }}
                          title={`${seg.label}: ${seg.display}`}
                        />
                      ) : null
                    ))}
                  </div>
                  <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] text-muted-foreground tabular-nums">
                    {breakdownSegments.map(seg => (
                      <span key={seg.key} className="inline-flex items-center gap-1.5">
                        <span className={cn("size-2 shrink-0 rounded-[2px]", seg.barClass)} aria-hidden="true" />
                        <span>{seg.label}</span>
                        <span className="font-medium text-foreground">{seg.display}</span>
                      </span>
                    ))}
                  </div>
                </section>

                {/* Detailed Breakdown Table (Models | Days) */}
                <section className="space-y-3 border-t border-separator pt-5">
                  <div className="flex items-center justify-between gap-3">
                    <h2 className="text-xs font-medium text-foreground">{t("workspace:usage.detailsHeading")}</h2>
                    <div
                      className="inline-flex items-center rounded-lg bg-muted/80 p-0.5 text-xs"
                      role="tablist"
                      aria-label={t("workspace:usage.detailsHeading")}
                    >
                      <button
                        type="button"
                        role="tab"
                        aria-selected={breakdownTab === "model"}
                        onClick={() => setBreakdownTab("model")}
                        className={cn(
                          "rounded-md px-2.5 py-0.5 text-xs transition-colors",
                          breakdownTab === "model"
                            ? "bg-background font-medium text-foreground shadow-xs"
                            : "text-muted-foreground hover:text-foreground",
                        )}
                      >
                        {t("workspace:usage.breakdownModel")}
                      </button>
                      <button
                        type="button"
                        role="tab"
                        aria-selected={breakdownTab === "day"}
                        onClick={() => setBreakdownTab("day")}
                        className={cn(
                          "rounded-md px-2.5 py-0.5 text-xs transition-colors",
                          breakdownTab === "day"
                            ? "bg-background font-medium text-foreground shadow-xs"
                            : "text-muted-foreground hover:text-foreground",
                        )}
                      >
                        {data.bucketKind === "hour"
                          ? t("workspace:usage.breakdownHour")
                          : t("workspace:usage.breakdownDay")}
                      </button>
                    </div>
                  </div>

                  {breakdownTab === "model" ? (
                    sortedModels.length === 0 ? (
                      <p className="py-6 text-center text-xs text-muted-foreground">{t("workspace:usage.emptyRange")}</p>
                    ) : (
                      <div className="overflow-x-auto">
                        <table className="w-full border-collapse text-xs">
                          <thead>
                            <tr className="border-b border-separator text-[11px] font-normal text-muted-foreground">
                              <th className="w-8 py-2 text-start font-normal">#</th>
                              <th className="py-2 text-start font-normal">{t("workspace:usage.colModel")}</th>
                              <th className="w-28 py-2 text-end font-normal">{t("workspace:usage.colCost")}</th>
                              <th className="w-20 py-2 text-end font-normal">{t("workspace:usage.colShare")}</th>
                              <th className="w-24 py-2 text-end font-normal">{t("workspace:usage.colTokens")}</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-separator/70">
                            {sortedModels.map((item, idx) => {
                              const color = providerColorMap.get(item.providerId) ?? getProviderSeriesColor(idx);
                              const metricVal = mode === "cost" ? item.totalUsd : item.totalTokens;
                              const barPct = maxModelValue > 0 ? Math.max(2, (metricVal / maxModelValue) * 100) : 0;
                              const share = mode === "cost" ? item.shareOfCost : item.shareOfTokens;
                              return (
                                <tr key={`${item.providerId}::${item.modelId}`} className="hover:bg-accent/40">
                                  <td className="py-2.5 text-muted-foreground tabular-nums">{idx + 1}</td>
                                  <td className="py-2.5 pe-4">
                                    <div className="flex items-center gap-2">
                                      <ProviderIcon hint={item.providerId} label={providerDisplayName(item.providerId, item.providerName)} className="size-3.5 text-foreground/80" />
                                      <span className={cn("truncate text-[0.8125rem] text-foreground", item.modelId !== "unknown" && "font-mono")}>
                                        {modelDisplayName(item.modelId)}
                                      </span>
                                    </div>
                                    <div className="mt-1.5 h-[2px] w-full max-w-[260px] overflow-hidden rounded-full bg-transparent">
                                      <div
                                        className={cn("h-full rounded-full opacity-75", color.dotClass)}
                                        style={{ width: `${barPct}%` }}
                                      />
                                    </div>
                                  </td>
                                  <td className="py-2.5 text-end font-medium text-foreground tabular-nums">
                                    {item.pricingSource ? formatUsageUsd(item.totalUsd, language) : "—"}
                                  </td>
                                  <td className="py-2.5 text-end text-muted-foreground tabular-nums">
                                    {formatSharePercent(share)}
                                  </td>
                                  <td className="py-2.5 text-end text-muted-foreground tabular-nums">
                                    {formatCompactTokens(item.totalTokens)}
                                  </td>
                                </tr>
                              );
                            })}
                          </tbody>
                        </table>
                      </div>
                    )
                  ) : data.days.length === 0 ? (
                    <p className="py-6 text-center text-xs text-muted-foreground">{t("workspace:usage.emptyRange")}</p>
                  ) : (
                    <div className="overflow-x-auto">
                      <table className="w-full border-collapse text-xs">
                        <thead>
                          <tr className="border-b border-separator text-[11px] font-normal text-muted-foreground">
                            <th className="w-8 py-2 text-start font-normal">#</th>
                            <th className="py-2 text-start font-normal">
                              {data.bucketKind === "hour"
                                ? t("workspace:usage.colTime")
                                : t("workspace:usage.colDate")}
                            </th>
                            <th className="w-20 py-2 text-end font-normal">{t("workspace:usage.colSessions")}</th>
                            <th className="w-28 py-2 text-end font-normal">{t("workspace:usage.colCost")}</th>
                            <th className="w-20 py-2 text-end font-normal">{t("workspace:usage.colShare")}</th>
                            <th className="w-24 py-2 text-end font-normal">{t("workspace:usage.colTokens")}</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-separator/70">
                          {data.days.map((row, idx) => {
                            const share = mode === "cost" ? row.shareOfCost : row.shareOfTokens;
                            return (
                              <tr key={row.key} className="hover:bg-accent/40">
                                <td className="py-2.5 text-muted-foreground tabular-nums">{idx + 1}</td>
                                <td className="py-2.5 font-medium text-foreground tabular-nums">
                                  {formatBucketTableDate(row.startMs, data.bucketKind, language)}
                                </td>
                                <td className="py-2.5 text-end text-muted-foreground tabular-nums">{row.sessions}</td>
                                <td className="py-2.5 text-end font-medium text-foreground tabular-nums">
                                  {formatUsageUsd(row.totalUsd, language)}
                                </td>
                                <td className="py-2.5 text-end text-muted-foreground tabular-nums">
                                  {formatSharePercent(share)}
                                </td>
                                <td className="py-2.5 text-end text-muted-foreground tabular-nums">
                                  {formatCompactTokens(row.totalTokens)}
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>
                  )}
                </section>
              </>
            ) : null}
          </div>
        </ScrollArea>
      </DialogContent>
    </Dialog>
  );
}
