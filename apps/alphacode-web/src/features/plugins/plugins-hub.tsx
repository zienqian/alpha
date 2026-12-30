import { useDeferredValue, useMemo, useState, type FormEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ChevronDown,
  ChevronRight,
  LoaderCircle,
  Plus,
  Search,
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

function PluginStatusDot({ item }: { item: MarketplacePluginSummary }) {
  const { t } = useTranslation();
  if (item.connectionState === "connected") {
    return (
      <span className="inline-flex items-center gap-1.5 rounded-full bg-status-success/10 px-2 py-0.5 text-[0.6875rem] font-medium text-status-success">
        <span className="size-1.5 rounded-full bg-status-success" aria-hidden="true" />
        {t("skills:plugins.status.connected")}
      </span>
    );
  }
  if (item.connectionState === "ready") {
    return (
      <span className="inline-flex items-center gap-1.5 rounded-full bg-status-success/10 px-2 py-0.5 text-[0.6875rem] font-medium text-status-success">
        <span className="size-1.5 rounded-full bg-status-success" aria-hidden="true" />
        {t("skills:plugins.status.ready")}
      </span>
    );
  }
  if (item.connectionState === "auth_required") {
    return (
      <span className="inline-flex items-center gap-1.5 rounded-full bg-status-warning/12 px-2 py-0.5 text-[0.6875rem] font-medium text-status-warning">
        <span className="size-1.5 rounded-full bg-status-warning" aria-hidden="true" />
        {t("skills:plugins.status.authRequired")}
      </span>
    );
  }
  if (item.connectionState === "disabled") {
    return (
      <span className="inline-flex items-center gap-1.5 rounded-full bg-muted px-2 py-0.5 text-[0.6875rem] font-medium text-muted-foreground">
        <span className="size-1.5 rounded-full bg-muted-foreground/50" aria-hidden="true" />
        {t("skills:plugins.status.disabled")}
      </span>
    );
  }
  return null;
}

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
  const items = data?.items ?? [];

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

  const categories: { id: CategoryFilter; label: string }[] = [
    { id: "all", label: t("skills:plugins.categories.all") },
    { id: "installed", label: `${t("skills:plugins.categories.installed")} (${data?.installedCount ?? 0})` },
    { id: "creativity", label: t("skills:plugins.categories.creativity") },
    { id: "developer", label: t("skills:plugins.categories.developer") },
    { id: "productivity", label: t("skills:plugins.categories.productivity") },
  ];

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
      <div className="@container mx-auto max-w-[960px] px-6 py-7 sm:px-9 sm:py-8">
        {/* Top Header */}
        <div className="flex flex-col justify-between gap-4 @min-[700px]:flex-row @min-[700px]:items-center">
          <div className="min-w-0 space-y-1">
            <h1 className="text-[1.375rem] leading-7 font-semibold tracking-[-0.025em] text-foreground">
              {t("skills:plugins.navTitle")}
            </h1>
            <p className="text-[0.8125rem] leading-5 text-muted-foreground">
              {t("skills:plugins.subtitle")}
            </p>
          </div>

          <div className="flex shrink-0 items-center gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-8.5 rounded-full border-border/80 bg-background px-3.5 text-xs font-medium shadow-[0_1px_2px_rgba(0,0,0,0.03)] hover:bg-muted/60"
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

        {/* Navigation Tabs + Inline Search */}
        <div className="mt-6 flex flex-wrap items-center justify-between gap-3 border-b border-border/65 pb-3.5">
          <div className="inline-flex items-center gap-0.5 rounded-xl bg-muted/60 p-1" role="tablist">
            {(["marketplace", "skills", "mcp"] as const).map(tab => (
              <button
                key={tab}
                type="button"
                role="tab"
                aria-selected={activeTab === tab}
                onClick={() => onTabChange(tab)}
                className={cn(
                  "rounded-lg px-3.5 py-1.5 text-xs font-medium transition-all",
                  activeTab === tab
                    ? "bg-background text-foreground shadow-[0_1px_2px_rgba(0,0,0,0.06)]"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                {t(`skills:plugins.tabs.${tab}` as const)}
              </button>
            ))}
          </div>

          {activeTab === "marketplace" && (
            <div className="relative w-full sm:w-64">
              <Search className="pointer-events-none absolute top-1/2 left-3 size-3.5 -translate-y-1/2 text-muted-foreground/80" aria-hidden="true" />
              <Input
                value={search}
                onChange={e => setSearch(e.target.value)}
                placeholder={t("skills:plugins.searchPlaceholder")}
                className="h-8.5 rounded-full border-border/75 bg-muted/35 ps-8.5 pe-7 text-xs focus-visible:bg-background"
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
        </div>

        {notice && (
          <div
            role="status"
            className={cn(
              "mt-4 flex items-center justify-between gap-2 rounded-xl border px-3.5 py-2.5 text-xs",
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

        {/* TAB 1: MARKETPLACE */}
        {activeTab === "marketplace" && (
          <div className="mt-5 space-y-6">
            {/* Category Pills */}
            <div className="flex flex-wrap items-center gap-1.5">
              {categories.map(cat => (
                <button
                  key={cat.id}
                  type="button"
                  onClick={() => setCategory(cat.id)}
                  className={cn(
                    "rounded-full px-3.5 py-1.5 text-xs font-medium transition-colors",
                    category === cat.id
                      ? "bg-foreground text-background shadow-xs"
                      : "bg-muted/55 text-muted-foreground hover:bg-muted hover:text-foreground",
                  )}
                >
                  {cat.label}
                </button>
              ))}
            </div>

            {marketplaceQuery.isLoading ? (
              <div className="grid grid-cols-1 gap-4 @min-[640px]:grid-cols-2">
                {Array.from({ length: 6 }, (_, i) => (
                  <div key={i} className="flex items-start gap-3.5 rounded-2xl border border-border/70 bg-card p-5">
                    <Skeleton className="size-11 shrink-0 rounded-[13px]" />
                    <div className="flex-1 space-y-2">
                      <Skeleton className="h-4 w-28 rounded-md" />
                      <Skeleton className="h-3.5 w-full rounded-md" />
                      <Skeleton className="h-3 w-2/3 rounded-md" />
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
            ) : filteredItems.length === 0 ? (
              <div className="rounded-2xl border border-dashed border-border/80 px-6 py-12 text-center text-xs text-muted-foreground">
                {t("skills:plugins.emptySearch")}
              </div>
            ) : (
              <div className="grid grid-cols-1 gap-4 @min-[640px]:grid-cols-2">
                {filteredItems.map(item => {
                  const tagline = isZh ? item.taglineZh : item.tagline;
                  const isBusy = busyPluginId === item.id;
                  const metaParts: string[] = [];
                  if (item.mcpCount > 0) metaParts.push(t("skills:plugins.badges.mcp"));
                  if (item.skillCount > 0) metaParts.push(t("skills:plugins.badges.skillsCount", { count: item.skillCount }));
                  if (item.authKind === "oauth") metaParts.push(t("skills:plugins.badges.oauth"));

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
                      className="group relative flex cursor-pointer flex-col justify-between gap-3.5 rounded-2xl border border-border/70 bg-card p-4.5 text-left shadow-[0_1px_2px_rgba(0,0,0,0.03)] transition-all duration-150 hover:-translate-y-0.5 hover:border-foreground/20 hover:shadow-[0_6px_20px_rgba(0,0,0,0.05)] focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                    >
                      <div className="flex items-start justify-between gap-3">
                        <div className="flex min-w-0 items-center gap-3.5">
                          <PluginBrandIcon iconKey={item.iconKey} brandColor={item.brandColor} size="md" />
                          <div className="min-w-0">
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="truncate text-[0.9375rem] font-semibold tracking-[-0.012em] text-foreground">
                                {item.displayName}
                              </span>
                              <PluginStatusDot item={item} />
                            </div>
                            <p className="mt-0.5 truncate text-xs text-muted-foreground/85">
                              {item.developerName}
                            </p>
                          </div>
                        </div>

                        {!item.installed ? (
                          <Button
                            type="button"
                            size="sm"
                            variant="secondary"
                            disabled={Boolean(busyPluginId)}
                            onClick={e => void handleQuickInstall(item, e)}
                            className="h-7.5 shrink-0 rounded-full bg-muted/85 px-3.5 text-xs font-medium text-foreground transition-colors hover:bg-foreground hover:text-background"
                          >
                            {isBusy && <LoaderCircle className="size-3 animate-spin" aria-hidden="true" />}
                            {isBusy ? t("skills:plugins.actions.installing") : t("skills:plugins.actions.install")}
                          </Button>
                        ) : item.connectionState === "auth_required" ? (
                          <span className="shrink-0 rounded-full bg-status-warning/12 px-3 py-1 text-xs font-medium text-status-warning">
                            {t("skills:plugins.actions.connectAccount")}
                          </span>
                        ) : (
                          <span className="shrink-0 rounded-full px-2.5 py-1 text-xs font-medium text-muted-foreground transition-colors group-hover:bg-muted/70 group-hover:text-foreground">
                            {t("skills:plugins.actions.settings")}
                          </span>
                        )}
                      </div>

                      <p className="line-clamp-2 text-[0.8125rem] leading-5.5 text-muted-foreground">
                        {tagline}
                      </p>

                      {metaParts.length > 0 && (
                        <div className="flex items-center justify-between gap-2 text-[0.75rem] text-muted-foreground/75">
                          <span className="truncate tabular-nums">{metaParts.join(" · ")}</span>
                          <ChevronRight className="size-3.5 shrink-0 opacity-0 transition-all group-hover:translate-x-0.5 group-hover:opacity-70" aria-hidden="true" />
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}

            {/* Collapsible Built-in Runtime Plugins */}
            {data && data.builtins.length > 0 && (
              <div className="overflow-hidden rounded-2xl border border-border/65 bg-muted/25">
                <button
                  type="button"
                  onClick={() => setShowBuiltins(v => !v)}
                  className="flex w-full items-center justify-between gap-3 px-4 py-3 text-left transition-colors hover:bg-muted/45"
                >
                  <div className="flex items-center gap-2">
                    {showBuiltins
                      ? <ChevronDown className="size-4 text-muted-foreground" aria-hidden="true" />
                      : <ChevronRight className="size-4 text-muted-foreground" aria-hidden="true" />}
                    <span className="text-xs font-medium text-foreground">{t("skills:plugins.builtins.title")}</span>
                    <span className="rounded-full bg-background/80 px-2 py-0.5 text-[0.6875rem] text-muted-foreground ring-1 ring-inset ring-border/70 tabular-nums">
                      {t("skills:plugins.builtins.count", { count: data.builtins.length })}
                    </span>
                  </div>
                  <span className="hidden text-xs text-muted-foreground/80 sm:inline">
                    {t("skills:plugins.builtins.subtitle")}
                  </span>
                </button>
                {showBuiltins && (
                  <ul className="divide-y divide-border/50 border-t border-border/60 bg-card/60">
                    {data.builtins.map(builtin => (
                      <li key={builtin.id} className="flex items-center justify-between gap-3 px-4 py-2.5 text-xs">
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
                        <span className="shrink-0 rounded-full bg-muted px-2 py-0.5 text-[0.625rem] text-muted-foreground">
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
          <div className="mt-2 -mx-6 sm:-mx-9">
            <SkillsMarket
              initialProjectId={projectId}
              showHeader={false}
              onUseSkill={onUseSkill}
            />
          </div>
        )}

        {/* TAB 3: CUSTOM MCP */}
        {activeTab === "mcp" && (
          <div className="mt-5">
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
