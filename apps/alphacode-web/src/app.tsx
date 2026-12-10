import { lazy, Suspense, useEffect, useState, type CSSProperties } from "react";
import { BrowserRouter, Navigate, Outlet, Route, Routes, useLocation, useMatch, useNavigate, useOutletContext } from "react-router";
import { X } from "lucide-react";
import { useTranslation } from "@/i18n/react";
import { SidebarInset, SidebarProvider, SidebarTrigger } from "@/components/ui/sidebar";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { DesktopTitlebar } from "@/components/desktop-titlebar";
import { HistoryNavigation } from "@/components/history-navigation";
import { SessionSidebar } from "@/features/sessions/session-sidebar";
import { SessionPage } from "@/features/sessions/session-page";
import { SessionWorktreeBar } from "@/features/sessions/session-worktree-bar";
import { SessionExportDialog } from "@/features/sessions/session-export-dialog";
import { CreateProjectDialog } from "@/features/sessions/create-project-dialog";
import { type GitScope } from "@/features/sessions/git-api";
import { WorkspaceDiffSidebar } from "@/features/sessions/workspace-diff-sheet";
import { useSessionWorkspace, type SessionWorkspace } from "@/features/sessions/use-session-workspace";
import { SessionWorkspaceProvider } from "@/features/sessions/workspace-state";
import { useSessionNotifications } from "@/features/sessions/use-session-notifications";
import { useExperimentalFeatures } from "@/features/settings/experimental-features";
import { deleteTeamChannel, fetchTeamsState, subscribeTeamsState, type TeamsStateView } from "@/features/teams/api";

const AlfiPage = lazy(() => import("@/features/personal/alfi-page").then(module => ({ default: module.AlfiPage })));
const ChannelPage = lazy(() => import("@/features/teams/channel-page").then(module => ({ default: module.ChannelPage })));
const EmployeeDmPage = lazy(() => import("@/features/teams/employee-dm-page").then(module => ({ default: module.EmployeeDmPage })));
const SkillsMarket = lazy(() => import("@/features/skills/skills-market").then(module => ({ default: module.SkillsMarket })));
const SettingsPage = lazy(() => import("@/features/settings/settings-page").then(module => ({ default: module.SettingsPage })));

function SkillsPage() {
  const workspace = useOutletContext<SessionWorkspace>();
  return <SkillsMarket initialProjectId={workspace.selectedFolder?.id} showHeader={false} />;
}

function WorkspaceLayout() {
  const { t } = useTranslation();
  const workspace = useSessionWorkspace();
  useSessionNotifications();
  const location = useLocation();
  const experiments = useExperimentalFeatures();
  const navigate = useNavigate();
  const alfiOpen = Boolean(useMatch("/alfi"));
  const channelMatch = useMatch("/teams/channels/:roomId");
  const employeeMatch = useMatch("/teams/employees/:employeeId");
  const activeChannelId = channelMatch?.params.roomId ? decodeURIComponent(channelMatch.params.roomId) : undefined;
  const activeEmployeeId = employeeMatch?.params.employeeId ? decodeURIComponent(employeeMatch.params.employeeId) : undefined;
  const teamOpen = Boolean(activeChannelId || activeEmployeeId);
  const settingsOpen = Boolean(useMatch("/settings"));
  const skillsOpen = Boolean(useMatch("/skills"));
  const sessionOpen = !alfiOpen && !teamOpen && !settingsOpen && !skillsOpen;
  const canvasOpen = sessionOpen;
  const contentId = alfiOpen ? "alfi-content" : activeChannelId ? "channel-content" : activeEmployeeId ? "dm-content" : settingsOpen ? "settings-content" : skillsOpen ? "skills-content" : "session-content";
  const { folders, selectedFolder, selectedSession, selectedSessionId } = workspace;
  const [teamsState, setTeamsState] = useState<TeamsStateView | null>(null);
  const [teamsSubscribed, setTeamsSubscribed] = useState(false);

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
  }, [alfiOpen, teamOpen, settingsOpen, skillsOpen, workspace.isWelcome, selectedSession?.title, t]);

  const openPage = (pathname: "/alfi" | "/settings" | "/skills") => {
    if (location.pathname !== pathname) void navigate(pathname, { state: { sessionId: selectedSessionId, sessionLocal: workspace.isLocal } });
  };
  const returnToSession = () => workspace.selectSession(selectedSessionId);
  const gitScope: GitScope | undefined = !workspace.isLocal
    ? { kind: "session", id: selectedSessionId }
    : (selectedFolder?.path ? { kind: "project", id: selectedFolder.id } : undefined);

  return <SidebarProvider mobileMode="inline" className="workspace-shell h-dvh min-h-0 overflow-hidden"
    style={{ "--sidebar-width": "var(--workspace-sidebar-width, 16.5rem)", "--sidebar-width-icon": "3.5rem" } as CSSProperties}>
    <a href={`#${contentId}`} onClick={event => { event.preventDefault(); document.getElementById(contentId)?.focus(); }}
      className="sr-only z-50 rounded-lg bg-background px-3 py-2 text-xs font-medium shadow-(--shadow-overlay) focus:not-sr-only focus:fixed focus:top-2 focus:start-2">
      {sessionOpen ? t("sessions:skip") : t("common:skipContent")}</a>
    <SessionSidebar
      folders={folders} selectedSessionId={selectedSessionId} onSelectSession={id => workspace.selectSession(id)} onNewSession={id => workspace.newSession(id)}
      onNewWorktreeSession={id => workspace.newWorktreeSession(id)}
      selectedFolderId={selectedFolder?.id} onCreateProject={() => workspace.setProjectDialogOpen(true)} onDeleteProject={workspace.removeProject}
      onRenameSession={workspace.renameSession} onDeleteSession={workspace.deleteSession} onForkSession={id => workspace.forkSession(id)} onExportSession={id => workspace.setExportSessionId(id)} creatingIds={workspace.creatingIds}
      onOpenAlfi={() => openPage("/alfi")} alfiActive={alfiOpen}
      teamsState={teamsState}
      activeChannelId={activeChannelId}
      activeEmployeeId={activeEmployeeId}
      onActivateTeams={() => setTeamsSubscribed(true)}
      onOpenChannel={roomId => void navigate(`/teams/channels/${encodeURIComponent(roomId)}`)}
      onDeleteChannel={async roomId => {
        await deleteTeamChannel(roomId).catch(() => undefined);
        if (activeChannelId === roomId) {
          void navigate("/alfi");
        }
      }}
      onOpenEmployee={employeeId => void navigate(`/teams/employees/${encodeURIComponent(employeeId)}`)}
      onOpenSkills={() => openPage("/skills")} skillsActive={skillsOpen}
      onOpenSettings={() => openPage("/settings")} settingsActive={settingsOpen}
      onAddToCanvas={id => { experiments.setAddition({ sessionId: id }); workspace.selectSession(selectedSessionId); }}
      loading={workspace.index.isPending && workspace.projects.isPending} error={workspace.index.error ?? workspace.projects.error} refreshing={workspace.index.isFetching || workspace.projects.isFetching}
      onRefresh={() => { void workspace.index.refetch(); void workspace.projects.refetch(); }} />
    <CreateProjectDialog open={workspace.projectDialogOpen} onOpenChange={workspace.setProjectDialogOpen} onCreate={workspace.addProject} />
    <SessionExportDialog
      sessionId={workspace.exportSessionId}
      sessionTitle={folders.flatMap(folder => folder.sessions).find(session => session.id === workspace.exportSessionId)?.title}
      onOpenChange={open => { if (!open) workspace.setExportSessionId(undefined); }}
    />
    <SidebarInset className="workspace-canvas min-h-0 min-w-0 overflow-hidden" data-docking={canvasOpen || undefined}>
      <header className="workspace-toolbar flex h-11 shrink-0 items-center gap-2 overflow-hidden px-3.5 sm:px-4">
        <SidebarTrigger mobileOnly aria-label={t("workspace:toggleSidebar")} title={t("workspace:toggleSidebarHint")} className="text-(--sidebar-muted) hover:bg-(--sidebar-hover) hover:text-sidebar-accent-foreground" />
        <HistoryNavigation />
        {(settingsOpen || skillsOpen) ? <>
          <span aria-hidden="true" className="select-none text-xs text-(--sidebar-muted)/50">/</span>
          <div className="flex min-w-0 flex-1 items-center gap-2 text-[0.8125rem] leading-[1.4]">
            <span className="truncate font-medium tracking-[-0.008em] text-foreground">
              {settingsOpen ? t("settings:title") : t("skills:market.title")}
            </span>
          </div>
          <Button variant="ghost" size="icon-sm" className="shrink-0 text-(--sidebar-muted) hover:bg-(--sidebar-hover) hover:text-sidebar-accent-foreground"
            aria-label={t(settingsOpen ? "settings:backToSession" : "skills:market.back")}
            title={t(settingsOpen ? "settings:backToSession" : "skills:market.back")}
            onClick={returnToSession}><X aria-hidden="true" /></Button>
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
        <Route path="teams/channels/:roomId" element={<ChannelPage />} />
        <Route path="teams/employees/:employeeId" element={<EmployeeDmPage />} />
        <Route path="settings" element={<SettingsPage />} />
        <Route path="skills" element={<SkillsPage />} />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Route>
    </Routes>
  </BrowserRouter>;
}
