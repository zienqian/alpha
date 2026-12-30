import { useTranslation } from "@/i18n/react";
import { useEffect, useMemo, useRef, useState } from "react";
import { ScrollArea } from "@/components/ui/scroll-area";
import { ArrowDownToLine, ArrowDownUp, BadgeCheck, BarChart3, Bell, Calendar, CalendarClock, Check, ChevronDown, ChevronRight, Folder, FolderOpen, GripVertical, Hash, KanbanSquare, Keyboard, List, Lock, Minimize2, Monitor, PanelLeft, Play, Plus, Repeat, Search, SlidersHorizontal, Trash2, X, Blocks, SquarePen, RefreshCw, Settings, LoaderCircle } from "lucide-react";
import { AnimatedHammerIcon, AnimatedIconSwap, TraceSummaryIcon } from "@/components/ui/animated-tool-icon";
import type { ThemeMode } from "@/components/theme-provider";
import { AlfiMiniIcon } from "@/features/personal/alfi-avatar";
import { runTeamRoutine, type TeamsStateView } from "@/features/teams/api";
import type { ChannelsStateView } from "@/features/channels/api";
import { ChannelAvatar } from "@/features/channels/agent-avatar";
import { ConnectAgentDialog, CreateRaftChannelDialog } from "@/features/channels/channel-dialogs";
import { TeamAvatar } from "@/features/teams/team-avatar";
import { DeleteChannelDialog } from "@/features/teams/delete-channel-dialog";
import { NewChannelDialog } from "@/features/teams/new-channel-dialog";
import { isTeamRoomUnread, markTeamRoomRead, subscribeTeamUnread } from "@/features/teams/room-cache";
import { formatCompactShortcut } from "@/lib/keyboard";
import { cn } from "@/lib/utils";
import { useSessionCompletions } from "./use-session-completions";
import { sessionErrorMessage } from "@/features/sessions/api";
import { SessionSearch } from "@/features/sessions/session-search";
import { SessionNavItem } from "@/features/sessions/session-nav-item";
import { ProjectActions } from "@/features/sessions/project-actions";
import {
  flattenSortedSessions,
  moveIdByOffset,
  reorderIds,
  sortFolders,
  useSidebarSortPreferences,
} from "@/features/sessions/sidebar-sort";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuPortal,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import {
  Sidebar, SidebarContent, SidebarFooter, SidebarGroup, SidebarGroupContent, SidebarGroupLabel,
  SidebarHeader, SidebarMenu,
  SidebarMenuButton, SidebarMenuItem, SidebarMenuSub,
  SidebarMenuSubItem, SidebarTrigger, useSidebar,
} from "@/components/ui/sidebar";
import type { SessionFolder } from "@/features/sessions/types";

const emptySessionIds: ReadonlySet<string> = new Set();

interface SessionSidebarProps {
  folders: SessionFolder[];
  selectedFolderId?: string;
  onCreateProject: () => void;
  onDeleteProject: (id: string) => Promise<void>;
  onOpenProjectSettings?: (folderId: string) => void;
  projectSettingsActiveId?: string;
  selectedSessionId: string | undefined;
  openSessionIds?: ReadonlySet<string>;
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
  onToggleDesktopMode?: () => void;
  desktopModeActive?: boolean;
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
  channelsState?: ChannelsStateView | null;
  activeRaftChannelId?: string;
  channelsTasksActive?: boolean;
  channelsActivityActive?: boolean;
  onActivateChannels?: () => void;
  onOpenRaftChannel?: (channelId: string) => void;
  onDeleteRaftChannel?: (channelId: string) => Promise<void> | void;
  onOpenChannelsTasks?: () => void;
  onOpenChannelsActivity?: () => void;
  onChannelsStateChange?: (state: ChannelsStateView) => void;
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
  updateAvailableVersion?: string;
  onOpenUpdateDialog?: () => void;
}

export function SessionSidebar({ folders, selectedFolderId, onCreateProject, onDeleteProject, onOpenProjectSettings, projectSettingsActiveId, selectedSessionId, openSessionIds, onSelectSession, onNewSession, onNewWorktreeSession, onRenameSession, onDeleteSession, onForkSession, onExportSession, creatingIds, loading, refreshing, error, onRefresh, onOpenAlfi, alfiActive, onOpenSchedules, schedulesActive, activeScheduleCount = 0, runningScheduleCount = 0, onOpenSkills, skillsActive, onOpenSettings, settingsActive, onToggleDesktopMode, desktopModeActive, onOpenUsage, usageOpen, onAddToCanvas, teamsState, activeChannelId, activeEmployeeId, onActivateTeams, onOpenChannel, onDeleteChannel, onOpenEmployee, channelsState, activeRaftChannelId, channelsTasksActive, channelsActivityActive, onActivateChannels, onOpenRaftChannel, onDeleteRaftChannel, onOpenChannelsTasks, onOpenChannelsActivity, onChannelsStateChange, searchOpen: controlledSearchOpen, onSearchOpenChange, onOpenShortcuts, shortcutsOpen, onToggleDiff, onToggleBrowser, onOpenSettingsSection, onExportCurrentSession, onCycleTheme, themeMode, updateAvailableVersion, onOpenUpdateDialog }: SessionSidebarProps) {
  const { t } = useTranslation();
  const inRaftChannels = Boolean(activeRaftChannelId || channelsTasksActive || channelsActivityActive);
  const isSessionViewOpen = !alfiActive && !schedulesActive && !skillsActive && !settingsActive && !projectSettingsActiveId && !activeChannelId && !activeEmployeeId && !inRaftChannels;
  const effectiveOpenSessionIds = useMemo(() => {
    if (!isSessionViewOpen) return emptySessionIds;
    const ids = new Set<string>(openSessionIds);
    if (selectedSessionId) ids.add(selectedSessionId);
    return ids;
  }, [isSessionViewOpen, openSessionIds, selectedSessionId]);
  const { completed, markRead } = useSessionCompletions(folders, effectiveOpenSessionIds);
  const [uncontrolledSearchOpen, setUncontrolledSearchOpen] = useState(false);
  const [deleteChannel, setDeleteChannel] = useState<{ id: string; title: string }>();
  const [newChannelOpen, setNewChannelOpen] = useState(false);
  const [createRaftChannelOpen, setCreateRaftChannelOpen] = useState(false);
  const [channelsSectionOpen, setChannelsSectionOpen] = useState(true);
  const [dmsSectionOpen, setDmsSectionOpen] = useState(true);
  const [connectAgentOpen, setConnectAgentOpen] = useState(false);
  const [runningRoutineId, setRunningRoutineId] = useState<string | null>(null);
  const [, setUnreadTick] = useState(0);
  const searchOpen = controlledSearchOpen ?? uncontrolledSearchOpen;
  const setSearchOpen = (next: boolean | ((previous: boolean) => boolean)) => {
    const resolved = typeof next === "function" ? next(searchOpen) : next;
    if (onSearchOpenChange) onSearchOpenChange(resolved);
    else setUncontrolledSearchOpen(resolved);
  };
  const inChannelsRoute = Boolean(inRaftChannels || activeChannelId || activeEmployeeId);
  const channelsRouteKey = inChannelsRoute ? `${inRaftChannels ? "1" : "0"}|${activeChannelId ?? ""}|${activeEmployeeId ?? ""}` : "";
  const sidebarTabTrackerRef = useRef<{ routeKey: string; tab: "projects" | "channels" }>({
    routeKey: channelsRouteKey,
    tab: inChannelsRoute ? "channels" : "projects",
  });
  if (sidebarTabTrackerRef.current.routeKey !== channelsRouteKey) {
    sidebarTabTrackerRef.current = {
      routeKey: channelsRouteKey,
      tab: inChannelsRoute ? "channels" : sidebarTabTrackerRef.current.tab,
    };
  }
  const [, setSidebarTabTick] = useState(0);
  const sidebarTab = sidebarTabTrackerRef.current.tab;
  const setSidebarTab = (tab: "projects" | "channels") => {
    sidebarTabTrackerRef.current = { routeKey: channelsRouteKey, tab };
    setSidebarTabTick(v => v + 1);
  };
  const [sortPreferences, updateSortPreferences] = useSidebarSortPreferences();
  const [collapsedFolders, setCollapsedFolders] = useState<ReadonlyMap<string, number>>(() => new Map());
  const [dragState, setDragState] = useState<
    | { kind: "project"; id: string }
    | { kind: "session"; id: string; scope: string }
    | null
  >(null);
  const [dropIndicator, setDropIndicator] = useState<
    | { kind: "project"; targetId: string; position: "before" | "after" }
    | { kind: "session"; targetId: string; scope: string; position: "before" | "after" }
    | null
  >(null);
  const searchTriggerRef = useRef<HTMLButtonElement>(null);
  const searchReturnTarget = useRef<HTMLButtonElement | null>(null);
  const folderTriggers = useRef(new Map<string, HTMLButtonElement>());
  const folderFocusRequest = useRef<string | null>(null);
  const { setOpenMobile, isMobile, openMobile, state, setOpen, toggleSidebar } = useSidebar();
  const compact = !isMobile && state === "collapsed";
  const searchShortcut = formatCompactShortcut(["Mod", "K"]);
  const activeFolderId = selectedFolderId ?? folders.find((folder) => folder.sessions.some((session) => session.id === selectedSessionId))?.id;
  const activeFolderSeenRef = useRef<{ id: string | undefined; epoch: number; lastSeenEpoch: Map<string, number> }>({
    id: activeFolderId,
    epoch: 0,
    lastSeenEpoch: new Map(activeFolderId ? [[activeFolderId, 0]] : []),
  });
  if (activeFolderSeenRef.current.id !== activeFolderId) {
    const nextEpoch = activeFolderSeenRef.current.epoch + 1;
    if (activeFolderId) activeFolderSeenRef.current.lastSeenEpoch.set(activeFolderId, nextEpoch);
    activeFolderSeenRef.current.id = activeFolderId;
    activeFolderSeenRef.current.epoch = nextEpoch;
  }
  const activeFolderEpoch = activeFolderSeenRef.current.epoch;
  const isFolderCollapsed = (folderId: string) => {
    const collapsedEpoch = collapsedFolders.get(folderId);
    if (collapsedEpoch === undefined) return false;
    const lastActiveEpoch = activeFolderSeenRef.current.lastSeenEpoch.get(folderId);
    return lastActiveEpoch === undefined || collapsedEpoch >= lastActiveEpoch;
  };

  const isManualSort = sortPreferences.sort === "manual";
  const sortedFolders = useMemo(
    () => sortFolders(folders, sortPreferences),
    [folders, sortPreferences],
  );
  const projectFolders = useMemo(
    () => sortedFolders.filter(folder => !folder.isDefaultWorkspace),
    [sortedFolders],
  );
  const defaultWorkspaceFolder = useMemo(
    () => sortedFolders.find(folder => folder.isDefaultWorkspace),
    [sortedFolders],
  );
  const recentSessions = defaultWorkspaceFolder?.sessions ?? [];
  const mergedSessions = useMemo(
    () => (sortPreferences.organize === "merged" ? flattenSortedSessions(folders, sortPreferences) : []),
    [folders, sortPreferences],
  );

  useEffect(() => {
    if (searchOpen) searchReturnTarget.current = searchTriggerRef.current;
  }, [searchOpen]);

  useEffect(() => {
    if (!compact && folderFocusRequest.current) {
      folderTriggers.current.get(folderFocusRequest.current)?.focus();
      folderFocusRequest.current = null;
    }
  }, [compact]);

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
      const next = new Map(previous);
      if (open) next.delete(folderId);
      else next.set(folderId, activeFolderEpoch);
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

  function enableManualSort() {
    const currentMerged = flattenSortedSessions(folders, sortPreferences);
    updateSortPreferences(previous => {
      const nextSessionOrderByProject: Record<string, string[]> = { ...previous.sessionOrderByProject };
      for (const folder of sortedFolders) {
        if (!nextSessionOrderByProject[folder.id]?.length) {
          nextSessionOrderByProject[folder.id] = folder.sessions.map(session => session.id);
        }
      }
      return {
        ...previous,
        sort: "manual",
        projectOrder: previous.projectOrder.length > 0 ? previous.projectOrder : projectFolders.map(folder => folder.id),
        sessionOrderByProject: nextSessionOrderByProject,
        mergedSessionOrder: previous.mergedSessionOrder.length > 0
          ? previous.mergedSessionOrder
          : currentMerged.map(item => item.session.id),
      };
    });
  }

  function collapseAllProjects() {
    setCollapsedFolders(new Map(projectFolders.map(folder => [folder.id, activeFolderEpoch])));
  }

  function clearDragState() {
    setDragState(null);
    setDropIndicator(null);
  }

  function commitProjectReorder(sourceId: string, targetId: string, position: "before" | "after") {
    const currentIds = projectFolders.map(folder => folder.id);
    const nextOrder = reorderIds(currentIds, sourceId, targetId, position);
    updateSortPreferences(previous => ({ ...previous, sort: "manual", projectOrder: nextOrder }));
  }

  function commitSessionReorder(scope: string, sourceId: string, targetId: string, position: "before" | "after") {
    if (scope === "__merged__") {
      const currentIds = mergedSessions.map(item => item.session.id);
      const nextOrder = reorderIds(currentIds, sourceId, targetId, position);
      updateSortPreferences(previous => ({ ...previous, sort: "manual", mergedSessionOrder: nextOrder }));
      return;
    }
    const folder = sortedFolders.find(item => item.id === scope);
    if (!folder) return;
    const currentIds = folder.sessions.map(session => session.id);
    const nextOrder = reorderIds(currentIds, sourceId, targetId, position);
    updateSortPreferences(previous => ({
      ...previous,
      sort: "manual",
      sessionOrderByProject: { ...previous.sessionOrderByProject, [scope]: nextOrder },
    }));
  }

  function moveProjectByKey(folderId: string, delta: -1 | 1) {
    const currentIds = projectFolders.map(folder => folder.id);
    const nextOrder = moveIdByOffset(currentIds, folderId, delta);
    updateSortPreferences(previous => ({ ...previous, sort: "manual", projectOrder: nextOrder }));
  }

  function moveSessionByKey(scope: string, sessionId: string, delta: -1 | 1) {
    if (scope === "__merged__") {
      const currentIds = mergedSessions.map(item => item.session.id);
      const nextOrder = moveIdByOffset(currentIds, sessionId, delta);
      updateSortPreferences(previous => ({ ...previous, sort: "manual", mergedSessionOrder: nextOrder }));
      return;
    }
    const folder = sortedFolders.find(item => item.id === scope);
    if (!folder) return;
    const currentIds = folder.sessions.map(session => session.id);
    const nextOrder = moveIdByOffset(currentIds, sessionId, delta);
    updateSortPreferences(previous => ({
      ...previous,
      sort: "manual",
      sessionOrderByProject: { ...previous.sessionOrderByProject, [scope]: nextOrder },
    }));
  }

  function renderSessionItem(session: SessionFolder["sessions"][number], scope: string, projectName?: string) {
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
    const sessionActive = isSessionViewOpen && selectedSessionId === session.id;
    const isDragging = dragState?.kind === "session" && dragState.id === session.id && dragState.scope === scope;
    const dropPos = dropIndicator?.kind === "session" && dropIndicator.targetId === session.id && dropIndicator.scope === scope
      ? dropIndicator.position
      : null;
    return (
      <SidebarMenuSubItem
        key={session.id}
        draggable={isManualSort}
        onDragStart={(event) => {
          if (!isManualSort) return;
          event.stopPropagation();
          event.dataTransfer.effectAllowed = "move";
          event.dataTransfer.setData("text/plain", session.id);
          setDragState({ kind: "session", id: session.id, scope });
        }}
        onDragOver={(event) => {
          if (!isManualSort || dragState?.kind !== "session" || dragState.scope !== scope || dragState.id === session.id) return;
          event.preventDefault();
          event.stopPropagation();
          event.dataTransfer.dropEffect = "move";
          const rect = event.currentTarget.getBoundingClientRect();
          const position = event.clientY < rect.top + rect.height / 2 ? "before" : "after";
          setDropIndicator(previous =>
            previous?.kind === "session" && previous.targetId === session.id && previous.scope === scope && previous.position === position
              ? previous
              : { kind: "session", targetId: session.id, scope, position },
          );
        }}
        onDrop={(event) => {
          if (!isManualSort || dragState?.kind !== "session" || dragState.scope !== scope || dragState.id === session.id) return;
          event.preventDefault();
          event.stopPropagation();
          const rect = event.currentTarget.getBoundingClientRect();
          const position = event.clientY < rect.top + rect.height / 2 ? "before" : "after";
          commitSessionReorder(scope, dragState.id, session.id, position);
          clearDragState();
        }}
        onDragEnd={clearDragState}
        onKeyDown={(event) => {
          if (!isManualSort || !event.altKey) return;
          if (event.key === "ArrowUp") {
            event.preventDefault();
            moveSessionByKey(scope, session.id, -1);
          } else if (event.key === "ArrowDown") {
            event.preventDefault();
            moveSessionByKey(scope, session.id, 1);
          }
        }}
        className={cn("relative", isDragging && "opacity-45")}
      >
        {dropPos === "before" && <span aria-hidden="true" className="pointer-events-none absolute inset-x-2 top-0 z-10 h-0.5 rounded-full bg-foreground/70" />}
        <SessionNavItem session={session} active={sessionActive} disabled={creatingIds[session.id]}
          projectName={projectName} manualReorder={isManualSort}
          statusIndicator={statusKind ? (
            <span role="img"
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
            </span>
          ) : undefined}
          onSelect={() => { markRead(session.id); onSelectSession(session.id); setOpenMobile(false); }}
          onAddToCanvas={onAddToCanvas ? () => { markRead(session.id); onAddToCanvas(session.id); setOpenMobile(false); } : undefined}
          onRename={onRenameSession} onDelete={onDeleteSession} onFork={onForkSession} onExport={onExportSession} />
        {dropPos === "after" && <span aria-hidden="true" className="pointer-events-none absolute inset-x-2 bottom-0 z-10 h-0.5 rounded-full bg-foreground/70" />}
      </SidebarMenuSubItem>
    );
  }

  return (
    <>
    <Sidebar aria-label={t("workspace:sidebar")} variant="sidebar" collapsible="icon" className="workspace-sidebar">
      <SidebarHeader className="sidebar-drag-header gap-0 p-0">
        <div className={cn(
          "sidebar-brand-row flex h-11 min-w-0 items-center",
          compact
            ? "justify-center px-1.5"
            : "gap-2 px-(--sidebar-inset) @max-[200px]:gap-1.5 @max-[200px]:px-1.5",
        )}>
          {compact ? (
            <SidebarTrigger aria-label={t("workspace:toggleSidebar")} title={t("workspace:toggleSidebarHint")} className="rail-action shrink-0 text-(--sidebar-muted) hover:bg-(--sidebar-hover) hover:text-sidebar-accent-foreground" />
          ) : <>
            <img src="/icons/alphacode-32.png" srcSet="/icons/alphacode-32.png 1x, /icons/alphacode-64.png 2x, /icons/alphacode-128.png 4x" width={20} height={20} className="size-5 shrink-0 @max-[185px]:hidden" alt="" aria-hidden="true" draggable={false} />
            {/* i18next-instrument-ignore-next-line — Product name. */}
            <span className="min-w-0 truncate text-[0.875rem] leading-[1.3] font-semibold tracking-[-0.018em] text-foreground">AlphaCode</span>
            <div className="ms-auto flex shrink-0 items-center gap-0.5">
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button ref={searchTriggerRef} variant="ghost" size="icon-sm"
                    className={cn(
                      "shrink-0 text-(--sidebar-muted) hover:bg-(--sidebar-hover) hover:text-sidebar-accent-foreground",
                      searchOpen && "bg-(--sidebar-hover) text-sidebar-accent-foreground",
                    )}
                    aria-label={t("sessions:search")} aria-haspopup="dialog" aria-expanded={searchOpen}
                    onClick={() => setSearchOpen(true)}>
                    <Search aria-hidden="true" />
                  </Button>
                </TooltipTrigger>
                <TooltipContent side="bottom" className="flex items-center gap-1.5">
                  <span>{t("sessions:search")}</span>
                  <kbd className="rounded bg-background/15 px-1.5 py-0.5 font-sans text-[0.6875rem] leading-none font-medium text-background/90">{searchShortcut}</kbd>
                </TooltipContent>
              </Tooltip>
              {isMobile ? <Button variant="ghost" size="icon-sm" className="shrink-0 text-(--sidebar-muted) hover:bg-(--sidebar-hover) hover:text-sidebar-accent-foreground" aria-label={t("workspace:closeSidebar")} onClick={() => setOpenMobile(false)}>
                <X aria-hidden="true" />
              </Button> : <SidebarTrigger aria-label={t("workspace:toggleSidebar")} title={t("workspace:toggleSidebarHint")} className="shrink-0 text-(--sidebar-muted) hover:bg-(--sidebar-hover) hover:text-sidebar-accent-foreground" />}
            </div>
          </>}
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
          </TooltipTrigger><TooltipContent side="right" className="flex items-center gap-1.5">
            <span>{t("sessions:search")}</span>
            <kbd className="rounded bg-background/15 px-1.5 py-0.5 font-sans text-[0.6875rem] leading-none font-medium text-background/90">{searchShortcut}</kbd>
          </TooltipContent></Tooltip>
          {onOpenSkills && <Tooltip><TooltipTrigger asChild>
            <Button variant="ghost" size="icon" className="rail-action hover:bg-(--sidebar-hover) hover:text-sidebar-accent-foreground" aria-label={t("skills:plugins.navTitle")} aria-current={skillsActive ? "page" : undefined} onClick={onOpenSkills}><Blocks aria-hidden="true" /></Button>
          </TooltipTrigger><TooltipContent side="right">{t("skills:plugins.navTitle")}</TooltipContent></Tooltip>}
        </SidebarHeader>
        <SidebarContent className="items-center gap-1.5 px-1.5 py-2.5 group-data-[collapsible=icon]:overflow-y-auto" style={{ scrollbarWidth: "none" }}>
          <div className="rail-divider" />
          <nav aria-label={t("workspace:folders")} className="flex flex-col gap-1.5">
            {(onOpenChannel || onOpenRaftChannel) && <Tooltip><TooltipTrigger asChild>
              <Button variant="ghost" size="icon" className="rail-action hover:bg-(--sidebar-hover) hover:text-sidebar-accent-foreground"
                aria-label={t("workspace:teamsTabChannels")}
                data-active={Boolean(activeChannelId || activeEmployeeId || activeRaftChannelId || channelsTasksActive || channelsActivityActive)}
                onClick={() => { setSidebarTab("channels"); onActivateChannels?.(); onActivateTeams?.(); setOpen(true); }}><Hash aria-hidden="true" /></Button>
            </TooltipTrigger><TooltipContent side="right">{t("workspace:teamsTabChannels")}</TooltipContent></Tooltip>}
            <Tooltip><TooltipTrigger asChild><Button variant="ghost" size="icon" className="rail-action hover:bg-(--sidebar-hover) hover:text-sidebar-accent-foreground" aria-label={t("workspace:createProject")} onClick={openProjectDialog}><Plus aria-hidden="true" /></Button></TooltipTrigger><TooltipContent side="right">{t("workspace:createProject")}</TooltipContent></Tooltip>
            {projectFolders.map(folder => <Tooltip key={folder.id}><TooltipTrigger asChild>
              <Button variant="ghost" size="icon" className="rail-action hover:bg-(--sidebar-hover) hover:text-sidebar-accent-foreground" aria-label={t("workspace:folder", { name: folder.name })} aria-expanded={false}
                data-active={(isSessionViewOpen && activeFolderId === folder.id) || projectSettingsActiveId === folder.id}
                onClick={() => { setSidebarTab("projects"); folderFocusRequest.current = folder.id; setFolderOpen(folder.id, true); setOpen(true); }}><Folder aria-hidden="true" /></Button>
            </TooltipTrigger><TooltipContent side="right">{folder.name}</TooltipContent></Tooltip>)}
            {error && <Tooltip><TooltipTrigger asChild>
              <Button variant="ghost" size="icon" className="rail-action hover:bg-(--sidebar-hover) hover:text-sidebar-accent-foreground" aria-label={t("sessions:retryList")} disabled={refreshing} onClick={onRefresh}><RefreshCw aria-hidden="true" /></Button>
            </TooltipTrigger><TooltipContent side="right">{t("sessions:retryList")}</TooltipContent></Tooltip>}
          </nav>
        </SidebarContent>
        <SidebarFooter className="items-center gap-1.5 px-1.5 py-2.5">
          {updateAvailableVersion && onOpenUpdateDialog && <Tooltip><TooltipTrigger asChild>
            <Button variant="ghost" size="icon"
              className="rail-action relative text-primary hover:bg-(--sidebar-hover) hover:text-primary"
              aria-label={t("workspace:update.sidebarButtonLabel", { version: updateAvailableVersion })}
              aria-haspopup="dialog"
              onClick={onOpenUpdateDialog}>
              <ArrowDownToLine aria-hidden="true" />
              <span aria-hidden="true" className="absolute end-1.5 top-1.5 size-1.5 rounded-full bg-primary" />
            </Button>
          </TooltipTrigger><TooltipContent side="right">{t("workspace:update.sidebarButtonLabel", { version: updateAvailableVersion })}</TooltipContent></Tooltip>}
          {onOpenShortcuts && <Tooltip><TooltipTrigger asChild>
            <Button variant="ghost" size="icon" className="rail-action hover:bg-(--sidebar-hover) hover:text-sidebar-accent-foreground" aria-label={t("workspace:shortcuts.title")} aria-haspopup="dialog" aria-expanded={Boolean(shortcutsOpen)} onClick={onOpenShortcuts}><Keyboard aria-hidden="true" /></Button>
          </TooltipTrigger><TooltipContent side="right">{t("workspace:shortcuts.title")}</TooltipContent></Tooltip>}
          {onOpenUsage && <Tooltip><TooltipTrigger asChild>
            <Button variant="ghost" size="icon" className="rail-action hover:bg-(--sidebar-hover) hover:text-sidebar-accent-foreground" aria-label={t("workspace:usage.title")} aria-haspopup="dialog" aria-expanded={Boolean(usageOpen)} data-active={Boolean(usageOpen)} onClick={onOpenUsage}><BarChart3 aria-hidden="true" /></Button>
          </TooltipTrigger><TooltipContent side="right">{t("workspace:usage.title")}</TooltipContent></Tooltip>}
          {onToggleDesktopMode && <Tooltip><TooltipTrigger asChild>
            <Button variant="ghost" size="icon" className="rail-action hover:bg-(--sidebar-hover) hover:text-sidebar-accent-foreground" aria-label={desktopModeActive ? t("workspace:desktopModeDisable") : t("workspace:desktopModeEnable")} aria-pressed={Boolean(desktopModeActive)} data-active={Boolean(desktopModeActive)} onClick={onToggleDesktopMode}><Monitor aria-hidden="true" /></Button>
          </TooltipTrigger><TooltipContent side="right">{desktopModeActive ? t("workspace:desktopModeDisable") : t("workspace:desktopModeTitle")}</TooltipContent></Tooltip>}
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
          {onOpenSkills && <Button variant="ghost" size="sm"
            className="sidebar-nav-link h-8.5 w-full justify-start gap-2.5 rounded-lg px-2.5 text-[0.8125rem] font-normal text-sidebar-foreground hover:bg-(--sidebar-hover) hover:text-sidebar-accent-foreground"
            aria-current={skillsActive ? "page" : undefined} onClick={() => { onOpenSkills(); setOpenMobile(false); }}>
            <Blocks className="size-icon text-(--sidebar-muted)" aria-hidden="true" /><span>{t("skills:plugins.navTitle")}</span>
          </Button>}
        </div>
      </SidebarHeader>
      <SidebarContent className="relative overflow-hidden pt-2.5">
        {(onOpenChannel || onOpenRaftChannel) && (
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
                onClick={() => { setSidebarTab("channels"); onActivateChannels?.(); onActivateTeams?.(); }}
                className={cn(
                  "flex h-6.5 items-center justify-center gap-1.5 rounded-[7px] text-xs font-medium transition-colors",
                  sidebarTab === "channels"
                    ? "bg-background text-foreground shadow-xs"
                    : "text-(--sidebar-muted) hover:text-sidebar-foreground",
                )}
              >
                <span>{t("workspace:teamsTabChannels")}</span>
                {((channelsState?.unreadActivityCount ?? 0) > 0 || (teamsState?.openPrCount ?? 0) > 0) && (
                  <span aria-hidden="true" className="size-1.5 rounded-full bg-status-success" />
                )}
              </button>
            </div>
          </div>
        )}
        <ScrollArea type="auto" className="sidebar-scroll-fade min-h-0 flex-1" viewportClassName="[&>div]:block!" scrollbarClassName="w-1.5 border-0">
        {sidebarTab === "channels" && onOpenRaftChannel ? (
          <SidebarGroup className="px-(--sidebar-inset) py-0 pb-6">
            <SidebarGroupContent className="space-y-4">
              {/* Top Utility Items (clean Raft-style navigation) */}
              <div className="space-y-0.5 pt-1">
                {onOpenChannelsActivity && (
                  <button
                    type="button"
                    onClick={() => { onOpenChannelsActivity(); setOpenMobile(false); }}
                    aria-current={channelsActivityActive ? "page" : undefined}
                    className="flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-[0.8125rem] text-sidebar-foreground transition-colors hover:bg-(--sidebar-hover) aria-[current=page]:bg-(--sidebar-hover) aria-[current=page]:font-semibold aria-[current=page]:text-sidebar-accent-foreground"
                  >
                    <span className="flex items-center gap-2.5">
                      <Bell className="size-3.5 text-(--sidebar-muted)" aria-hidden="true" />
                      <span>{t("channels:sidebar.activity")}</span>
                    </span>
                    {(channelsState?.unreadActivityCount ?? 0) > 0 && (
                      <span className="inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-primary px-1 font-mono text-[10px] font-semibold tabular-nums text-primary-foreground">
                        {channelsState!.unreadActivityCount}
                      </span>
                    )}
                  </button>
                )}
                {onOpenChannelsTasks && (
                  <button
                    type="button"
                    onClick={() => { onOpenChannelsTasks(); setOpenMobile(false); }}
                    aria-current={channelsTasksActive ? "page" : undefined}
                    className="flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-[0.8125rem] text-sidebar-foreground transition-colors hover:bg-(--sidebar-hover) aria-[current=page]:bg-(--sidebar-hover) aria-[current=page]:font-semibold aria-[current=page]:text-sidebar-accent-foreground"
                  >
                    <span className="flex items-center gap-2.5">
                      <KanbanSquare className="size-3.5 text-(--sidebar-muted)" aria-hidden="true" />
                      <span>{t("channels:sidebar.tasks")}</span>
                    </span>
                    {(channelsState?.tasks.length ?? 0) > 0 && (
                      <span className="rounded-full bg-(--sidebar-hover) px-1.5 font-mono text-[10px] tabular-nums text-(--sidebar-muted)">
                        {channelsState!.tasks.length}
                      </span>
                    )}
                  </button>
                )}
              </div>

              {/* Channels (Public # & Private 🔒) */}
              <div className="space-y-0.5">
                <div className="flex items-center justify-between px-2 py-1 text-[11px] font-medium text-(--sidebar-muted)">
                  <button
                    type="button"
                    onClick={() => setChannelsSectionOpen(v => !v)}
                    className="inline-flex items-center gap-1 transition-colors hover:text-sidebar-foreground"
                  >
                    {channelsSectionOpen ? <ChevronDown className="size-3" aria-hidden="true" /> : <ChevronRight className="size-3" aria-hidden="true" />}
                    <span>{t("channels:sidebar.channels")}</span>
                    <span className="font-mono text-[10px] tabular-nums opacity-70">{channelsState?.channels.length ?? 0}</span>
                  </button>
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    className="size-5 text-(--sidebar-muted) hover:bg-(--sidebar-hover) hover:text-sidebar-accent-foreground"
                    aria-label={t("channels:sidebar.createChannel")}
                    title={t("channels:sidebar.createChannel")}
                    onClick={() => setCreateRaftChannelOpen(true)}
                  >
                    <Plus className="size-3" aria-hidden="true" />
                  </Button>
                </div>
                {channelsSectionOpen && (channelsState?.channels ?? []).map(ch => (
                  <div key={ch.id} className="group/ch relative flex items-center">
                    <button
                      type="button"
                      onClick={() => { onOpenRaftChannel(ch.id); setOpenMobile(false); }}
                      aria-current={activeRaftChannelId === ch.id ? "page" : undefined}
                      className={cn(
                        "flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-[0.8125rem] text-sidebar-foreground transition-colors hover:bg-(--sidebar-hover) aria-[current=page]:bg-(--sidebar-hover) aria-[current=page]:font-semibold aria-[current=page]:text-sidebar-accent-foreground",
                        ch.id !== "all" && onDeleteRaftChannel && "pe-8",
                      )}
                    >
                      <span className="flex min-w-0 flex-1 items-center gap-2">
                        {ch.kind === "private" ? (
                          <Lock className="size-3.5 shrink-0 text-(--sidebar-muted)" aria-hidden="true" />
                        ) : (
                          <Hash className="size-3.5 shrink-0 text-(--sidebar-muted)" aria-hidden="true" />
                        )}
                        <span className="truncate">{ch.title}</span>
                      </span>
                      {ch.unreadCount > 0 && (
                        <span className="inline-flex h-4 min-w-4 shrink-0 items-center justify-center rounded-full bg-primary px-1 font-mono text-[10px] font-semibold tabular-nums text-primary-foreground group-hover/ch:opacity-0">
                          {ch.unreadCount}
                        </span>
                      )}
                    </button>
                    {ch.id !== "all" && onDeleteRaftChannel && (
                      <button
                        type="button"
                        aria-label={t("channels:sidebar.deleteChannelAria", { title: ch.title })}
                        onClick={e => { e.stopPropagation(); void onDeleteRaftChannel(ch.id); }}
                        className="absolute end-1.5 top-1/2 flex size-5.5 -translate-y-1/2 items-center justify-center rounded-md text-(--sidebar-muted) opacity-0 transition-opacity hover:bg-(--sidebar-hover) hover:text-destructive focus-visible:opacity-100 group-hover/ch:opacity-100"
                      >
                        <Trash2 aria-hidden="true" className="size-3" />
                      </button>
                    )}
                  </div>
                ))}
              </div>

              {/* Direct Messages & Persistent Peer Agents (Raft live status inline) */}
              <div className="space-y-0.5">
                <div className="flex items-center justify-between px-2 py-1 text-[11px] font-medium text-(--sidebar-muted)">
                  <button
                    type="button"
                    onClick={() => setDmsSectionOpen(v => !v)}
                    className="inline-flex items-center gap-1 transition-colors hover:text-sidebar-foreground"
                  >
                    {dmsSectionOpen ? <ChevronDown className="size-3" aria-hidden="true" /> : <ChevronRight className="size-3" aria-hidden="true" />}
                    <span>{t("channels:sidebar.directMessages")}</span>
                    <span className="font-mono text-[10px] tabular-nums opacity-70">{channelsState?.agents.length ?? 0}</span>
                  </button>
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    className="size-5 text-(--sidebar-muted) hover:bg-(--sidebar-hover) hover:text-sidebar-accent-foreground"
                    aria-label={t("channels:sidebar.createAgent")}
                    title={t("channels:sidebar.createAgent")}
                    onClick={() => setConnectAgentOpen(true)}
                  >
                    <Plus className="size-3" aria-hidden="true" />
                  </Button>
                </div>
                {dmsSectionOpen && (channelsState?.agents ?? []).map(ag => {
                  const runtimeShort = ag.runtime === "claude-code"
                    ? "Claude Code"
                    : ag.runtime === "codex"
                      ? "Codex"
                      : ag.runtime === "opencode"
                        ? "OpenCode"
                        : ag.runtime === "external"
                          ? t("channels:sidebar.runtimeExternal")
                          : "AlphaCode";
                  const roleTag = ag.isOnboarding ? t("channels:sidebar.onboardingPartner") : undefined;
                  const rightMeta = ag.presence === "working" && ag.statusText
                    ? ag.statusText
                    : ag.model
                      ? ag.model.split("/").pop() ?? ag.model
                      : runtimeShort;
                  return (
                    <button
                      key={ag.id}
                      type="button"
                      onClick={() => { onOpenRaftChannel(ag.dmChannelId); setOpenMobile(false); }}
                      aria-current={activeRaftChannelId === ag.dmChannelId ? "page" : undefined}
                      className="flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-[0.8125rem] text-sidebar-foreground transition-colors hover:bg-(--sidebar-hover) aria-[current=page]:bg-(--sidebar-hover) aria-[current=page]:font-semibold aria-[current=page]:text-sidebar-accent-foreground"
                    >
                      <span className="flex min-w-0 flex-1 items-center gap-2">
                        <ChannelAvatar kind="agent" seed={ag.handle} label={ag.displayName} presence={ag.presence} size="sm" />
                        <span className="shrink-0 truncate font-medium">{ag.displayName}</span>
                        {roleTag && (
                          <span className="min-w-0 truncate text-[11px] font-normal text-(--sidebar-muted)">
                            {roleTag}
                          </span>
                        )}
                      </span>
                      <span className="max-w-[110px] shrink-0 truncate font-mono text-[10px] font-normal text-(--sidebar-muted)">
                        {rightMeta}
                      </span>
                    </button>
                  );
                })}
              </div>
            </SidebarGroupContent>
          </SidebarGroup>
        ) : sidebarTab === "channels" && onOpenChannel ? (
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
            <div className="flex items-center gap-0.5">
              <DropdownMenu>
                <Tooltip>
                  <TooltipTrigger asChild>
                    <DropdownMenuTrigger asChild>
                      <Button
                        variant="ghost"
                        size="icon-sm"
                        className="text-(--sidebar-muted) hover:bg-(--sidebar-hover) hover:text-sidebar-accent-foreground data-[state=open]:bg-(--sidebar-hover) data-[state=open]:text-sidebar-accent-foreground"
                        aria-label={t("workspace:sidebarSort.title")}
                      >
                        <SlidersHorizontal className="size-3.5" aria-hidden="true" />
                      </Button>
                    </DropdownMenuTrigger>
                  </TooltipTrigger>
                  <TooltipContent side="bottom">{t("workspace:sidebarSort.title")}</TooltipContent>
                </Tooltip>
                <DropdownMenuContent
                  align="end"
                  sideOffset={6}
                  className="min-w-[184px] rounded-2xl border border-border/60 bg-popover p-1.5 shadow-[0_8px_28px_oklch(0_0_0/0.10),0_1px_4px_oklch(0_0_0/0.04)] dark:border-border/80 dark:shadow-[0_10px_32px_oklch(0_0_0/0.45)]"
                >
                  <DropdownMenuSub>
                    <DropdownMenuSubTrigger className="min-h-9 gap-2.5 rounded-[10px] px-2.5 py-1.5 text-[0.8125rem] font-normal text-foreground [&_svg:not([class*='text-'])]:text-foreground/80">
                      <PanelLeft className="size-4" aria-hidden="true" />
                      <span className="flex-1">{t("workspace:sidebarSort.organize")}</span>
                    </DropdownMenuSubTrigger>
                    <DropdownMenuPortal>
                      <DropdownMenuSubContent
                        sideOffset={6}
                        alignOffset={-6}
                        className="min-w-[172px] rounded-2xl border border-border/60 bg-popover p-1.5 shadow-[0_8px_28px_oklch(0_0_0/0.10),0_1px_4px_oklch(0_0_0/0.04)] dark:border-border/80 dark:shadow-[0_10px_32px_oklch(0_0_0/0.45)]"
                      >
                        <DropdownMenuItem
                          role="menuitemradio"
                          aria-checked={sortPreferences.organize === "projects"}
                          onSelect={() => updateSortPreferences({ organize: "projects" })}
                          className="min-h-9 gap-2.5 rounded-[10px] px-2.5 py-1.5 text-[0.8125rem] font-normal text-foreground [&_svg:not([class*='text-'])]:text-foreground/80"
                        >
                          <Folder className="size-4" aria-hidden="true" />
                          <span className="flex-1">{t("workspace:sidebarSort.organizeProjects")}</span>
                          {sortPreferences.organize === "projects"
                            ? <Check className="ms-auto size-4 text-foreground" aria-hidden="true" />
                            : <span className="ms-auto size-4" aria-hidden="true" />}
                        </DropdownMenuItem>
                        <DropdownMenuItem
                          role="menuitemradio"
                          aria-checked={sortPreferences.organize === "merged"}
                          onSelect={() => updateSortPreferences({ organize: "merged" })}
                          className="min-h-9 gap-2.5 rounded-[10px] px-2.5 py-1.5 text-[0.8125rem] font-normal text-foreground [&_svg:not([class*='text-'])]:text-foreground/80"
                        >
                          <List className="size-4" aria-hidden="true" />
                          <span className="flex-1">{t("workspace:sidebarSort.organizeMerged")}</span>
                          {sortPreferences.organize === "merged"
                            ? <Check className="ms-auto size-4 text-foreground" aria-hidden="true" />
                            : <span className="ms-auto size-4" aria-hidden="true" />}
                        </DropdownMenuItem>
                      </DropdownMenuSubContent>
                    </DropdownMenuPortal>
                  </DropdownMenuSub>
                  <DropdownMenuSub>
                    <DropdownMenuSubTrigger className="min-h-9 gap-2.5 rounded-[10px] px-2.5 py-1.5 text-[0.8125rem] font-normal text-foreground [&_svg:not([class*='text-'])]:text-foreground/80">
                      <ArrowDownUp className="size-4" aria-hidden="true" />
                      <span className="flex-1">{t("workspace:sidebarSort.sortChats")}</span>
                    </DropdownMenuSubTrigger>
                    <DropdownMenuPortal>
                      <DropdownMenuSubContent
                        sideOffset={6}
                        alignOffset={-6}
                        className="min-w-[172px] rounded-2xl border border-border/60 bg-popover p-1.5 shadow-[0_8px_28px_oklch(0_0_0/0.10),0_1px_4px_oklch(0_0_0/0.04)] dark:border-border/80 dark:shadow-[0_10px_32px_oklch(0_0_0/0.45)]"
                      >
                        <DropdownMenuItem
                          role="menuitemradio"
                          aria-checked={sortPreferences.sort === "updated"}
                          onSelect={() => updateSortPreferences({ sort: "updated" })}
                          className="min-h-9 gap-2.5 rounded-[10px] px-2.5 py-1.5 text-[0.8125rem] font-normal text-foreground [&_svg:not([class*='text-'])]:text-foreground/80"
                        >
                          <Calendar className="size-4" aria-hidden="true" />
                          <span className="flex-1">{t("workspace:sidebarSort.sortUpdated")}</span>
                          {sortPreferences.sort === "updated"
                            ? <Check className="ms-auto size-4 text-foreground" aria-hidden="true" />
                            : <span className="ms-auto size-4" aria-hidden="true" />}
                        </DropdownMenuItem>
                        <DropdownMenuItem
                          role="menuitemradio"
                          aria-checked={sortPreferences.sort === "manual"}
                          onSelect={enableManualSort}
                          className="min-h-9 gap-2.5 rounded-[10px] px-2.5 py-1.5 text-[0.8125rem] font-normal text-foreground [&_svg:not([class*='text-'])]:text-foreground/80"
                        >
                          <GripVertical className="size-4" aria-hidden="true" />
                          <span className="flex-1">{t("workspace:sidebarSort.sortManual")}</span>
                          {sortPreferences.sort === "manual"
                            ? <Check className="ms-auto size-4 text-foreground" aria-hidden="true" />
                            : <span className="ms-auto size-4" aria-hidden="true" />}
                        </DropdownMenuItem>
                      </DropdownMenuSubContent>
                    </DropdownMenuPortal>
                  </DropdownMenuSub>
                  <DropdownMenuSeparator className="mx-1.5 my-1.5 bg-border/60" />
                  <DropdownMenuItem
                    disabled={sortPreferences.organize !== "projects" || projectFolders.length === 0}
                    onSelect={collapseAllProjects}
                    className="min-h-9 gap-2.5 rounded-[10px] px-2.5 py-1.5 text-[0.8125rem] font-normal text-foreground [&_svg:not([class*='text-'])]:text-foreground/80"
                  >
                    <Minimize2 className="size-4" aria-hidden="true" />
                    <span className="flex-1">{t("workspace:sidebarSort.collapseAll")}</span>
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button data-create-project variant="ghost" size="icon-sm" className="text-(--sidebar-muted) hover:bg-(--sidebar-hover) hover:text-sidebar-accent-foreground" aria-label={t("workspace:createProject")} onClick={openProjectDialog}><Plus aria-hidden="true" /></Button>
                </TooltipTrigger>
                <TooltipContent side="bottom">{t("workspace:createProject")}</TooltipContent>
              </Tooltip>
            </div>
          </div>
          <SidebarGroupContent>
            {loading && <p role="status" className="px-2.5 py-5 text-xs text-(--sidebar-muted)">{t("sessions:loadingList")}</p>}
            {error && <div role="alert" className="space-y-2.5 rounded-xl border border-status-danger-border bg-status-danger-bg p-3 text-xs leading-[1.45]">
              <p className="text-status-danger">{sessionErrorMessage(t, error, "list")}</p>
              <Button variant="outline" size="sm" disabled={refreshing} onClick={onRefresh}>{t("sessions:retryList")}</Button>
            </div>}
            <nav aria-label={t("workspace:folders")}>
              {sortPreferences.organize === "merged" ? (
                <>
                  {mergedSessions.length > 0 && (
                    <div className="px-2.5 pt-0.5 pb-1 text-[0.75rem] font-medium text-(--sidebar-muted)">
                      {t(isManualSort ? "workspace:sidebarSort.sortManual" : "workspace:sidebarSort.recentSection")}
                    </div>
                  )}
                  <SidebarMenu className="gap-0.5">
                    {mergedSessions.map(({ session, folder }) => renderSessionItem(session, "__merged__", folder.isDefaultWorkspace ? undefined : folder.name))}
                  </SidebarMenu>
                  {!loading && !error && mergedSessions.length === 0 && <p role="status" className="px-2.5 py-5 text-xs leading-[1.5] text-(--sidebar-muted)">{t("workspace:emptyProjects")}</p>}
                </>
              ) : (
                <>
                  {projectFolders.length > 0 && (
                    <SidebarMenu className="gap-3">
                      {projectFolders.map((folder) => {
                        const folderOpen = !isFolderCollapsed(folder.id);
                        const isDraggingProject = dragState?.kind === "project" && dragState.id === folder.id;
                        const projectDropPos = dropIndicator?.kind === "project" && dropIndicator.targetId === folder.id
                          ? dropIndicator.position
                          : null;
                        return (
                        <Collapsible key={folder.id} asChild open={folderOpen}
                          onOpenChange={(open) => setFolderOpen(folder.id, open)}>
                          <SidebarMenuItem
                            className={cn("relative", isDraggingProject && "opacity-45")}
                            onDragOver={(event) => {
                              if (!isManualSort || dragState?.kind !== "project" || dragState.id === folder.id) return;
                              event.preventDefault();
                              event.dataTransfer.dropEffect = "move";
                              const rect = event.currentTarget.getBoundingClientRect();
                              const position = event.clientY < rect.top + rect.height / 2 ? "before" : "after";
                              setDropIndicator(previous =>
                                previous?.kind === "project" && previous.targetId === folder.id && previous.position === position
                                  ? previous
                                  : { kind: "project", targetId: folder.id, position },
                              );
                            }}
                            onDrop={(event) => {
                              if (!isManualSort || dragState?.kind !== "project" || dragState.id === folder.id) return;
                              event.preventDefault();
                              const rect = event.currentTarget.getBoundingClientRect();
                              const position = event.clientY < rect.top + rect.height / 2 ? "before" : "after";
                              commitProjectReorder(dragState.id, folder.id, position);
                              clearDragState();
                            }}
                          >
                            {projectDropPos === "before" && <span aria-hidden="true" className="pointer-events-none absolute inset-x-1 -top-1.5 z-10 h-0.5 rounded-full bg-foreground/70" />}
                            <div
                              draggable={isManualSort}
                              onDragStart={(event) => {
                                if (!isManualSort) return;
                                event.dataTransfer.effectAllowed = "move";
                                event.dataTransfer.setData("text/plain", folder.id);
                                setDragState({ kind: "project", id: folder.id });
                              }}
                              onDragEnd={clearDragState}
                              className="group/folder-header relative w-full"
                            >
                              <CollapsibleTrigger asChild>
                                <SidebarMenuButton ref={element => { if (element) folderTriggers.current.set(folder.id, element); else folderTriggers.current.delete(folder.id); }}
                                  title={folder.path} aria-label={t("workspace:folder", { name: folder.name })}
                                  onKeyDown={(event) => {
                                    if (!isManualSort || !event.altKey) return;
                                    if (event.key === "ArrowUp") {
                                      event.preventDefault();
                                      moveProjectByKey(folder.id, -1);
                                    } else if (event.key === "ArrowDown") {
                                      event.preventDefault();
                                      moveProjectByKey(folder.id, 1);
                                    }
                                  }}
                                  className={cn(
                                    "h-8 w-full gap-2 rounded-lg pe-14 ps-2.5 text-[0.75rem] text-(--sidebar-muted) transition-colors duration-100 ease-out hover:bg-(--sidebar-hover) hover:text-sidebar-accent-foreground group-hover/folder-header:bg-(--sidebar-hover) group-hover/folder-header:text-sidebar-accent-foreground md:h-7.5",
                                    isManualSort && "cursor-grab active:cursor-grabbing",
                                  )}>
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
                                {folder.sessions.map((session) => renderSessionItem(session, folder.id))}
                                {folder.sessions.length === 0 && <SidebarMenuSubItem className="py-1.5 pe-3 ps-8 text-xs text-(--sidebar-muted)/80">{t("sessions:none")}</SidebarMenuSubItem>}
                              </SidebarMenuSub>
                            </CollapsibleContent>
                            {projectDropPos === "after" && <span aria-hidden="true" className="pointer-events-none absolute inset-x-1 -bottom-1.5 z-10 h-0.5 rounded-full bg-foreground/70" />}
                          </SidebarMenuItem>
                        </Collapsible>
                        );
                      })}
                    </SidebarMenu>
                  )}
                  {defaultWorkspaceFolder && recentSessions.length > 0 && (
                    <section aria-label={t("workspace:sidebarSort.recentSection")} className={projectFolders.length > 0 ? "mt-4" : "mt-0.5"}>
                      <div className="mb-1 flex items-center justify-between gap-1.5">
                        <span className="flex h-7 items-center px-2.5 text-[0.75rem] font-medium text-(--sidebar-muted)">
                          {t("workspace:sidebarSort.recentSection")}
                        </span>
                        <Tooltip>
                          <TooltipTrigger asChild>
                            <Button variant="ghost" size="icon-sm"
                              className="text-(--sidebar-muted) hover:bg-(--sidebar-hover) hover:text-sidebar-accent-foreground"
                              aria-label={t("workspace:newConversation")}
                              onClick={() => startSession(defaultWorkspaceFolder.path ? defaultWorkspaceFolder.id : undefined)}>
                              <Plus aria-hidden="true" />
                            </Button>
                          </TooltipTrigger>
                          <TooltipContent side="bottom">{t("workspace:newConversation")}</TooltipContent>
                        </Tooltip>
                      </div>
                      <SidebarMenu className="gap-0.5">
                        {recentSessions.map((session) => renderSessionItem(session, defaultWorkspaceFolder.id))}
                      </SidebarMenu>
                    </section>
                  )}
                  {!loading && !error && projectFolders.length === 0 && recentSessions.length === 0 && <p role="status" className="px-2.5 py-5 text-xs leading-[1.5] text-(--sidebar-muted)">{t("workspace:emptyProjects")}</p>}
                </>
              )}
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
          {onToggleDesktopMode && <Tooltip><TooltipTrigger asChild>
            <Button variant="ghost" size="icon-sm"
              className={cn(
                "shrink-0 rounded-lg text-(--sidebar-muted) hover:bg-(--sidebar-hover) hover:text-sidebar-accent-foreground",
                desktopModeActive && "bg-(--sidebar-hover) text-sidebar-accent-foreground",
              )}
              aria-label={desktopModeActive ? t("workspace:desktopModeDisable") : t("workspace:desktopModeEnable")}
              aria-pressed={Boolean(desktopModeActive)}
              onClick={() => { onToggleDesktopMode(); setOpenMobile(false); }}>
              <Monitor className="size-icon" aria-hidden="true" />
            </Button>
          </TooltipTrigger><TooltipContent side="top">{desktopModeActive ? t("workspace:desktopModeDisable") : t("workspace:desktopModeTitle")}</TooltipContent></Tooltip>}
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
          {updateAvailableVersion && onOpenUpdateDialog && <Tooltip><TooltipTrigger asChild>
            <Button variant="ghost" size="icon-sm"
              className="relative shrink-0 rounded-lg text-primary hover:bg-(--sidebar-hover) hover:text-primary"
              aria-label={t("workspace:update.sidebarButtonLabel", { version: updateAvailableVersion })}
              aria-haspopup="dialog"
              onClick={() => { onOpenUpdateDialog(); setOpenMobile(false); }}>
              <ArrowDownToLine className="size-icon" aria-hidden="true" />
              <span aria-hidden="true" className="absolute end-1 top-1 size-1.5 rounded-full bg-primary" />
            </Button>
          </TooltipTrigger><TooltipContent side="top">{t("workspace:update.sidebarButtonLabel", { version: updateAvailableVersion })}</TooltipContent></Tooltip>}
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
    {createRaftChannelOpen && onOpenRaftChannel && (
      <CreateRaftChannelDialog
        open={createRaftChannelOpen}
        agents={channelsState?.agents ?? []}
        onClose={() => setCreateRaftChannelOpen(false)}
        onCreated={(ch, nextState) => {
          onChannelsStateChange?.(nextState);
          onOpenRaftChannel(ch.id);
          setOpenMobile(false);
        }}
      />
    )}
    {connectAgentOpen && onOpenRaftChannel && (
      <ConnectAgentDialog
        open={connectAgentOpen}
        runtimes={channelsState?.runtimes}
        onClose={() => setConnectAgentOpen(false)}
        onCreated={(ag, nextState) => {
          onChannelsStateChange?.(nextState);
          onOpenRaftChannel(ag.dmChannelId);
          setOpenMobile(false);
        }}
      />
    )}
    {deleteChannel && onDeleteChannel && <DeleteChannelDialog title={deleteChannel.title}
      onDelete={() => onDeleteChannel(deleteChannel.id)} onClose={() => setDeleteChannel(undefined)} />}
    {newChannelOpen && onOpenChannel && <NewChannelDialog
      projects={sortedFolders.map(f => ({ id: f.id, name: f.name }))}
      employees={teamsState?.employees ?? []}
      onCreated={room => {
        setNewChannelOpen(false);
        onOpenChannel(room.id);
        setOpenMobile(false);
      }}
      onClose={() => setNewChannelOpen(false)}
    />}
    <SessionSearch open={searchOpen} onOpenChange={setSearchOpen} folders={sortedFolders}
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
      onSelectSession={(id) => { markRead(id); onSelectSession(id); setOpenMobile(false); }}
      onCloseFocus={() => {
        const target = searchReturnTarget.current;
        if (target?.isConnected && !target.closest("[inert]") && (!isMobile || openMobile)) target.focus();
        else document.querySelector<HTMLButtonElement>('[data-slot="sidebar-trigger"]')?.focus();
      }} />
    </>
  );
}
