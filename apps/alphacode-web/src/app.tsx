import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { useQuery } from "@tanstack/react-query";
import { BrowserRouter, Navigate, Outlet, Route, Routes, useLocation, useMatch, useNavigate, useOutletContext, useParams, useSearchParams } from "react-router";
import { useTranslation } from "@/i18n/react";
import { SidebarInset, SidebarProvider, SidebarTrigger, useSidebar } from "@/components/ui/sidebar";
import { Skeleton } from "@/components/ui/skeleton";
import { DesktopTitlebar, type DesktopCommand } from "@/components/desktop-titlebar";
import { BootSplashGate, dismissBootSplash } from "@/components/boot-splash";
import { DesktopModeOrb } from "@/features/desktop/desktop-mode-orb";
import { AppUpdaterProvider, useAppUpdater } from "@/features/updates/app-updater-context";
import { AppUpdateBanner, AppUpdateDialog } from "@/features/updates/app-update-prompt";
import { ErrorBoundary } from "@/components/error-boundary";
import { HistoryNavigation } from "@/components/history-navigation";
import { KeyboardShortcutsDialog } from "@/components/keyboard-shortcuts-dialog";
import { useTheme, type ThemeMode } from "@/components/theme-provider";
import { hasOpenModalDialog, isEditableTarget, matchWorkspaceShortcut } from "@/lib/keyboard";
import { SessionSidebar } from "@/features/sessions/session-sidebar";
import { SessionPage } from "@/features/sessions/session-page";
import { SessionWorktreeBar } from "@/features/sessions/session-worktree-bar";
import { SessionExportDialog } from "@/features/sessions/session-export-dialog";
import { CreateProjectDialog } from "@/features/sessions/create-project-dialog";
import { type GitScope } from "@/features/sessions/git-api";
import { WorkspaceDiffSidebar } from "@/features/sessions/workspace-diff-sheet";
import { WorkspaceBrowserSidebar } from "@/features/sessions/workspace-browser-sidebar";
import { WorkspaceBackgroundTasksSidebar } from "@/features/sessions/workspace-background-tasks-sidebar";
import { detectSessionBrowserActivity } from "@/features/sessions/browser-api";
import { useSessionWorkspace, type SessionWorkspace } from "@/features/sessions/use-session-workspace";
import { SessionWorkspaceProvider, useSharedWorkspace } from "@/features/sessions/workspace-state";
import { useSessionNotifications } from "@/features/sessions/use-session-notifications";
import { useExperimentalFeatures } from "@/features/settings/experimental-features";
import { getProviderCatalog, providerCatalogQueryKey } from "@/features/settings/providers-api";
import { fetchAlfiSchedules, subscribeSchedules, type PersonalScheduleView } from "@/features/personal/api";
import { deleteTeamChannel, fetchTeamsState, subscribeTeamsState, type TeamsStateView } from "@/features/teams/api";
import { deleteChannelRoom, fetchChannelsState, subscribeChannelsState, type ChannelsStateView } from "@/features/channels/api";

const OnboardingLanding = lazy(() => import("@/features/onboarding/onboarding-landing").then(module => ({ default: module.OnboardingLanding })));

const AlfiPage = lazy(() => import("@/features/personal/alfi-page").then(module => ({ default: module.AlfiPage })));
const SchedulesPage = lazy(() => import("@/features/personal/schedules-page").then(module => ({ default: module.SchedulesPage })));
const ChannelPage = lazy(() => import("@/features/teams/channel-page").then(module => ({ default: module.ChannelPage })));
const EmployeeDmPage = lazy(() => import("@/features/teams/employee-dm-page").then(module => ({ default: module.EmployeeDmPage })));
const TasksKanbanPage = lazy(() => import("@/features/channels/tasks-kanban-page").then(module => ({ default: module.TasksKanbanPage })));
const ChannelsActivityPage = lazy(() => import("@/features/channels/activity-page").then(module => ({ default: module.ChannelsActivityPage })));
const ChannelWorkspacePage = lazy(() => import("@/features/channels/channel-workspace-page").then(module => ({ default: module.ChannelWorkspacePage })));
const PluginsHub = lazy(() => import("@/features/plugins/plugins-hub").then(module => ({ default: module.PluginsHub })));
const PluginDetailViewPage = lazy(() => import("@/features/plugins/plugin-detail").then(module => ({ default: module.PluginDetailPage })));
const SettingsPage = lazy(() => import("@/features/settings/settings-page").then(module => ({ default: module.SettingsPage })));
const ProjectSettingsPage = lazy(() => import("@/features/settings/project-settings-page").then(module => ({ default: module.ProjectSettingsPage })));
const UsageDialog = lazy(() => import("@/features/usage/usage-dialog").then(module => ({ default: module.UsageDialog })));

function PluginsPage({ defaultTab = "marketplace" }: { defaultTab?: "marketplace" | "skills" | "mcp" }) {
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const workspace = useOutletContext<SessionWorkspace>();
  const rawTab = searchParams.get("tab");
  const activeTab: "marketplace" | "skills" | "mcp" = rawTab === "skills" || rawTab === "mcp" || rawTab === "marketplace"
    ? rawTab
    : defaultTab;

  return (
    <PluginsHub
      activeTab={activeTab}
      onTabChange={next => {
        if (next === "marketplace") {
          setSearchParams({}, { replace: true });
        } else {
          setSearchParams({ tab: next }, { replace: true });
        }
      }}
      projectId={workspace.selectedFolder?.id}
      onOpenPlugin={pluginId => void navigate(`/plugins/${encodeURIComponent(pluginId)}`)}
      onUseSkill={(skillName, projectId) => {
        const sessionId = workspace.newSession(projectId) ?? workspace.newSession(workspace.selectedFolder?.id) ?? workspace.newSession();
        if (sessionId) workspace.updateDraft({ text: `/${skillName} ` }, sessionId);
      }}
    />
  );
}

function PluginDetailRoute() {
  const navigate = useNavigate();
  const { pluginId } = useParams();
  const workspace = useOutletContext<SessionWorkspace>();
  const decodedId = pluginId ? decodeURIComponent(pluginId) : "";
  return (
    <PluginDetailViewPage
      pluginId={decodedId}
      projectId={workspace.selectedFolder?.id}
      onBack={() => void navigate("/plugins")}
      onUsePrompt={prompt => {
        const sessionId = workspace.newSession(workspace.selectedFolder?.id) ?? workspace.newSession();
        if (sessionId) {
          if (prompt) workspace.updateDraft({ text: prompt }, sessionId);
          void navigate("/");
        }
      }}
      onUseSkill={skillName => {
        const sessionId = workspace.newSession(workspace.selectedFolder?.id) ?? workspace.newSession();
        if (sessionId) {
          workspace.updateDraft({ text: `/${skillName} ` }, sessionId);
          void navigate("/");
        }
      }}
    />
  );
}

function SchedulesRoute() {
  const navigate = useNavigate();
  const workspace = useOutletContext<SessionWorkspace>();
  return (
    <SchedulesPage
      defaultProjectId={workspace.selectedFolder?.id}
      onOpenSession={id => workspace.selectSession(id)}
      onOpenAlfi={() => void navigate("/alfi")}
      onDiagnoseSchedule={(prompt, projectId) => {
        const sessionId = workspace.newSession(projectId) ?? workspace.newSession(workspace.selectedFolder?.id) ?? workspace.newSession();
        if (sessionId) workspace.updateDraft({ text: prompt }, sessionId);
      }}
    />
  );
}

function WorkspaceCommandBridge({
  onCommand,
}: {
  onCommand: (command: DesktopCommand, toggleSidebar: () => void) => void;
}) {
  const { toggleSidebar } = useSidebar();
  const handlerRef = useRef(onCommand);
  const toggleRef = useRef(toggleSidebar);
  useEffect(() => { handlerRef.current = onCommand; }, [onCommand]);
  useEffect(() => { toggleRef.current = toggleSidebar; }, [toggleSidebar]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const action = matchWorkspaceShortcut(event, {
        inEditable: isEditableTarget(event.target),
        modalOpen: hasOpenModalDialog(),
      });
      if (!action) return;
      event.preventDefault();
      handlerRef.current(action, toggleRef.current);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  useEffect(() => {
    const unsubscribe = window.alphacodeDesktop?.onCommand?.(command => {
      handlerRef.current(command, toggleRef.current);
    });
    return () => { unsubscribe?.(); };
  }, []);

  return null;
}

const NEXT_THEME: Record<ThemeMode, ThemeMode> = {
  system: "light",
  light: "dark",
  dark: "system",
};

function WorkspaceLayout() {
  const { t } = useTranslation();
  const { theme, setTheme } = useTheme();
  const updater = useAppUpdater();
  const workspace = useSessionWorkspace();
  const { visibleSessionIds } = useSharedWorkspace();
  useSessionNotifications();
  const location = useLocation();
  const currentPath = useRef(location.pathname);
  useEffect(() => { currentPath.current = location.pathname; }, [location.pathname]);
  const experiments = useExperimentalFeatures();
  const navigate = useNavigate();
  const alfiOpen = Boolean(useMatch("/alfi"));
  const schedulesOpen = Boolean(useMatch("/schedules"));
  const channelMatch = useMatch("/teams/channels/:roomId");
  const employeeMatch = useMatch("/teams/employees/:employeeId");
  const activeChannelId = channelMatch?.params.roomId || undefined;
  const activeEmployeeId = employeeMatch?.params.employeeId || undefined;
  const raftRoomMatch = useMatch("/channels/rooms/:channelId");
  const activeRaftChannelId = raftRoomMatch?.params.channelId ? decodeURIComponent(raftRoomMatch.params.channelId) : undefined;
  const channelsTasksOpen = Boolean(useMatch("/channels/tasks"));
  const channelsActivityOpen = Boolean(useMatch("/channels/activity"));
  const channelsOpen = Boolean(activeRaftChannelId || channelsTasksOpen || channelsActivityOpen);
  const teamOpen = Boolean(activeChannelId || activeEmployeeId || channelsOpen);
  const settingsOpen = Boolean(useMatch("/settings"));
  const projectSettingsMatch = useMatch("/projects/:projectId/settings");
  const activeProjectSettingsId = projectSettingsMatch?.params.projectId
    ? decodeURIComponent(projectSettingsMatch.params.projectId)
    : undefined;
  const projectSettingsOpen = Boolean(activeProjectSettingsId);
  const skillsOpen = Boolean(useMatch("/skills"));
  const pluginsRootOpen = Boolean(useMatch("/plugins"));
  const pluginDetailMatch = useMatch("/plugins/:pluginId");
  const activePluginDetailId = pluginDetailMatch?.params.pluginId
    ? decodeURIComponent(pluginDetailMatch.params.pluginId)
    : undefined;
  const pluginsOpen = Boolean(pluginsRootOpen || activePluginDetailId || skillsOpen);
  const sessionOpen = !alfiOpen && !schedulesOpen && !teamOpen && !settingsOpen && !projectSettingsOpen && !pluginsOpen;
  const canvasOpen = sessionOpen;
  const contentId = alfiOpen ? "alfi-content" : schedulesOpen ? "schedules-content" : channelsTasksOpen ? "channels-tasks-content" : channelsActivityOpen ? "channels-activity-content" : activeRaftChannelId ? "channel-workspace-content" : activeChannelId ? "channel-content" : activeEmployeeId ? "dm-content" : settingsOpen ? "settings-content" : projectSettingsOpen ? "project-settings-content" : pluginsOpen ? "plugins-content" : "session-content";
  const { folders, selectedFolder, selectedSession, selectedSessionId } = workspace;
  const activeProjectSettingsFolder = activeProjectSettingsId
    ? folders.find(item => item.id === activeProjectSettingsId)
    : undefined;
  const [teamsState, setTeamsState] = useState<TeamsStateView | null>(null);
  const [teamsRequested, setTeamsRequested] = useState(false);
  const [channelsState, setChannelsState] = useState<ChannelsStateView | null>(null);
  const [channelsRequested, setChannelsRequested] = useState(false);
  const [scheduleItems, setScheduleItems] = useState<PersonalScheduleView[]>([]);
  const schedulesSubRef = useRef<(() => void) | null>(null);
  const channelsSubRef = useRef<(() => void) | null>(null);
  const teamsSubRef = useRef<(() => void) | null>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [usageOpen, setUsageOpen] = useState(false);
  const [desktopModeOpen, setDesktopModeOpen] = useState(false);
  const [statusAnnouncement, setStatusAnnouncement] = useState("");

  useEffect(() => {
    const unsubscribe = window.alphacodeDesktop?.onDesktopModeChange?.(active => {
      setDesktopModeOpen(active);
    });
    return () => { unsubscribe?.(); };
  }, []);

  const toggleDesktopMode = useCallback(() => {
    const desktop = window.alphacodeDesktop;
    if (desktop?.enterDesktopMode && desktop?.exitDesktopMode) {
      if (desktopModeOpen) {
        void desktop.exitDesktopMode().then(active => setDesktopModeOpen(active)).catch(() => undefined);
      } else {
        void desktop.enterDesktopMode().then(active => setDesktopModeOpen(active)).catch(() => undefined);
      }
      return;
    }
    setDesktopModeOpen(prev => !prev);
  }, [desktopModeOpen]);
  const providerCatalogQuery = useQuery({
    queryKey: providerCatalogQueryKey,
    queryFn: ({ signal }) => getProviderCatalog(signal),
    retry: false,
    staleTime: 60_000,
  });

  const schedulesNeeded = schedulesOpen || alfiOpen;
  useEffect(() => {
    if (!schedulesNeeded || schedulesSubRef.current) return;
    const controller = new AbortController();
    let active = true;
    void fetchAlfiSchedules()
      .then(result => {
        if (!active) return;
        setScheduleItems(result.schedules);
        return subscribeSchedules(snapshot => {
          if (active) setScheduleItems(snapshot.schedules);
        }, controller.signal);
      })
      .catch(() => undefined);
    schedulesSubRef.current = () => {
      active = false;
      controller.abort();
    };
  }, [schedulesNeeded]);

  const activeScheduleCount = scheduleItems.filter(item => item.enabled).length;
  const runningScheduleCount = scheduleItems.filter(item => item.running).length;

  const channelsNeeded = channelsRequested || channelsOpen;
  useEffect(() => {
    if (!channelsNeeded || channelsSubRef.current) return;
    let active = true;
    void fetchChannelsState().then(data => { if (active) setChannelsState(data); }).catch(() => undefined);
    const unsub = subscribeChannelsState(snapshot => { if (active) setChannelsState(snapshot); });
    channelsSubRef.current = () => {
      active = false;
      unsub();
    };
  }, [channelsNeeded]);

  const teamsNeeded = teamsRequested || Boolean(activeChannelId || activeEmployeeId);
  useEffect(() => {
    if (!teamsNeeded || teamsSubRef.current) return;
    let active = true;
    void fetchTeamsState().then(data => { if (active) setTeamsState(data); }).catch(() => undefined);
    const unsub = subscribeTeamsState(snapshot => { if (active) setTeamsState(snapshot); });
    teamsSubRef.current = () => {
      active = false;
      unsub();
    };
  }, [teamsNeeded]);

  useEffect(() => () => {
    schedulesSubRef.current?.();
    schedulesSubRef.current = null;
    channelsSubRef.current?.();
    channelsSubRef.current = null;
    teamsSubRef.current?.();
    teamsSubRef.current = null;
  }, []);

  // Keep document.title synchronized with client-side route & session transitions (better-accessibility).
  useEffect(() => {
    const viewTitle = alfiOpen
      ? t("workspace:alfi")
      : schedulesOpen
        ? t("workspace:schedulesTitle")
      : teamOpen
        ? t("workspace:teamsTabChannels")
      : settingsOpen
      ? t("settings:title")
      : projectSettingsOpen
        ? `${activeProjectSettingsFolder?.name ?? activeProjectSettingsId} · ${t("settings:projectPage.title")}`
      : activePluginDetailId
        ? `${activePluginDetailId} · ${t("skills:plugins.navTitle")}`
      : pluginsOpen
        ? t("skills:plugins.navTitle")
        : workspace.isWelcome
          ? t("workspace:title")
          : selectedSession?.title?.trim() || t("sessions:new");
    document.title = `${viewTitle} · AlphaCode`;
  }, [alfiOpen, schedulesOpen, teamOpen, settingsOpen, projectSettingsOpen, activeProjectSettingsFolder?.name, activeProjectSettingsId, activePluginDetailId, pluginsOpen, workspace.isWelcome, selectedSession?.title, t]);

  const openPage = useCallback((pathname: "/alfi" | "/schedules" | "/settings" | "/skills" | "/plugins" | `/plugins/${string}` | `/settings?section=${string}` | `/projects/${string}/settings`) => {
    if (`${location.pathname}${location.search}` !== pathname) {
      void navigate(pathname, { state: { sessionId: selectedSessionId, sessionLocal: workspace.isLocal } });
    }
  }, [location.pathname, location.search, navigate, selectedSessionId, workspace.isLocal]);
  const returnToSession = useCallback(() => workspace.selectSession(selectedSessionId), [workspace, selectedSessionId]);
  const gitScope = useMemo<GitScope | undefined>(
    () => (!workspace.isLocal ? { kind: "session", id: selectedSessionId } : undefined),
    [workspace.isLocal, selectedSessionId],
  );

  const toggleDiff = useCallback(() => {
    if (!gitScope) return;
    if (!sessionOpen) returnToSession();
    workspace.setDiffSheetOpen(open => {
      const next = !open;
      if (next) {
        workspace.setBrowserSheetOpen(false);
        workspace.setBackgroundTasksSheetOpen(false);
      }
      return next;
    });
  }, [gitScope, sessionOpen, returnToSession, workspace]);

  // Auto-open the live browser sidebar the first time a session runs an agent-browser command.
  const activeBrowserCommand = detectSessionBrowserActivity(workspace.history.data?.state.messages).runningCommand;
  useEffect(() => {
    if (!sessionOpen || workspace.isLocal || !selectedSessionId || !activeBrowserCommand) return;
    if (workspace.browserSheetOpen || workspace.isBrowserAutoOpenDismissed(selectedSessionId)) return;
    workspace.setDiffSheetOpen(false);
    workspace.setBackgroundTasksSheetOpen(false);
    workspace.setBrowserSheetOpen(true);
  }, [sessionOpen, workspace, selectedSessionId, activeBrowserCommand]);

  const cycleTheme = useCallback(() => {
    const next = NEXT_THEME[theme];
    setTheme(next);
    const label = next === "dark"
      ? t("sessions:paletteThemeDark")
      : next === "light"
        ? t("sessions:paletteThemeLight")
        : t("sessions:paletteThemeSystem");
    setStatusAnnouncement(t("workspace:themeSwitched", { mode: label }));
  }, [theme, setTheme, t]);

  const handleWorkspaceCommand = useCallback((command: DesktopCommand, toggleSidebar: () => void) => {
    switch (command) {
      case "command-palette":
        setShortcutsOpen(false);
        setSearchOpen(prev => !prev);
        break;
      case "keyboard-shortcuts":
        setSearchOpen(false);
        setShortcutsOpen(prev => !prev);
        break;
      case "new-chat":
        setSearchOpen(false);
        setShortcutsOpen(false);
        workspace.newSession(selectedFolder?.id);
        break;
      case "new-worktree-chat":
        setSearchOpen(false);
        setShortcutsOpen(false);
        if (selectedFolder?.id) void workspace.newWorktreeSession(selectedFolder.id);
        break;
      case "open-project":
        setSearchOpen(false);
        setShortcutsOpen(false);
        workspace.setProjectDialogOpen(true);
        break;
      case "toggle-sidebar":
        toggleSidebar();
        break;
      case "toggle-diff":
        setSearchOpen(false);
        setShortcutsOpen(false);
        toggleDiff();
        break;
      case "open-settings":
        setSearchOpen(false);
        setShortcutsOpen(false);
        openPage("/settings");
        break;
      case "open-skills":
        setSearchOpen(false);
        setShortcutsOpen(false);
        openPage("/plugins");
        break;
      case "open-alfi":
        setSearchOpen(false);
        setShortcutsOpen(false);
        openPage("/alfi");
        break;
      case "open-schedules":
        setSearchOpen(false);
        setShortcutsOpen(false);
        openPage("/schedules");
        break;
      case "check-for-updates":
        setSearchOpen(false);
        setShortcutsOpen(false);
        updater.setDialogOpen(true);
        break;
    }
  }, [workspace, selectedFolder?.id, toggleDiff, openPage, updater]);

  const bootReady = !providerCatalogQuery.isPending && !workspace.index.isPending && !workspace.projects.isPending;

  if (providerCatalogQuery.data?.needsOnboarding === true && !settingsOpen) {
    return (
      <ErrorBoundary variant="app" scope="onboarding">
        <BootSplashGate ready={bootReady} />
        <Suspense fallback={<div role="status" aria-label={t("common:loading")} className="flex min-h-dvh items-center justify-center p-6"><Skeleton className="h-8 w-40 rounded-md" /></div>}>
          <OnboardingLanding />
        </Suspense>
      </ErrorBoundary>
    );
  }

  return <SidebarProvider mobileMode="inline" className="workspace-shell h-dvh min-h-0 overflow-hidden"
    style={{ "--sidebar-width": "var(--workspace-sidebar-width, 16.5rem)", "--sidebar-width-icon": "3.5rem" } as CSSProperties}>
    <BootSplashGate ready={bootReady} />
    <WorkspaceCommandBridge onCommand={handleWorkspaceCommand} />
    <div role="status" aria-live="polite" className="sr-only">{statusAnnouncement}</div>
    <a href={`#${contentId}`} onClick={event => { event.preventDefault(); document.getElementById(contentId)?.focus(); }}
      className="sr-only z-50 rounded-lg bg-background px-3 py-2 text-xs font-medium shadow-(--shadow-overlay) focus:not-sr-only focus:fixed focus:top-2 focus:start-2">
      {sessionOpen ? t("sessions:skip") : t("common:skipContent")}</a>
    <ErrorBoundary variant="panel" scope="sidebar" className="m-2 w-60 shrink-0 self-start">
      <SessionSidebar
        folders={folders} selectedSessionId={selectedSessionId} openSessionIds={visibleSessionIds} onSelectSession={id => workspace.selectSession(id)} onNewSession={id => workspace.newSession(id)}
        onNewWorktreeSession={id => workspace.newWorktreeSession(id)}
        selectedFolderId={selectedFolder?.id} onCreateProject={() => workspace.setProjectDialogOpen(true)} onDeleteProject={workspace.removeProject}
        onOpenProjectSettings={id => openPage(`/projects/${encodeURIComponent(id)}/settings`)}
        projectSettingsActiveId={activeProjectSettingsId}
        onRenameSession={workspace.renameSession} onDeleteSession={workspace.deleteSession} onForkSession={id => workspace.forkSession(id)} onExportSession={id => workspace.setExportSessionId(id)} creatingIds={workspace.creatingIds}
        onOpenAlfi={() => openPage("/alfi")} alfiActive={alfiOpen}
        onOpenSchedules={() => openPage("/schedules")} schedulesActive={schedulesOpen}
        activeScheduleCount={activeScheduleCount}
        runningScheduleCount={runningScheduleCount}
        teamsState={teamsState}
        activeChannelId={activeChannelId}
        activeEmployeeId={activeEmployeeId}
        onActivateTeams={() => setTeamsRequested(true)}
        onOpenChannel={roomId => void navigate(`/teams/channels/${encodeURIComponent(roomId)}`)}
        onDeleteChannel={async roomId => {
          await deleteTeamChannel(roomId);
          if (currentPath.current === `/teams/channels/${encodeURIComponent(roomId)}`) {
            void navigate("/channels/tasks");
          }
        }}
        onOpenEmployee={employeeId => void navigate(`/teams/employees/${encodeURIComponent(employeeId)}`)}
        channelsState={channelsState}
        activeRaftChannelId={activeRaftChannelId}
        channelsTasksActive={channelsTasksOpen}
        channelsActivityActive={channelsActivityOpen}
        onActivateChannels={() => {
          setChannelsRequested(true);
          if (!channelsOpen) {
            const preferred = channelsState?.channels.find(c => c.id === "onboarding")
              ?? channelsState?.channels[0];
            void navigate(`/channels/rooms/${encodeURIComponent(preferred?.id ?? "onboarding")}`);
          }
        }}
        onOpenRaftChannel={chId => void navigate(`/channels/rooms/${encodeURIComponent(chId)}`)}
        onDeleteRaftChannel={async chId => {
          const res = await deleteChannelRoom(chId);
          setChannelsState(res.state);
          if (currentPath.current === `/channels/rooms/${encodeURIComponent(chId)}`) {
            void navigate("/channels/tasks");
          }
        }}
        onOpenChannelsTasks={() => void navigate("/channels/tasks")}
        onOpenChannelsActivity={() => void navigate("/channels/activity")}
        onChannelsStateChange={setChannelsState}
        onOpenSkills={() => openPage("/plugins")} skillsActive={pluginsOpen}
        onOpenSettings={() => openPage("/settings")} settingsActive={settingsOpen}
        onToggleDesktopMode={toggleDesktopMode}
        desktopModeActive={desktopModeOpen}
        onOpenUsage={() => { setSearchOpen(false); setShortcutsOpen(false); setUsageOpen(true); }}
        usageOpen={usageOpen}
        updateAvailableVersion={updater.hasAvailableUpdate ? updater.state?.latestVersion : undefined}
        onOpenUpdateDialog={updater.supported ? () => updater.setDialogOpen(true) : undefined}
        searchOpen={searchOpen}
        onSearchOpenChange={open => { if (open) setShortcutsOpen(false); setSearchOpen(open); }}
        shortcutsOpen={shortcutsOpen}
        onOpenShortcuts={() => { setSearchOpen(false); setShortcutsOpen(true); }}
        onToggleDiff={gitScope ? toggleDiff : undefined}
        onToggleBrowser={!workspace.isLocal && selectedSessionId ? () => {
          workspace.setBrowserSheetOpen(previous => {
            const next = !previous;
            if (next) {
              workspace.setDiffSheetOpen(false);
              workspace.setBackgroundTasksSheetOpen(false);
            } else {
              workspace.dismissBrowserAutoOpen(selectedSessionId);
            }
            return next;
          });
        } : undefined}
        onOpenSettingsSection={section => openPage(`/settings?section=${encodeURIComponent(section)}`)}
        onExportCurrentSession={!workspace.isLocal && selectedSessionId ? () => workspace.setExportSessionId(selectedSessionId) : undefined}
        onCycleTheme={cycleTheme}
        themeMode={theme}
        onAddToCanvas={id => { experiments.setAddition({ sessionId: id }); workspace.selectSession(selectedSessionId); }}
        loading={workspace.index.isPending && workspace.projects.isPending} error={workspace.index.error ?? workspace.projects.error} refreshing={workspace.index.isFetching || workspace.projects.isFetching}
        onRefresh={() => { void workspace.index.refetch(); void workspace.projects.refetch(); }} />
    </ErrorBoundary>
    <CreateProjectDialog
      open={workspace.projectDialogOpen}
      onOpenChange={workspace.setProjectDialogOpen}
      onCreate={workspace.addProject}
      existingPaths={workspace.projects.data?.map(project => project.workspaceRoot)}
    />
    <KeyboardShortcutsDialog open={shortcutsOpen} onOpenChange={setShortcutsOpen} />
    <AppUpdateBanner />
    <AppUpdateDialog />
    {usageOpen && (
      <ErrorBoundary variant="panel" scope="usage-dialog" resetKeys={[usageOpen]} onReset={() => setUsageOpen(false)} className="fixed right-4 bottom-4 z-50 max-w-sm shadow-lg">
        <Suspense fallback={null}>
          <UsageDialog
            open={usageOpen}
            onOpenChange={setUsageOpen}
          />
        </Suspense>
      </ErrorBoundary>
    )}
    {desktopModeOpen && !window.alphacodeDesktop?.enterDesktopMode && (
      <ErrorBoundary variant="panel" scope="desktop-mode-orb" resetKeys={[desktopModeOpen]} onReset={() => setDesktopModeOpen(false)} className="fixed top-4 left-1/2 z-50 max-w-sm -translate-x-1/2 shadow-lg">
        <DesktopModeOrb
          open={desktopModeOpen}
          onClose={() => setDesktopModeOpen(false)}
        />
      </ErrorBoundary>
    )}
    <ErrorBoundary variant="panel" scope="export-dialog" resetKeys={[workspace.exportSessionId]} onReset={() => workspace.setExportSessionId(undefined)} className="fixed right-4 bottom-4 z-50 max-w-sm shadow-lg">
      <SessionExportDialog
        sessionId={workspace.exportSessionId}
        sessionTitle={folders.flatMap(folder => folder.sessions).find(session => session.id === workspace.exportSessionId)?.title}
        onOpenChange={open => { if (!open) workspace.setExportSessionId(undefined); }}
      />
    </ErrorBoundary>
    <SidebarInset className="workspace-canvas min-h-0 min-w-0 overflow-hidden" data-docking={canvasOpen || undefined}>
      <header className="workspace-toolbar flex h-11 shrink-0 items-center gap-2 overflow-hidden px-3.5 sm:px-4">
        <SidebarTrigger mobileOnly aria-label={t("workspace:toggleSidebar")} title={t("workspace:toggleSidebarHint")} className="text-(--sidebar-muted) hover:bg-(--sidebar-hover) hover:text-sidebar-accent-foreground" />
        <HistoryNavigation />
        {(settingsOpen || projectSettingsOpen || pluginsOpen || schedulesOpen || alfiOpen) ? <>
          <span aria-hidden="true" className="select-none text-xs text-(--sidebar-muted)/50">/</span>
          <div className="flex min-w-0 flex-1 items-center gap-2 text-[0.8125rem] leading-[1.4]">
            {projectSettingsOpen ? (
              <>
                <span className="truncate text-muted-foreground">
                  {activeProjectSettingsFolder?.name ?? activeProjectSettingsId}
                </span>
                <span aria-hidden="true" className="select-none text-xs text-(--sidebar-muted)/50">/</span>
                <span className="truncate font-medium tracking-[-0.008em] text-foreground">
                  {t("settings:projectPage.title")}
                </span>
              </>
            ) : activePluginDetailId ? (
              <>
                <button
                  type="button"
                  onClick={() => openPage("/plugins")}
                  className="truncate text-muted-foreground transition-colors hover:text-foreground"
                >
                  {t("skills:plugins.navTitle")}
                </button>
                <span aria-hidden="true" className="select-none text-xs text-(--sidebar-muted)/50">/</span>
                <span className="truncate font-medium tracking-[-0.008em] text-foreground">
                  {({
                    figma: "Figma",
                    github: "GitHub",
                    linear: "Linear",
                    notion: "Notion",
                    playwright: "Playwright",
                    context7: "Context7",
                    sentry: "Sentry",
                  }[activePluginDetailId.toLowerCase()] ?? activePluginDetailId)}
                </span>
              </>
            ) : (
              <span className="truncate font-medium tracking-[-0.008em] text-foreground">
                {settingsOpen
                  ? t("settings:title")
                  : pluginsOpen
                    ? t("skills:plugins.navTitle")
                    : schedulesOpen
                      ? t("workspace:schedulesTitle")
                      : t("workspace:alfi")}
              </span>
            )}
          </div>
        </> : sessionOpen ? (
          <>
            {!workspace.isWelcome && (
              <div className="sr-only">
                <h1 id="session-title">{selectedSession?.title || t("sessions:new")}</h1>
              </div>
            )}
            {!workspace.isLocal && (workspace.history.data?.session.worktree ?? selectedSession?.worktree) ? (
              <SessionWorktreeBar
                sessionId={selectedSessionId}
                worktree={(workspace.history.data?.session.worktree ?? selectedSession?.worktree)!}
                busy={workspace.busy}
                onOpenDiff={() => workspace.setDiffSheetOpen(true)}
              />
            ) : null}
          </>
        ) : null}
      </header>
      <div className="workspace-surface flex min-h-0 flex-1 flex-row overflow-hidden" data-docking={canvasOpen || undefined}>
        <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
          <ErrorBoundary
            variant="page"
            scope={contentId}
            resetKeys={[location.pathname, location.search]}
            onGoHome={() => void navigate("/")}
          >
            <Suspense fallback={<div role="status" aria-label={t("common:loading")} className="space-y-3 p-6"><Skeleton className="h-5 w-24 rounded-md" /><Skeleton className="h-4 max-w-sm rounded-md" /></div>}>
              <Outlet context={workspace} />
            </Suspense>
          </ErrorBoundary>
        </div>
        <ErrorBoundary
          variant="panel"
          scope="diff-sidebar"
          resetKeys={[workspace.diffSheetOpen, gitScope?.id]}
          onReset={() => workspace.setDiffSheetOpen(false)}
          className="m-3 w-80 shrink-0 self-start"
        >
          <WorkspaceDiffSidebar
            open={sessionOpen && workspace.diffSheetOpen && Boolean(gitScope)}
            onClose={() => workspace.setDiffSheetOpen(false)}
            scope={gitScope}
            selectedPath={workspace.diffSelectedPath}
            onSelectPath={workspace.setDiffSelectedPath}
          />
        </ErrorBoundary>
        <ErrorBoundary
          variant="panel"
          scope="browser-sidebar"
          resetKeys={[workspace.browserSheetOpen, selectedSessionId]}
          onReset={() => workspace.setBrowserSheetOpen(false)}
          className="m-3 w-80 shrink-0 self-start"
        >
          <WorkspaceBrowserSidebar
            open={sessionOpen && workspace.browserSheetOpen && !workspace.isLocal && Boolean(selectedSessionId)}
            onClose={() => {
              if (selectedSessionId) workspace.dismissBrowserAutoOpen(selectedSessionId);
              workspace.setBrowserSheetOpen(false);
            }}
            sessionId={workspace.isLocal ? undefined : selectedSessionId}
            messages={workspace.history.data?.state.messages}
            busy={workspace.busy}
            onCancelRun={workspace.actions.cancel}
            canCancelRun={workspace.connected && !workspace.actions.controlling && Boolean(workspace.history.data?.requestId) && workspace.history.data?.state.phase !== "stopping"}
            onResumeAgent={prompt => { void workspace.send(prompt); }}
            canResumeAgent={workspace.connected && !workspace.actions.pending && !workspace.actions.controlling && Boolean(workspace.history.data?.state.canSend)}
          />
        </ErrorBoundary>
        <ErrorBoundary
          variant="panel"
          scope="background-tasks-sidebar"
          resetKeys={[workspace.backgroundTasksSheetOpen, selectedSessionId]}
          onReset={() => workspace.setBackgroundTasksSheetOpen(false)}
          className="m-3 w-80 shrink-0 self-start"
        >
          <WorkspaceBackgroundTasksSidebar
            open={sessionOpen && workspace.backgroundTasksSheetOpen && !workspace.isLocal && Boolean(selectedSessionId)}
            onClose={() => workspace.setBackgroundTasksSheetOpen(false)}
            sessionId={workspace.isLocal ? undefined : selectedSessionId}
            tasks={workspace.history.data?.state.backgroundTasks}
            selectedTaskId={workspace.selectedBackgroundTaskId}
            onSelectTask={workspace.setSelectedBackgroundTaskId}
          />
        </ErrorBoundary>
      </div>
    </SidebarInset>
  </SidebarProvider>;
}

function DesktopWidgetRoute() {
  useLayoutEffect(() => {
    const root = document.documentElement;
    root.dataset.desktopWidget = "true";
    root.style.colorScheme = "";
    dismissBootSplash();
    return () => {
      delete root.dataset.desktopWidget;
    };
  }, []);

  return (
    <ErrorBoundary variant="panel" scope="desktop-widget-route" onReset={() => { void window.alphacodeDesktop?.exitDesktopMode?.(); }}>
      <DesktopModeOrb
        open
        standalone
        onClose={() => { void window.alphacodeDesktop?.exitDesktopMode?.(); }}
      />
    </ErrorBoundary>
  );
}

export function App() {
  return (
    <ErrorBoundary variant="app" scope="app">
      <BrowserRouter useTransitions={false}>
        <Routes>
          <Route path="/desktop-widget" element={<DesktopWidgetRoute />} />
          <Route element={<><DesktopTitlebar /><ErrorBoundary variant="app" scope="workspace"><AppUpdaterProvider><SessionWorkspaceProvider><WorkspaceLayout /></SessionWorkspaceProvider></AppUpdaterProvider></ErrorBoundary></>}>
            <Route index element={<SessionPage />} />
            <Route path="alfi" element={<AlfiPage />} />
            <Route path="schedules" element={<SchedulesRoute />} />
            <Route path="channels/tasks" element={<TasksKanbanPage />} />
            <Route path="channels/activity" element={<ChannelsActivityPage />} />
            <Route path="channels/rooms/:channelId" element={<ChannelWorkspacePage />} />
            <Route path="teams/channels/:roomId" element={<ChannelPage />} />
            <Route path="teams/employees/:employeeId" element={<EmployeeDmPage />} />
            <Route path="settings" element={<SettingsPage />} />
            <Route path="projects/:projectId/settings" element={<ProjectSettingsPage />} />
            <Route path="plugins" element={<PluginsPage />} />
            <Route path="plugins/:pluginId" element={<PluginDetailRoute />} />
            <Route path="skills" element={<PluginsPage defaultTab="skills" />} />
            <Route path="*" element={<Navigate to="/" replace />} />
          </Route>
        </Routes>
      </BrowserRouter>
    </ErrorBoundary>
  );
}
