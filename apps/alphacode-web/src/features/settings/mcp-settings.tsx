import { useId, useState, type FormEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertTriangle,
  CheckCircle2,
  Globe,
  KeyRound,
  LoaderCircle,
  Play,
  Plus,
  ShieldAlert,
  Terminal,
  Trash2,
  Unplug,
  Wrench,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { useTranslation } from "@/i18n/react";
import {
  disconnectMcpServerOAuth,
  getMcpSettings,
  mcpSettingsQueryKey,
  removeUserMcpServer,
  saveUserMcpServer,
  startMcpServerOAuth,
  testMcpServerConnection,
  toggleUserMcpServer,
  type McpServerView,
  type McpTestStatusView,
} from "./governance-api";

function parseKeyValueLines(raw: string, separator: ":" | "="): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const idx = trimmed.indexOf(separator);
    if (idx <= 0) continue;
    const key = trimmed.slice(0, idx).trim();
    const val = trimmed.slice(idx + 1).trim();
    if (key && val) out[key] = val;
  }
  return out;
}

export function McpSettingsSection({ projectId }: { projectId?: string } = {}) {
  const { t } = useTranslation();
  const client = useQueryClient();
  const headingId = useId();
  const nameId = useId();
  const transportId = useId();
  const urlId = useId();
  const commandId = useId();
  const argsId = useId();
  const headersId = useId();
  const envId = useId();
  const isProjectScope = Boolean(projectId);
  const targetScope = isProjectScope ? "project" : "user";

  const [testingServer, setTestingServer] = useState<string | null>(null);
  const [mutatingServer, setMutatingServer] = useState<string | null>(null);
  const [oauthServer, setOauthServer] = useState<string | null>(null);
  const [oauthError, setOauthError] = useState<string | null>(null);
  const [testResults, setTestResults] = useState<Record<string, McpTestStatusView>>({});
  const [announcement, setAnnouncement] = useState("");

  const [dialogOpen, setDialogOpen] = useState(false);
  const [name, setName] = useState("");
  const [transport, setTransport] = useState<"http" | "stdio">("http");
  const [url, setUrl] = useState("");
  const [headersText, setHeadersText] = useState("");
  const [command, setCommand] = useState("");
  const [argsText, setArgsText] = useState("");
  const [envText, setEnvText] = useState("");
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const query = useQuery({
    queryKey: mcpSettingsQueryKey(projectId),
    queryFn: ({ signal }) => getMcpSettings(signal, projectId),
    retry: false,
  });

  const data = query.data;
  const excludedPaths = new Set(
    data?.sources.filter(source => source.scope !== targetScope).map(source => source.path) ?? [],
  );
  const scopedServers = data?.servers.filter(server => server.scope === targetScope) ?? [];
  const scopedDiagnostics = data?.diagnostics.filter(diag => !excludedPaths.has(diag.path)) ?? [];

  function openAddDialog() {
    setName("");
    setTransport("http");
    setUrl("");
    setHeadersText("");
    setCommand("");
    setArgsText("");
    setEnvText("");
    setFormError(null);
    setDialogOpen(true);
  }

  async function handleAddSubmit(event: FormEvent) {
    event.preventDefault();
    if (saving) return;
    const trimmedName = name.trim();
    if (!trimmedName) {
      setFormError(t("settings:mcp.errorNameRequired"));
      return;
    }
    if (transport === "http") {
      const trimmedUrl = url.trim();
      if (!trimmedUrl) {
        setFormError(t("settings:mcp.errorUrlRequired"));
        return;
      }
      try {
        const parsed = new URL(trimmedUrl);
        if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
          setFormError(t("settings:mcp.errorUrlInvalid"));
          return;
        }
      } catch {
        setFormError(t("settings:mcp.errorUrlInvalid"));
        return;
      }
    } else if (!command.trim()) {
      setFormError(t("settings:mcp.errorCommandRequired"));
      return;
    }

    setSaving(true);
    setFormError(null);
    try {
      const args = argsText.trim() ? argsText.trim().split(/\s+/).filter(Boolean) : [];
      const headers = transport === "http" ? parseKeyValueLines(headersText, ":") : {};
      const env = transport === "stdio" ? parseKeyValueLines(envText, "=") : {};
      const updated = await saveUserMcpServer({
        name: trimmedName,
        transport,
        ...(transport === "http"
          ? { url: url.trim(), ...(Object.keys(headers).length > 0 ? { headers } : {}) }
          : { command: command.trim(), args, ...(Object.keys(env).length > 0 ? { env } : {}) }),
      });
      client.setQueryData(mcpSettingsQueryKey(projectId), updated);
      setDialogOpen(false);
    } catch {
      setFormError(t("settings:mcp.saveFailed"));
    } finally {
      setSaving(false);
    }
  }

  async function handleToggle(server: McpServerView, enabled: boolean) {
    if (mutatingServer) return;
    setMutatingServer(server.name);
    try {
      const updated = await toggleUserMcpServer({ name: server.name, disabled: !enabled });
      client.setQueryData(mcpSettingsQueryKey(projectId), updated);
    } finally {
      setMutatingServer(null);
    }
  }

  async function handleRemove(server: McpServerView) {
    if (mutatingServer) return;
    setMutatingServer(server.name);
    try {
      const updated = await removeUserMcpServer(server.name);
      client.setQueryData(mcpSettingsQueryKey(projectId), updated);
    } finally {
      setMutatingServer(null);
    }
  }

  async function handleOAuthConnect(server: McpServerView) {
    if (oauthServer) return;
    setOauthServer(server.name);
    setOauthError(null);
    try {
      const started = await startMcpServerOAuth({
        serverName: server.name,
        ...(projectId ? { projectId } : { scope: "global" }),
      });
      if (started.authorizationUrl) {
        window.open(started.authorizationUrl, "_blank", "noopener,noreferrer");
      }
    } catch (error) {
      setOauthError(error instanceof Error && error.message ? error.message : t("settings:mcp.oauthFailed"));
    } finally {
      setOauthServer(null);
    }
  }

  async function handleOAuthDisconnect(server: McpServerView) {
    if (oauthServer) return;
    setOauthServer(server.name);
    setOauthError(null);
    try {
      const updated = await disconnectMcpServerOAuth({
        serverName: server.name,
        ...(projectId ? { projectId } : { scope: "global" }),
      });
      client.setQueryData(mcpSettingsQueryKey(projectId), updated);
    } finally {
      setOauthServer(null);
    }
  }

  async function handleTestServer(server: McpServerView) {
    if (testingServer) return;
    setTestingServer(server.name);
    try {
      const response = await testMcpServerConnection({
        serverName: server.name,
        ...(projectId ? { projectId } : { scope: "global" }),
      });
      setTestResults(prev => ({ ...prev, [server.name]: response.status }));
      if (response.status.status === "connected") {
        setAnnouncement(t("settings:mcp.announcedConnected", {
          server: server.name,
          count: response.status.tools.length,
        }));
      } else {
        setAnnouncement(t("settings:mcp.announcedFailed", { server: server.name }));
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
    <section aria-labelledby={headingId} className="min-w-0">
      <div className="mb-2.5 flex items-center justify-between gap-3">
        <h2
          id={headingId}
          className="text-[0.9375rem] leading-6 font-semibold tracking-[-0.01em] text-foreground"
        >
          {isProjectScope ? t("settings:mcp.projectSectionTitle") : t("settings:mcp.sectionTitle")}
        </h2>
        {!isProjectScope && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={openAddDialog}
            className="h-7 shrink-0 rounded-lg px-2.5 text-xs"
          >
            <Plus className="size-3.5" aria-hidden="true" />
            {t("settings:mcp.addServer")}
          </Button>
        )}
      </div>

      <p role="status" className="sr-only">{announcement}</p>

      <div className="divide-y divide-separator overflow-hidden rounded-xl border border-border/85 bg-card">
        {query.isError ? (
          <div className="flex flex-wrap items-center justify-between gap-3 p-4 sm:p-5">
            <p role="alert" className="text-xs text-status-danger">
              {t("settings:mcp.loadFailed")}
            </p>
            <Button type="button" variant="outline" size="sm" onClick={() => void query.refetch()}>
              {t("settings:governance.retry")}
            </Button>
          </div>
        ) : (
          <>
            {scopedServers.length === 0 ? (
              <div className="px-4 py-6 text-center sm:px-5">
                <p className="text-xs text-muted-foreground">
                  {isProjectScope ? t("settings:mcp.projectEmptyTitle") : t("settings:mcp.emptyTitle")}
                </p>
              </div>
            ) : (
              <ul className="divide-y divide-separator">
                {scopedServers.map(server => {
                  const testResult = testResults[server.name];
                  const isTesting = testingServer === server.name;
                  const isMutating = mutatingServer === server.name;
                  const canTest = server.trusted && !server.disabled;
                  const endpoint = server.transport === "stdio"
                    ? [server.command, ...(server.args ?? [])].filter(Boolean).join(" ")
                    : server.url ?? "";
                  const secretKeys = server.transport === "stdio"
                    ? (server.envKeys ?? [])
                    : (server.headerKeys ?? []);
                  return (
                    <li key={`${server.scope}:${server.name}`} className="space-y-2.5 px-4 py-3.5 sm:px-5">
                      <div className="flex items-center justify-between gap-3">
                        <div className="min-w-0 flex-1 space-y-0.5">
                          <div className="flex flex-wrap items-center gap-1.5">
                            {server.transport === "stdio"
                              ? <Terminal className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                              : <Globe className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />}
                            <span className="text-[0.8125rem] font-medium text-foreground">{server.name}</span>
                            {!server.trusted && (
                              <span className="inline-flex items-center gap-1 rounded-full border border-status-warning/30 bg-status-warning/10 px-2 py-0.5 text-[0.625rem] font-medium text-status-warning">
                                <ShieldAlert className="size-3" aria-hidden="true" />
                                {t("settings:mcp.untrustedBadge")}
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
                            {server.hasOAuthToken && (
                              <span className="inline-flex items-center gap-1 rounded-full border border-status-success/30 bg-status-success/10 px-2 py-0.5 text-[0.625rem] font-medium text-status-success">
                                <KeyRound className="size-2.5" aria-hidden="true" />
                                {t("settings:mcp.oauthConnectedBadge")}
                              </span>
                            )}
                            {testResult?.status === "auth_required" && (
                              <span className="inline-flex items-center gap-1 rounded-full border border-status-warning/35 bg-status-warning/10 px-2 py-0.5 text-[0.625rem] font-medium text-status-warning">
                                <KeyRound className="size-3" aria-hidden="true" />
                                {t("settings:mcp.authRequiredBadge")}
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

                        <div className="flex shrink-0 items-center gap-2">
                          {canTest && server.transport === "http" && (
                            server.hasOAuthToken ? (
                              <Button
                                type="button"
                                variant="outline"
                                size="sm"
                                disabled={Boolean(oauthServer)}
                                onClick={() => void handleOAuthDisconnect(server)}
                                className="h-7 rounded-lg px-2.5 text-xs"
                              >
                                <Unplug className="size-3" aria-hidden="true" />
                                {t("settings:mcp.oauthDisconnect")}
                              </Button>
                            ) : (
                              <Button
                                type="button"
                                variant="outline"
                                size="sm"
                                disabled={Boolean(oauthServer)}
                                onClick={() => void handleOAuthConnect(server)}
                                className="h-7 rounded-lg px-2.5 text-xs"
                              >
                                {oauthServer === server.name
                                  ? <LoaderCircle className="size-3 animate-spin" aria-hidden="true" />
                                  : <KeyRound className="size-3" aria-hidden="true" />}
                                {t("settings:mcp.oauthConnect")}
                              </Button>
                            )
                          )}
                          {canTest && (
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              disabled={Boolean(testingServer)}
                              onClick={() => void handleTestServer(server)}
                              className="h-7 rounded-lg px-2.5 text-xs"
                            >
                              {isTesting
                                ? <LoaderCircle className="size-3 animate-spin" aria-hidden="true" />
                                : <Play className="size-3" aria-hidden="true" />}
                              {isTesting ? t("settings:mcp.testing") : t("settings:mcp.testConnection")}
                            </Button>
                          )}
                          {!isProjectScope && (
                            <>
                              <Switch
                                aria-label={t("settings:mcp.toggleAria", { server: server.name })}
                                checked={!server.disabled}
                                disabled={isMutating}
                                onCheckedChange={checked => void handleToggle(server, checked)}
                              />
                              <Button
                                type="button"
                                variant="ghost"
                                size="icon-xs"
                                disabled={isMutating}
                                aria-label={t("settings:mcp.removeAria", { server: server.name })}
                                onClick={() => void handleRemove(server)}
                                className="text-muted-foreground hover:text-status-danger"
                              >
                                <Trash2 className="size-3.5" aria-hidden="true" />
                              </Button>
                            </>
                          )}
                        </div>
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

            {oauthError && (
              <div className="px-4 py-3 sm:px-5">
                <p role="alert" className="rounded-lg border border-status-danger/30 bg-status-danger/8 px-2.5 py-1.5 text-[0.6875rem] text-status-danger">
                  {oauthError}
                </p>
              </div>
            )}

            {scopedDiagnostics.length > 0 && (
              <div className="space-y-1.5 p-4 sm:p-5">
                <ul className="space-y-1.5">
                  {scopedDiagnostics.map((diag, index) => (
                    <li
                      key={`${diag.code}:${diag.path}:${diag.server ?? index}`}
                      className="flex items-start gap-2 rounded-lg border border-status-warning/30 bg-status-warning/8 px-2.5 py-1.5 text-[0.6875rem] text-status-warning"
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

      {!isProjectScope && (
        <Dialog open={dialogOpen} onOpenChange={setDialogOpen}>
          <DialogContent className="sm:max-w-md">
            <DialogHeader>
              <DialogTitle>{t("settings:mcp.addDialogTitle")}</DialogTitle>
            </DialogHeader>
            <form onSubmit={handleAddSubmit} noValidate className="space-y-3.5">
              <div className="space-y-1">
                <label htmlFor={nameId} className="block text-xs font-medium text-foreground">
                  {t("settings:mcp.fieldName")}
                </label>
                <Input
                  id={nameId}
                  value={name}
                  onChange={event => { setName(event.target.value); setFormError(null); }}
                  placeholder={t("settings:mcp.fieldNamePlaceholder")}
                  className="h-8 rounded-lg font-mono text-xs"
                />
              </div>

              <div className="space-y-1">
                <label htmlFor={transportId} className="block text-xs font-medium text-foreground">
                  {t("settings:mcp.fieldTransport")}
                </label>
                <Select value={transport} onValueChange={v => { if (v === "http" || v === "stdio") setTransport(v); }}>
                  <SelectTrigger id={transportId} size="sm" className="h-8 w-full rounded-lg text-xs">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="http">{t("settings:mcp.transportHttp")}</SelectItem>
                    <SelectItem value="stdio">{t("settings:mcp.transportStdio")}</SelectItem>
                  </SelectContent>
                </Select>
              </div>

              {transport === "http" ? (
                <>
                  <div className="space-y-1">
                    <label htmlFor={urlId} className="block text-xs font-medium text-foreground">
                      {t("settings:mcp.fieldUrl")}
                    </label>
                    <Input
                      id={urlId}
                      type="url"
                      value={url}
                      onChange={event => { setUrl(event.target.value); setFormError(null); }}
                      placeholder="https://mcp.example.com/mcp"
                      className="h-8 rounded-lg font-mono text-xs"
                    />
                  </div>
                  <div className="space-y-1">
                    <label htmlFor={headersId} className="block text-xs font-medium text-foreground">
                      {t("settings:mcp.fieldHeaders")}
                    </label>
                    <Textarea
                      id={headersId}
                      rows={2}
                      value={headersText}
                      onChange={event => setHeadersText(event.target.value)}
                      placeholder="Authorization: Bearer your-token"
                      className="rounded-lg font-mono text-xs"
                    />
                  </div>
                </>
              ) : (
                <>
                  <div className="space-y-1">
                    <label htmlFor={commandId} className="block text-xs font-medium text-foreground">
                      {t("settings:mcp.fieldCommand")}
                    </label>
                    <Input
                      id={commandId}
                      value={command}
                      onChange={event => { setCommand(event.target.value); setFormError(null); }}
                      placeholder={t("settings:mcp.fieldCommandPlaceholder")}
                      className="h-8 rounded-lg font-mono text-xs"
                    />
                  </div>
                  <div className="space-y-1">
                    <label htmlFor={argsId} className="block text-xs font-medium text-foreground">
                      {t("settings:mcp.fieldArgs")}
                    </label>
                    <Input
                      id={argsId}
                      value={argsText}
                      onChange={event => setArgsText(event.target.value)}
                      placeholder={t("settings:mcp.fieldArgsPlaceholder")}
                      className="h-8 rounded-lg font-mono text-xs"
                    />
                  </div>
                  <div className="space-y-1">
                    <label htmlFor={envId} className="block text-xs font-medium text-foreground">
                      {t("settings:mcp.fieldEnv")}
                    </label>
                    <Textarea
                      id={envId}
                      rows={2}
                      value={envText}
                      onChange={event => setEnvText(event.target.value)}
                      placeholder="API_KEY=..."
                      className="rounded-lg font-mono text-xs"
                    />
                  </div>
                </>
              )}

              {formError && (
                <p role="alert" className="text-xs text-status-danger">{formError}</p>
              )}

              <DialogFooter>
                <Button type="button" variant="ghost" size="sm" onClick={() => setDialogOpen(false)}>
                  {t("settings:providers.cancel")}
                </Button>
                <Button type="submit" size="sm" disabled={saving}>
                  {saving && <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />}
                  {t("settings:mcp.saveServer")}
                </Button>
              </DialogFooter>
            </form>
          </DialogContent>
        </Dialog>
      )}
    </section>
  );
}
