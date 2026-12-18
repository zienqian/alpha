import { useTranslation } from "@/i18n/react";
import { useEffect, useRef, type ComponentType, type ReactNode } from "react";
import { Command } from "cmdk";
import { Dialog } from "radix-ui";
import { AnimatePresence } from "motion/react";
import * as m from "motion/react-m";
import { commandSurfaceMotion, exitTransition, surfaceTransition } from "@/lib/motion";
import {
  BarChart3, Blocks, CalendarClock, Cpu, Download, FileDiff, FolderOpen, GitBranch, Globe, Keyboard, MessageCircle,
  PanelLeft, Plug, Search, Settings, Sparkles, SquarePen, SunMoon, X,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { useSessionSearch } from "@/features/sessions/application/use-session-search";
import type { SessionFolder } from "@/features/sessions/types";
import type { ThemeMode } from "@/components/theme-provider";
import { formatCompactShortcut, isMacPlatform } from "@/lib/keyboard";
import "./session-search.css";

export function Highlight({ text, query }: { text: string; query: string }) {
  if (!query) return text;
  const pattern = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "giu");
  const parts: ReactNode[] = [];
  let offset = 0;
  for (const match of text.matchAll(pattern)) {
    parts.push(text.slice(offset, match.index));
    parts.push(<mark key={match.index} className="rounded-[3px] bg-foreground/12 px-0.5 font-medium text-foreground">{match[0]}</mark>);
    offset = match.index + match[0].length;
  }
  parts.push(text.slice(offset));
  return <>{parts}</>;
}

interface SessionSearchProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  folders: SessionFolder[];
  onSelectSession: (id: string) => void;
  onNewSession: () => void;
  onOpenFolder: () => void;
  onNewWorktreeSession?: () => void;
  onToggleDiff?: () => void;
  onToggleBrowser?: () => void;
  onOpenSettingsSection?: (section: string) => void;
  onOpenUsage?: () => void;
  onExportSession?: () => void;
  onOpenSettings?: () => void;
  onOpenSkills?: () => void;
  onOpenAlfi?: () => void;
  onOpenSchedules?: () => void;
  onToggleSidebar?: () => void;
  onCycleTheme?: () => void;
  themeMode?: ThemeMode;
  onOpenShortcuts?: () => void;
  onCloseFocus: () => void;
}

interface PaletteAction {
  id: string;
  label: string;
  icon: ComponentType<{ className?: string; "aria-hidden"?: boolean }>;
  shortcutKeys?: readonly string[];
  /** Single-key Mod+<key> accelerator inside the palette (no Shift). */
  modKey?: string;
  /** Mod+Shift+<key> accelerator inside the palette. */
  modShiftKey?: string;
  keywords?: string;
  onSelect: () => void;
}

const roleLabels = { user: "sessions:role.user", assistant: "sessions:role.assistant", tool: "sessions:role.tool" } as const;

function matchesAction(action: PaletteAction, normalized: string): boolean {
  if (!normalized) return true;
  const needle = normalized.toLocaleLowerCase();
  if (action.label.toLocaleLowerCase().includes(needle)) return true;
  return action.keywords ? action.keywords.toLocaleLowerCase().includes(needle) : false;
}

export function SessionSearch({
  open,
  onOpenChange,
  folders,
  onSelectSession,
  onNewSession,
  onOpenFolder,
  onNewWorktreeSession,
  onToggleDiff,
  onToggleBrowser,
  onOpenSettingsSection,
  onOpenUsage,
  onExportSession,
  onOpenSettings,
  onOpenSkills,
  onOpenAlfi,
  onOpenSchedules,
  onToggleSidebar,
  onCycleTheme,
  themeMode,
  onOpenShortcuts,
  onCloseFocus,
}: SessionSearchProps) {
  const { t } = useTranslation();
  // Presence retains the exiting subtree; restore focus using current sidebar state.
  const closeFocusRef = useRef(onCloseFocus);
  const pendingActionRef = useRef<(() => void) | undefined>(undefined);
  useEffect(() => { closeFocusRef.current = onCloseFocus; }, [onCloseFocus]);
  useEffect(() => { if (open) pendingActionRef.current = undefined; }, [open]);
  function runAfterClose(action: () => void) {
    pendingActionRef.current = action;
    onOpenChange(false);
  }
  return <Dialog.Root open={open} onOpenChange={onOpenChange}>
    <AnimatePresence>
    {open && <Dialog.Portal forceMount>
      <Dialog.Overlay asChild forceMount>
        <m.div data-slot="dialog-overlay" className="fixed inset-0 z-50 bg-black/20 dark:bg-black/50"
          initial={false} animate={{ opacity: 1 }} exit={{ opacity: 0, transition: exitTransition }} transition={surfaceTransition} />
      </Dialog.Overlay>
      <Dialog.Content asChild forceMount aria-describedby="session-search-description"
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          const action = pendingActionRef.current;
          pendingActionRef.current = undefined;
          // Let the outgoing focus trap unmount before opening another dialog or composer.
          if (action) action();
          else closeFocusRef.current();
        }}
        className="fixed top-[max(1rem,10dvh)] left-1/2 z-50 w-[calc(100%-2rem)] max-w-[720px] -translate-x-1/2 outline-none sm:top-[18dvh]">
        <m.div {...commandSurfaceMotion}>
        <Dialog.Title className="sr-only">{t("sessions:search")}</Dialog.Title>
        <Dialog.Description id="session-search-description" className="sr-only">{t("sessions:searchDescription")}</Dialog.Description>
        <SearchContent
          folders={folders}
          onSelect={(id) => { onOpenChange(false); onSelectSession(id); }}
          onNewSession={() => runAfterClose(onNewSession)}
          onOpenFolder={() => runAfterClose(onOpenFolder)}
          onNewWorktreeSession={onNewWorktreeSession ? () => runAfterClose(onNewWorktreeSession) : undefined}
          onToggleDiff={onToggleDiff ? () => runAfterClose(onToggleDiff) : undefined}
          onToggleBrowser={onToggleBrowser ? () => runAfterClose(onToggleBrowser) : undefined}
          onOpenSettingsSection={onOpenSettingsSection ? section => runAfterClose(() => onOpenSettingsSection(section)) : undefined}
          onOpenUsage={onOpenUsage ? () => runAfterClose(onOpenUsage) : undefined}
          onExportSession={onExportSession ? () => runAfterClose(onExportSession) : undefined}
          onOpenSettings={onOpenSettings ? () => runAfterClose(onOpenSettings) : undefined}
          onOpenSkills={onOpenSkills ? () => runAfterClose(onOpenSkills) : undefined}
          onOpenAlfi={onOpenAlfi ? () => runAfterClose(onOpenAlfi) : undefined}
          onOpenSchedules={onOpenSchedules ? () => runAfterClose(onOpenSchedules) : undefined}
          onToggleSidebar={onToggleSidebar ? () => runAfterClose(onToggleSidebar) : undefined}
          onCycleTheme={onCycleTheme ? () => runAfterClose(onCycleTheme) : undefined}
          themeMode={themeMode}
          onOpenShortcuts={onOpenShortcuts ? () => runAfterClose(onOpenShortcuts) : undefined}
        />
        </m.div>
      </Dialog.Content>
    </Dialog.Portal>}
    </AnimatePresence>
  </Dialog.Root>;
}

function ActionItems({ actions, mac }: { actions: readonly PaletteAction[]; mac: boolean }) {
  return <>
    {actions.map(action => (
      <Command.Item
        key={action.id}
        value={`action:${action.id}`}
        onMouseDown={(event) => event.preventDefault()}
        onSelect={action.onSelect}
      >
        <action.icon className="search-result-icon" aria-hidden={true} />
        <span className="search-result-title">{action.label}</span>
        {action.shortcutKeys ? (
          <kbd className="search-action-shortcut" aria-hidden="true">
            {formatCompactShortcut(action.shortcutKeys, mac)}
          </kbd>
        ) : null}
      </Command.Item>
    ))}
  </>;
}

function SearchContent({
  folders,
  onSelect,
  onNewSession,
  onOpenFolder,
  onNewWorktreeSession,
  onToggleDiff,
  onToggleBrowser,
  onOpenSettingsSection,
  onOpenUsage,
  onExportSession,
  onOpenSettings,
  onOpenSkills,
  onOpenAlfi,
  onOpenSchedules,
  onToggleSidebar,
  onCycleTheme,
  themeMode,
  onOpenShortcuts,
}: {
  folders: SessionFolder[];
  onSelect: (id: string) => void;
  onNewSession: () => void;
  onOpenFolder: () => void;
  onNewWorktreeSession?: () => void;
  onToggleDiff?: () => void;
  onToggleBrowser?: () => void;
  onOpenSettingsSection?: (section: string) => void;
  onOpenUsage?: () => void;
  onExportSession?: () => void;
  onOpenSettings?: () => void;
  onOpenSkills?: () => void;
  onOpenAlfi?: () => void;
  onOpenSchedules?: () => void;
  onToggleSidebar?: () => void;
  onCycleTheme?: () => void;
  themeMode?: ThemeMode;
  onOpenShortcuts?: () => void;
}) {
  const { t } = useTranslation();
  const { input, setInput, normalized, setComposing, waiting, results, search, clear } = useSessionSearch(folders);
  const inputRef = useRef<HTMLInputElement>(null);
  const mac = isMacPlatform();

  const quickActions: PaletteAction[] = [
    {
      id: "new-chat",
      label: t("sessions:searchNewChat"),
      icon: SquarePen,
      shortcutKeys: ["Mod", "N"],
      modKey: "n",
      keywords: t("sessions:paletteKeywords.newChat"),
      onSelect: onNewSession,
    },
    {
      id: "open-folder",
      label: t("sessions:searchOpenFolder"),
      icon: FolderOpen,
      shortcutKeys: ["Mod", "O"],
      modKey: "o",
      keywords: t("sessions:paletteKeywords.openFolder"),
      onSelect: onOpenFolder,
    },
    ...(onNewWorktreeSession ? [{
      id: "new-worktree",
      label: t("sessions:paletteNewWorktree"),
      icon: GitBranch,
      keywords: t("sessions:paletteKeywords.newWorktree"),
      onSelect: onNewWorktreeSession,
    }] : []),
    ...(onToggleDiff ? [{
      id: "toggle-diff",
      label: t("sessions:paletteToggleDiff"),
      icon: FileDiff,
      shortcutKeys: ["Mod", "Shift", "D"],
      modShiftKey: "d",
      keywords: t("sessions:paletteKeywords.toggleDiff"),
      onSelect: onToggleDiff,
    }] : []),
    ...(onToggleBrowser ? [{
      id: "toggle-browser",
      label: t("sessions:paletteToggleBrowser"),
      icon: Globe,
      keywords: t("sessions:paletteKeywords.toggleBrowser"),
      onSelect: onToggleBrowser,
    }] : []),
    ...(onExportSession ? [{
      id: "export-session",
      label: t("sessions:paletteExportSession"),
      icon: Download,
      keywords: t("sessions:paletteKeywords.exportSession"),
      onSelect: onExportSession,
    }] : []),
  ];

  const themeLabel = themeMode === "dark"
    ? t("sessions:paletteThemeDark")
    : themeMode === "light"
      ? t("sessions:paletteThemeLight")
      : t("sessions:paletteThemeSystem");

  const workspaceActions: PaletteAction[] = [
    ...(onOpenSettings ? [{
      id: "open-settings",
      label: t("sessions:paletteOpenSettings"),
      icon: Settings,
      shortcutKeys: ["Mod", ","],
      modKey: ",",
      keywords: t("sessions:paletteKeywords.openSettings"),
      onSelect: onOpenSettings,
    }] : []),
    ...(onOpenSettingsSection ? [
      {
        id: "open-settings-providers",
        label: t("sessions:paletteOpenProviders"),
        icon: Cpu,
        keywords: t("sessions:paletteKeywords.openProviders"),
        onSelect: () => onOpenSettingsSection("providers"),
      },
      {
        id: "open-settings-mcp",
        label: t("sessions:paletteOpenMcp"),
        icon: Plug,
        keywords: t("sessions:paletteKeywords.openMcp"),
        onSelect: () => onOpenSettingsSection("mcp"),
      },
    ] : []),
    ...(onOpenUsage ? [{
      id: "open-usage",
      label: t("sessions:paletteOpenUsage"),
      icon: BarChart3,
      keywords: t("sessions:paletteKeywords.openUsage"),
      onSelect: onOpenUsage,
    }] : []),
    ...(onOpenSkills ? [{
      id: "open-skills",
      label: t("sessions:paletteOpenSkills"),
      icon: Blocks,
      keywords: t("sessions:paletteKeywords.openSkills"),
      onSelect: onOpenSkills,
    }] : []),
    ...(onOpenAlfi ? [{
      id: "open-alfi",
      label: t("sessions:paletteOpenAlfi"),
      icon: Sparkles,
      keywords: t("sessions:paletteKeywords.openAlfi"),
      onSelect: onOpenAlfi,
    }] : []),
    ...(onOpenSchedules ? [{
      id: "open-schedules",
      label: t("sessions:paletteOpenSchedules"),
      icon: CalendarClock,
      keywords: t("sessions:paletteKeywords.openSchedules"),
      onSelect: onOpenSchedules,
    }] : []),
    ...(onToggleSidebar ? [{
      id: "toggle-sidebar",
      label: t("sessions:paletteToggleSidebar"),
      icon: PanelLeft,
      shortcutKeys: ["Mod", "B"],
      keywords: t("sessions:paletteKeywords.toggleSidebar"),
      onSelect: onToggleSidebar,
    }] : []),
    ...(onCycleTheme ? [{
      id: "cycle-theme",
      label: t("sessions:paletteCycleTheme", { mode: themeLabel }),
      icon: SunMoon,
      keywords: t("sessions:paletteKeywords.cycleTheme"),
      onSelect: onCycleTheme,
    }] : []),
    ...(onOpenShortcuts ? [{
      id: "keyboard-shortcuts",
      label: t("sessions:paletteKeyboardShortcuts"),
      icon: Keyboard,
      shortcutKeys: ["Mod", "/"],
      modKey: "/",
      keywords: t("sessions:paletteKeywords.keyboardShortcuts"),
      onSelect: onOpenShortcuts,
    }] : []),
  ];

  const visibleQuickActions = quickActions.filter(action => matchesAction(action, normalized));
  const visibleWorkspaceActions = workspaceActions.filter(action => matchesAction(action, normalized));
  const allActions = [...quickActions, ...workspaceActions];

  // Results are already matched against full history by the server. Let cmdk own
  // selection/accessibility without filtering or reordering those results again.
  return <Command label={t("sessions:searchContent")} shouldFilter={false} loop vimBindings={false} className="session-search-command"
    onKeyDown={(event) => {
      if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229 || event.repeat || event.altKey || !(event.ctrlKey || event.metaKey)) return;
      const lower = event.key.toLowerCase();
      const action = event.shiftKey
        ? allActions.find(item => item.modShiftKey === lower)
        : allActions.find(item => item.modKey === lower);
      if (action) { event.preventDefault(); event.stopPropagation(); action.onSelect(); }
    }}>
    <div className="search-input-row">
      <Search className="search-input-icon" aria-hidden="true" />
      <Command.Input ref={inputRef} maxLength={500}
        placeholder={t("sessions:searchPlaceholder")} value={input}
        onValueChange={setInput}
        onCompositionStart={() => setComposing(true)} onCompositionEnd={() => setComposing(false)} />
      {input && <Button variant="ghost" size="icon-sm" className="text-muted-foreground" aria-label={t("sessions:clearSearch")} onClick={() => { clear(); inputRef.current?.focus(); }}><X aria-hidden="true" /></Button>}
      {/* i18next-instrument-ignore-next-line — Physical keyboard key. */}
      <Dialog.Close asChild><Button variant="ghost" size="sm" aria-label={t("sessions:closeSearch")} className="search-close"><kbd>Esc</kbd></Button></Dialog.Close>
    </div>
    <Command.List label={t("sessions:searchResults")} aria-busy={waiting}>
      {visibleQuickActions.length > 0 && <Command.Group heading={t("sessions:quickActions")}>
        <ActionItems actions={visibleQuickActions} mac={mac} />
      </Command.Group>}
      {normalized && visibleWorkspaceActions.length > 0 && <Command.Group heading={t("sessions:workspaceActions")}>
        <ActionItems actions={visibleWorkspaceActions} mac={mac} />
      </Command.Group>}
      {waiting ? <Command.Loading label={t("sessions:searchingLabel")} className="search-state">{t("sessions:searching")}</Command.Loading>
        : <div role="status" aria-live="polite" className="sr-only">
          {search.isError ? t("sessions:searchIncomplete") : t("sessions:found", { count: results.length })}
        </div>}
      {normalized && !waiting && search.isError && <div role="alert" className="search-state space-y-3">
        <p>{t("errors:search")}</p>
        <Button variant="outline" size="sm" onClick={() => void search.refetch()}>{t("sessions:retrySearch")}</Button>
      </div>}
      {!waiting && !search.isError && <Command.Empty>
        <p className="text-sm">{normalized ? t("sessions:noMatches") : t("sessions:none")}</p>
      </Command.Empty>}
      {results.length > 0 && <Command.Group heading={normalized ? t("sessions:resultCount", { count: results.length }) : t("sessions:recent")}>
        {results.map((result) => <Command.Item key={result.session.id} value={result.session.id}
          onMouseDown={(event) => event.preventDefault()} onSelect={() => onSelect(result.session.id)}
          data-search-hit={Boolean(normalized)}>
          <MessageCircle className="search-result-icon" aria-hidden="true" />
          <div className="search-result-content">
            <div className="search-result-heading">
              <span className="search-result-title" title={result.session.title.trim() || t("sessions:new")}><Highlight text={result.session.title.trim() || t("sessions:new")} query={normalized} /></span>
              <span className="search-project" title={result.session.workspaceRoot}>{folders.find(folder => folder.path === result.session.workspaceRoot)?.name ?? result.session.workspaceRoot.split(/[\\/]/).filter(Boolean).at(-1)}</span>
              {result.matchCount > 0 && <span className="search-result-count">{t("sessions:matchCount", { count: result.matchCount })}</span>}
              {result.session.status === "local" && <span className="search-project">{t("sessions:draftBadge")}</span>}
            </div>
            {normalized && <p className="search-result-path" title={result.session.workspaceRoot}><Highlight text={result.session.workspaceRoot} query={normalized} /></p>}
            {result.snippets.map(snippet => <p key={snippet.messageId} className="search-result-snippet">
              <span className="mr-1.5">{t(roleLabels[snippet.role])}:</span><Highlight text={snippet.text} query={normalized} />
            </p>)}
          </div>
        </Command.Item>)}
      </Command.Group>}
      {!normalized && visibleWorkspaceActions.length > 0 && <Command.Group heading={t("sessions:workspaceActions")}>
        <ActionItems actions={visibleWorkspaceActions} mac={mac} />
      </Command.Group>}
    </Command.List>
  </Command>;
}
