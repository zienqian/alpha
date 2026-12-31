import { useDeferredValue, useMemo, useState, type FormEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ChevronDown,
  ChevronRight,
  LoaderCircle,
  MoreHorizontal,
  Plus,
  RefreshCw,
  Search,
  SlidersHorizontal,
  X,
} from "lucide-react";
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
import { Skeleton } from "@/components/ui/skeleton";
import { useTranslation } from "@/i18n/react";
import { cn } from "@/lib/utils";
import { SkillsMarket } from "@/features/skills/skills-market";
import { McpSettingsSection } from "@/features/settings/mcp-settings";
import {
  getPluginsMarketplace,
  installPlugin,
  pluginsMarketplaceQueryKey,
  startPluginOAuth,
  type MarketplacePluginSummary,
  type PluginCategory,
} from "./api";
import { PluginBrandIcon } from "./plugin-icon";

export type PluginsHubTab = "marketplace" | "skills" | "mcp";
type CategoryFilter = "all" | "installed" | PluginCategory;

interface PluginSectionGroup {
  readonly id: CategoryFilter;
  readonly title: string;
  readonly items: readonly MarketplacePluginSummary[];
}

const EMPTY_PLUGINS: readonly MarketplacePluginSummary[] = [];

export function PluginsHub({
  activeTab,
  onTabChange,
  projectId,
  onOpenPlugin,
  onUseSkill,
}: {
  activeTab: PluginsHubTab;
  onTabChange: (tab: PluginsHubTab) => void;
  projectId?: string;
  onOpenPlugin: (pluginId: string) => void;
  onUseSkill: (skillName: string, projectId?: string) => void;
}) {
  const { t, i18n } = useTranslation();
  const isZh = i18n.language.toLowerCase().startsWith("zh");
  const client = useQueryClient();

  const [category, setCategory] = useState<CategoryFilter>("all");
  const [search, setSearch] = useState("");
  const deferredSearch = useDeferredValue(search);
  const [busyPluginId, setBusyPluginId] = useState<string | null>(null);
  const [showBuiltins, setShowBuiltins] = useState(false);

  const [importOpen, setImportOpen] = useState(false);
  const [importSource, setImportSource] = useState("");
  const [importBusy, setImportBusy] = useState(false);
  const [importError, setImportError] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ tone: "success" | "error"; text: string } | null>(null);

  const marketplaceQuery = useQuery({
    queryKey: pluginsMarketplaceQueryKey(projectId),
    queryFn: ({ signal }) => getPluginsMarketplace(signal, projectId),
    retry: false,
  });

  const data = marketplaceQuery.data;
  const items = data?.items ?? EMPTY_PLUGINS;

  const filteredItems = useMemo(() => {
    const needle = deferredSearch.trim().toLowerCase();
    return items.filter(item => {
      if (category === "installed" && !item.installed) return false;
      if (category !== "all" && category !== "installed" && item.category !== category) return false;
      if (!needle) return true;
      const haystack = `${item.displayName} ${item.developerName} ${item.tagline} ${item.taglineZh} ${item.id}`.toLowerCase();
      return haystack.includes(needle);
    });
  }, [items, category, deferredSearch]);

  // Group into clean Codex-style directory sections when browsing "all" without search
  const sections = useMemo<PluginSectionGroup[]>(() => {
    if (deferredSearch.trim() || category !== "all") {
      if (filteredItems.length === 0) return [];
      const title = category === "installed"
        ? t("skills:plugins.categories.installed")
        : category !== "all"
          ? t(`skills:plugins.categories.${category}` as const)
          : t("skills:plugins.categories.all");
      return [{ id: category, title, items: filteredItems }];
    }

    const featuredIds = new Set(["figma", "github", "linear", "notion"]);
    const featured = filteredItems.filter(i => featuredIds.has(i.id));
    const devTools = filteredItems.filter(i => !featuredIds.has(i.id) && i.category === "developer");
    const others = filteredItems.filter(i => !featuredIds.has(i.id) && i.category !== "developer");

    const groups: PluginSectionGroup[] = [];
    if (featured.length > 0) {
      groups.push({ id: "all", title: isZh ? "热门" : "Featured", items: featured });
    }
    if (devTools.length > 0) {
      groups.push({ id: "developer", title: t("skills:plugins.categories.developer"), items: devTools });
    }
    if (others.length > 0) {
      groups.push({ id: "extension", title: t("skills:plugins.categories.extension"), items: others });
    }
    return groups;
  }, [filteredItems, deferredSearch, category, isZh, t]);

  async function handleQuickInstall(item: MarketplacePluginSummary, event: React.MouseEvent) {
    event.stopPropagation();
    if (busyPluginId) return;
    setBusyPluginId(item.id);
    setNotice(null);
    try {
      const result = await installPlugin({ marketplaceId: item.id });
      await client.invalidateQueries({ queryKey: pluginsMarketplaceQueryKey(projectId) });
      if (result.nextAction === "oauth") {
        onOpenPlugin(item.id);
        const started = await startPluginOAuth(item.id).catch(() => undefined);
        if (started?.authorizationUrl) {
          window.open(started.authorizationUrl, "_blank", "noopener,noreferrer");
        }
      } else if (result.nextAction === "credentials") {
        onOpenPlugin(item.id);
      } else {
        setNotice({ tone: "success", text: t("skills:plugins.importSuccess", { name: item.displayName }) });
      }
    } catch (error) {
      setNotice({
        tone: "error",
        text: error instanceof Error ? error.message : t("skills:plugins.importFailed"),
      });
    } finally {
      setBusyPluginId(null);
    }
  }

  async function handleImportSubmit(event: FormEvent) {
    event.preventDefault();
    if (importBusy) return;
    const trimmed = importSource.trim();
    if (!trimmed) {
      setImportError(t("skills:plugins.importErrorRequired"));
      return;
    }
    setImportBusy(true);
    setImportError(null);
    try {
      const isGithubUrl = /^https:\/\/(github\.com|skills\.sh)\//i.test(trimmed);
      const res = await installPlugin(isGithubUrl ? { url: trimmed } : { source: trimmed });
      await client.invalidateQueries({ queryKey: pluginsMarketplaceQueryKey(projectId) });
      setImportOpen(false);
      setImportSource("");
      const installedId = res.detail?.id;
      if (installedId) {
        onOpenPlugin(installedId);
      } else {
        setNotice({ tone: "success", text: t("skills:plugins.importSuccess", { name: trimmed }) });
      }
    } catch (error) {
      setImportError(error instanceof Error ? error.message : t("skills:plugins.importFailed"));
    } finally {
      setImportBusy(false);
    }
  }

  return (
    <section id="plugins-content" className="min-h-0 flex-1 overflow-y-auto">
      <div className="@container mx-auto max-w-[780px] px-6 py-7 sm:px-8 sm:py-9">
        {/* Row 1: Title + Search + Refresh + Primary Black Add Pill (matches Codex index layout) */}
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h1 className="text-[1.375rem] leading-7 font-semibold tracking-[-0.025em] text-foreground">
            {t("skills:plugins.navTitle")}
          </h1>

          <div className="flex flex-wrap items-center gap-2">
            {activeTab === "marketplace" && (
              <div className="relative w-52 sm:w-64">
                <Search
                  className="pointer-events-none absolute top-1/2 left-3 size-3.5 -translate-y-1/2 text-muted-foreground/75"
                  aria-hidden="true"
                />
                <Input
                  value={search}
                  onChange={e => setSearch(e.target.value)}
                  placeholder={t("skills:plugins.searchPlaceholder")}
                  className="h-8.5 rounded-full border-border/75 bg-background ps-8.5 pe-7 text-xs shadow-none"
                />
                {search && (
                  <button
                    type="button"
                    onClick={() => setSearch("")}
                    aria-label={t("skills:market.clearSearch")}
                    className="absolute top-1/2 right-2.5 -translate-y-1/2 text-muted-foreground hover:text-foreground"
                  >
                    <X className="size-3.5" aria-hidden="true" />
                  </button>
                )}
              </div>
            )}

            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              onClick={() => void marketplaceQuery.refetch()}
              aria-label={t("settings:mcp.refresh")}
              className="size-8 rounded-full text-muted-foreground hover:text-foreground"
            >
              <RefreshCw className={cn("size-3.5", marketplaceQuery.isFetching && "animate-spin")} aria-hidden="true" />
            </Button>

            <Button
              type="button"
              size="sm"
              className="h-8.5 rounded-full px-3.5 text-xs font-medium"
              onClick={() => {
                setImportError(null);
                setImportOpen(true);
              }}
            >
              <Plus className="size-3.5" aria-hidden="true" />
              {t("skills:plugins.importButton")}
            </Button>
          </div>
        </div>

        {/* Row 2: Minimalist Pill Tabs + Quiet Filter Toggle */}
        <div className="mt-4 flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-1" role="tablist">
            {(["marketplace", "skills", "mcp"] as const).map(tab => (
              <button
                key={tab}
                type="button"
                role="tab"
                aria-selected={activeTab === tab}
                onClick={() => onTabChange(tab)}
                className={cn(
                  "rounded-full px-3.5 py-1.5 text-[0.8125rem] font-medium transition-colors",
                  activeTab === tab
                    ? "bg-muted/90 text-foreground"
                    : "text-muted-foreground hover:bg-muted/45 hover:text-foreground",
                )}
              >
                {t(`skills:plugins.tabs.${tab}` as const)}
              </button>
            ))}
          </div>

          {activeTab === "marketplace" && (
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => setCategory(prev => (prev === "installed" ? "all" : "installed"))}
                className={cn(
                  "inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-medium transition-colors",
                  category === "installed"
                    ? "bg-muted text-foreground"
                    : "text-muted-foreground hover:bg-muted/50 hover:text-foreground",
                )}
              >
                <SlidersHorizontal className="size-3" aria-hidden="true" />
                <span>
                  {t("skills:plugins.categories.installed")}
                  {data ? ` (${data.installedCount})` : ""}
                </span>
              </button>
              {category !== "all" && category !== "installed" && (
                <button
                  type="button"
                  onClick={() => setCategory("all")}
                  className="inline-flex items-center gap-1 rounded-full bg-muted px-2.5 py-1 text-xs font-medium text-foreground"
                >
                  <span>{t(`skills:plugins.categories.${category}` as const)}</span>
                  <X className="size-3" aria-hidden="true" />
                </button>
              )}
            </div>
          )}
        </div>

        {notice && (
          <div
            role="status"
            className={cn(
              "mt-4 flex items-center justify-between gap-2 rounded-xl border px-3.5 py-2 text-xs",
              notice.tone === "success"
                ? "border-status-success/30 bg-status-success/8 text-status-success"
                : "border-status-danger/30 bg-status-danger/8 text-status-danger",
            )}
          >
            <span>{notice.text}</span>
            <button type="button" onClick={() => setNotice(null)} aria-label={t("skills:market.closeNotice")}>
              <X className="size-3.5" aria-hidden="true" />
            </button>
          </div>
        )}

        {/* TAB 1: BORDERLESS GROUPED DIRECTORY (matches Codex reference) */}
        {activeTab === "marketplace" && (
          <div className="mt-7 space-y-8">
            {marketplaceQuery.isLoading ? (
              <div className="grid grid-cols-1 gap-x-10 gap-y-4 sm:grid-cols-2">
                {Array.from({ length: 6 }, (_, i) => (
                  <div key={i} className="flex items-center gap-3.5 py-2">
                    <Skeleton className="size-10 shrink-0 rounded-[11px]" />
                    <div className="flex-1 space-y-1.5">
                      <Skeleton className="h-3.5 w-24 rounded" />
                      <Skeleton className="h-3 w-4/5 rounded" />
                    </div>
                  </div>
                ))}
              </div>
            ) : marketplaceQuery.isError ? (
              <div className="flex items-center justify-between rounded-2xl border border-border/75 bg-card p-5">
                <p className="text-xs text-status-danger">{t("skills:plugins.loadError")}</p>
                <Button type="button" variant="outline" size="sm" onClick={() => void marketplaceQuery.refetch()}>
                  {t("skills:plugins.retry")}
                </Button>
              </div>
            ) : sections.length === 0 ? (
              <div className="py-14 text-center text-xs text-muted-foreground">
                {t("skills:plugins.emptySearch")}
              </div>
            ) : (
              sections.map(group => (
                <div key={group.title} className="space-y-3">
                  <button
                    type="button"
                    onClick={() => setCategory(group.id === category ? "all" : group.id)}
                    className="group inline-flex items-center gap-1 text-[0.9375rem] font-semibold tracking-[-0.015em] text-foreground transition-colors hover:text-foreground/80"
                  >
                    <span>{group.title}</span>
                    <ChevronRight
                      className="size-4 text-muted-foreground/75 transition-transform group-hover:translate-x-0.5"
                      aria-hidden="true"
                    />
                  </button>

                  <div className="grid grid-cols-1 gap-x-10 gap-y-1.5 sm:grid-cols-2">
                    {group.items.map(item => {
                      const tagline = isZh ? item.taglineZh : item.tagline;
                      const isBusy = busyPluginId === item.id;
                      const isConnectedOrReady = item.connectionState === "connected" || item.connectionState === "ready";
                      const isAuthRequired = item.connectionState === "auth_required";

                      return (
                        <div
                          key={item.id}
                          role="button"
                          tabIndex={0}
                          onClick={() => onOpenPlugin(item.id)}
                          onKeyDown={e => {
                            if (e.key === "Enter" || e.key === " ") {
                              e.preventDefault();
                              onOpenPlugin(item.id);
                            }
                          }}
                          className="group -mx-2.5 flex cursor-pointer items-center gap-3.5 rounded-xl px-2.5 py-2.5 text-left transition-colors hover:bg-muted/55 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                        >
                          <PluginBrandIcon
                            iconKey={item.iconKey}
                            brandColor={item.brandColor}
                            size="md"
                            className="size-10 rounded-[11px]"
                          />

                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-1.5">
                              <span className="truncate text-[0.875rem] leading-5 font-medium text-foreground">
                                {item.displayName}
                              </span>
                              {isConnectedOrReady && (
                                <span
                                  className="size-1.5 shrink-0 rounded-full bg-status-success"
                                  title={t("skills:plugins.status.connected")}
                                />
                              )}
                              {isAuthRequired && (
                                <span
                                  className="size-1.5 shrink-0 rounded-full bg-status-warning"
                                  title={t("skills:plugins.status.authRequired")}
                                />
                              )}
                            </div>
                            <p className="truncate text-[0.8125rem] leading-5 text-muted-foreground">
                              {tagline}
                            </p>
                          </div>

                          {!item.installed ? (
                            <button
                              type="button"
                              disabled={Boolean(busyPluginId)}
                              aria-label={`${t("skills:plugins.actions.install")} ${item.displayName}`}
                              title={t("skills:plugins.actions.install")}
                              onClick={e => void handleQuickInstall(item, e)}
                              className="flex size-7 shrink-0 items-center justify-center rounded-full text-muted-foreground/80 transition-colors hover:bg-muted hover:text-foreground disabled:opacity-50"
                            >
                              {isBusy
                                ? <LoaderCircle className="size-4 animate-spin" aria-hidden="true" />
                                : <Plus className="size-4" strokeWidth={1.75} aria-hidden="true" />}
                            </button>
                          ) : (
                            <span
                              className="flex size-7 shrink-0 items-center justify-center rounded-full text-muted-foreground/75 transition-colors group-hover:text-foreground"
                              aria-hidden="true"
                            >
                              <MoreHorizontal className="size-4" />
                            </span>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </div>
              ))
            )}

            {/* Quiet Collapsible Built-in Runtime Plugins */}
            {data && data.builtins.length > 0 && (
              <div className="border-t border-border/60 pt-5">
                <button
                  type="button"
                  onClick={() => setShowBuiltins(v => !v)}
                  className="inline-flex items-center gap-1.5 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground"
                >
                  {showBuiltins
                    ? <ChevronDown className="size-3.5" aria-hidden="true" />
                    : <ChevronRight className="size-3.5" aria-hidden="true" />}
                  <span>{t("skills:plugins.builtins.title")}</span>
                  <span className="text-muted-foreground/70 tabular-nums">({data.builtins.length})</span>
                </button>
                {showBuiltins && (
                  <ul className="mt-3 divide-y divide-border/50">
                    {data.builtins.map(builtin => (
                      <li key={builtin.id} className="flex items-center justify-between gap-3 py-2 text-xs">
                        <div className="min-w-0">
                          <div className="flex items-center gap-2">
                            <span className="font-medium text-foreground">{builtin.displayName ?? builtin.id}</span>
                            <code className="font-mono text-[0.6875rem] text-muted-foreground">{builtin.id}</code>
                            {builtin.slot && (
                              <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-[0.625rem] text-muted-foreground">
                                {builtin.slot}
                              </span>
                            )}
                          </div>
                          {builtin.description && (
                            <p className="truncate text-[0.6875rem] text-muted-foreground">{builtin.description}</p>
                          )}
                        </div>
                        <span className="shrink-0 text-[0.6875rem] text-muted-foreground">
                          {builtin.status}
                        </span>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}
          </div>
        )}

        {/* TAB 2: SKILLS */}
        {activeTab === "skills" && (
          <div className="mt-3 -mx-6 sm:-mx-8">
            <SkillsMarket
              initialProjectId={projectId}
              showHeader={false}
              onUseSkill={onUseSkill}
            />
          </div>
        )}

        {/* TAB 3: CUSTOM MCP */}
        {activeTab === "mcp" && (
          <div className="mt-6">
            <McpSettingsSection />
          </div>
        )}
      </div>

      {/* Import External Plugin / Codex Bundle Dialog */}
      <Dialog open={importOpen} onOpenChange={setImportOpen}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>{t("skills:plugins.importTitle")}</DialogTitle>
            <DialogDescription>{t("skills:plugins.importDescription")}</DialogDescription>
          </DialogHeader>
          <form onSubmit={handleImportSubmit} noValidate className="space-y-3.5">
            <Input
              value={importSource}
              onChange={e => {
                setImportSource(e.target.value);
                setImportError(null);
              }}
              placeholder={t("skills:plugins.importPlaceholder")}
              className="h-9 rounded-lg font-mono text-xs"
            />
            {importError && (
              <p role="alert" className="text-xs text-status-danger">{importError}</p>
            )}
            <DialogFooter>
              <Button type="button" variant="ghost" size="sm" onClick={() => setImportOpen(false)}>
                {t("settings:providers.cancel")}
              </Button>
              <Button type="submit" size="sm" disabled={importBusy}>
                {importBusy && <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />}
                {importBusy ? t("skills:plugins.importInstalling") : t("skills:plugins.importSubmit")}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </section>
  );
}
