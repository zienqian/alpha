import { useNavigate, useOutletContext, useParams } from "react-router";
import { useQuery } from "@tanstack/react-query";
import { Folder, Settings, ShieldAlert, ShieldCheck } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import { useTranslation } from "@/i18n/react";
import { cn } from "@/lib/utils";
import type { SessionWorkspace } from "@/features/sessions/use-session-workspace";
import { getPermissionsSettings, permissionsSettingsQueryKey } from "./governance-api";
import { HooksSettingsSection } from "./hooks-settings";
import { InstructionsSettingsSection } from "./instructions-settings";
import { McpSettingsSection } from "./mcp-settings";
import { PermissionsSettingsSection } from "./permissions-settings";

export function ProjectSettingsPage() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const { projectId: rawProjectId } = useParams();
  const projectId = rawProjectId ? decodeURIComponent(rawProjectId) : undefined;
  const workspace = useOutletContext<SessionWorkspace>();

  const folder = projectId
    ? workspace.folders.find(item => item.id === projectId && !item.isDefaultWorkspace)
    : undefined;

  const permissionsQuery = useQuery({
    queryKey: permissionsSettingsQueryKey(projectId),
    queryFn: ({ signal }) => getPermissionsSettings(signal, projectId),
    enabled: Boolean(projectId),
    retry: false,
  });

  const projectSummary = permissionsQuery.data?.project
    ?? permissionsQuery.data?.projects.find(item => item.id === projectId);
  const projectName = folder?.name ?? projectSummary?.name ?? projectId;
  const workspacePath = folder?.path
    || (permissionsQuery.data?.project?.workspaceRoot)
    || permissionsQuery.data?.projects.find(item => item.id === projectId)?.path
    || "";
  const trusted = permissionsQuery.data?.project?.trusted
    ?? permissionsQuery.data?.projects.find(item => item.id === projectId)?.trusted;

  const projectsLoaded = !workspace.projects.isPending && !workspace.index.isPending;
  const missingProject = !projectId || (projectsLoaded && !folder && !projectSummary && !permissionsQuery.isPending);

  if (missingProject) {
    return (
      <section
        id="project-settings-content"
        tabIndex={-1}
        aria-label={t("settings:projectPage.title")}
        className="flex min-h-0 flex-1 items-center justify-center overflow-y-auto bg-background p-6 outline-none"
      >
        <Empty className="max-w-md rounded-xl border border-dashed border-border bg-card/50 py-10">
          <EmptyHeader>
            <EmptyMedia variant="icon" className="size-10 rounded-xl">
              <Folder aria-hidden="true" />
            </EmptyMedia>
            <EmptyTitle>{t("settings:projectPage.notFoundTitle")}</EmptyTitle>
            <EmptyDescription>{t("settings:projectPage.notFoundDescription")}</EmptyDescription>
          </EmptyHeader>
          <div className="mt-4 flex flex-wrap items-center justify-center gap-2">
            <Button type="button" variant="outline" size="sm" onClick={() => void navigate("/")}>
              {t("settings:backToSession")}
            </Button>
            <Button type="button" variant="secondary" size="sm" onClick={() => void navigate("/settings")}>
              <Settings className="size-3.5" aria-hidden="true" />
              {t("settings:projectPage.openGlobalSettings")}
            </Button>
          </div>
        </Empty>
      </section>
    );
  }

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-background">
      <section
        id="project-settings-content"
        tabIndex={-1}
        aria-labelledby="project-settings-title"
        className="min-h-0 flex-1 overflow-y-auto outline-none"
      >
        <div className="mx-auto w-full max-w-[740px] px-5 pt-6 pb-28 sm:px-8 sm:pt-7">
          {/* Project header card */}
          <header className="mb-8 rounded-xl border border-border/85 bg-card p-4 sm:p-5">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="min-w-0 flex-1 space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  <Folder className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                  <h1
                    id="project-settings-title"
                    className="truncate text-base leading-6 font-semibold tracking-[-0.015em] text-foreground"
                  >
                    {projectName}
                  </h1>
                  {trusted !== undefined && (
                    <span
                      className={cn(
                        "inline-flex shrink-0 items-center gap-1 rounded-md border px-2 py-0.5 text-[0.6875rem] font-medium",
                        trusted
                          ? "border-status-success-border bg-status-success-bg text-status-success"
                          : "border-status-warning-border bg-status-warning-bg text-status-warning",
                      )}
                    >
                      {trusted
                        ? <ShieldCheck className="size-3" aria-hidden="true" />
                        : <ShieldAlert className="size-3" aria-hidden="true" />}
                      <span>
                        {trusted
                          ? t("settings:governance.projectTrusted")
                          : t("settings:governance.projectUntrusted")}
                      </span>
                    </span>
                  )}
                </div>
                {workspacePath && (
                  <p className="truncate font-mono text-[0.6875rem] text-muted-foreground" title={workspacePath}>
                    {workspacePath}
                  </p>
                )}
              </div>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => void navigate("/settings")}
                className="h-8 shrink-0 rounded-lg text-xs"
              >
                <Settings className="size-3.5" aria-hidden="true" />
                {t("settings:projectPage.openGlobalSettings")}
              </Button>
            </div>
          </header>

          <div className="space-y-9">
            <InstructionsSettingsSection projectId={projectId} />
            <PermissionsSettingsSection projectId={projectId} />
            <HooksSettingsSection projectId={projectId} />
            <McpSettingsSection projectId={projectId} />
          </div>
        </div>
      </section>
    </div>
  );
}
