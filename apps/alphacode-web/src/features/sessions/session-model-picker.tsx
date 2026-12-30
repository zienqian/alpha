import { useId, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { useNavigate } from "react-router";
import { useQuery } from "@tanstack/react-query";
import {
  Check,
  ChevronDown,
  LayoutGrid,
  LoaderCircle,
  Search,
  Settings2,
  Star,
  X,
} from "lucide-react";
import { InputGroupButton } from "@/components/ui/input-group";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import type { PermissionMode, PermissionModeSource, ReasoningEffort } from "@/features/sessions/api";
import {
  buildPickerProviderGroups,
  filterPickerProviderGroups,
  formatShortModelName,
  inferModelIconHint,
  loadFavoriteModelKeys,
  saveFavoriteModelKeys,
  type ModelPickerRailTab,
} from "@/features/sessions/model-picker-groups";
import { ProviderIcon } from "@/features/sessions/provider-icon";
import { SessionPermissions } from "@/features/sessions/session-permissions";
import { getProviderCatalog, providerCatalogQueryKey } from "@/features/settings/providers-api";
import { useTranslation } from "@/i18n/react";
import { cn } from "@/lib/utils";

const EFFORT_LEVELS: readonly ReasoningEffort[] = ["off", "minimal", "low", "medium", "high", "xhigh"];

export function SessionModelPicker({
  modelId,
  providerId,
  reasoningEffort = "off",
  disabled,
  saving,
  busy,
  pending = false,
  onSelectModel,
  onSelectEffort,
  permissionMode,
  permissionModeSource,
  globalPermissionMode,
  permissionDisabled,
  permissionPending = false,
  onPermissionChange,
  onPermissionResetToGlobal,
  permissionSaving = false,
  variant = "composer",
  popoverSide = "top",
  popoverAlign = "end",
}: {
  modelId?: string;
  providerId?: string;
  reasoningEffort?: ReasoningEffort;
  disabled: boolean;
  saving: boolean;
  busy: boolean;
  pending?: boolean;
  onSelectModel: (modelId: string, providerId?: string, presetEffort?: ReasoningEffort) => void;
  onSelectEffort: (effort: ReasoningEffort) => void;
  permissionMode?: PermissionMode;
  permissionModeSource?: PermissionModeSource;
  globalPermissionMode?: PermissionMode;
  permissionDisabled?: boolean;
  permissionPending?: boolean;
  onPermissionChange?: (mode: PermissionMode) => void;
  onPermissionResetToGlobal?: () => void;
  permissionSaving?: boolean;
  variant?: "composer" | "field";
  popoverSide?: "top" | "bottom";
  popoverAlign?: "start" | "end";
}) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const baseId = useId();
  const [open, setOpen] = useState(false);
  const [tooltipOpen, setTooltipOpen] = useState(false);
  const [activeTab, setActiveTab] = useState<ModelPickerRailTab>("all");
  const [searchQuery, setSearchQuery] = useState("");
  const [favoriteKeys, setFavoriteKeys] = useState<readonly string[]>(() => loadFavoriteModelKeys());
  const searchInputRef = useRef<HTMLInputElement>(null);
  const railTabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const firstModelButtonRef = useRef<HTMLButtonElement | null>(null);

  const catalogQuery = useQuery({
    queryKey: providerCatalogQueryKey,
    queryFn: ({ signal }) => getProviderCatalog(signal),
    enabled: open || variant === "field",
    retry: false,
    staleTime: 30_000,
  });
  const catalog = catalogQuery.data;

  const normalizedModelId = modelId?.trim() || undefined;
  const effectiveModelId = normalizedModelId ?? catalog?.defaultModelId;
  const effectiveProviderId = normalizedModelId !== undefined ? (providerId?.trim() || undefined) : catalog?.defaultProviderId;

  const groups = useMemo(
    () => buildPickerProviderGroups({
      catalog,
      effectiveModelId,
      effectiveProviderId,
      defaultGroupLabel: t("sessions:modelPicker.defaultGroup"),
    }),
    [catalog, effectiveModelId, effectiveProviderId, t],
  );

  const favoriteKeySet = useMemo(() => new Set(favoriteKeys), [favoriteKeys]);

  const resolvedActiveTab: ModelPickerRailTab = useMemo(() => {
    if (activeTab === "all" || activeTab === "favorites") return activeTab;
    return groups.some(group => group.key === activeTab) ? activeTab : "all";
  }, [activeTab, groups]);

  const isSearching = searchQuery.trim().length > 0;
  const effectiveDisplayTab: ModelPickerRailTab = isSearching ? "all" : resolvedActiveTab;

  const visibleGroups = useMemo(
    () => filterPickerProviderGroups({
      groups,
      activeTab: resolvedActiveTab,
      searchQuery,
      favoriteKeys: favoriteKeySet,
    }),
    [favoriteKeySet, groups, resolvedActiveTab, searchQuery],
  );

  const railTabs = useMemo(() => {
    const fixed: Array<{
      readonly id: ModelPickerRailTab;
      readonly label: string;
      readonly displayName: string;
      readonly tooltip: string;
      readonly iconHint?: string;
      readonly kind: "all" | "favorites" | "provider";
    }> = [
      {
        id: "all",
        label: t("sessions:modelPicker.allProviders"),
        displayName: t("sessions:modelPicker.allProviders"),
        tooltip: t("sessions:modelPicker.allProviders"),
        kind: "all",
      },
      {
        id: "favorites",
        label: t("sessions:modelPicker.favorites"),
        displayName: t("sessions:modelPicker.favorites"),
        tooltip: t("sessions:modelPicker.favorites"),
        kind: "favorites",
      },
    ];
    const providerTabs = groups.map(group => ({
      id: group.key as ModelPickerRailTab,
      label: group.sourceLabel ? `${group.label} (${group.sourceLabel})` : group.label,
      displayName: group.label,
      tooltip: group.sourceLabel
        ? `${group.label} · ${group.sourceLabel} (${group.items.length})`
        : `${group.label} (${group.items.length})`,
      iconHint: group.iconHint,
      kind: "provider" as const,
    }));
    return [...fixed, ...providerTabs];
  }, [groups, t]);

  function handleOpenChange(nextOpen: boolean) {
    setOpen(nextOpen);
    if (!nextOpen) {
      setSearchQuery("");
    }
  }

  function handleToggleFavorite(modelKey: string) {
    setFavoriteKeys(prev => {
      const next = prev.includes(modelKey)
        ? prev.filter(item => item !== modelKey)
        : [...prev, modelKey];
      saveFavoriteModelKeys(next);
      return next;
    });
  }

  function handleSelectTab(tabId: ModelPickerRailTab) {
    setActiveTab(tabId);
    if (searchQuery) setSearchQuery("");
  }

  function handleRailKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    const total = railTabs.length;
    if (total === 0) return;
    const currentIndex = Math.max(0, railTabs.findIndex(tab => tab.id === effectiveDisplayTab));
    let nextIndex: number | undefined;
    if (event.key === "ArrowDown") {
      nextIndex = (currentIndex + 1) % total;
    } else if (event.key === "ArrowUp") {
      nextIndex = (currentIndex - 1 + total) % total;
    } else if (event.key === "Home") {
      nextIndex = 0;
    } else if (event.key === "End") {
      nextIndex = total - 1;
    }
    if (nextIndex === undefined) return;
    event.preventDefault();
    const target = railTabs[nextIndex];
    if (!target) return;
    handleSelectTab(target.id);
    railTabRefs.current[nextIndex]?.focus();
  }

  function handleSearchKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key === "ArrowDown") {
      event.preventDefault();
      firstModelButtonRef.current?.focus();
    } else if (event.key === "Enter" && isSearching) {
      const firstItem = visibleGroups[0]?.items[0];
      if (firstItem && !disabled) {
        event.preventDefault();
        onSelectModel(firstItem.id, firstItem.providerId ?? "", firstItem.reasoningEffort);
        handleOpenChange(false);
      }
    }
  }

  const activeProviderSummary = effectiveProviderId
    ? catalog?.providers.find(item => item.id === effectiveProviderId)
    : undefined;
  const activeModelItem = useMemo(() => {
    if (!effectiveModelId) return undefined;
    for (const group of groups) {
      const matched = group.items.find(
        item => item.id === effectiveModelId && (item.providerId ?? "") === (effectiveProviderId ?? ""),
      );
      if (matched) return matched;
    }
    return undefined;
  }, [effectiveModelId, effectiveProviderId, groups]);
  const triggerIconHint = effectiveModelId
    ? inferModelIconHint(effectiveModelId, activeProviderSummary)
    : undefined;
  const shortActiveModel = effectiveModelId ? formatShortModelName(effectiveModelId) : undefined;
  const activeEffortModelLabel = activeModelItem?.primaryLabel ?? shortActiveModel;
  const displayLabel = effectiveModelId ?? t("sessions:modelPicker.placeholder");
  const triggerLabel = shortActiveModel ?? t("sessions:modelPicker.placeholder");
  const isSaving = saving || permissionSaving;
  const title = saving
    ? t("sessions:modelPicker.saving")
    : permissionSaving
      ? t("settings:permissions.saving")
      : disabled
        ? (busy ? t("sessions:modelPicker.busy") : t("sessions:modelPicker.unavailable"))
        : pending
          ? t("sessions:modelPicker.pendingNextTurn", { model: displayLabel })
          : busy
            ? t("sessions:modelPicker.changeNextTurn", { model: displayLabel })
            : t("sessions:modelPicker.change", { model: displayLabel });

  const panelId = `${baseId}-panel`;
  const tabIdFor = (id: ModelPickerRailTab) => `${baseId}-tab-${id}`;
  firstModelButtonRef.current = null;
  let renderedModelIndex = 0;

  return (
    <Popover open={open} onOpenChange={handleOpenChange}>
      <Tooltip open={variant === "composer" && !open && tooltipOpen} onOpenChange={setTooltipOpen}>
        <TooltipTrigger asChild>
          <PopoverTrigger asChild disabled={disabled}>
            {variant === "field" ? (
              <button
                type="button"
                disabled={disabled}
                aria-label={title}
                aria-busy={isSaving}
                className={cn(
                  "flex h-8 w-full items-center justify-between gap-2 rounded-md border border-input bg-background px-2.5 text-left text-xs text-foreground transition-colors hover:bg-muted/40 focus-visible:border-foreground focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-60",
                  open && "border-foreground",
                )}
              >
                <span className="flex min-w-0 items-center gap-2">
                  {triggerIconHint ? (
                    <ProviderIcon
                      hint={triggerIconHint}
                      label={activeProviderSummary?.name ?? effectiveProviderId}
                      className="size-4 shrink-0 opacity-85"
                    />
                  ) : null}
                  <span className="truncate font-mono text-xs">
                    {effectiveModelId ?? t("sessions:modelPicker.placeholder")}
                  </span>
                  {reasoningEffort !== "off" && (
                    <span className="shrink-0 rounded bg-muted px-1.5 py-px font-mono text-[10.5px] text-muted-foreground">
                      {reasoningEffort}
                    </span>
                  )}
                </span>
                <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
              </button>
            ) : (
              <InputGroupButton
                size="sm"
                disabled={disabled}
                aria-label={title}
                aria-busy={isSaving}
                className={cn(
                  "h-7.5 min-w-0 max-w-48 shrink gap-1 rounded-full px-2 text-xs text-muted-foreground transition-colors hover:text-foreground @[540px]:max-w-64",
                  open && "bg-accent text-foreground",
                )}
              >
                {isSaving ? (
                  <LoaderCircle className="size-3.5 shrink-0 motion-safe:animate-spin" aria-hidden="true" />
                ) : triggerIconHint ? (
                  <ProviderIcon
                    hint={triggerIconHint}
                    label={activeProviderSummary?.name ?? effectiveProviderId}
                    className="size-4 opacity-85"
                  />
                ) : null}
                <span className="-translate-y-[0.5px] truncate leading-[1.35] font-normal">
                  {saving
                    ? t("sessions:modelPicker.saving")
                    : permissionSaving
                      ? t("settings:permissions.saving")
                      : triggerLabel}
                </span>
                {!isSaving && reasoningEffort !== "off" && (
                  <span className="-translate-y-[0.5px] shrink-0 text-[0.6875rem] leading-[1.35] opacity-75">· {reasoningEffort}</span>
                )}
                {!isSaving && (pending || permissionPending) && (
                  <span className="size-1.5 shrink-0 rounded-full bg-primary" aria-hidden="true" />
                )}
                <ChevronDown className="size-3.5 shrink-0 translate-y-[0.5px] opacity-60" aria-hidden="true" />
              </InputGroupButton>
            )}
          </PopoverTrigger>
        </TooltipTrigger>
        <TooltipContent>{title}</TooltipContent>
      </Tooltip>
      <PopoverContent
        side={popoverSide}
        align={popoverAlign}
        sideOffset={8}
        collisionPadding={12}
        onOpenAutoFocus={event => {
          event.preventDefault();
          searchInputRef.current?.focus();
        }}
        className={cn(
          "w-[560px] max-w-[calc(100vw-24px)] overflow-visible rounded-2xl p-0",
          variant === "field" && "z-[60]",
        )}
      >
        <div className="flex flex-col overflow-hidden rounded-t-2xl sm:flex-row">
          {/* Left provider rail + middle searchable model list */}
          <div className="flex min-w-0 flex-1">
            <div
              role="tablist"
              aria-orientation="vertical"
              aria-label={t("sessions:modelPicker.providerTabsLabel")}
              onKeyDown={handleRailKeyDown}
              className="flex h-[328px] w-11 shrink-0 flex-col items-center border-e border-separator/80 py-1"
            >
              <div className="flex w-full shrink-0 flex-col items-center gap-0.5">
                {railTabs.slice(0, 2).map((tab, index) => {
                  const selected = tab.id === effectiveDisplayTab;
                  const hasFavorites = tab.kind === "favorites" && favoriteKeys.length > 0;
                  return (
                    <div key={tab.id} className="relative flex w-full shrink-0 items-center justify-center">
                      {selected && (
                        <span
                          aria-hidden="true"
                          className="pointer-events-none absolute end-0 top-1.5 bottom-1.5 w-[2.5px] rounded-s-full bg-primary"
                        />
                      )}
                      <Tooltip>
                        <TooltipTrigger asChild>
                          <button
                            ref={el => { railTabRefs.current[index] = el; }}
                            id={tabIdFor(tab.id)}
                            type="button"
                            role="tab"
                            aria-selected={selected}
                            aria-controls={panelId}
                            aria-label={tab.label}
                            tabIndex={selected ? 0 : -1}
                            onClick={() => handleSelectTab(tab.id)}
                            className={cn(
                              "flex size-8 items-center justify-center rounded-lg transition-colors focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring",
                              selected
                                ? "bg-accent text-foreground"
                                : "text-muted-foreground hover:bg-accent/60 hover:text-foreground",
                            )}
                          >
                            {tab.kind === "all" ? (
                              <LayoutGrid className="size-[17px]" aria-hidden="true" />
                            ) : (
                              <Star
                                className={cn("size-[17px]", (selected || hasFavorites) && "fill-current")}
                                aria-hidden="true"
                              />
                            )}
                          </button>
                        </TooltipTrigger>
                        <TooltipContent side="left">{tab.tooltip}</TooltipContent>
                      </Tooltip>
                    </div>
                  );
                })}
              </div>

              {railTabs.length > 2 && (
                <>
                  <div className="my-1.5 h-px w-5 shrink-0 bg-separator/80" role="separator" />
                  <div className="flex w-full flex-1 flex-col items-center gap-0.5 overflow-y-auto overscroll-contain [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
                    {railTabs.slice(2).map((tab, offset) => {
                      const index = offset + 2;
                      const selected = tab.id === effectiveDisplayTab;
                      return (
                        <div key={tab.id} className="relative flex w-full shrink-0 items-center justify-center">
                          {selected && (
                            <span
                              aria-hidden="true"
                              className="pointer-events-none absolute end-0 top-1.5 bottom-1.5 w-[2.5px] rounded-s-full bg-primary"
                            />
                          )}
                          <Tooltip>
                            <TooltipTrigger asChild>
                              <button
                                ref={el => { railTabRefs.current[index] = el; }}
                                id={tabIdFor(tab.id)}
                                type="button"
                                role="tab"
                                aria-selected={selected}
                                aria-controls={panelId}
                                aria-label={tab.label}
                                tabIndex={selected ? 0 : -1}
                                onClick={() => handleSelectTab(tab.id)}
                                className={cn(
                                  "flex size-8 items-center justify-center rounded-lg transition-colors focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring",
                                  selected
                                    ? "bg-accent text-foreground"
                                    : "text-muted-foreground hover:bg-accent/60 hover:text-foreground",
                                )}
                              >
                                <ProviderIcon
                                  hint={tab.iconHint}
                                  label={tab.displayName}
                                  className="size-[18px]"
                                />
                              </button>
                            </TooltipTrigger>
                            <TooltipContent side="left">{tab.tooltip}</TooltipContent>
                          </Tooltip>
                        </div>
                      );
                    })}
                  </div>
                </>
              )}
            </div>

            <div className="flex min-w-0 flex-1 flex-col">
              {/* Search input */}
              <div className="flex h-10 shrink-0 items-center gap-2 border-b border-separator/80 px-3 transition-colors focus-within:border-primary/70">
                <Search className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                <input
                  ref={searchInputRef}
                  type="search"
                  value={searchQuery}
                  onChange={event => setSearchQuery(event.target.value)}
                  onKeyDown={handleSearchKeyDown}
                  placeholder={t("sessions:modelPicker.searchPlaceholder")}
                  aria-label={t("sessions:modelPicker.searchLabel")}
                  className="h-full min-w-0 flex-1 bg-transparent text-[13px] text-foreground placeholder:text-muted-foreground/75 focus-visible:outline-none [&::-webkit-search-cancel-button]:hidden"
                />
                {searchQuery && (
                  <button
                    type="button"
                    aria-label={t("sessions:modelPicker.clearSearch")}
                    onClick={() => {
                      setSearchQuery("");
                      searchInputRef.current?.focus();
                    }}
                    className="flex size-5 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
                  >
                    <X className="size-3" aria-hidden="true" />
                  </button>
                )}
              </div>

              {/* Grouped model list */}
              <div
                id={panelId}
                role="tabpanel"
                aria-labelledby={tabIdFor(effectiveDisplayTab)}
                className="h-72 overflow-y-auto overscroll-contain p-1.5"
              >
                {visibleGroups.length === 0 ? (
                  <div className="flex h-full flex-col items-center justify-center gap-1.5 px-4 text-center">
                    {isSearching ? (
                      <>
                        <p className="text-xs font-medium text-muted-foreground">
                          {t("sessions:modelPicker.emptySearch")}
                        </p>
                        <button
                          type="button"
                          onClick={() => {
                            setSearchQuery("");
                            searchInputRef.current?.focus();
                          }}
                          className="rounded-lg px-2 py-1 text-xs text-foreground underline-offset-2 hover:bg-accent hover:underline focus-visible:outline-2 focus-visible:outline-ring"
                        >
                          {t("sessions:modelPicker.clearSearch")}
                        </button>
                      </>
                    ) : resolvedActiveTab === "favorites" ? (
                      <>
                        <Star className="size-4 text-muted-foreground/60" aria-hidden="true" />
                        <p className="text-xs font-medium text-muted-foreground">
                          {t("sessions:modelPicker.emptyFavorites")}
                        </p>
                        <p className="text-[11px] text-muted-foreground/75">
                          {t("sessions:modelPicker.emptyFavoritesHint")}
                        </p>
                      </>
                    ) : (
                      <p className="text-xs text-muted-foreground">
                        {t("sessions:modelPicker.emptySearch")}
                      </p>
                    )}
                  </div>
                ) : (
                  <div className="space-y-2">
                    {visibleGroups.map((group, groupIndex) => (
                      <div
                        key={group.key}
                        className={cn(groupIndex > 0 && "border-t border-separator/80 pt-1.5")}
                      >
                        <div className="flex items-center justify-between gap-2 px-2 pt-0.5 pb-1 text-[11px] leading-4 font-medium text-muted-foreground">
                          <span className="flex min-w-0 items-center gap-1.5">
                            <ProviderIcon hint={group.iconHint} label={group.label} className="size-3.5" />
                            <span className="truncate">{group.label}</span>
                            {group.sourceLabel && (
                              <span className="shrink-0 rounded bg-muted px-1 py-px text-[10px] font-normal text-muted-foreground">
                                {group.sourceLabel}
                              </span>
                            )}
                          </span>
                          <span className="shrink-0 tabular-nums opacity-65">{group.items.length}</span>
                        </div>
                        <div className="space-y-0.5">
                          {group.items.map(item => {
                            const active = item.id === effectiveModelId && (item.providerId ?? "") === (effectiveProviderId ?? "");
                            const isFavorite = favoriteKeySet.has(item.key);
                            const isFirstModel = renderedModelIndex === 0;
                            renderedModelIndex++;
                            const defaultBadgeText = t("sessions:modelPicker.defaultBadge");
                            const rowTitle = item.primaryLabel !== item.id
                              ? `${item.primaryLabel} (${item.id})`
                              : item.id;
                            const rowAriaLabel = item.primaryLabel !== item.id
                              ? [
                                item.primaryLabel,
                                item.secondaryLabel,
                                `(${item.id})`,
                                item.isDefault ? defaultBadgeText : undefined,
                              ].filter(Boolean).join(" ")
                              : undefined;

                            return (
                              <div
                                key={item.key}
                                className={cn(
                                  "group/row flex items-center gap-0.5 rounded-xl transition-colors",
                                  active ? "bg-accent/70" : "hover:bg-accent/60",
                                )}
                              >
                                <button
                                  ref={isFirstModel ? firstModelButtonRef : undefined}
                                  type="button"
                                  disabled={disabled}
                                  title={rowTitle}
                                  aria-label={rowAriaLabel}
                                  onClick={() => {
                                    onSelectModel(item.id, item.providerId ?? "", item.reasoningEffort);
                                    handleOpenChange(false);
                                  }}
                                  className={cn(
                                    "flex min-w-0 flex-1 items-center justify-between gap-2 rounded-xl px-2 py-1.5 text-start focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring",
                                    active ? "text-foreground" : "text-foreground/90",
                                  )}
                                >
                                  <span className="flex min-w-0 flex-1 items-center gap-2">
                                    <ProviderIcon
                                      hint={item.iconHint}
                                      label={item.groupLabel}
                                      className="size-4 shrink-0 text-muted-foreground"
                                    />
                                    <span className="flex min-w-0 flex-1 flex-col">
                                      <span className="flex min-w-0 items-center gap-1.5">
                                        <span
                                          className={cn(
                                            "truncate text-[13px] leading-[1.35]",
                                            active ? "font-medium" : "font-normal",
                                          )}
                                        >
                                          {item.primaryLabel}
                                        </span>
                                        {item.isDefault && (
                                          <span className="shrink-0 rounded-md bg-muted px-1.5 py-px text-[10px] leading-4 font-normal text-muted-foreground">
                                            {defaultBadgeText}
                                          </span>
                                        )}
                                      </span>
                                      {item.secondaryLabel && (
                                        <span className="truncate font-mono text-[11px] leading-[1.35] text-muted-foreground/80">
                                          {item.secondaryLabel}
                                        </span>
                                      )}
                                    </span>
                                  </span>
                                  {active && <Check className="size-3.5 shrink-0 text-foreground" aria-hidden="true" />}
                                </button>
                                <button
                                  type="button"
                                  role="checkbox"
                                  aria-label={t(
                                    isFavorite
                                      ? "sessions:modelPicker.favoriteRemove"
                                      : "sessions:modelPicker.favoriteAdd",
                                    { model: item.id },
                                  )}
                                  aria-checked={isFavorite}
                                  onClick={() => handleToggleFavorite(item.key)}
                                  className={cn(
                                    "me-1 flex size-6 shrink-0 items-center justify-center rounded-lg transition-opacity focus-visible:opacity-100 focus-visible:outline-2 focus-visible:outline-ring",
                                    isFavorite
                                      ? "text-foreground opacity-100"
                                      : "text-muted-foreground opacity-0 hover:text-foreground group-hover/row:opacity-100 group-focus-within/row:opacity-100",
                                  )}
                                >
                                  <Star
                                    className={cn("size-3.5", isFavorite && "fill-current")}
                                    aria-hidden="true"
                                  />
                                </button>
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          </div>

          {/* Right column: Reasoning effort */}
          <div className="flex shrink-0 flex-col border-t border-separator/80 sm:w-40 sm:border-t-0 sm:border-s">
            <div className="flex h-10 shrink-0 flex-col justify-center border-b border-separator/80 px-3">
              <span className="text-[11px] leading-3.5 font-medium text-muted-foreground">
                {t("sessions:modelPicker.effortTitle")}
              </span>
              {activeEffortModelLabel && (
                <span
                  className="truncate text-[11px] leading-3.5 text-foreground/80"
                  title={effectiveModelId}
                >
                  {activeEffortModelLabel}
                </span>
              )}
            </div>
            <div
              className="flex flex-row flex-wrap gap-0.5 p-1.5 sm:flex-col"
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
                      "flex items-center justify-between gap-2 rounded-xl px-2.5 py-1.5 text-start text-[13px] leading-snug transition-colors focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring sm:w-full",
                      active
                        ? "bg-accent/70 font-medium text-foreground"
                        : "text-foreground/85 hover:bg-accent/60 hover:text-foreground",
                    )}
                  >
                    <span>{level}</span>
                    {active && <Check className="size-3.5 shrink-0 text-foreground" aria-hidden="true" />}
                  </button>
                );
              })}
            </div>
          </div>
        </div>

        {/* Next-turn hint while generating */}
        {busy && !disabled && (
          <div className="flex items-center gap-1.5 border-t border-separator/80 bg-muted/35 px-3 py-1.5 text-[11px] text-muted-foreground">
            <span className={cn("size-1.5 shrink-0 rounded-full", (pending || permissionPending) ? "bg-primary" : "bg-muted-foreground/50")} aria-hidden="true" />
            <span>{t("sessions:modelPicker.nextTurnHint")}</span>
          </div>
        )}

        {/* Footer */}
        <div className="flex items-center justify-between gap-2 border-t border-separator/80 px-2 py-1.5">
          <button
            type="button"
            className="flex min-w-0 items-center gap-1.5 rounded-lg px-2 py-1 text-start text-xs leading-[1.35] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
            onClick={() => {
              handleOpenChange(false);
              void navigate("/settings");
            }}
          >
            <Settings2 className="size-3.5 shrink-0" aria-hidden="true" />
            <span className="truncate">{t("sessions:modelPicker.manageProviders")}</span>
          </button>
          {onPermissionChange && (
            <SessionPermissions
              mode={permissionMode}
              source={permissionModeSource}
              globalMode={globalPermissionMode}
              onChange={onPermissionChange}
              onResetToGlobal={onPermissionResetToGlobal}
              disabled={permissionDisabled ?? disabled}
              saving={permissionSaving}
              busy={busy}
              pending={permissionPending}
            />
          )}
        </div>
      </PopoverContent>
    </Popover>
  );
}
