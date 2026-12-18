import { useTranslation } from "@/i18n/react";
import { useEffect, useRef, useState } from "react";
import { ScrollArea } from "@/components/ui/scroll-area";
import { BadgeCheck, BarChart3, CalendarClock, Folder, FolderOpen, Hash, Keyboard, Play, Plus, Repeat, Search, Trash2, X, Blocks, SquarePen, RefreshCw, Settings, LoaderCircle } from "lucide-react";
import { AnimatedHammerIcon, AnimatedIconSwap, TraceSummaryIcon } from "@/components/ui/animated-tool-icon";
import type { ThemeMode } from "@/components/theme-provider";
import { AlfiMiniIcon } from "@/features/personal/alfi-avatar";
import { runTeamRoutine, type TeamsStateView } from "@/features/teams/api";
import { TeamAvatar } from "@/features/teams/team-avatar";
import { DeleteChannelDialog } from "@/features/teams/delete-channel-dialog";
import { NewChannelDialog } from "@/features/teams/new-channel-dialog";
import { isTeamRoomUnread, markTeamRoomRead, subscribeTeamUnread } from "@/features/teams/room-cache";
import { cn } from "@/lib/utils";
import { useSessionCompletions } from "./use-session-completions";
import { sessionErrorMessage } from "@/features/sessions/api";
import { SessionSearch } from "@/features/sessions/session-search";
import { SessionNavItem } from "@/features/sessions/session-nav-item";
import { ProjectActions } from "@/features/sessions/project-actions";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import {
  Sidebar, SidebarContent, SidebarFooter, SidebarGroup, SidebarGroupContent, SidebarGroupLabel,
  SidebarHeader, SidebarMenu,
  SidebarMenuButton, SidebarMenuItem, SidebarMenuSub,
  SidebarMenuSubItem, SidebarTrigger, useSidebar,
} from "@/components/ui/sidebar";
import type { SessionFolder } from "@/features/sessions/types";

interface SessionSidebarProps {
  folders: SessionFolder[];
  selectedFolderId?: string;
  onCreateProject: () => void;
  onDeleteProject: (id: string) => Promise<void>;
  onOpenProjectSettings?: (folderId: string) => void;
  projectSettingsActiveId?: string;
  selectedSessionId: string | undefined;
  onSelectSession: (sessionId: string) => void;
  onNewSession: (folderId?: string) => void;
  onNewWorktreeSession?: (folderId?: string) => Promise<unknown>;
  onRenameSession: (id: string, title: string) => Promise<void>;
  onDeleteSession: (id: string) => Promise<void>;
  onForkSession?: (id: string) => Promise<void>;
  onExportSession?: (id: string) => void;
  creatingIds: Record<string, boolean>;
  loading: boolean;
  refreshing: boolean;
  error: Error | null;
  onRefresh: () => void;
  onOpenAlfi?: () => void;
  alfiActive?: boolean;
  onOpenSchedules?: () => void;
  schedulesActive?: boolean;
  activeScheduleCount?: number;
  runningScheduleCount?: number;
  onOpenSkills?: () => void;
  skillsActive?: boolean;
  onOpenSettings: () => void;
  settingsActive: boolean;
  onOpenUsage?: () => void;
  usageOpen?: boolean;
  onAddToCanvas?: (id: string) => void;
  teamsState?: TeamsStateView | null;
  activeChannelId?: string;
  activeEmployeeId?: string;
  onActivateTeams?: () => void;
  onOpenChannel?: (roomId: string) => void;
  onDeleteChannel?: (roomId: string) => Promise<void> | void;
  onOpenEmployee?: (employeeId: string) => void;
  searchOpen?: boolean;
  onSearchOpenChange?: (open: boolean) => void;
  onOpenShortcuts?: () => void;
  shortcutsOpen?: boolean;
  onToggleDiff?: () => void;
  onToggleBrowser?: () => void;
  onOpenSettingsSection?: (section: string) => void;
  onExportCurrentSession?: () => void;
  onCycleTheme?: () => void;
  themeMode?: ThemeMode;
}

export function SessionSidebar({ folders, selectedFolderId, onCreateProject, onDeleteProject, onOpenProjectSettings, projectSettingsActiveId, selectedSessionId, onSelectSession, onNewSession, onNewWorktreeSession, onRenameSession, onDeleteSession, onForkSession, onExportSession, creatingIds, loading, refreshing, error, onRefresh, onOpenAlfi, alfiActive, onOpenSchedules, schedulesActive, activeScheduleCount = 0, runningScheduleCount = 0, onOpenSkills, skillsActive, onOpenSettings, settingsActive, onOpenUsage, usageOpen, onAddToCanvas, teamsState, activeChannelId, activeEmployeeId, onActivateTeams, onOpenChannel, onDeleteChannel, onOpenEmployee, searchOpen: controlledSearchOpen, onSearchOpenChange, onOpenShortcuts, shortcutsOpen, onToggleDiff, onToggleBrowser, onOpenSettingsSection, onExportCurrentSession, onCycleTheme, themeMode }: SessionSidebarProps) {
  const { t } = useTranslation();
  const { completed, markRead } = useSessionCompletions(folders);
  const [uncontrolledSearchOpen, setUncontrolledSearchOpen] = useState(false);
  const [deleteChannel, setDeleteChannel] = useState<{ id: string; title: string }>();
  const [newChannelOpen, setNewChannelOpen] = useState(false);
  const [runningRoutineId, setRunningRoutineId] = useState<string | null>(null);
  const [, setUnreadTick] = useState(0);
  const searchOpen = controlledSearchOpen ?? uncontrolledSearchOpen;
  const setSearchOpen = (next: boolean | ((previous: boolean) => boolean)) => {
    const resolved = typeof next === "function" ? next(searchOpen) : next;
    if (onSearchOpenChange) onSearchOpenChange(resolved);
    else setUncontrolledSearchOpen(resolved);
  };
  const [sidebarTab, setSidebarTab] = useState<"projects" | "channels">(() => (activeChannelId || activeEmployeeId ? "channels" : "projects"));
  const [activeOnlyFilter, setActiveOnlyFilter] = useState(false);
  const [collapsedFolders, setCollapsedFolders] = useState<Set<string>>(() => new Set());
  const searchTriggerRef = useRef<HTMLButtonElement>(null);
  const searchReturnTarget = useRef<HTMLButtonElement | null>(null);
  const folderTriggers = useRef(new Map<string, HTMLButtonElement>());
  const folderFocusRequest = useRef<string | null>(null);
  const { setOpenMobile, isMobile, openMobile, state, setOpen, toggleSidebar } = useSidebar();
  const compact = !isMobile && state === "collapsed";
  const activeFolderId = selectedFolderId ?? folders.find((folder) => folder.sessions.some((session) => session.id === selectedSessionId))?.id;

  const isAttentionSession = (session: SessionFolder["sessions"][number]) =>
    session.status === "running"
    || session.status === "awaiting_approval"
    || session.status === "failed"
    || session.status === "error"
    || completed.has(session.id);
  const activeSessionCount = folders.reduce(
    (sum, folder) => sum + folder.sessions.filter(isAttentionSession).length,
    0,
  );
  const filterActiveSessions = activeOnlyFilter && activeSessionCount > 0;
  const displayedFolders = filterActiveSessions
    ? folders
      .map(folder => ({ ...folder, sessions: folder.sessions.filter(isAttentionSession) }))
      .filter(folder => folder.sessions.length > 0)
    : folders;

  useEffect(() => {
    if (activeOnlyFilter && activeSessionCount === 0) setActiveOnlyFilter(false);
  }, [activeOnlyFilter, activeSessionCount]);

  useEffect(() => {
    if (searchOpen) searchReturnTarget.current = searchTriggerRef.current;
  }, [searchOpen]);

  useEffect(() => {
    if (!compact && folderFocusRequest.current) {
      folderTriggers.current.get(folderFocusRequest.current)?.focus();
      folderFocusRequest.current = null;
    }
  }, [compact]);

  useEffect(() => {
    if (activeChannelId || activeEmployeeId) setSidebarTab("channels");
  }, [activeChannelId, activeEmployeeId]);

  useEffect(() => subscribeTeamUnread(() => setUnreadTick(v => v + 1)), []);

  async function handleQuickRunRoutine(routineId: string) {
    if (runningRoutineId || !onOpenChannel) return;
    setRunningRoutineId(routineId);
    try {
      const res = await runTeamRoutine(routineId);
      if (res.room) {
        onOpenChannel(res.room.id);
        setOpenMobile(false);
      }
    } catch {
      // Ignore transient failure; user can retry from sidebar or channel drawer.
    } finally {
      setRunningRoutineId(null);
    }
  }

  useEffect(() => {
    if (!activeFolderId) return;
    setCollapsedFolders((previous) => {
      if (!previous.has(activeFolderId)) return previous;
      const next = new Set(previous);
      next.delete(activeFolderId);
      return next;
    });
  }, [activeFolderId]);

  useEffect(() => {
    if (onSearchOpenChange) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        setUncontrolledSearchOpen((previous) => !previous);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onSearchOpenChange]);

  function setFolderOpen(folderId: string, open: boolean) {
    setCollapsedFolders((previous) => {
      const next = new Set(previous);
      if (open) next.delete(folderId);
      else next.add(folderId);
      return next;
    });
  }

  function startSession(folderId?: string) {
    const activeFolder = folders.find(folder => folder.id === folderId);
    if (activeFolder) setFolderOpen(activeFolder.id, true);
    setSearchOpen(false);
    onNewSession(activeFolder?.id);
    setOpenMobile(false);
  }

  function openProjectDialog() {
    setOpenMobile(false);
    onCreateProject();
  }

  return (
    <>
    <Sidebar aria-label={t("workspace:sidebar")} variant="sidebar" collapsible="icon" className="workspace-sidebar">
      <SidebarHeader className="sidebar-drag-header gap-0 p-0">
        <div className={compact ? "sidebar-brand-row flex h-11 items-center justify-center px-1.5" : "sidebar-brand-row flex h-11 min-w-0 items-center gap-2 px-(--sidebar-inset) @max-[200px]:gap-1.5 @max-[200px]:px-1.5"}>
          {!compact && <>
            <img src="/icons/alphacode-32.png" srcSet="/icons/alphacode-32.png 1x, /icons/alphacode-64.png 2x, /icons/alphacode-128.png 4x" width={20} height={20} className="size-5 shrink-0" alt="" aria-hidden="true" draggable={false} />
            {/* i18next-instrument-ignore-next-line — Product name. */}
            <span className="min-w-0 truncate text-[0.875rem] leading-[1.3] font-semibold tracking-[-0.018em] text-foreground">AlphaCode</span>
          </>}
          {isMobile ? <Button variant="ghost" size="icon-sm" className="ms-auto shrink-0 text-(--sidebar-muted) hover:bg-(--sidebar-hover) hover:text-sidebar-accent-foreground" aria-label={t("workspace:closeSidebar")} onClick={() => setOpenMobile(false)}>
            <X aria-hidden="true" />
          </Button> : <SidebarTrigger aria-label={t("workspace:toggleSidebar")} title={t("workspace:toggleSidebarHint")} className={compact ? "rail-action shrink-0 text-(--sidebar-muted) hover:bg-(--sidebar-hover) hover:text-sidebar-accent-foreground" : "ms-auto shrink-0 text-(--sidebar-muted) hover:bg-(--sidebar-hover) hover:text-sidebar-accent-foreground"} />}
        </div>
      </SidebarHeader>
      {compact ? <>
        <SidebarHeader className="items-center gap-1.5 px-1.5 pt-2 pb-2">
          {onOpenAlfi && <Tooltip><TooltipTrigger asChild>
            <Button variant="ghost" size="icon" className="rail-action hover:bg-(--sidebar-hover) hover:text-sidebar-accent-foreground" aria-label={t("workspace:alfi")} aria-current={alfiActive ? "page" : undefined} onClick={onOpenAlfi}><AlfiMiniIcon className="size-4" /></Button>
          </TooltipTrigger><TooltipContent side="right">{t("workspace:alfi")}</TooltipContent></Tooltip>}
          <Tooltip><TooltipTrigger asChild>
            <Button variant="ghost" size="icon" className="rail-action hover:bg-(--sidebar-hover) hover:text-sidebar-accent-foreground" aria-label={t("sessions:new")} onClick={() => startSession()}><SquarePen aria-hidden="true" /></Button>
          </TooltipTrigger><TooltipContent side="right">{t("sessions:new")}</TooltipContent></Tooltip>
          {onOpenSchedules && <Tooltip><TooltipTrigger asChild>
            <Button variant="ghost" size="icon" className="rail-action relative hover:bg-(--sidebar-hover) hover:text-sidebar-accent-foreground" aria-label={t("workspace:schedulesTitle")} aria-current={schedulesActive ? "page" : undefined} onClick={onOpenSchedules}>
              <CalendarClock aria-hidden="true" />
              {runningScheduleCount > 0 ? (
                <span aria-hidden="true" className="absolute top-1.5 end-1.5 size-1.5 rounded-full bg-foreground motion-safe:animate-pulse" />
              ) : activeScheduleCount > 0 ? (
                <span aria-hidden="true" className="absolute top-1.5 end-1.5 size-1.5 rounded-full bg-status-success" />
              ) : null}
            </Button>
          </TooltipTrigger><TooltipContent side="right">{t("workspace:schedulesTitle")}</TooltipContent></Tooltip>}
          <Tooltip><TooltipTrigger asChild>
            <Button ref={searchTriggerRef} variant="ghost" size="icon" className="rail-action hover:bg-(--sidebar-hover) hover:text-sidebar-accent-foreground" aria-label={t("sessions:search")} aria-haspopup="dialog" aria-expanded={searchOpen} onClick={() => setSearchOpen(true)}><Search aria-hidden="true" /></Button>
          </TooltipTrigger><TooltipContent side="right">{t("sessions:search")}</TooltipContent></Tooltip>
          {onOpenSkills && <Tooltip><TooltipTrigger asChild>
            <Button variant="ghost" size="icon" className="rail-action hover:bg-(--sidebar-hover) hover:text-sidebar-accent-foreground" aria-label={t("skills:market.title")} aria-current={skillsActive ? "page" : undefined} onClick={onOpenSkills}><Blocks aria-hidden="true" /></Button>
          </TooltipTrigger><TooltipContent side="right">{t("skills:market.title")}</TooltipContent></Tooltip>}
        </SidebarHeader>
        <SidebarContent className="items-center gap-1.5 px-1.5 py-2.5 group-data-[collapsible=icon]:overflow-y-auto" style={{ scrollbarWidth: "none" }}>
          <div className="rail-divider" />
          <nav aria-label={t("workspace:folders")} className="flex flex-col gap-1.5">
            {onOpenChannel && <Tooltip><TooltipTrigger asChild>
              <Button variant="ghost" size="icon" className="rail-action hover:bg-(--sidebar-hover) hover:text-sidebar-accent-foreground"
                aria-label={t("workspace:teamsTabChannels")}
                data-active={Boolean(activeChannelId || activeEmployeeId)}
                onClick={() => { setSidebarTab("channels"); onActivateTeams?.(); setOpen(true); }}><Hash aria-hidden="true" /></Button>
            </TooltipTrigger><TooltipContent side="right">{t("workspace:teamsTabChannels")}</TooltipContent></Tooltip>}
            <Tooltip><TooltipTrigger asChild><Button variant="ghost" size="icon" className="rail-action hover:bg-(--sidebar-hover) hover:text-sidebar-accent-foreground" aria-label={t("workspace:createProject")} onClick={openProjectDialog}><Plus aria-hidden="true" /></Button></TooltipTrigger><TooltipContent side="right">{t("workspace:createProject")}</TooltipContent></Tooltip>
            {folders.map(folder => <Tooltip key={folder.id}><TooltipTrigger asChild>
              <Button variant="ghost" size="icon" className="rail-action hover:bg-(--sidebar-hover) hover:text-sidebar-accent-foreground" aria-label={t("workspace:folder", { name: folder.name })} aria-expanded={false}
                data-active={(!alfiActive && !schedulesActive && !skillsActive && !settingsActive && !activeChannelId && !activeEmployeeId && activeFolderId === folder.id) || projectSettingsActiveId === folder.id}
                onClick={() => { setSidebarTab("projects"); folderFocusRequest.current = folder.id; setFolderOpen(folder.id, true); setOpen(true); }}><Folder aria-hidden="true" /></Button>
            </TooltipTrigger><TooltipContent side="right">{folder.name}</TooltipContent></Tooltip>)}
            {error && <Tooltip><TooltipTrigger asChild>
              <Button variant="ghost" size="icon" className="rail-action hover:bg-(--sidebar-hover) hover:text-sidebar-accent-foreground" aria-label={t("sessions:retryList")} disabled={refreshing} onClick={onRefresh}><RefreshCw aria-hidden="true" /></Button>
            </TooltipTrigger><TooltipContent side="right">{t("sessions:retryList")}</TooltipContent></Tooltip>}
          </nav>
        </SidebarContent>
        <SidebarFooter className="items-center gap-1.5 px-1.5 py-2.5">
          {onOpenShortcuts && <Tooltip><TooltipTrigger asChild>
            <Button variant="ghost" size="icon" className="rail-action hover:bg-(--sidebar-hover) hover:text-sidebar-accent-foreground" aria-label={t("workspace:shortcuts.title")} aria-haspopup="dialog" aria-expanded={Boolean(shortcutsOpen)} onClick={onOpenShortcuts}><Keyboard aria-hidden="true" /></Button>
          </TooltipTrigger><TooltipContent side="right">{t("workspace:shortcuts.title")}</TooltipContent></Tooltip>}
          {onOpenUsage && <Tooltip><TooltipTrigger asChild>
            <Button variant="ghost" size="icon" className="rail-action hover:bg-(--sidebar-hover) hover:text-sidebar-accent-foreground" aria-label={t("workspace:usage.title")} aria-haspopup="dialog" aria-expanded={Boolean(usageOpen)} data-active={Boolean(usageOpen)} onClick={onOpenUsage}><BarChart3 aria-hidden="true" /></Button>
          </TooltipTrigger><TooltipContent side="right">{t("workspace:usage.title")}</TooltipContent></Tooltip>}
          <Tooltip><TooltipTrigger asChild>
            <Button variant="ghost" size="icon" className="rail-action hover:bg-(--sidebar-hover) hover:text-sidebar-accent-foreground" aria-label={t("settings:title")} aria-current={settingsActive ? "page" : undefined} onClick={onOpenSettings}><Settings aria-hidden="true" /></Button>
          </TooltipTrigger><TooltipContent side="right">{t("settings:title")}</TooltipContent></Tooltip>
        </SidebarFooter>
      </> : <>
      <SidebarHeader className="gap-0 p-0">
        <div className="space-y-0.5 px-(--sidebar-inset) pt-1.5">
          {onOpenAlfi && <Button variant="ghost" size="sm"
            className="sidebar-nav-link h-8.5 w-full justify-start gap-2.5 rounded-lg px-2.5 text-[0.8125rem] font-normal text-sidebar-foreground hover:bg-(--sidebar-hover) hover:text-sidebar-accent-foreground"
            aria-current={alfiActive ? "page" : undefined} onClick={() => { onOpenAlfi(); setOpenMobile(false); }}>
            <AlfiMiniIcon className="size-icon shrink-0" /><span>{t("workspace:alfi")}</span>
          </Button>}
          <Button variant="ghost" size="sm"
            className="sidebar-nav-link h-8.5 w-full justify-start gap-2.5 rounded-lg px-2.5 text-[0.8125rem] font-normal text-sidebar-foreground hover:bg-(--sidebar-hover) hover:text-sidebar-accent-foreground"
            onClick={() => startSession()}>
            <SquarePen className="size-icon text-(--sidebar-muted)" aria-hidden="true" /><span className="truncate">{t("workspace:newConversation")}</span>
          </Button>
          {onOpenSchedules && <Button variant="ghost" size="sm"
            className="sidebar-nav-link h-8.5 w-full justify-start gap-2.5 rounded-lg px-2.5 text-[0.8125rem] font-normal text-sidebar-foreground hover:bg-(--sidebar-hover) hover:text-sidebar-accent-foreground"
            aria-current={schedulesActive ? "page" : undefined} onClick={() => { onOpenSchedules(); setOpenMobile(false); }}>
            <CalendarClock className="size-icon text-(--sidebar-muted)" aria-hidden="true" />
            <span className="truncate">{t("workspace:schedulesTitle")}</span>
            {runningScheduleCount > 0 ? (
              <LoaderCircle aria-hidden="true" className="ms-auto size-3.5 shrink-0 text-sidebar-foreground motion-safe:animate-spin" />
            ) : activeScheduleCount > 0 ? (
              <span className="ms-auto rounded-full bg-black/[0.05] px-1.5 py-0.5 text-[10.5px] leading-none font-medium tabular-nums text-(--sidebar-muted) dark:bg-white/[0.08]">
                {activeScheduleCount}
              </span>
            ) : null}
          </Button>}
          <Button ref={searchTriggerRef} variant="ghost" size="sm" static
            className="sidebar-nav-link h-8.5 w-full justify-start gap-2.5 rounded-lg px-2.5 text-[0.8125rem] font-normal text-sidebar-foreground hover:bg-(--sidebar-hover) hover:text-sidebar-accent-foreground"
            aria-label={t("sessions:search")} aria-haspopup="dialog" aria-expanded={searchOpen}
            onClick={() => setSearchOpen(true)}>
            <Search className="size-icon text-(--sidebar-muted)" aria-hidden="true" />
            <span className="truncate">{t("sessions:search")}</span>
            <kbd className="ms-auto rounded-[5px] border border-sidebar-border/70 bg-black/[0.03] px-1.5 py-0.5 font-sans text-[0.6875rem] leading-none font-medium text-(--sidebar-muted) dark:bg-white/[0.06] @max-[200px]:hidden">{/Mac|iPhone|iPad/.test(navigator.platform) ? "⌘ K" : "Ctrl K"}</kbd>
          </Button>
          {onOpenSkills && <Button variant="ghost" size="sm"
            className="sidebar-nav-link h-8.5 w-full justify-start gap-2.5 rounded-lg px-2.5 text-[0.8125rem] font-normal text-sidebar-foreground hover:bg-(--sidebar-hover) hover:text-sidebar-accent-foreground"
            aria-current={skillsActive ? "page" : undefined} onClick={() => { onOpenSkills(); setOpenMobile(false); }}>
            <Blocks className="size-icon text-(--sidebar-muted)" aria-hidden="true" /><span>{t("skills:market.title")}</span>
          </Button>}
        </div>
      </SidebarHeader>
      <SidebarContent className="relative overflow-hidden pt-2.5">
        {onOpenChannel && (
          <div className="px-(--sidebar-inset) pb-2">
            <div className="grid grid-cols-2 gap-0.5 rounded-[9px] bg-(--sidebar-hover) p-0.5" role="group">
              <button
                type="button"
                aria-pressed={sidebarTab === "projects"}
                onClick={() => setSidebarTab("projects")}
                className={cn(
                  "flex h-6.5 items-center justify-center rounded-[7px] text-xs font-medium transition-colors",
                  sidebarTab === "projects"
                    ? "bg-background text-foreground shadow-xs"
                    : "text-(--sidebar-muted) hover:text-sidebar-foreground",
                )}
              >
                {t("workspace:teamsTabProjects")}
              </button>
              <button
                type="button"
                aria-pressed={sidebarTab === "channels"}
                onClick={() => { setSidebarTab("channels"); onActivateTeams?.(); }}
                className={cn(
                  "flex h-6.5 items-center justify-center gap-1.5 rounded-[7px] text-xs font-medium transition-colors",
                  sidebarTab === "channels"
                    ? "bg-background text-foreground shadow-xs"
                    : "text-(--sidebar-muted) hover:text-sidebar-foreground",
                )}
              >
                <span>{t("workspace:teamsTabChannels")}</span>
                {(teamsState?.openPrCount ?? 0) > 0 && (
                  <span aria-hidden="true" className="size-1.5 rounded-full bg-status-success" />
                )}
              </button>
            </div>
          </div>
        )}
        <ScrollArea type="auto" className="sidebar-scroll-fade min-h-0 flex-1" viewportClassName="[&>div]:block!" scrollbarClassName="w-1.5 border-0">
        {sidebarTab === "channels" && onOpenChannel ? (
          <SidebarGroup className="px-(--sidebar-inset) py-0 pb-6">
            <div className="mb-1 flex items-center justify-between gap-2">
              <SidebarGroupLabel className="h-7 px-2.5 text-[0.75rem] font-medium text-(--sidebar-muted)">{t("workspace:teamsTabChannels")}</SidebarGroupLabel>
              <Button
                variant="ghost"
                size="icon-sm"
                className="text-(--sidebar-muted) hover:bg-(--sidebar-hover) hover:text-sidebar-accent-foreground"
                aria-label={t("workspace:teamsNewChannelAction")}
                title={t("workspace:teamsNewChannelAction")}
                onClick={() => setNewChannelOpen(true)}
              >
                <Plus aria-hidden="true" />
              </Button>
            </div>
            <SidebarGroupContent className="space-y-3">
              {teamsState && teamsState.channelGroups.length > 0 ? (
                teamsState.channelGroups.map(group => (
                  <div key={group.projectId ?? group.name} className="space-y-0.5">
                    <div className="px-2.5 py-1 text-[11px] font-medium text-(--sidebar-muted)">{group.name}</div>
                    {group.channels.map(ch => {
                      const unread = isTeamRoomUnread(ch.id, ch.updatedAt, activeChannelId);
                      return (
                      <div key={ch.id} className="group/channel relative flex items-center">
                        <button
                          type="button"
                          onClick={() => { markTeamRoomRead(ch.id, ch.updatedAt); onOpenChannel(ch.id); setOpenMobile(false); }}
                          aria-current={activeChannelId === ch.id ? "page" : undefined}
                          className={cn(
                            "flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-[0.8125rem] text-sidebar-foreground transition-colors hover:bg-(--sidebar-hover) hover:text-sidebar-accent-foreground aria-[current=page]:bg-(--sidebar-hover) aria-[current=page]:font-medium aria-[current=page]:text-sidebar-accent-foreground",
                            unread && "font-medium text-sidebar-accent-foreground",
                            onDeleteChannel && "pe-8",
                          )}
                        >
                          <span className="flex min-w-0 flex-1 items-center gap-2">
                            <span className="text-(--sidebar-muted)">#</span>
                            <span className="truncate">{ch.title}</span>
                          </span>
                          {(ch.pendingApprovalCount ?? 0) > 0 ? (
                            <span
                              title={t("workspace:teamsSidebarPendingApproval")}
                              className="inline-flex shrink-0 items-center gap-1 rounded-full bg-status-warning-bg px-1.5 py-px font-mono text-[10px] font-medium text-status-warning group-hover/channel:opacity-0"
                            >
                              <span className="size-1.5 rounded-full bg-status-warning motion-safe:animate-pulse" aria-hidden="true" />
                              <span>{ch.pendingApprovalCount}</span>
                            </span>
                          ) : (ch.activeActorCount ?? 0) > 0 || ch.status === "running" ? (
                            <span
                              title={ch.activeActorNames?.length ? ch.activeActorNames.join(" · ") : undefined}
                              className="inline-flex shrink-0 items-center gap-1 text-(--sidebar-muted) group-hover/channel:opacity-0"
                            >
                              {(ch.activeActorCount ?? 0) > 1 && (
                                <span className="font-mono text-[10px] tabular-nums">{ch.activeActorCount}</span>
                              )}
                              <LoaderCircle aria-hidden="true" className="size-3 shrink-0 motion-safe:animate-spin" />
                            </span>
                          ) : unread ? (
                            <span
                              title={t("workspace:teamsSidebarUnread")}
                              aria-label={t("workspace:teamsSidebarUnread")}
                              className="size-1.5 shrink-0 rounded-full bg-primary group-hover/channel:opacity-0"
                            />
                          ) : ch.ghPrNumber ? (
                            <span className="shrink-0 font-mono text-[10.5px] tabular-nums text-status-success group-hover/channel:opacity-0">
                              #{ch.ghPrNumber}
                            </span>
                          ) : null}
                        </button>
                        {ch.recoveryRequired && <span className="px-2 text-[11px] text-status-warning">{t("workspace:teamsRecoveryBadge")}</span>}
                        {onDeleteChannel && (
                          <button
                            type="button"
                            aria-label={`${t("workspace:teamsChannelDelete")} ${ch.title}`}
                            title={t("workspace:teamsChannelDelete")}
                            onClick={event => {
                              event.stopPropagation();
                              setDeleteChannel({ id: ch.id, title: ch.title });
                            }}
                            className="absolute end-1.5 top-1/2 flex size-5.5 -translate-y-1/2 items-center justify-center rounded-md text-(--sidebar-muted) opacity-0 transition-opacity hover:bg-(--sidebar-hover) hover:text-destructive focus-visible:opacity-100 group-hover/channel:opacity-100"
                          >
                            <Trash2 aria-hidden="true" className="size-3" />
                          </button>
                        )}
                      </div>
                      );
                    })}
                  </div>
                ))
              ) : (
                <p className="px-2.5 py-2 text-xs leading-relaxed text-(--sidebar-muted)">
                  {t("workspace:teamsEmptyChannels")}
                </p>
              )}

              {teamsState && teamsState.employees.length > 0 && onOpenEmployee && (
                <div className="space-y-0.5 pt-1">
                  <div className="flex items-center justify-between px-2.5 py-1 text-[11px] font-medium text-(--sidebar-muted)">
                    <span>{t("workspace:teamsSectionLabel")}</span>
                    <span className="tabular-nums opacity-75">{teamsState.employees.length}</span>
                  </div>
                  {teamsState.employees.map(emp => {
                    const isBusy = Boolean(teamsState.busyEmployeeIds?.includes(emp.id));
                    return (
                      <button
                        key={emp.id}
                        type="button"
                        onClick={() => { onOpenEmployee(emp.id); setOpenMobile(false); }}
                        aria-current={activeEmployeeId === emp.id ? "page" : undefined}
                        className="flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-[0.8125rem] text-sidebar-foreground transition-colors hover:bg-(--sidebar-hover) hover:text-sidebar-accent-foreground aria-[current=page]:bg-(--sidebar-hover) aria-[current=page]:font-medium aria-[current=page]:text-sidebar-accent-foreground"
                      >
                        <span className="flex min-w-0 flex-1 items-center gap-2">
                          <span className="relative shrink-0">
                            <TeamAvatar initial={emp.initial} tone={emp.avatarTone} size="xs" />
                            {isBusy && (
                              <span
                                aria-hidden="true"
                                className="absolute -bottom-0.5 -right-0.5 size-2 rounded-full bg-status-success ring-1 ring-sidebar motion-safe:animate-pulse"
                              />
                            )}
                          </span>
                          <span className="truncate">{emp.name}</span>
                        </span>
                        <span className={cn("shrink-0 text-[11px]", isBusy ? "font-medium text-status-success" : "text-(--sidebar-muted)")}>
                          {isBusy ? t("workspace:teamsSidebarEmployeeBusy") : emp.role}
                        </span>
                      </button>
                    );
                  })}
                </div>
              )}

              {teamsState?.routines && teamsState.routines.length > 0 && (
                <div className="space-y-0.5 pt-1">
                  <div className="flex items-center justify-between px-2.5 py-1 text-[11px] font-medium text-(--sidebar-muted)">
                    <span className="inline-flex items-center gap-1">
                      <Repeat className="size-3" aria-hidden="true" />
                      <span>{t("workspace:teamsSidebarRoutines")}</span>
                    </span>
                    <span className="tabular-nums opacity-75">{teamsState.routines.length}</span>
                  </div>
                  {teamsState.routines.map(rt => {
                    const isRunning = runningRoutineId === rt.id;
                    const scheduleLabel = rt.schedule === "hourly"
                      ? t("workspace:teamsRoutineHourly")
                      : rt.schedule === "daily"
                        ? t("workspace:teamsRoutineDaily")
                        : rt.schedule === "weekly"
                          ? t("workspace:teamsRoutineWeekly")
                          : t("workspace:teamsRoutineManual");
                    return (
                      <div
                        key={rt.id}
                        className="flex items-center justify-between gap-2 rounded-lg px-2.5 py-1 text-[0.78rem] text-sidebar-foreground transition-colors hover:bg-(--sidebar-hover)"
                      >
                        <div className="min-w-0 flex-1">
                          <div className="truncate font-medium">{rt.name}</div>
                          <div className="truncate text-[10.5px] text-(--sidebar-muted)">
                            {scheduleLabel}{rt.schedule !== "manual" && !rt.enabled ? ` · ${t("workspace:teamsRoutinePaused")}` : ""}
                          </div>
                        </div>
                        <button
                          type="button"
                          disabled={Boolean(runningRoutineId)}
                          onClick={() => void handleQuickRunRoutine(rt.id)}
                          aria-label={`${t("workspace:teamsRoutineRunNow")} ${rt.name}`}
                          title={t("workspace:teamsRoutineRunNow")}
                          className="inline-flex size-6 shrink-0 items-center justify-center rounded-md text-(--sidebar-muted) transition-colors hover:bg-background hover:text-foreground disabled:opacity-40"
                        >
                          {isRunning
                            ? <LoaderCircle className="size-3 animate-spin" aria-hidden="true" />
                            : <Play className="size-3 fill-current" aria-hidden="true" />}
                        </button>
                      </div>
                    );
                  })}
                </div>
              )}
            </SidebarGroupContent>
          </SidebarGroup>
        ) : (
        <SidebarGroup className="px-(--sidebar-inset) py-0 pb-6">
          <div className="mb-1 flex items-center justify-between gap-1.5">
            <SidebarGroupLabel className="h-7 px-2.5 text-[0.75rem] font-medium text-(--sidebar-muted)">{t("workspace:projects")}</SidebarGroupLabel>
            <div className="flex items-center gap-1">
              {activeSessionCount > 0 && (
                <button
                  type="button"
                  aria-pressed={filterActiveSessions}
                  title={filterActiveSessions ? t("sessions:sidebarShowAll") : t("sessions:sidebarActiveFilter", { count: activeSessionCount })}
                  onClick={() => setActiveOnlyFilter(previous => !previous)}
                  className={cn(
                    "inline-flex h-5.5 cursor-pointer items-center gap-1 rounded-full border px-2 text-[10.5px] font-medium tabular-nums transition-colors focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:outline-none",
                    filterActiveSessions
                      ? "border-foreground/25 bg-foreground text-background"
                      : "border-border/75 bg-background/75 text-(--sidebar-muted) hover:border-input hover:text-foreground dark:bg-card/70",
                  )}
                >
                  <span aria-hidden="true" className={cn("size-1.5 rounded-full", filterActiveSessions ? "bg-background" : "bg-status-success")} />
                  <span>{t("sessions:sidebarActiveFilter", { count: activeSessionCount })}</span>
                </button>
              )}
              <Button data-create-project variant="ghost" size="icon-sm" className="text-(--sidebar-muted) hover:bg-(--sidebar-hover) hover:text-sidebar-accent-foreground" aria-label={t("workspace:createProject")} onClick={openProjectDialog}><Plus aria-hidden="true" /></Button>
            </div>
          </div>
          <SidebarGroupContent>
            {loading && <p role="status" className="px-2.5 py-5 text-xs text-(--sidebar-muted)">{t("sessions:loadingList")}</p>}
            {error && <div role="alert" className="space-y-2.5 rounded-xl border border-status-danger-border bg-status-danger-bg p-3 text-xs leading-[1.45]">
              <p className="text-status-danger">{sessionErrorMessage(t, error, "list")}</p>
              <Button variant="outline" size="sm" disabled={refreshing} onClick={onRefresh}>{t("sessions:retryList")}</Button>
            </div>}
            <nav aria-label={t("workspace:folders")}>
              <SidebarMenu className="gap-3">
                {displayedFolders.map((folder) => {
                  const folderOpen = !collapsedFolders.has(folder.id);
                  return (
                  <Collapsible key={folder.id} asChild open={folderOpen}
                    onOpenChange={(open) => setFolderOpen(folder.id, open)}>
                    <SidebarMenuItem>
                      <div className="group/folder-header relative w-full">
                        <CollapsibleTrigger asChild>
                          <SidebarMenuButton ref={element => { if (element) folderTriggers.current.set(folder.id, element); else folderTriggers.current.delete(folder.id); }}
                            title={folder.path} aria-label={t("workspace:folder", { name: folder.name })}
                            className="h-8 w-full gap-2 rounded-lg pe-14 ps-2.5 text-[0.75rem] text-(--sidebar-muted) transition-colors duration-100 ease-out hover:bg-(--sidebar-hover) hover:text-sidebar-accent-foreground group-hover/folder-header:bg-(--sidebar-hover) group-hover/folder-header:text-sidebar-accent-foreground md:h-7.5">
                            <AnimatedIconSwap
                              activeKey={folderOpen ? "open" : "closed"}
                              className="size-icon shrink-0 text-(--sidebar-muted)"
                              items={[
                                { key: "open", node: <FolderOpen className="size-icon" aria-hidden="true" /> },
                                { key: "closed", node: <Folder className="size-icon" aria-hidden="true" /> },
                              ]}
                            />
                            <span className="font-medium">{folder.name}</span>
                          </SidebarMenuButton>
                        </CollapsibleTrigger>
                        <ProjectActions
                          folder={folder}
                          onNewSession={() => startSession(folder.id)}
                          onNewWorktreeSession={onNewWorktreeSession ? async () => {
                            setFolderOpen(folder.id, true);
                            await onNewWorktreeSession(folder.id);
                            setOpenMobile(false);
                          } : undefined}
                          onOpenSettings={onOpenProjectSettings ? () => {
                            onOpenProjectSettings(folder.id);
                            setOpenMobile(false);
                          } : undefined}
                          onDelete={onDeleteProject}
                        />
                      </div>
                      <CollapsibleContent>
                        <SidebarMenuSub className="mx-0 mt-0.5 translate-x-0 gap-0.5 border-0 p-0">
                          {folder.sessions.map((session) => {
                            const statusKind = session.status === "awaiting_approval"
                              ? "approval"
                              : (session.status === "failed" || session.status === "error")
                                ? "failed"
                                : session.status === "running"
                                  ? "running"
                                  : completed.has(session.id)
                                    ? "completed"
                                    : null;
                            const statusLabel = statusKind === "approval"
                              ? t("sessions:awaitingApproval")
                              : statusKind === "failed"
                                ? t("tools:status.failed")
                                : statusKind === "running"
                                  ? t("sessions:running")
                                  : t("sessions:taskCompleted");
                            const sessionActive = !alfiActive && !schedulesActive && !skillsActive && !settingsActive && !projectSettingsActiveId && !activeChannelId && !activeEmployeeId && selectedSessionId === session.id;
                            return (
                            <SidebarMenuSubItem key={session.id} className="relative">
                              <SessionNavItem session={session} active={sessionActive} disabled={creatingIds[session.id]}
                                onSelect={() => { markRead(session.id); onSelectSession(session.id); setOpenMobile(false); }}
                                onAddToCanvas={onAddToCanvas ? () => { markRead(session.id); onAddToCanvas(session.id); setOpenMobile(false); } : undefined}
                                onRename={onRenameSession} onDelete={onDeleteSession} onFork={onForkSession} onExport={onExportSession} />
                              {statusKind && <span role="img"
                                aria-label={statusLabel}
                                title={statusLabel}
                                className="pointer-events-none absolute start-2 top-1/2 flex size-4 -translate-y-1/2 items-center justify-center">
                                <AnimatedIconSwap
                                  activeKey={statusKind}
                                  items={[
                                    { key: "approval", node: <TraceSummaryIcon variant="approval" className="size-3.5" /> },
                                    { key: "failed", node: <TraceSummaryIcon variant="error" className="size-3.5 text-status-danger" /> },
                                    { key: "running", node: <AnimatedHammerIcon className={cn("size-3.5", sessionActive ? "text-sidebar-accent-foreground" : "text-(--sidebar-muted)")} /> },
                                    { key: "completed", node: <BadgeCheck className="size-3.5 text-status-success" aria-hidden="true" /> },
                                  ]}
                                />
                              </span>}
                            </SidebarMenuSubItem>
                            );
                          })}
                          {folder.sessions.length === 0 && <SidebarMenuSubItem className="py-1.5 pe-3 ps-8 text-xs text-(--sidebar-muted)/80">{t("sessions:none")}</SidebarMenuSubItem>}
                        </SidebarMenuSub>
                      </CollapsibleContent>
                    </SidebarMenuItem>
                  </Collapsible>
                  );
                })}
              </SidebarMenu>
              {!loading && !error && displayedFolders.length === 0 && <p role="status" className="px-2.5 py-5 text-xs leading-[1.5] text-(--sidebar-muted)">{t("workspace:emptyProjects")}</p>}
            </nav>
          </SidebarGroupContent>
        </SidebarGroup>
        )}
        </ScrollArea>
      </SidebarContent>
      <SidebarFooter className="px-(--sidebar-inset) py-2">
        <div className="flex items-center gap-1">
          <Tooltip><TooltipTrigger asChild>
            <Button variant="ghost" size="icon-sm"
              className={cn(
                "shrink-0 rounded-lg text-(--sidebar-muted) hover:bg-(--sidebar-hover) hover:text-sidebar-accent-foreground",
                settingsActive && "bg-(--sidebar-hover) text-sidebar-accent-foreground",
              )}
              aria-label={t("settings:title")} aria-current={settingsActive ? "page" : undefined}
              onClick={() => { onOpenSettings(); setOpenMobile(false); }}>
              <Settings className="size-icon" aria-hidden="true" />
            </Button>
          </TooltipTrigger><TooltipContent side="top">{t("settings:title")}</TooltipContent></Tooltip>
          {onOpenUsage && <Tooltip><TooltipTrigger asChild>
            <Button variant="ghost" size="icon-sm"
              className={cn(
                "shrink-0 rounded-lg text-(--sidebar-muted) hover:bg-(--sidebar-hover) hover:text-sidebar-accent-foreground",
                usageOpen && "bg-(--sidebar-hover) text-sidebar-accent-foreground",
              )}
              aria-label={t("workspace:usage.title")} aria-haspopup="dialog" aria-expanded={Boolean(usageOpen)}
              onClick={() => { onOpenUsage(); setOpenMobile(false); }}>
              <BarChart3 className="size-icon" aria-hidden="true" />
            </Button>
          </TooltipTrigger><TooltipContent side="top">{t("workspace:usage.title")}</TooltipContent></Tooltip>}
          {onOpenShortcuts && <Tooltip><TooltipTrigger asChild>
            <Button variant="ghost" size="icon-sm"
              className="ms-auto shrink-0 rounded-lg text-(--sidebar-muted) hover:bg-(--sidebar-hover) hover:text-sidebar-accent-foreground"
              aria-label={t("workspace:shortcuts.title")} aria-haspopup="dialog" aria-expanded={Boolean(shortcutsOpen)}
              onClick={() => { onOpenShortcuts(); setOpenMobile(false); }}>
              <Keyboard className="size-icon" aria-hidden="true" />
            </Button>
          </TooltipTrigger><TooltipContent side="top">{t("workspace:shortcuts.title")}</TooltipContent></Tooltip>}
        </div>
      </SidebarFooter>
      </>}
    </Sidebar>
    {deleteChannel && onDeleteChannel && <DeleteChannelDialog title={deleteChannel.title}
      onDelete={() => onDeleteChannel(deleteChannel.id)} onClose={() => setDeleteChannel(undefined)} />}
    {newChannelOpen && onOpenChannel && <NewChannelDialog
      projects={folders.map(f => ({ id: f.id, name: f.name }))}
      employees={teamsState?.employees ?? []}
      onCreated={room => {
        setNewChannelOpen(false);
        onOpenChannel(room.id);
        setOpenMobile(false);
      }}
      onClose={() => setNewChannelOpen(false)}
    />}
    <SessionSearch open={searchOpen} onOpenChange={setSearchOpen} folders={folders}
      onNewSession={() => startSession()} onOpenFolder={openProjectDialog}
      onNewWorktreeSession={onNewWorktreeSession && activeFolderId ? () => {
        setFolderOpen(activeFolderId, true);
        void onNewWorktreeSession(activeFolderId);
        setOpenMobile(false);
      } : undefined}
      onToggleDiff={onToggleDiff ? () => { onToggleDiff(); setOpenMobile(false); } : undefined}
      onToggleBrowser={onToggleBrowser ? () => { onToggleBrowser(); setOpenMobile(false); } : undefined}
      onOpenSettingsSection={onOpenSettingsSection ? section => { onOpenSettingsSection(section); setOpenMobile(false); } : undefined}
      onOpenUsage={onOpenUsage ? () => { onOpenUsage(); setOpenMobile(false); } : undefined}
      onExportSession={onExportCurrentSession ? () => { onExportCurrentSession(); setOpenMobile(false); } : undefined}
      onOpenSettings={() => { onOpenSettings(); setOpenMobile(false); }}
      onOpenSkills={onOpenSkills ? () => { onOpenSkills(); setOpenMobile(false); } : undefined}
      onOpenAlfi={onOpenAlfi ? () => { onOpenAlfi(); setOpenMobile(false); } : undefined}
      onOpenSchedules={onOpenSchedules ? () => { onOpenSchedules(); setOpenMobile(false); } : undefined}
      onToggleSidebar={() => toggleSidebar()}
      onCycleTheme={onCycleTheme}
      themeMode={themeMode}
      onOpenShortcuts={onOpenShortcuts ? () => { onOpenShortcuts(); setOpenMobile(false); } : undefined}
      onSelectSession={(id) => { onSelectSession(id); setOpenMobile(false); }}
      onCloseFocus={() => {
        const target = searchReturnTarget.current;
        if (target?.isConnected && !target.closest("[inert]") && (!isMobile || openMobile)) target.focus();
        else document.querySelector<HTMLButtonElement>('[data-slot="sidebar-trigger"]')?.focus();
      }} />
    </>
  );
}
