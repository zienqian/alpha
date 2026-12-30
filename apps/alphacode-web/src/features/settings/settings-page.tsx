import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from "react";
import { useSearchParams } from "react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Cloud, Cpu, FileText, History, Plug, Search, ShieldCheck, SlidersHorizontal, Webhook, X, type LucideIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Empty, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import { Input } from "@/components/ui/input";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { isThemeMode, useTheme, type ThemeMode } from "@/components/theme-provider";
import { useLanguage } from "@/i18n/provider";
import { isLanguagePreference } from "@/i18n/locale";
import { useTranslation } from "@/i18n/react";
import { cn } from "@/lib/utils";
import { getMemorySettings, memorySettingsQueryKey, updateMemorySettings, type MemorySettingsPatch } from "./memory-api";
import { MemoryBrowser } from "./memory-browser";
import { HooksSettingsSection } from "./hooks-settings";
import { InstructionsSettingsSection } from "./instructions-settings";
import { McpSettingsSection } from "./mcp-settings";
import { PermissionsSettingsSection } from "./permissions-settings";
import { ProvidersSettingsSection } from "./providers-settings";
import { SessionCreationRecoverySection } from "./session-creation-recovery";
import { AppUpdatesSettingsSection } from "./app-updates-section";
import { useAppUpdater } from "@/features/updates/app-updater-context";
import { CloudSettingsSection } from "@/features/cloud/cloud-settings-section";
import { isCloudMode } from "@/features/cloud/cloud-auth";

const selectClass = "h-8 w-full shrink-0 rounded-lg border-border/85 bg-background text-base font-medium text-foreground sm:w-44 md:text-xs";

// Mirrors the frosted glass sidebar + crisp white canvas workbench palettes.
const previewPalette = {
  light: {
    sidebar: "linear-gradient(160deg, #f6f3ee 0%, #f1ede6 100%)",
    canvas: "#ffffff",
    border: "#e8e8e8",
    primary: "#171717",
    bubble: "#efefef",
    lineStrong: "#8f8f8f",
    lineMuted: "#dddddd",
    navActive: "rgba(0, 0, 0, 0.09)",
    navMuted: "rgba(0, 0, 0, 0.045)",
  },
  dark: {
    sidebar: "linear-gradient(160deg, #1f1e1d 0%, #161616 100%)",
    canvas: "#121212",
    border: "#2a2a2a",
    primary: "#ececec",
    bubble: "#262626",
    lineStrong: "#686868",
    lineMuted: "#2f2f2f",
    navActive: "rgba(255, 255, 255, 0.16)",
    navMuted: "rgba(255, 255, 255, 0.07)",
  },
} as const;

function WorkbenchPreview({ variant }: { variant: "light" | "dark" }) {
  const palette = previewPalette[variant];
  return <div aria-hidden="true" className="flex h-full w-full" style={{ background: palette.sidebar }}>
    <div className="flex w-[28%] shrink-0 flex-col gap-[3px] px-[4px] pt-[6px]">
      <span className="h-[3px] w-full rounded-[1.5px]" style={{ backgroundColor: palette.navActive }} />
      <span className="h-[2.5px] w-4/5 rounded-[1.5px]" style={{ backgroundColor: palette.navMuted }} />
      <span className="h-[2.5px] w-3/5 rounded-[1.5px]" style={{ backgroundColor: palette.navMuted }} />
    </div>
    <div
      className="flex min-w-0 flex-1 flex-col justify-between border-s px-[5px] py-[5px]"
      style={{ backgroundColor: palette.canvas, borderColor: palette.border }}
    >
      <div className="space-y-[3px]">
        <div className="ms-auto h-[3.5px] w-[54%] rounded-full" style={{ backgroundColor: palette.bubble }} />
        <div className="space-y-[2.5px]">
          <div className="h-[2.5px] w-[82%] rounded-full" style={{ backgroundColor: palette.lineStrong }} />
          <div className="h-[2.5px] w-[58%] rounded-full" style={{ backgroundColor: palette.lineMuted }} />
        </div>
      </div>
      <div
        className="flex items-center justify-between rounded-[3px] border px-[3px] py-[2px]"
        style={{ borderColor: palette.border }}
      >
        <span className="h-[2px] w-1/2 rounded-full" style={{ backgroundColor: palette.lineMuted }} />
        <span className="size-[4.5px] shrink-0 rounded-full" style={{ backgroundColor: palette.primary }} />
      </div>
    </div>
  </div>;
}

function AppearancePreview({ mode }: { mode: ThemeMode }) {
  return <div
    aria-hidden="true"
    className="relative h-full w-full overflow-hidden rounded-[7px] ring-1 ring-inset ring-black/[0.08] dark:ring-white/[0.1]"
  >
    {mode === "system" ? <div className="relative h-full w-full">
      <div className="absolute inset-0" style={{ clipPath: "inset(0 50% 0 0)" }}>
        <WorkbenchPreview variant="light" />
      </div>
      <div className="absolute inset-0" style={{ clipPath: "inset(0 0 0 50%)" }}>
        <WorkbenchPreview variant="dark" />
      </div>
      <span className="pointer-events-none absolute inset-y-0 left-1/2 w-px -translate-x-1/2 bg-black/15 dark:bg-white/20" />
    </div> : <WorkbenchPreview variant={mode} />}
  </div>;
}

const themeChoices = [
  { value: "system" as const, labelKey: "settings:system" as const },
  { value: "light" as const, labelKey: "settings:light" as const },
  { value: "dark" as const, labelKey: "settings:dark" as const },
];

// All categories render in one continuous pane; the sidebar navigates by anchor and tracks scroll position.
const settingsCategories = [
  { id: "general", labelKey: "settings:nav.general", Icon: SlidersHorizontal },
  { id: "providers", labelKey: "settings:nav.providers", Icon: Cpu },
  { id: "governance", labelKey: "settings:nav.governance", Icon: ShieldCheck },
  { id: "hooks", labelKey: "settings:nav.hooks", Icon: Webhook },
  { id: "instructions", labelKey: "settings:nav.instructions", Icon: FileText },
  { id: "mcp", labelKey: "settings:nav.mcp", Icon: Plug },
  { id: "cloud", labelKey: "settings:nav.cloud", Icon: Cloud },
  { id: "recovery", labelKey: "settings:nav.recovery", Icon: History },
] as const;

type SettingsCategory = (typeof settingsCategories)[number]["id"];

const settingsNavGroups = [
  { headingKey: null, items: ["general"] },
  { headingKey: "settings:nav.groups.agent", items: ["providers", "governance", "hooks", "instructions", "mcp"] },
  { headingKey: "settings:nav.groups.connection", items: ["cloud"] },
  { headingKey: "settings:nav.groups.diagnostics", items: ["recovery"] },
] as const;

function resolveScrollBehavior(requested: ScrollBehavior): ScrollBehavior {
  if (
    requested === "smooth"
    && typeof window !== "undefined"
    && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches
  ) {
    return "auto";
  }
  return requested;
}

export function SettingsPage() {
  const { t } = useTranslation();
  const client = useQueryClient();
  const { theme, setTheme } = useTheme();
  const { preference, setPreference } = useLanguage();
  const updater = useAppUpdater();
  const [searchParams, setSearchParams] = useSearchParams();
  const [query, setQuery] = useState("");
  const requestedSection = searchParams.get("section");
  const requestedCategory: SettingsCategory | null = settingsCategories.some(item => item.id === requestedSection)
    ? (requestedSection as SettingsCategory)
    : null;
  const [categoryState, setCategoryState] = useState<{ section: string | null; value: SettingsCategory }>(() => ({
    section: requestedSection,
    value: requestedCategory ?? "general",
  }));
  const category: SettingsCategory = categoryState.section === requestedSection
    ? categoryState.value
    : (requestedCategory ?? categoryState.value);
  const [memorySaving, setMemorySaving] = useState(false);
  const [memoryError, setMemoryError] = useState(false);
  const memoryQuery = useQuery({
    queryKey: memorySettingsQueryKey,
    queryFn: ({ signal }) => getMemorySettings(signal),
    retry: false,
  });
  const searchRef = useRef<HTMLInputElement>(null);
  const contentRef = useRef<HTMLElement>(null);
  const navRef = useRef<HTMLElement>(null);
  const sectionRefs = useRef<Partial<Record<SettingsCategory, HTMLDivElement | null>>>({});
  const scrollLockUntilRef = useRef(0);
  const pendingScrollRef = useRef<{ id: SettingsCategory; behavior: ScrollBehavior } | null>(null);
  const lastScrolledSectionRef = useRef<SettingsCategory | null>(null);
  const cloudEnabled = isCloudMode();
  const enabledCategories = settingsCategories.filter(item => item.id !== "cloud" || cloudEnabled);
  const navOrder = enabledCategories.map(item => item.id);

  const scrollToCategory = useCallback((id: SettingsCategory, behavior: ScrollBehavior = "smooth") => {
    const container = contentRef.current;
    const target = sectionRefs.current[id];
    if (!container || !target) return false;
    const effectiveBehavior = resolveScrollBehavior(behavior);
    scrollLockUntilRef.current = performance.now() + (effectiveBehavior === "smooth" ? 700 : 120);
    const containerRect = container.getBoundingClientRect();
    const targetRect = target.getBoundingClientRect();
    const top = Math.max(0, targetRect.top - containerRect.top + container.scrollTop - 24);
    if (typeof container.scrollTo === "function") {
      container.scrollTo({ top, behavior: effectiveBehavior });
    } else {
      target.scrollIntoView?.({ behavior: effectiveBehavior, block: "start" });
    }
    return true;
  }, []);

  function handleNavKeyDown(event: KeyboardEvent<HTMLElement>) {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    if (!["ArrowDown", "ArrowUp", "ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
    const buttons = Array.from(navRef.current?.querySelectorAll<HTMLButtonElement>("button[data-settings-category]") ?? []);
    if (buttons.length <= 1) return;
    const target = event.target instanceof HTMLElement ? event.target.closest<HTMLButtonElement>("button[data-settings-category]") : null;
    const currentIndex = target ? buttons.indexOf(target) : -1;
    if (currentIndex < 0) return;

    let nextIndex = currentIndex;
    if (event.key === "ArrowDown" || event.key === "ArrowRight") nextIndex = (currentIndex + 1) % buttons.length;
    else if (event.key === "ArrowUp" || event.key === "ArrowLeft") nextIndex = (currentIndex - 1 + buttons.length) % buttons.length;
    else if (event.key === "Home") nextIndex = 0;
    else if (event.key === "End") nextIndex = buttons.length - 1;

    if (nextIndex === currentIndex) return;
    event.preventDefault();
    const nextButton = buttons[nextIndex];
    const nextId = navOrder[nextIndex];
    if (nextButton) nextButton.focus();
    if (nextId) selectCategory(nextId);
  }

  useEffect(() => {
    function handleSlashShortcut(event: globalThis.KeyboardEvent) {
      if (event.key !== "/" || event.altKey || event.ctrlKey || event.metaKey) return;
      const active = document.activeElement;
      if (
        active instanceof HTMLInputElement
        || active instanceof HTMLTextAreaElement
        || active instanceof HTMLSelectElement
        || (active instanceof HTMLElement && active.isContentEditable)
      ) {
        return;
      }
      event.preventDefault();
      searchRef.current?.focus();
    }
    window.addEventListener("keydown", handleSlashShortcut);
    return () => window.removeEventListener("keydown", handleSlashShortcut);
  }, []);

  const terms = query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
  const matches = (field: SettingsCategory | "theme" | "language" | "memory" | "updates") => {
    // Search both supported languages so switching language keeps the result and focus.
    const text = ["zh-CN", "en"].flatMap(lng => [
      t("settings:general", { lng }),
      ...(field === "recovery" ? [
        t("settings:creationRecovery.title", { lng }),
        t("settings:creationRecovery.description", { lng }),
      ] : field === "providers" ? [
        t("settings:providers.sectionTitle", { lng }),
        t("settings:providers.defaultModelLabel", { lng }),
        t("settings:providers.defaultReasoningEffortLabel", { lng }),
        t("settings:providers.defaultReasoningEffortDescription", { lng }),
        t("settings:providers.defaultPermissionModeLabel", { lng }),
        t("settings:providers.defaultPermissionModeDescription", { lng }),
        t("settings:permissions.ask.name", { lng }),
        t("settings:permissions.auto.name", { lng }),
        t("settings:permissions.full.name", { lng }),
        t("settings:providers.addProvider", { lng }),
        t("settings:providers.syncHint", { lng }),
        "reasoning", "effort", "thinking", "permissionMode", "approval", "full",
      ] : field === "governance" ? [
        t("settings:governance.sectionTitle", { lng }),
        t("settings:governance.bucketDeny", { lng }),
        t("settings:governance.bucketAsk", { lng }),
        t("settings:governance.bucketAllow", { lng }),
        t("settings:governance.simulatorToggle", { lng }),
        "permissions", "deny", "ask", "allow",
      ] : field === "hooks" ? [
        t("settings:hooks.sectionTitle", { lng }),
        t("settings:hooks.sectionSubtitle", { lng }),
        "PreToolUse", "PostToolUse", "Stop",
      ] : field === "instructions" ? [
        t("settings:instructions.sectionTitle", { lng }),
        t("settings:instructions.sectionSubtitle", { lng }),
        t("settings:instructions.globalTitle", { lng }),
        "AGENTS.md", "CLAUDE.md", "rules",
      ] : field === "mcp" ? [
        t("settings:mcp.sectionTitle", { lng }),
        t("settings:mcp.sectionSubtitle", { lng }),
        "MCP", "mcp.json", "stdio", "http",
      ] : field === "cloud" ? [
        t("settings:nav.cloud", { lng }),
        t("settings:cloud.sectionTitle", { lng }),
        t("settings:cloud.connectedNodesHeading", { lng, count: 0 }),
        t("settings:cloud.apiKeysHeading", { lng, count: 0 }),
        "cloud", "node", "handsd",
      ] : field === "theme" ? [
        t("settings:colorTheme", { lng }), t("settings:appearance", { lng }),
        t("settings:light", { lng }), t("settings:dark", { lng }),
      ] : field === "language" ? [
        t("settings:language", { lng }), t("settings:chinese", { lng }), t("settings:english", { lng }),
      ] : field === "memory" ? [
        t("settings:memory.sectionTitle", { lng }),
        t("settings:memory.label", { lng }),
        t("settings:memory.description", { lng }),
        t("settings:memory.autoExtractLabel", { lng }),
        t("settings:memory.autoDreamLabel", { lng }),
      ] : field === "updates" ? [
        t("settings:updates.sectionTitle", { lng }),
        t("settings:updates.versionLabel", { lng, version: "" }),
        t("settings:updates.autoCheckLabel", { lng }),
        t("settings:updates.autoCheckDescription", { lng }),
        t("settings:updates.checkNow", { lng }),
        "update", "version",
      ] : [
        t("settings:preferences", { lng }), t("settings:system", { lng }),
        t("settings:colorTheme", { lng }), t("settings:appearance", { lng }),
        t("settings:light", { lng }), t("settings:dark", { lng }),
        t("settings:language", { lng }), t("settings:chinese", { lng }), t("settings:english", { lng }),
        t("settings:memory.sectionTitle", { lng }),
        t("settings:memory.label", { lng }),
        t("settings:memory.description", { lng }),
        t("settings:memory.autoExtractLabel", { lng }),
        t("settings:memory.autoDreamLabel", { lng }),
      ]),
    ]).join(" ").toLocaleLowerCase();
    return terms.every(term => text.includes(term));
  };
  const showTheme = matches("theme");
  const showLanguage = matches("language");
  const showMemory = matches("memory");
  const showUpdates = updater.supported && matches("updates");
  const showProviders = matches("providers");
  const showGovernance = matches("governance");
  const showHooks = matches("hooks");
  const showInstructions = matches("instructions");
  const showMcp = matches("mcp");
  const showCloud = cloudEnabled && matches("cloud");
  const showRecovery = matches("recovery");
  const resultCount = Number(showTheme || showLanguage || showMemory || showUpdates) + Number(showProviders) + Number(showGovernance) + Number(showHooks) + Number(showInstructions) + Number(showMcp) + Number(showCloud) + Number(showRecovery);

  const searching = terms.length > 0;
  const matched: Record<SettingsCategory, boolean> = {
    general: showTheme || showLanguage || showMemory || showUpdates,
    providers: showProviders,
    governance: showGovernance,
    hooks: showHooks,
    instructions: showInstructions,
    mcp: showMcp,
    cloud: showCloud,
    recovery: showRecovery,
  };
  const activeCategory = enabledCategories.find(item => item.id === category) ?? settingsCategories[0];
  const visibleCategories = enabledCategories
    .filter(item => !searching || matched[item.id])
    .map(item => item.id);
  const headingLabel = searching ? t("settings:searchTitle") : t(activeCategory.labelKey);

  useEffect(() => {
    if (searching) return;
    let pending = pendingScrollRef.current;
    if (!pending && requestedCategory && lastScrolledSectionRef.current !== requestedCategory) {
      lastScrolledSectionRef.current = requestedCategory;
      pending = { id: requestedCategory, behavior: "auto" };
    } else if (!requestedCategory) {
      lastScrolledSectionRef.current = null;
    }
    if (!pending) return;
    pendingScrollRef.current = null;
    const target = pending;
    const frame = window.requestAnimationFrame(() => {
      scrollToCategory(target.id, target.behavior);
    });
    return () => window.cancelAnimationFrame(frame);
  }, [searching, category, requestedCategory, scrollToCategory]);

  useEffect(() => {
    const container = contentRef.current;
    if (!container || searching) return;

    const ids = settingsCategories
      .filter(item => item.id !== "cloud" || cloudEnabled)
      .map(item => item.id);

    let frame = 0;
    const syncActiveSection = () => {
      frame = 0;
      if (performance.now() < scrollLockUntilRef.current) return;
      if (ids.length === 0) return;

      const atBottom =
        container.scrollHeight > container.clientHeight + 8
        && container.scrollTop + container.clientHeight >= container.scrollHeight - 8;
      if (atBottom) {
        const lastId = ids[ids.length - 1];
        if (lastId) {
          setCategoryState(prev => (
            prev.section === requestedSection && prev.value === lastId
              ? prev
              : { section: requestedSection, value: lastId }
          ));
        }
        return;
      }

      const containerTop = container.getBoundingClientRect().top;
      let nextActive: SettingsCategory = ids[0] ?? "general";
      for (const id of ids) {
        const el = sectionRefs.current[id];
        if (!el) continue;
        if (el.getBoundingClientRect().top - containerTop <= 96) {
          nextActive = id;
        }
      }
      setCategoryState(prev => (
        prev.section === requestedSection && prev.value === nextActive
          ? prev
          : { section: requestedSection, value: nextActive }
      ));
    };

    const onScroll = () => {
      if (frame !== 0) return;
      frame = window.requestAnimationFrame(syncActiveSection);
    };

    const clearLock = () => {
      scrollLockUntilRef.current = 0;
    };

    container.addEventListener("scroll", onScroll, { passive: true });
    container.addEventListener("scrollend", clearLock);
    container.addEventListener("wheel", clearLock, { passive: true });
    container.addEventListener("touchstart", clearLock, { passive: true });
    return () => {
      container.removeEventListener("scroll", onScroll);
      container.removeEventListener("scrollend", clearLock);
      container.removeEventListener("wheel", clearLock);
      container.removeEventListener("touchstart", clearLock);
      if (frame !== 0) window.cancelAnimationFrame(frame);
    };
  }, [searching, cloudEnabled, requestedSection]);

  function selectCategory(id: SettingsCategory) {
    setCategoryState({ section: null, value: id });
    if (searchParams.has("section")) {
      const next = new URLSearchParams(searchParams);
      next.delete("section");
      setSearchParams(next, { replace: true });
    }
    if (query) {
      pendingScrollRef.current = { id, behavior: "smooth" };
      setQuery("");
      return;
    }
    scrollToCategory(id, "smooth");
  }

  async function handleMemoryPatch(patch: MemorySettingsPatch) {
    if (memorySaving) return;
    setMemorySaving(true);
    setMemoryError(false);
    try {
      const updated = await updateMemorySettings(patch);
      client.setQueryData(memorySettingsQueryKey, updated);
    } catch {
      setMemoryError(true);
    } finally {
      setMemorySaving(false);
    }
  }

  function clearSearch() {
    setQuery("");
    searchRef.current?.focus();
  }

  return <div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-background md:flex-row">
    <aside className="flex shrink-0 flex-col border-b border-separator md:w-56 md:border-e md:border-b-0 md:bg-surface-sunken/70 dark:md:bg-surface-sunken/35">
      <div className="flex h-12 shrink-0 items-center px-3 md:px-2.5">
        <div role="search" aria-label={t("settings:search")} className="relative flex w-full items-center">
          <Search aria-hidden="true" className="pointer-events-none absolute start-2.5 size-3.5 text-muted-foreground/80" />
          <Input
            ref={searchRef}
            type="search"
            aria-label={t("settings:search")}
            placeholder={t("settings:search")}
            value={query}
            className="h-8 rounded-lg border-transparent bg-transparent pe-8 ps-8 text-[0.8125rem] shadow-none placeholder:text-muted-foreground/80 hover:bg-(--sidebar-hover) focus-visible:border-border focus-visible:bg-background focus-visible:ring-2 focus-visible:ring-ring/30 [&::-webkit-search-cancel-button]:appearance-none dark:focus-visible:bg-card"
            onChange={event => setQuery(event.target.value)}
            onKeyDown={event => { if (event.key === "Escape") { event.preventDefault(); clearSearch(); } }}
          />
          {query ? (
            <Button
              variant="ghost"
              size="icon-xs"
              className="absolute end-1 text-muted-foreground hover:text-foreground"
              aria-label={t("settings:clearSearch")}
              title={t("settings:clearSearch")}
              onClick={clearSearch}
            >
              <X aria-hidden="true" />
            </Button>
          ) : (
            <kbd
              aria-hidden="true"
              className="pointer-events-none absolute end-2 hidden rounded border border-border/80 bg-background/85 px-1.5 py-0.5 font-mono text-[0.6875rem] leading-none text-muted-foreground/90 shadow-2xs md:inline-flex dark:bg-card/80"
            >
              /
            </kbd>
          )}
        </div>
      </div>

      <nav
        ref={navRef}
        aria-label={t("settings:navigation")}
        onKeyDown={handleNavKeyDown}
        className="flex gap-1 overflow-x-auto px-3 pb-2.5 md:min-h-0 md:flex-1 md:flex-col md:gap-0 md:overflow-y-auto md:px-2.5 md:pt-0.5 md:pb-4"
      >
        {settingsNavGroups.map(group => {
          const items = group.items.filter(id => id !== "cloud" || cloudEnabled);
          if (items.length === 0) return null;
          return <div key={group.headingKey ?? "general"} className="flex shrink-0 gap-1 md:block md:shrink">
            {group.headingKey && (
              <p className="hidden px-2.5 pt-4 pb-1.5 text-[0.6875rem] leading-4 font-medium text-muted-foreground/80 md:block">
                {t(group.headingKey)}
              </p>
            )}
            <div className="flex gap-1 md:flex-col md:gap-0.5">
              {items.map(id => {
                const item = settingsCategories.find(candidate => candidate.id === id);
                if (!item) return null;
                const Icon: LucideIcon = item.Icon;
                const active = !searching && activeCategory.id === id;
                return <button
                  key={id}
                  type="button"
                  data-settings-category={id}
                  aria-current={active ? "page" : undefined}
                  onClick={() => selectCategory(id)}
                  className={cn(
                    "flex h-8 shrink-0 items-center gap-2.5 rounded-lg px-2.5 text-[0.8125rem] leading-5 whitespace-nowrap transition-[background-color,color,box-shadow] duration-150 outline-none focus-visible:ring-2 focus-visible:ring-ring/50 md:w-full",
                    active
                      ? "bg-background font-medium text-foreground shadow-2xs ring-1 ring-border/75 dark:bg-card dark:ring-border"
                      : "text-muted-foreground hover:bg-(--sidebar-hover) hover:text-foreground",
                  )}
                >
                  <Icon aria-hidden="true" className={cn("size-4 shrink-0 stroke-[1.75]", active ? "text-foreground" : "text-muted-foreground/80")} />
                  <span className="truncate">{t(item.labelKey)}</span>
                </button>;
              })}
            </div>
          </div>;
        })}
      </nav>
    </aside>

    <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-background">
      <header className="flex h-12 shrink-0 items-center justify-between gap-3 border-b border-separator bg-background/95 px-5 backdrop-blur-xs sm:px-8">
        <div className="flex min-w-0 items-center gap-2">
          <span className="shrink-0 text-[0.8125rem] text-muted-foreground">{t("settings:title")}</span>
          <span aria-hidden="true" className="shrink-0 text-[0.8125rem] text-muted-foreground/45">/</span>
          <h1
            id="settings-title"
            tabIndex={-1}
            className="truncate text-[0.8125rem] font-medium text-foreground outline-none"
          >
            {headingLabel}
          </h1>
        </div>
        {searching && (
          <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
            {t("settings:searchResults", { count: resultCount })}
          </span>
        )}
      </header>

      <section
        id="settings-content"
        ref={contentRef}
        tabIndex={-1}
        aria-labelledby="settings-title"
        className="min-h-0 flex-1 overflow-y-auto outline-none"
      >
        <div className="mx-auto w-full max-w-[740px] px-5 pt-6 pb-28 sm:px-8 sm:pt-7">
          <p role="status" className="sr-only">{terms.length > 0 ? t("settings:searchResults", { count: resultCount }) : ""}</p>

          <div className="space-y-9">
            {visibleCategories.includes("general") && (
              <div
                id="settings-section-general"
                data-settings-section="general"
                ref={node => { sectionRefs.current.general = node; }}
                className="space-y-7 scroll-mt-6"
              >
                {(showTheme || showLanguage) && (
                  <section aria-labelledby="settings-preferences" className="min-w-0">
                    <h2 id="settings-preferences" className="mb-2.5 text-[0.9375rem] leading-6 font-semibold tracking-[-0.01em] text-foreground">
                      {t("settings:preferences")}
                    </h2>
                    <div className="divide-y divide-separator overflow-hidden rounded-xl border border-border/85 bg-card">
                      {showTheme && <div className="flex flex-col gap-3 px-4 py-3.5 sm:flex-row sm:items-center sm:justify-between sm:gap-6 sm:px-5 sm:py-4">
                        <div className="min-w-0 space-y-0.5">
                          <span id="settings-theme-label" className="block text-[0.875rem] leading-5 font-medium text-foreground">
                            {t("settings:colorTheme")}
                          </span>
                          <p className="text-xs leading-[1.5] text-muted-foreground">{t("settings:themeDescription")}</p>
                        </div>
                        <RadioGroup
                          value={theme}
                          onValueChange={value => { if (isThemeMode(value)) setTheme(value); }}
                          aria-labelledby="settings-theme-label"
                          className="flex shrink-0 items-center gap-2"
                        >
                          {themeChoices.map(({ value, labelKey }) => {
                            const selected = theme === value;
                            const label = t(labelKey);
                            return <Tooltip key={value}>
                              <TooltipTrigger asChild>
                                <label
                                  htmlFor={`settings-theme-${value}`}
                                  className={cn(
                                    "relative block h-[46px] w-[68px] shrink-0 cursor-pointer rounded-[10px] border p-[2px] transition-[border-color,box-shadow,transform] duration-150 ease-out active:scale-[0.97] has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-ring motion-reduce:transition-none motion-reduce:active:scale-100",
                                    selected
                                      ? "border-foreground bg-background ring-1 ring-foreground dark:bg-card"
                                      : "border-border/85 bg-background hover:border-foreground/45 dark:bg-card dark:hover:border-foreground/40",
                                  )}
                                >
                                  <RadioGroupItem id={`settings-theme-${value}`} value={value} aria-label={label} className="sr-only" />
                                  <AppearancePreview mode={value} />
                                </label>
                              </TooltipTrigger>
                              <TooltipContent side="bottom" sideOffset={6}>{label}</TooltipContent>
                            </Tooltip>;
                          })}
                        </RadioGroup>
                      </div>}

                      {showLanguage && <div className="flex flex-col gap-3 px-4 py-3.5 sm:flex-row sm:items-center sm:justify-between sm:gap-6 sm:px-5 sm:py-4">
                        <div className="min-w-0 space-y-0.5">
                          <label htmlFor="settings-language" className="block text-[0.875rem] leading-5 font-medium text-foreground">
                            {t("settings:language")}
                          </label>
                          <p className="text-xs leading-[1.5] text-muted-foreground">{t("settings:languageDescription")}</p>
                        </div>
                        <Select value={preference} onValueChange={value => { if (isLanguagePreference(value)) setPreference(value); }}>
                          <SelectTrigger id="settings-language" className={selectClass} size="sm"><SelectValue /></SelectTrigger>
                          <SelectContent>
                            <SelectItem value="system">{t("settings:system")}</SelectItem>
                            <SelectItem value="zh-CN" lang="zh-CN">{t("settings:chinese")}</SelectItem>
                            <SelectItem value="en" lang="en">{t("settings:english")}</SelectItem>
                          </SelectContent>
                        </Select>
                      </div>}
                    </div>
                  </section>
                )}

                {showMemory && (
                  <section aria-labelledby="settings-memory-section" className="min-w-0">
                    <h2 id="settings-memory-section" className="mb-2.5 text-[0.9375rem] leading-6 font-semibold tracking-[-0.01em] text-foreground">
                      {t("settings:memory.sectionTitle")}
                    </h2>
                    <div className="divide-y divide-separator overflow-hidden rounded-xl border border-border/85 bg-card">
                      <div className="flex items-center justify-between gap-4 px-4 py-3.5 sm:gap-6 sm:px-5 sm:py-4">
                        <div className="min-w-0 space-y-0.5">
                          <label htmlFor="settings-memory-enabled" className="block text-[0.875rem] leading-5 font-medium text-foreground">
                            {t("settings:memory.label")}
                          </label>
                          <p className="text-xs leading-[1.5] text-muted-foreground">
                            {t("settings:memory.description")}
                          </p>
                          {memoryError && (
                            <p role="alert" className="pt-0.5 text-xs text-status-danger">{t("settings:memory.saveFailed")}</p>
                          )}
                        </div>
                        <Switch
                          id="settings-memory-enabled"
                          checked={Boolean(memoryQuery.data?.enabled)}
                          disabled={memoryQuery.isPending || memorySaving}
                          onCheckedChange={checked => { void handleMemoryPatch({ enabled: checked }); }}
                        />
                      </div>

                      {memoryQuery.data?.enabled && <>
                        <div className="flex items-center justify-between gap-4 px-4 py-3.5 sm:gap-6 sm:px-5 sm:py-4">
                          <div className="min-w-0 space-y-0.5">
                            <label htmlFor="settings-memory-extract" className="block text-[0.875rem] leading-5 font-medium text-foreground">
                              {t("settings:memory.autoExtractLabel")}
                            </label>
                            <p className="text-xs leading-[1.5] text-muted-foreground">
                              {t("settings:memory.autoExtractDescription")}
                            </p>
                          </div>
                          <Switch
                            id="settings-memory-extract"
                            checked={Boolean(memoryQuery.data.autoExtract)}
                            disabled={memorySaving}
                            onCheckedChange={checked => { void handleMemoryPatch({ autoExtract: checked }); }}
                          />
                        </div>

                        <div className="flex items-center justify-between gap-4 px-4 py-3.5 sm:gap-6 sm:px-5 sm:py-4">
                          <div className="min-w-0 space-y-0.5">
                            <label htmlFor="settings-memory-dream" className="block text-[0.875rem] leading-5 font-medium text-foreground">
                              {t("settings:memory.autoDreamLabel")}
                            </label>
                            <p className="text-xs leading-[1.5] text-muted-foreground">
                              {t("settings:memory.autoDreamDescription")}
                            </p>
                          </div>
                          <Switch
                            id="settings-memory-dream"
                            checked={Boolean(memoryQuery.data.autoDream)}
                            disabled={memorySaving}
                            onCheckedChange={checked => { void handleMemoryPatch({ autoDream: checked }); }}
                          />
                        </div>

                        <div className="px-4 py-3.5 sm:px-5 sm:py-4">
                          <MemoryBrowser memoryDir={memoryQuery.data.memoryDir} />
                        </div>
                      </>}
                    </div>
                  </section>
                )}

                {showUpdates && <AppUpdatesSettingsSection />}
              </div>
            )}

            {visibleCategories.includes("providers") && (
              <div
                id="settings-section-providers"
                data-settings-section="providers"
                ref={node => { sectionRefs.current.providers = node; }}
                className="scroll-mt-6"
              >
                <ProvidersSettingsSection />
              </div>
            )}

            {visibleCategories.includes("governance") && (
              <div
                id="settings-section-governance"
                data-settings-section="governance"
                ref={node => { sectionRefs.current.governance = node; }}
                className="scroll-mt-6"
              >
                <PermissionsSettingsSection />
              </div>
            )}

            {visibleCategories.includes("hooks") && (
              <div
                id="settings-section-hooks"
                data-settings-section="hooks"
                ref={node => { sectionRefs.current.hooks = node; }}
                className="scroll-mt-6"
              >
                <HooksSettingsSection />
              </div>
            )}

            {visibleCategories.includes("instructions") && (
              <div
                id="settings-section-instructions"
                data-settings-section="instructions"
                ref={node => { sectionRefs.current.instructions = node; }}
                className="scroll-mt-6"
              >
                <InstructionsSettingsSection />
              </div>
            )}

            {visibleCategories.includes("mcp") && (
              <div
                id="settings-section-mcp"
                data-settings-section="mcp"
                ref={node => { sectionRefs.current.mcp = node; }}
                className="scroll-mt-6"
              >
                <McpSettingsSection />
              </div>
            )}

            {visibleCategories.includes("cloud") && (
              <div
                id="settings-section-cloud"
                data-settings-section="cloud"
                ref={node => { sectionRefs.current.cloud = node; }}
                className="scroll-mt-6"
              >
                <CloudSettingsSection />
              </div>
            )}

            {visibleCategories.includes("recovery") && (
              <div
                id="settings-section-recovery"
                data-settings-section="recovery"
                ref={node => { sectionRefs.current.recovery = node; }}
                className="scroll-mt-6"
              >
                <SessionCreationRecoverySection />
              </div>
            )}

            {searching && resultCount === 0 && (
              <Empty className="mt-8 rounded-xl border border-dashed border-border bg-background py-12 dark:bg-card/40">
                <EmptyHeader>
                  <EmptyMedia variant="icon" className="size-10 rounded-xl"><Search aria-hidden="true" /></EmptyMedia>
                  <EmptyTitle>{t("settings:noResults")}</EmptyTitle>
                </EmptyHeader>
              </Empty>
            )}
          </div>
        </div>
      </section>
    </div>
  </div>;
}
