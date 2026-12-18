import { lazy, Suspense, useCallback, useEffect, useRef, useState, type CSSProperties } from "react";
import { useQuery } from "@tanstack/react-query";
import { BrowserRouter, Navigate, Outlet, Route, Routes, useLocation, useMatch, useNavigate, useOutletContext } from "react-router";
import { useTranslation } from "@/i18n/react";
import { SidebarInset, SidebarProvider, SidebarTrigger, useSidebar } from "@/components/ui/sidebar";
import { Skeleton } from "@/components/ui/skeleton";
import { DesktopTitlebar, type DesktopCommand } from "@/components/desktop-titlebar";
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
import { detectSessionBrowserActivity } from "@/features/sessions/browser-api";
import { useSessionWorkspace, type SessionWorkspace } from "@/features/sessions/use-session-workspace";
import { SessionWorkspaceProvider } from "@/features/sessions/workspace-state";
import { useSessionNotifications } from "@/features/sessions/use-session-notifications";
import { useExperimentalFeatures } from "@/features/settings/experimental-features";
import { getProviderCatalog, providerCatalogQueryKey } from "@/features/settings/providers-api";
import { fetchAlfiSchedules, subscribeSchedules, type PersonalScheduleView } from "@/features/personal/api";
import { deleteTeamChannel, fetchTeamsState, subscribeTeamsState, type TeamsStateView } from "@/features/teams/api";

const OnboardingLanding = lazy(() => import("@/features/onboarding/onboarding-landing").then(module => ({ default: module.OnboardingLanding })));

const AlfiPage = lazy(() => import("@/features/personal/alfi-page").then(module => ({ default: module.AlfiPage })));
const SchedulesPage = lazy(() => import("@/features/personal/schedules-page").then(module => ({ default: module.SchedulesPage })));
const ChannelPage = lazy(() => import("@/features/teams/channel-page").then(module => ({ default: module.ChannelPage })));
const EmployeeDmPage = lazy(() => import("@/features/teams/employee-dm-page").then(module => ({ default: module.EmployeeDmPage })));
const SkillsMarket = lazy(() => import("@/features/skills/skills-market").then(module => ({ default: module.SkillsMarket })));
const SettingsPage = lazy(() => import("@/features/settings/settings-page").then(module => ({ default: module.SettingsPage })));
const UsageDialog = lazy(() => import("@/features/usage/usage-dialog").then(module => ({ default: module.UsageDialog })));

function SkillsPage() {
  const workspace = useOutletContext<SessionWorkspace>();
  return <SkillsMarket initialProjectId={workspace.selectedFolder?.id} showHeader={false} />;
}

function SchedulesRoute() {
  const navigate = useNavigate();
  const workspace = useOutletContext<SessionWorkspace>();
  return (
    <SchedulesPage
      defaultProjectId={workspace.selectedFolder?.id}
      onOpenSession={id => workspace.selectSession(id)}
      onOpenAlfi={() => void navigate("/alfi")}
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
  const workspace = useSessionWorkspace();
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
  const activeChannelId = channelMatch?.params.roomId ? decodeURIComponent(channelMatch.params.roomId) : undefined;
  const activeEmployeeId = employeeMatch?.params.employeeId ? decodeURIComponent(employeeMatch.params.employeeId) : undefined;
  const teamOpen = Boolean(activeChannelId || activeEmployeeId);
  const settingsOpen = Boolean(useMatch("/settings"));
  const skillsOpen = Boolean(useMatch("/skills"));
  const sessionOpen = !alfiOpen && !schedulesOpen && !teamOpen && !settingsOpen && !skillsOpen;
  const canvasOpen = sessionOpen;
  const contentId = alfiOpen ? "alfi-content" : schedulesOpen ? "schedules-content" : activeChannelId ? "channel-content" : activeEmployeeId ? "dm-content" : settingsOpen ? "settings-content" : skillsOpen ? "skills-content" : "session-content";
  const { folders, selectedFolder, selectedSession, selectedSessionId } = workspace;
  const [teamsState, setTeamsState] = useState<TeamsStateView | null>(null);
  const [teamsSubscribed, setTeamsSubscribed] = useState(false);
  const [scheduleItems, setScheduleItems] = useState<PersonalScheduleView[]>([]);
  const [schedulesSubscribed, setSchedulesSubscribed] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [usageOpen, setUsageOpen] = useState(false);
  const [statusAnnouncement, setStatusAnnouncement] = useState("");
  const providerCatalogQuery = useQuery({
    queryKey: providerCatalogQueryKey,
    queryFn: ({ signal }) => getProviderCatalog(signal),
    retry: false,
    staleTime: 60_000,
  });

  useEffect(() => {
    if (schedulesOpen || alfiOpen) setSchedulesSubscribed(true);
  }, [schedulesOpen, alfiOpen]);

  useEffect(() => {
    if (!schedulesSubscribed) return;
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
    return () => {
      active = false;
      controller.abort();
    };
  }, [schedulesSubscribed]);

  const activeScheduleCount = scheduleItems.filter(item => item.enabled).length;
  const runningScheduleCount = scheduleItems.filter(item => item.running).length;

  useEffect(() => {
    if (teamOpen) setTeamsSubscribed(true);
  }, [teamOpen]);

  useEffect(() => {
    if (!teamsSubscribed) return;
    let active = true;
    void fetchTeamsState().then(data => { if (active) setTeamsState(data); }).catch(() => undefined);
    const unsub = subscribeTeamsState(snapshot => { if (active) setTeamsState(snapshot); });
    return () => {
      active = false;
      unsub();
    };
  }, [teamsSubscribed]);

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
      : skillsOpen
        ? t("skills:market.title")
        : workspace.isWelcome
          ? t("workspace:title")
          : selectedSession?.title?.trim() || t("sessions:new");
    document.title = `${viewTitle} · AlphaCode`;
  }, [alfiOpen, schedulesOpen, teamOpen, settingsOpen, skillsOpen, workspace.isWelcome, selectedSession?.title, t]);

  const openPage = useCallback((pathname: "/alfi" | "/schedules" | "/settings" | "/skills") => {
    if (location.pathname !== pathname) void navigate(pathname, { state: { sessionId: selectedSessionId, sessionLocal: workspace.isLocal } });
  }, [location.pathname, navigate, selectedSessionId, workspace.isLocal]);
  const returnToSession = useCallback(() => workspace.selectSession(selectedSessionId), [workspace, selectedSessionId]);
  const gitScope: GitScope | undefined = !workspace.isLocal
    ? { kind: "session", id: selectedSessionId }
    : (selectedFolder?.path ? { kind: "project", id: selectedFolder.id } : undefined);

  const toggleDiff = useCallback(() => {
    if (!gitScope) return;
    if (!sessionOpen) returnToSession();
    workspace.setDiffSheetOpen(open => {
      const next = !open;
      if (next) workspace.setBrowserSheetOpen(false);
      return next;
    });
  }, [gitScope, sessionOpen, returnToSession, workspace]);

  // Auto-open the live browser sidebar the first time a session runs an agent-browser command.
  const activeBrowserCommand = detectSessionBrowserActivity(workspace.history.data?.state.messages).runningCommand;
  useEffect(() => {
    if (!sessionOpen || workspace.isLocal || !selectedSessionId || !activeBrowserCommand) return;
    if (workspace.browserSheetOpen || workspace.isBrowserAutoOpenDismissed(selectedSessionId)) return;
    workspace.setDiffSheetOpen(false);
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
        openPage("/skills");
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
    }
  }, [workspace, selectedFolder?.id, toggleDiff, openPage]);

  if (providerCatalogQuery.data?.needsOnboarding === true && !settingsOpen) {
    return (
      <Suspense fallback={<div role="status" aria-label={t("common:loading")} className="flex min-h-dvh items-center justify-center p-6"><Skeleton className="h-8 w-40 rounded-md" /></div>}>
        <OnboardingLanding />
      </Suspense>
    );
  }

  return <SidebarProvider mobileMode="inline" className="workspace-shell h-dvh min-h-0 overflow-hidden"
    style={{ "--sidebar-width": "var(--workspace-sidebar-width, 16.5rem)", "--sidebar-width-icon": "3.5rem" } as CSSProperties}>
    <WorkspaceCommandBridge onCommand={handleWorkspaceCommand} />
    <div role="status" aria-live="polite" className="sr-only">{statusAnnouncement}</div>
    <a href={`#${contentId}`} onClick={event => { event.preventDefault(); document.getElementById(contentId)?.focus(); }}
      className="sr-only z-50 rounded-lg bg-background px-3 py-2 text-xs font-medium shadow-(--shadow-overlay) focus:not-sr-only focus:fixed focus:top-2 focus:start-2">
      {sessionOpen ? t("sessions:skip") : t("common:skipContent")}</a>
    <SessionSidebar
      folders={folders} selectedSessionId={selectedSessionId} onSelectSession={id => workspace.selectSession(id)} onNewSession={id => workspace.newSession(id)}
      onNewWorktreeSession={id => workspace.newWorktreeSession(id)}
      selectedFolderId={selectedFolder?.id} onCreateProject={() => workspace.setProjectDialogOpen(true)} onDeleteProject={workspace.removeProject}
      onRenameSession={workspace.renameSession} onDeleteSession={workspace.deleteSession} onForkSession={id => workspace.forkSession(id)} onExportSession={id => workspace.setExportSessionId(id)} creatingIds={workspace.creatingIds}
      onOpenAlfi={() => openPage("/alfi")} alfiActive={alfiOpen}
      onOpenSchedules={() => openPage("/schedules")} schedulesActive={schedulesOpen}
      activeScheduleCount={activeScheduleCount}
      runningScheduleCount={runningScheduleCount}
      teamsState={teamsState}
      activeChannelId={activeChannelId}
      activeEmployeeId={activeEmployeeId}
      onActivateTeams={() => setTeamsSubscribed(true)}
      onOpenChannel={roomId => void navigate(`/teams/channels/${encodeURIComponent(roomId)}`)}
      onDeleteChannel={async roomId => {
        await deleteTeamChannel(roomId);
        if (currentPath.current === `/teams/channels/${encodeURIComponent(roomId)}`) {
          void navigate("/alfi");
        }
      }}
      onOpenEmployee={employeeId => void navigate(`/teams/employees/${encodeURIComponent(employeeId)}`)}
      onOpenSkills={() => openPage("/skills")} skillsActive={skillsOpen}
      onOpenSettings={() => openPage("/settings")} settingsActive={settingsOpen}
      onOpenUsage={() => { setSearchOpen(false); setShortcutsOpen(false); setUsageOpen(true); }}
      usageOpen={usageOpen}
      searchOpen={searchOpen}
      onSearchOpenChange={open => { if (open) setShortcutsOpen(false); setSearchOpen(open); }}
      shortcutsOpen={shortcutsOpen}
      onOpenShortcuts={() => { setSearchOpen(false); setShortcutsOpen(true); }}
      onToggleDiff={gitScope ? toggleDiff : undefined}
      onExportCurrentSession={!workspace.isLocal && selectedSessionId ? () => workspace.setExportSessionId(selectedSessionId) : undefined}
      onCycleTheme={cycleTheme}
      themeMode={theme}
      onAddToCanvas={id => { experiments.setAddition({ sessionId: id }); workspace.selectSession(selectedSessionId); }}
      loading={workspace.index.isPending && workspace.projects.isPending} error={workspace.index.error ?? workspace.projects.error} refreshing={workspace.index.isFetching || workspace.projects.isFetching}
      onRefresh={() => { void workspace.index.refetch(); void workspace.projects.refetch(); }} />
    <CreateProjectDialog open={workspace.projectDialogOpen} onOpenChange={workspace.setProjectDialogOpen} onCreate={workspace.addProject} />
    <KeyboardShortcutsDialog open={shortcutsOpen} onOpenChange={setShortcutsOpen} />
    {usageOpen && (
      <Suspense fallback={null}>
        <UsageDialog
          open={usageOpen}
          onOpenChange={setUsageOpen}
        />
      </Suspense>
    )}
    <SessionExportDialog
      sessionId={workspace.exportSessionId}
      sessionTitle={folders.flatMap(folder => folder.sessions).find(session => session.id === workspace.exportSessionId)?.title}
      onOpenChange={open => { if (!open) workspace.setExportSessionId(undefined); }}
    />
    <SidebarInset className="workspace-canvas min-h-0 min-w-0 overflow-hidden" data-docking={canvasOpen || undefined}>
      <header className="workspace-toolbar flex h-11 shrink-0 items-center gap-2 overflow-hidden px-3.5 sm:px-4">
        <SidebarTrigger mobileOnly aria-label={t("workspace:toggleSidebar")} title={t("workspace:toggleSidebarHint")} className="text-(--sidebar-muted) hover:bg-(--sidebar-hover) hover:text-sidebar-accent-foreground" />
        <HistoryNavigation />
        {(settingsOpen || skillsOpen || schedulesOpen) ? <>
          <span aria-hidden="true" className="select-none text-xs text-(--sidebar-muted)/50">/</span>
          <div className="flex min-w-0 flex-1 items-center gap-2 text-[0.8125rem] leading-[1.4]">
            <span className="truncate font-medium tracking-[-0.008em] text-foreground">
              {settingsOpen ? t("settings:title") : skillsOpen ? t("skills:market.title") : t("workspace:schedulesTitle")}
            </span>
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
          <Suspense fallback={<div role="status" aria-label={t("common:loading")} className="space-y-3 p-6"><Skeleton className="h-5 w-24 rounded-md" /><Skeleton className="h-4 max-w-sm rounded-md" /></div>}>
            <Outlet context={workspace} />
          </Suspense>
        </div>
        <WorkspaceDiffSidebar
          open={sessionOpen && workspace.diffSheetOpen && Boolean(gitScope)}
          onClose={() => workspace.setDiffSheetOpen(false)}
          scope={gitScope}
          selectedPath={workspace.diffSelectedPath}
          onSelectPath={workspace.setDiffSelectedPath}
        />
        <WorkspaceBrowserSidebar
          open={sessionOpen && workspace.browserSheetOpen && !workspace.isLocal && Boolean(selectedSessionId)}
          onClose={() => {
            if (selectedSessionId) workspace.dismissBrowserAutoOpen(selectedSessionId);
            workspace.setBrowserSheetOpen(false);
          }}
          sessionId={workspace.isLocal ? undefined : selectedSessionId}
          messages={workspace.history.data?.state.messages}
        />
      </div>
    </SidebarInset>
  </SidebarProvider>;
}

export function App() {
  return <BrowserRouter useTransitions={false}>
    <DesktopTitlebar />
    <Routes>
      <Route element={<SessionWorkspaceProvider><WorkspaceLayout /></SessionWorkspaceProvider>}>
        <Route index element={<SessionPage />} />
        <Route path="alfi" element={<AlfiPage />} />
        <Route path="schedules" element={<SchedulesRoute />} />
        <Route path="teams/channels/:roomId" element={<ChannelPage />} />
        <Route path="teams/employees/:employeeId" element={<EmployeeDmPage />} />
        <Route path="settings" element={<SettingsPage />} />
        <Route path="skills" element={<SkillsPage />} />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Route>
    </Routes>
  </BrowserRouter>;
}
