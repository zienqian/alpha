import { useId, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  Copy,
  Globe,
  PauseCircle,
  Plug,
  Play,
  RefreshCw,
  ShieldAlert,
  Terminal,
  Wrench,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useTranslation } from "@/i18n/react";
import { cn } from "@/lib/utils";
import {
  getMcpSettings,
  mcpSettingsQueryKey,
  testMcpServerConnection,
  type McpServerView,
  type McpTestStatusView,
} from "./governance-api";

const SAMPLE_MCP_SNIPPET = `{
  "mcpServers": {
    "docs": {
      "type": "http",
      "url": "https://mcp.example.com/mcp"
    }
  }
}`;

export function McpSettingsSection() {
  const { t } = useTranslation();
  const headingId = useId();
  const projectSelectId = useId();
  const [selectedProjectId, setSelectedProjectId] = useState<string | undefined>(undefined);
  const [copiedPath, setCopiedPath] = useState<string | null>(null);
  const [testingServer, setTestingServer] = useState<string | null>(null);
  const [testResults, setTestResults] = useState<Record<string, McpTestStatusView>>({});
  const [announcement, setAnnouncement] = useState("");

  const query = useQuery({
    queryKey: mcpSettingsQueryKey(selectedProjectId),
    queryFn: ({ signal }) => getMcpSettings(signal, selectedProjectId),
    retry: false,
  });

  const data = query.data;
  const activeProjectId = selectedProjectId ?? data?.projectId;

  async function handleCopyPath(path: string) {
    try {
      await navigator.clipboard.writeText(path);
      setCopiedPath(path);
      setAnnouncement(t("settings:mcp.announcedCopied"));
      window.setTimeout(() => setCopiedPath(current => (current === path ? null : current)), 1800);
    } catch {
      // Clipboard unavailable in restricted contexts.
    }
  }

  async function handleRefresh() {
    await query.refetch();
    setAnnouncement(t("settings:mcp.announcedRefreshed"));
  }

  async function handleTestServer(server: McpServerView) {
    if (testingServer) return;
    setTestingServer(server.name);
    try {
      const response = await testMcpServerConnection({
        serverName: server.name,
        ...(activeProjectId ? { projectId: activeProjectId } : {}),
      });
      setTestResults(prev => ({ ...prev, [server.name]: response.status }));
      if (response.status.status === "connected") {
        setAnnouncement(t("settings:mcp.announcedConnected", {
          server: server.name,
          count: response.status.tools.length,
        }));
      } else {
        setAnnouncement(t("settings:mcp.announcedFailed", {
          server: server.name,
        }));
      }
    } catch {
      setTestResults(prev => ({
        ...prev,
        [server.name]: {
          name: server.name,
          transport: server.transport,
          scope: server.scope,
          sourcePath: server.sourcePath,
          disabled: server.disabled,
          status: "error",
          tools: [],
          error: t("settings:mcp.testRequestFailed"),
        },
      }));
      setAnnouncement(t("settings:mcp.announcedFailed", { server: server.name }));
    } finally {
      setTestingServer(null);
    }
  }

  return (
    <section aria-labelledby={headingId} className="mt-8">
      <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2 px-0.5">
        <h2
          id={headingId}
          className="text-[0.6875rem] font-medium tracking-[0.04em] text-muted-foreground uppercase"
        >
          {t("settings:mcp.sectionTitle")}
        </h2>
        <div className="flex items-center gap-2">
          {data && data.projects.length > 1 && (
            <div className="flex items-center gap-2">
              <label htmlFor={projectSelectId} className="text-[0.6875rem] text-muted-foreground">
                {t("settings:governance.projectScopeLabel")}
              </label>
              <Select value={activeProjectId ?? ""} onValueChange={value => setSelectedProjectId(value || undefined)}>
                <SelectTrigger id={projectSelectId} size="sm" className="h-7 w-44 rounded-lg text-xs">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {data.projects.map(entry => (
                    <SelectItem key={entry.id} value={entry.id}>{entry.name}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          )}
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={query.isFetching}
            aria-label={t("settings:mcp.refreshAria")}
            onClick={() => void handleRefresh()}
            className="h-7 rounded-lg px-2 text-xs text-muted-foreground hover:text-foreground"
          >
            <RefreshCw className={cn("size-3.5", query.isFetching && "motion-safe:animate-spin")} aria-hidden="true" />
            {t("settings:mcp.refresh")}
          </Button>
        </div>
      </div>

      <p role="status" className="sr-only">{announcement}</p>

      <div className="divide-y divide-separator overflow-hidden rounded-2xl border border-border bg-card">
        <div className="p-4 sm:p-5">
          <div className="flex items-start gap-3">
            <span
              aria-hidden="true"
              className="flex size-8 shrink-0 items-center justify-center rounded-lg border border-border/80 bg-background text-muted-foreground shadow-[0_1px_2px_oklch(0_0_0/0.03)] dark:bg-card"
            >
              <Plug className="size-4" />
            </span>
            <div className="min-w-0 flex-1 space-y-1">
              <div className="flex flex-wrap items-center gap-2">
                <p className="text-[0.8125rem] leading-[1.4] font-medium text-foreground">
                  {t("settings:mcp.sectionTitle")}
                </p>
                {data && (
                  <span className="rounded-md bg-muted px-1.5 py-0.5 text-[0.6875rem] font-medium text-muted-foreground tabular-nums">
                    {t("settings:mcp.serverCount", { count: data.servers.length })}
                  </span>
                )}
              </div>
              <p className="text-xs leading-[1.5] text-muted-foreground">
                {t("settings:mcp.sectionSubtitle")}
              </p>
            </div>
          </div>
        </div>

        {query.isError ? (
          <div className="flex flex-wrap items-center justify-between gap-3 p-4 sm:p-5">
            <p role="alert" className="text-xs text-status-danger">
              {t("settings:mcp.loadFailed")}
            </p>
            <Button type="button" variant="outline" size="sm" onClick={() => void query.refetch()}>
              <RefreshCw className="size-3.5" aria-hidden="true" />
              {t("settings:governance.retry")}
            </Button>
          </div>
        ) : (
          <>
            {/* Config sources */}
            {data && data.sources.length > 0 && (
              <div className="space-y-2 p-4 sm:p-5">
                <p className="text-[0.6875rem] font-medium tracking-[0.04em] text-muted-foreground uppercase">
                  {t("settings:mcp.sourcesTitle")}
                </p>
                <div className="space-y-1.5">
                  {data.sources.map(source => (
                    <div
                      key={`${source.scope}:${source.path}`}
                      className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border/80 bg-background px-3 py-2 dark:bg-muted/20"
                    >
                      <div className="min-w-0 flex-1 space-y-0.5">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="text-xs font-medium text-foreground">
                            {source.scope === "user" ? t("settings:mcp.scopeUser") : t("settings:mcp.scopeProject")}
                          </span>
                          {source.exists ? (
                            source.trusted ? (
                              <span className="inline-flex items-center gap-1 rounded-full border border-status-success/30 bg-status-success/10 px-2 py-0.5 text-[0.6875rem] font-medium text-status-success tabular-nums">
                                <CheckCircle2 className="size-3" aria-hidden="true" />
                                {t("settings:mcp.loadedCount", { count: source.loaded })}
                              </span>
                            ) : (
                              <span className="inline-flex items-center gap-1 rounded-full border border-status-warning/30 bg-status-warning/10 px-2 py-0.5 text-[0.6875rem] font-medium text-status-warning">
                                <ShieldAlert className="size-3" aria-hidden="true" />
                                {t("settings:mcp.untrustedBadge")}
                              </span>
                            )
                          ) : (
                            <span className="rounded-full bg-muted px-2 py-0.5 text-[0.6875rem] text-muted-foreground">
                              {t("settings:mcp.notCreated")}
                            </span>
                          )}
                        </div>
                        <p className="truncate font-mono text-[0.6875rem] text-muted-foreground" title={source.path}>
                          {source.path}
                        </p>
                      </div>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-xs"
                        aria-label={t("settings:mcp.copyPathAria", { path: source.path })}
                        onClick={() => void handleCopyPath(source.path)}
                        className="shrink-0 text-muted-foreground hover:text-foreground"
                      >
                        {copiedPath === source.path
                          ? <Check className="size-3.5 text-status-success" aria-hidden="true" />
                          : <Copy className="size-3.5" aria-hidden="true" />}
                      </Button>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {/* Configured servers */}
            {data && (
              <div className="space-y-3 p-4 sm:p-5">
                {data.servers.length === 0 ? (
                  <div className="space-y-2.5 rounded-xl border border-dashed border-border bg-background/60 p-4 dark:bg-muted/15">
                    <p className="text-xs font-medium text-foreground">
                      {t("settings:mcp.emptyTitle")}
                    </p>
                    <p className="text-xs leading-[1.5] text-muted-foreground">
                      {t("settings:mcp.emptyDescription", { path: data.userConfigPath })}
                    </p>
                    <pre className="overflow-x-auto rounded-lg border border-border/80 bg-muted/40 p-2.5 font-mono text-[0.6875rem] leading-[1.45] text-foreground">
                      <code>{SAMPLE_MCP_SNIPPET}</code>
                    </pre>
                  </div>
                ) : (
                  <ul className="max-h-96 space-y-2.5 overflow-y-auto overscroll-contain">
                    {data.servers.map(server => {
                      const testResult = testResults[server.name];
                      const isTesting = testingServer === server.name;
                      const canTest = server.trusted && !server.disabled;
                      const endpoint = server.transport === "stdio"
                        ? [server.command, ...(server.args ?? [])].filter(Boolean).join(" ")
                        : server.url ?? "";
                      const secretKeys = server.transport === "stdio"
                        ? (server.envKeys ?? [])
                        : (server.headerKeys ?? []);
                      return (
                        <li
                          key={`${server.scope}:${server.name}`}
                          className="space-y-2 rounded-xl border border-border/80 bg-background p-3 dark:bg-muted/20"
                        >
                          <div className="flex flex-wrap items-start justify-between gap-2">
                            <div className="min-w-0 flex-1 space-y-1">
                              <div className="flex flex-wrap items-center gap-1.5">
                                {server.transport === "stdio"
                                  ? <Terminal className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                                  : <Globe className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />}
                                <span className="text-xs font-medium text-foreground">{server.name}</span>
                                <span className="rounded-md bg-muted px-1.5 py-0.5 font-mono text-[0.625rem] text-muted-foreground uppercase">
                                  {server.transport}
                                </span>
                                <span className="rounded-md border border-border/80 px-1.5 py-0.5 text-[0.625rem] text-muted-foreground">
                                  {server.scope === "user" ? t("settings:mcp.scopeUser") : t("settings:mcp.scopeProject")}
                                </span>
                                {!server.trusted && (
                                  <span className="inline-flex items-center gap-1 rounded-full border border-status-warning/30 bg-status-warning/10 px-2 py-0.5 text-[0.625rem] font-medium text-status-warning">
                                    <ShieldAlert className="size-3" aria-hidden="true" />
                                    {t("settings:mcp.untrustedBadge")}
                                  </span>
                                )}
                                {server.disabled && (
                                  <span className="inline-flex items-center gap-1 rounded-full bg-muted px-2 py-0.5 text-[0.625rem] font-medium text-muted-foreground">
                                    <PauseCircle className="size-3" aria-hidden="true" />
                                    {t("settings:mcp.disabledBadge")}
                                  </span>
                                )}
                                {testResult?.status === "connected" && (
                                  <span className="inline-flex items-center gap-1 rounded-full border border-status-success/30 bg-status-success/10 px-2 py-0.5 text-[0.625rem] font-medium text-status-success tabular-nums">
                                    <CheckCircle2 className="size-3" aria-hidden="true" />
                                    {t("settings:mcp.connectedSummary", {
                                      count: testResult.tools.length,
                                      ms: testResult.latencyMs ?? 0,
                                    })}
                                  </span>
                                )}
                                {testResult?.status === "error" && (
                                  <span className="inline-flex items-center gap-1 rounded-full border border-status-danger/30 bg-status-danger/10 px-2 py-0.5 text-[0.625rem] font-medium text-status-danger">
                                    <AlertTriangle className="size-3" aria-hidden="true" />
                                    {t("settings:mcp.errorBadge")}
                                  </span>
                                )}
                              </div>
                              {endpoint && (
                                <p className="truncate font-mono text-[0.6875rem] text-muted-foreground" title={endpoint}>
                                  {endpoint}
                                </p>
                              )}
                              {secretKeys.length > 0 && (
                                <p className="text-[0.6875rem] text-muted-foreground">
                                  {server.transport === "stdio"
                                    ? t("settings:mcp.envKeysLabel", { keys: secretKeys.join(", ") })
                                    : t("settings:mcp.headerKeysLabel", { keys: secretKeys.join(", ") })}
                                </p>
                              )}
                            </div>

                            {canTest && (
                              <Button
                                type="button"
                                variant="outline"
                                size="sm"
                                disabled={Boolean(testingServer)}
                                onClick={() => void handleTestServer(server)}
                                className="h-7 shrink-0 rounded-lg px-2.5 text-xs"
                              >
                                {isTesting
                                  ? <RefreshCw className="size-3 motion-safe:animate-spin" aria-hidden="true" />
                                  : <Play className="size-3" aria-hidden="true" />}
                                {isTesting ? t("settings:mcp.testing") : t("settings:mcp.testConnection")}
                              </Button>
                            )}
                          </div>

                          {testResult?.status === "error" && testResult.error && (
                            <p role="alert" className="rounded-lg border border-status-danger/30 bg-status-danger/8 px-2.5 py-1.5 text-[0.6875rem] text-status-danger">
                              {testResult.error}
                            </p>
                          )}

                          {testResult?.status === "connected" && (
                            <div className="space-y-1.5 border-t border-separator pt-2">
                              {testResult.tools.length === 0 ? (
                                <p className="text-[0.6875rem] text-muted-foreground">
                                  {t("settings:mcp.noToolsReported")}
                                </p>
                              ) : (
                                <ul className="max-h-40 space-y-1 overflow-y-auto overscroll-contain">
                                  {testResult.tools.map(tool => (
                                    <li
                                      key={tool.qualifiedName}
                                      className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-muted/40 px-2 py-1 text-[0.6875rem]"
                                    >
                                      <span className="flex min-w-0 items-center gap-1.5">
                                        <Wrench className="size-3 shrink-0 text-muted-foreground" aria-hidden="true" />
                                        <code className="truncate font-mono text-foreground">{tool.name}</code>
                                      </span>
                                      <span className="shrink-0 rounded-full bg-background px-1.5 py-0.5 text-[0.625rem] text-muted-foreground">
                                        {tool.annotations?.readOnlyHint
                                          ? t("settings:mcp.toolReadOnly")
                                          : t("settings:mcp.toolRequiresApproval")}
                                      </span>
                                    </li>
                                  ))}
                                </ul>
                              )}
                            </div>
                          )}
                        </li>
                      );
                    })}
                  </ul>
                )}
              </div>
            )}

            {/* Diagnostics */}
            {data && data.diagnostics.length > 0 && (
              <div className="space-y-1.5 p-4 sm:p-5">
                <p className="text-[0.6875rem] font-medium tracking-[0.04em] text-muted-foreground uppercase">
                  {t("settings:mcp.diagnosticsTitle")}
                </p>
                <ul className="space-y-1.5">
                  {data.diagnostics.map((diag, index) => (
                    <li
                      key={`${diag.code}:${diag.path}:${diag.server ?? index}`}
                      className={cn(
                        "flex items-start gap-2 rounded-lg border px-2.5 py-1.5 text-[0.6875rem]",
                        diag.severity === "error"
                          ? "border-status-danger/30 bg-status-danger/8 text-status-danger"
                          : "border-status-warning/30 bg-status-warning/8 text-status-warning",
                      )}
                    >
                      <AlertTriangle className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
                      <span className="min-w-0 flex-1">
                        <strong className="font-mono font-medium">{diag.code}</strong>
                        {diag.server ? ` (${diag.server})` : ""}
                        {diag.detail ? ` — ${diag.detail}` : ""}
                      </span>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </>
        )}
      </div>
    </section>
  );
}
