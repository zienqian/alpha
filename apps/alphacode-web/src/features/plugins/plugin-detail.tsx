import { useEffect, useState, type FormEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  CheckCircle2,
  ExternalLink,
  Globe,
  KeyRound,
  LoaderCircle,
  Play,
  Plug,
  RefreshCw,
  Settings2,
  Sparkles,
  Terminal,
  Trash2,
  Unplug,
  Wrench,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import { useTranslation } from "@/i18n/react";
import { cn } from "@/lib/utils";
import type { McpTestStatusView } from "@/features/settings/governance-api";
import {
  disconnectPluginOAuth,
  getPluginDetail,
  installPlugin,
  pluginDetailQueryKey,
  pluginsMarketplaceQueryKey,
  savePluginCredentials,
  startPluginOAuth,
  testPluginMcp,
  togglePluginEnabled,
  uninstallPlugin,
  type PluginDetailView,
} from "./api";
import { PluginBrandIcon } from "./plugin-icon";

function openExternalUrl(url: string) {
  window.open(url, "_blank", "noopener,noreferrer");
}

function StatusPill({ state }: { state: PluginDetailView["connectionState"] }) {
  const { t } = useTranslation();
  if (state === "connected") {
    return (
      <span className="inline-flex items-center gap-1 rounded-full border border-status-success/30 bg-status-success/10 px-2.5 py-0.5 text-[0.6875rem] font-medium text-status-success">
        <CheckCircle2 className="size-3" aria-hidden="true" />
        {t("skills:plugins.status.connected")}
      </span>
    );
  }
  if (state === "ready") {
    return (
      <span className="inline-flex items-center gap-1 rounded-full border border-status-success/30 bg-status-success/10 px-2.5 py-0.5 text-[0.6875rem] font-medium text-status-success">
        <CheckCircle2 className="size-3" aria-hidden="true" />
        {t("skills:plugins.status.ready")}
      </span>
    );
  }
  if (state === "auth_required") {
    return (
      <span className="inline-flex items-center gap-1 rounded-full border border-status-warning/35 bg-status-warning/10 px-2.5 py-0.5 text-[0.6875rem] font-medium text-status-warning">
        <KeyRound className="size-3" aria-hidden="true" />
        {t("skills:plugins.status.authRequired")}
      </span>
    );
  }
  if (state === "disabled") {
    return (
      <span className="inline-flex items-center rounded-full bg-muted px-2.5 py-0.5 text-[0.6875rem] font-medium text-muted-foreground">
        {t("skills:plugins.status.disabled")}
      </span>
    );
  }
  return null;
}

export function PluginDetailPage({
  pluginId,
  projectId,
  onBack,
  onUsePrompt,
  onUseSkill,
}: {
  pluginId: string;
  projectId?: string;
  onBack: () => void;
  onUsePrompt: (prompt: string) => void;
  onUseSkill: (skillName: string) => void;
}) {
  const { t, i18n } = useTranslation();
  const isZh = i18n.language.toLowerCase().startsWith("zh");
  const client = useQueryClient();

  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [oauthPending, setOauthPending] = useState(false);
  const [showCredentials, setShowCredentials] = useState(false);
  const [credentialValues, setCredentialValues] = useState<Record<string, string>>({});
  const [testStatuses, setTestStatuses] = useState<Record<string, McpTestStatusView>>({});
  const [feedback, setFeedback] = useState<{ tone: "success" | "error"; message: string } | null>(null);

  const detailQuery = useQuery({
    queryKey: pluginDetailQueryKey(pluginId, projectId),
    queryFn: ({ signal }) => getPluginDetail(pluginId, signal, projectId),
    retry: false,
  });

  const plugin = detailQuery.data;

  // Poll and refetch on focus while waiting for browser OAuth completion.
  useEffect(() => {
    if (!oauthPending) return;
    const refresh = () => {
      void detailQuery.refetch();
      void client.invalidateQueries({ queryKey: pluginsMarketplaceQueryKey(projectId) });
    };
    const interval = window.setInterval(refresh, 2500);
    window.addEventListener("focus", refresh);
    return () => {
      window.clearInterval(interval);
      window.removeEventListener("focus", refresh);
    };
  }, [oauthPending, detailQuery, client, projectId]);

  useEffect(() => {
    if (oauthPending && plugin?.connectionState === "connected") {
      setOauthPending(false);
      setFeedback({ tone: "success", message: t("skills:plugins.status.connected") });
    }
  }, [oauthPending, plugin?.connectionState, t]);

  async function refreshAll() {
    await Promise.all([
      client.invalidateQueries({ queryKey: pluginDetailQueryKey(pluginId, projectId) }),
      client.invalidateQueries({ queryKey: pluginsMarketplaceQueryKey(projectId) }),
    ]);
  }

  async function handleStartOAuth(targetId: string) {
    setBusyAction("oauth");
    setFeedback(null);
    try {
      const started = await startPluginOAuth(targetId);
      if (started.authorizationUrl) {
        setOauthPending(true);
        openExternalUrl(started.authorizationUrl);
      }
    } catch (error) {
      setFeedback({
        tone: "error",
        message: error instanceof Error ? error.message : t("settings:mcp.oauthFailed"),
      });
    } finally {
      setBusyAction(null);
    }
  }

  async function handleInstallAndConnect() {
    if (!plugin || busyAction) return;
    setBusyAction("install");
    setFeedback(null);
    try {
      const result = await installPlugin({ marketplaceId: plugin.id });
      await refreshAll();
      if (result.nextAction === "oauth") {
        await handleStartOAuth(plugin.id);
      } else if (result.nextAction === "credentials") {
        setShowCredentials(true);
      }
    } catch (error) {
      setFeedback({
        tone: "error",
        message: error instanceof Error ? error.message : t("skills:plugins.importFailed"),
      });
    } finally {
      setBusyAction(null);
    }
  }

  async function handleToggle(enabled: boolean) {
    if (!plugin || busyAction) return;
    setBusyAction("toggle");
    setFeedback(null);
    try {
      await togglePluginEnabled(plugin.id, enabled);
      await refreshAll();
    } finally {
      setBusyAction(null);
    }
  }

  async function handleUninstall() {
    if (!plugin || busyAction) return;
    setBusyAction("uninstall");
    setFeedback(null);
    try {
      await uninstallPlugin(plugin.id);
      setOauthPending(false);
      setTestStatuses({});
      await refreshAll();
      if (!plugin.curated) {
        onBack();
      }
    } finally {
      setBusyAction(null);
    }
  }

  async function handleDisconnectOAuth() {
    if (!plugin || busyAction) return;
    setBusyAction("disconnect");
    setFeedback(null);
    try {
      await disconnectPluginOAuth(plugin.id);
      setOauthPending(false);
      setTestStatuses({});
      await refreshAll();
    } finally {
      setBusyAction(null);
    }
  }

  async function handleTestMcp() {
    if (!plugin || busyAction) return;
    setBusyAction("test");
    setFeedback(null);
    try {
      const res = await testPluginMcp(plugin.id);
      const next: Record<string, McpTestStatusView> = {};
      for (const status of res.statuses) {
        next[status.name] = status;
      }
      setTestStatuses(next);
    } catch (error) {
      setFeedback({
        tone: "error",
        message: error instanceof Error ? error.message : t("settings:mcp.testRequestFailed"),
      });
    } finally {
      setBusyAction(null);
    }
  }

  async function handleSaveCredentials(event: FormEvent) {
    event.preventDefault();
    if (!plugin || busyAction) return;
    setBusyAction("credentials");
    setFeedback(null);
    try {
      await savePluginCredentials(plugin.id, credentialValues);
      setCredentialValues({});
      setShowCredentials(false);
      setFeedback({ tone: "success", message: t("skills:plugins.detail.credentialsSaved") });
      await refreshAll();
    } catch (error) {
      setFeedback({
        tone: "error",
        message: error instanceof Error ? error.message : t("settings:mcp.saveFailed"),
      });
    } finally {
      setBusyAction(null);
    }
  }

  if (detailQuery.isLoading) {
    return (
      <div className="mx-auto w-full max-w-[820px] space-y-6 px-5 py-7 sm:px-8">
        <div className="flex items-center gap-4">
          <Skeleton className="size-13 rounded-2xl" />
          <div className="flex-1 space-y-2">
            <Skeleton className="h-6 w-40 rounded-md" />
            <Skeleton className="h-4 w-72 rounded-md" />
          </div>
          <Skeleton className="h-9 w-28 rounded-full" />
        </div>
        <Skeleton className="h-36 w-full rounded-2xl" />
        <Skeleton className="h-24 w-full rounded-xl" />
      </div>
    );
  }

  if (detailQuery.isError || !plugin) {
    return (
      <div className="mx-auto flex w-full max-w-[820px] flex-col items-start gap-3 px-5 py-10 sm:px-8">
        <Button type="button" variant="ghost" size="sm" onClick={onBack} className="-ms-2 text-muted-foreground">
          <ArrowLeft className="size-3.5" aria-hidden="true" />
          {t("skills:plugins.actions.backToPlugins")}
        </Button>
        <h1 className="text-base font-semibold text-foreground">{t("skills:plugins.detail.notFoundTitle")}</h1>
        <p className="text-sm text-muted-foreground">{t("skills:plugins.detail.notFoundDescription")}</p>
      </div>
    );
  }

  const tagline = isZh ? plugin.taglineZh : plugin.tagline;
  const longDescription = isZh ? plugin.longDescriptionZh : plugin.longDescription;
  const prompts = isZh && plugin.defaultPromptsZh.length > 0 ? plugin.defaultPromptsZh : plugin.defaultPrompts;
  const categoryLabel = t(`skills:plugins.categories.${plugin.category}` as const);
  const credentialFields = plugin.auth?.credentialFields ?? [];
  const accent = plugin.brandColor ?? "#6366F1";

  return (
    <section className="min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto w-full max-w-[820px] space-y-7 px-5 py-7 sm:px-8">
        {/* Header */}
        <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex min-w-0 items-center gap-3.5">
            <PluginBrandIcon iconKey={plugin.iconKey} brandColor={plugin.brandColor} size="lg" />
            <div className="min-w-0 space-y-1">
              <div className="flex flex-wrap items-center gap-2">
                <h1 className="text-xl leading-7 font-semibold tracking-[-0.02em] text-foreground">
                  {plugin.displayName}
                </h1>
                <StatusPill state={plugin.connectionState} />
              </div>
              <p className="text-xs leading-5 text-muted-foreground">
                {t("skills:plugins.detail.publishedBy", { developer: plugin.developerName })}
                {tagline ? ` · ${tagline}` : ""}
              </p>
            </div>
          </div>

          <div className="flex shrink-0 flex-wrap items-center gap-2">
            {plugin.installed && (
              <>
                <Switch
                  checked={plugin.enabled}
                  disabled={Boolean(busyAction)}
                  aria-label={plugin.enabled ? t("skills:plugins.actions.disable") : t("skills:plugins.actions.enable")}
                  onCheckedChange={checked => void handleToggle(checked)}
                />
                {credentialFields.length > 0 && (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="h-8 rounded-full px-3 text-xs"
                    onClick={() => setShowCredentials(v => !v)}
                  >
                    <Settings2 className="size-3.5" aria-hidden="true" />
                    {t("skills:plugins.actions.settings")}
                  </Button>
                )}
                {plugin.source !== "builtin" && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    disabled={Boolean(busyAction)}
                    aria-label={t("skills:plugins.actions.uninstall")}
                    title={t("skills:plugins.actions.uninstall")}
                    onClick={() => void handleUninstall()}
                    className="size-8 rounded-full text-muted-foreground hover:text-status-danger"
                  >
                    <Trash2 className="size-3.5" aria-hidden="true" />
                  </Button>
                )}
              </>
            )}

            {!plugin.installed ? (
              <Button
                type="button"
                size="sm"
                disabled={Boolean(busyAction)}
                onClick={() => void handleInstallAndConnect()}
                className="h-8.5 rounded-full px-4 text-xs font-medium"
              >
                {busyAction === "install" || busyAction === "oauth"
                  ? <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />
                  : null}
                {busyAction === "install"
                  ? t("skills:plugins.actions.installing")
                  : plugin.authKind === "oauth"
                    ? t("skills:plugins.actions.installAndConnect")
                    : t("skills:plugins.actions.install")}
              </Button>
            ) : plugin.connectionState === "auth_required" && plugin.authKind === "oauth" ? (
              <Button
                type="button"
                size="sm"
                disabled={Boolean(busyAction)}
                onClick={() => void handleStartOAuth(plugin.id)}
                className="h-8.5 rounded-full px-4 text-xs font-medium"
              >
                {busyAction === "oauth"
                  ? <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />
                  : <KeyRound className="size-3.5" aria-hidden="true" />}
                {busyAction === "oauth"
                  ? t("skills:plugins.actions.connecting")
                  : t("skills:plugins.actions.connectAccount")}
              </Button>
            ) : (
              <Button
                type="button"
                size="sm"
                disabled={!plugin.enabled}
                onClick={() => onUsePrompt(prompts[0] ?? "")}
                className="h-8.5 rounded-full px-4 text-xs font-medium"
              >
                {t("skills:plugins.actions.useInChat")}
                <ArrowRight className="size-3.5" aria-hidden="true" />
              </Button>
            )}
          </div>
        </div>

        {/* OAuth Pending Banner */}
        {oauthPending && (
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-primary/25 bg-primary/5 px-4 py-3.5">
            <div className="flex min-w-0 items-center gap-3">
              <LoaderCircle className="size-4 shrink-0 animate-spin text-primary" aria-hidden="true" />
              <div className="min-w-0">
                <p className="text-xs font-medium text-foreground">{t("skills:plugins.detail.oauthPendingTitle")}</p>
                <p className="text-xs text-muted-foreground">{t("skills:plugins.detail.oauthPendingDescription")}</p>
              </div>
            </div>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-7.5 rounded-full px-3 text-xs"
              onClick={() => void refreshAll()}
            >
              <RefreshCw className="size-3" aria-hidden="true" />
              {t("skills:plugins.detail.oauthCheckNow")}
            </Button>
          </div>
        )}

        {/* Transient Feedback Banner */}
        {feedback && (
          <div
            role="status"
            className={cn(
              "flex items-center gap-2 rounded-xl border px-3.5 py-2.5 text-xs",
              feedback.tone === "success"
                ? "border-status-success/30 bg-status-success/8 text-status-success"
                : "border-status-danger/30 bg-status-danger/8 text-status-danger",
            )}
          >
            {feedback.tone === "success"
              ? <CheckCircle2 className="size-3.5 shrink-0" aria-hidden="true" />
              : <AlertTriangle className="size-3.5 shrink-0" aria-hidden="true" />}
            <span>{feedback.message}</span>
          </div>
        )}

        {/* Starter Prompts Hero Banner (mirrors Codex Figma detail experience) */}
        {prompts.length > 0 && (
          <div
            className="relative overflow-hidden rounded-2xl border border-border/75 px-5 py-7 sm:px-8"
            style={{
              background: `linear-gradient(135deg, ${accent}18 0%, ${accent}0a 50%, transparent 100%)`,
            }}
          >
            <div className="flex flex-col items-center gap-2.5">
              {prompts.slice(0, 3).map(prompt => (
                <button
                  key={prompt}
                  type="button"
                  onClick={() => onUsePrompt(prompt)}
                  className="group inline-flex max-w-full items-center gap-2.5 rounded-full border border-border/80 bg-background/92 px-4 py-2 text-left text-xs text-foreground shadow-xs backdrop-blur-xs transition-all hover:border-foreground/25 hover:bg-background"
                >
                  <PluginBrandIcon iconKey={plugin.iconKey} brandColor={plugin.brandColor} size="xs" />
                  <span className="truncate">{prompt}</span>
                  <span className="flex size-5 shrink-0 items-center justify-center rounded-full bg-muted text-muted-foreground transition-colors group-hover:bg-foreground group-hover:text-background">
                    <ArrowRight className="size-3" aria-hidden="true" />
                  </span>
                </button>
              ))}
            </div>
          </div>
        )}

        {/* Long Description */}
        {longDescription && (
          <p className="text-[0.875rem] leading-6.5 text-foreground/88">
            {longDescription}
          </p>
        )}

        {/* Optional / Required Credential Form */}
        {showCredentials && credentialFields.length > 0 && (
          <form onSubmit={handleSaveCredentials} className="space-y-3 rounded-2xl border border-border/80 bg-card p-4 sm:p-5">
            <h2 className="text-sm font-semibold text-foreground">{t("skills:plugins.detail.credentialsHeading")}</h2>
            {credentialFields.map(field => (
              <div key={field.key} className="space-y-1">
                <label className="block text-xs font-medium text-foreground">{field.label}</label>
                <Input
                  type={field.secret === false ? "text" : "password"}
                  value={credentialValues[field.key] ?? ""}
                  onChange={e => setCredentialValues(prev => ({ ...prev, [field.key]: e.target.value }))}
                  placeholder={field.placeholder ?? ""}
                  className="h-8.5 rounded-lg font-mono text-xs"
                />
              </div>
            ))}
            <div className="flex justify-end gap-2 pt-1">
              <Button type="button" variant="ghost" size="sm" onClick={() => setShowCredentials(false)}>
                {t("settings:providers.cancel")}
              </Button>
              <Button type="submit" size="sm" disabled={busyAction === "credentials"}>
                {busyAction === "credentials" && <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />}
                {busyAction === "credentials" ? t("skills:plugins.actions.saving") : t("skills:plugins.actions.saveCredentials")}
              </Button>
            </div>
          </form>
        )}

        {/* Apps & MCP Section */}
        {plugin.mcpServers.length > 0 && (
          <div className="space-y-3">
            <div className="flex items-center gap-2">
              <h2 className="text-[0.9375rem] font-semibold tracking-[-0.01em] text-foreground">
                {t("skills:plugins.detail.appsHeading")}
              </h2>
              <span className="text-xs font-medium text-muted-foreground tabular-nums">
                {plugin.mcpServers.length}
              </span>
            </div>

            <div className="divide-y divide-separator overflow-hidden rounded-2xl border border-border/80 bg-card">
              {plugin.mcpServers.map(server => {
                const testResult = testStatuses[server.name];
                const endpoint = server.transport === "stdio"
                  ? [server.command, ...(server.args ?? [])].filter(Boolean).join(" ")
                  : server.url ?? "";
                const serverDesc = isZh ? (server.descriptionZh ?? server.description) : server.description;

                return (
                  <div key={server.name} className="space-y-3 p-4 sm:p-5">
                    <div className="flex flex-wrap items-start justify-between gap-3">
                      <div className="flex min-w-0 flex-1 items-start gap-3">
                        <PluginBrandIcon iconKey={plugin.iconKey} brandColor={plugin.brandColor} size="sm" className="mt-0.5" />
                        <div className="min-w-0 flex-1 space-y-1">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="text-[0.875rem] font-medium text-foreground">
                              {server.displayName ?? server.name}
                            </span>
                            <span className="inline-flex items-center gap-1 rounded-full bg-muted px-2 py-0.5 text-[0.625rem] font-medium text-muted-foreground">
                              {server.transport === "stdio"
                                ? <Terminal className="size-2.5" aria-hidden="true" />
                                : <Globe className="size-2.5" aria-hidden="true" />}
                              {server.transport.toUpperCase()}
                            </span>
                            {server.hasOAuthToken && (
                              <span className="inline-flex items-center gap-1 rounded-full border border-status-success/30 bg-status-success/10 px-2 py-0.5 text-[0.625rem] font-medium text-status-success">
                                <CheckCircle2 className="size-2.5" aria-hidden="true" />
                                {t("settings:mcp.oauthConnectedBadge")}
                              </span>
                            )}
                            {testResult?.status === "connected" && (
                              <span className="inline-flex items-center gap-1 rounded-full border border-status-success/30 bg-status-success/10 px-2 py-0.5 text-[0.625rem] font-medium text-status-success tabular-nums">
                                <CheckCircle2 className="size-2.5" aria-hidden="true" />
                                {t("skills:plugins.detail.toolsDiscovered", {
                                  count: testResult.tools.length,
                                  ms: testResult.latencyMs ?? 0,
                                })}
                              </span>
                            )}
                            {testResult?.status === "auth_required" && (
                              <span className="inline-flex items-center gap-1 rounded-full border border-status-warning/35 bg-status-warning/10 px-2 py-0.5 text-[0.625rem] font-medium text-status-warning">
                                <KeyRound className="size-2.5" aria-hidden="true" />
                                {t("settings:mcp.authRequiredBadge")}
                              </span>
                            )}
                          </div>
                          {serverDesc && (
                            <p className="text-xs leading-5 text-muted-foreground">{serverDesc}</p>
                          )}
                          {endpoint && (
                            <p className="truncate font-mono text-[0.6875rem] text-muted-foreground/85" title={endpoint}>
                              {endpoint}
                            </p>
                          )}
                        </div>
                      </div>

                      {plugin.installed && (
                        <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                          {server.transport === "http" && plugin.authKind === "oauth" && (
                            server.hasOAuthToken ? (
                              <Button
                                type="button"
                                variant="outline"
                                size="sm"
                                disabled={Boolean(busyAction)}
                                onClick={() => void handleDisconnectOAuth()}
                                className="h-7.5 rounded-full px-3 text-xs"
                              >
                                <Unplug className="size-3" aria-hidden="true" />
                                {t("skills:plugins.actions.disconnect")}
                              </Button>
                            ) : (
                              <Button
                                type="button"
                                variant="outline"
                                size="sm"
                                disabled={Boolean(busyAction)}
                                onClick={() => void handleStartOAuth(plugin.id)}
                                className="h-7.5 rounded-full px-3 text-xs"
                              >
                                <KeyRound className="size-3" aria-hidden="true" />
                                {t("skills:plugins.actions.connectAccount")}
                              </Button>
                            )
                          )}
                          {plugin.enabled && (
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              disabled={Boolean(busyAction)}
                              onClick={() => void handleTestMcp()}
                              className="h-7.5 rounded-full px-3 text-xs"
                            >
                              {busyAction === "test"
                                ? <LoaderCircle className="size-3 animate-spin" aria-hidden="true" />
                                : <Play className="size-3" aria-hidden="true" />}
                              {busyAction === "test"
                                ? t("skills:plugins.actions.testing")
                                : t("skills:plugins.actions.testConnection")}
                            </Button>
                          )}
                        </div>
                      )}
                    </div>

                    {testResult?.status === "error" && testResult.error && (
                      <p role="alert" className="rounded-lg border border-status-danger/30 bg-status-danger/8 px-3 py-2 text-xs text-status-danger">
                        {testResult.error}
                      </p>
                    )}

                    {testResult?.status === "auth_required" && (
                      <p className="rounded-lg border border-status-warning/35 bg-status-warning/8 px-3 py-2 text-xs text-status-warning">
                        {t("skills:plugins.detail.authRequiredHint")}
                      </p>
                    )}

                    {testResult?.status === "connected" && testResult.tools.length > 0 && (
                      <ul className="max-h-48 space-y-1 overflow-y-auto border-t border-separator pt-2.5">
                        {testResult.tools.map(tool => (
                          <li
                            key={tool.qualifiedName}
                            className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-muted/45 px-2.5 py-1.5 text-[0.75rem]"
                          >
                            <span className="flex min-w-0 items-center gap-1.5">
                              <Wrench className="size-3 shrink-0 text-muted-foreground" aria-hidden="true" />
                              <code className="truncate font-mono text-foreground">{tool.name}</code>
                            </span>
                            <span className="shrink-0 rounded-full bg-background px-2 py-0.5 text-[0.625rem] text-muted-foreground">
                              {tool.annotations?.readOnlyHint
                                ? t("settings:mcp.toolReadOnly")
                                : t("settings:mcp.toolRequiresApproval")}
                            </span>
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {/* Bundled Skills Section */}
        {plugin.skills.length > 0 && (
          <div className="space-y-3">
            <div className="flex items-center gap-2">
              <h2 className="text-[0.9375rem] font-semibold tracking-[-0.01em] text-foreground">
                {t("skills:plugins.detail.skillsHeading")}
              </h2>
              <span className="text-xs font-medium text-muted-foreground tabular-nums">
                {plugin.skills.length}
              </span>
            </div>

            <div className="divide-y divide-separator overflow-hidden rounded-2xl border border-border/80 bg-card">
              {plugin.skills.map(skill => (
                <div
                  key={skill.name}
                  className="flex items-center justify-between gap-3 px-4 py-3 sm:px-5"
                >
                  <div className="flex min-w-0 flex-1 items-start gap-3">
                    <span className="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-lg bg-muted/75 text-muted-foreground">
                      <Sparkles className="size-3.5" aria-hidden="true" />
                    </span>
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-[0.8125rem] font-medium text-foreground">{skill.title}</p>
                      <p className="line-clamp-1 text-xs text-muted-foreground">
                        {isZh && skill.descriptionZh ? skill.descriptionZh : skill.description}
                      </p>
                    </div>
                  </div>
                  {plugin.installed && plugin.enabled && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      onClick={() => onUseSkill(skill.name)}
                      className="h-7 shrink-0 rounded-full px-2.5 text-xs text-muted-foreground hover:text-foreground"
                    >
                      {t("skills:market.useInChat")}
                    </Button>
                  )}
                </div>
              ))}
            </div>
          </div>
        )}

        {/* Information & Metadata Table */}
        <div className="space-y-3">
          <h2 className="text-[0.9375rem] font-semibold tracking-[-0.01em] text-foreground">
            {t("skills:plugins.detail.infoHeading")}
          </h2>

          <dl className="divide-y divide-separator overflow-hidden rounded-2xl border border-border/80 bg-card text-xs">
            <div className="flex items-center justify-between gap-4 px-4 py-2.5 sm:px-5">
              <dt className="text-muted-foreground">{t("skills:plugins.detail.developer")}</dt>
              <dd className="font-medium text-foreground">{plugin.developerName}</dd>
            </div>
            <div className="flex items-center justify-between gap-4 px-4 py-2.5 sm:px-5">
              <dt className="text-muted-foreground">{t("skills:plugins.detail.category")}</dt>
              <dd className="font-medium text-foreground">{categoryLabel}</dd>
            </div>
            <div className="flex items-center justify-between gap-4 px-4 py-2.5 sm:px-5">
              <dt className="text-muted-foreground">{t("skills:plugins.detail.version")}</dt>
              <dd className="font-mono font-medium text-foreground">{plugin.version}</dd>
            </div>
            <div className="flex items-center justify-between gap-4 px-4 py-2.5 sm:px-5">
              <dt className="text-muted-foreground">{t("skills:plugins.detail.format")}</dt>
              <dd className="inline-flex items-center gap-1 font-medium text-foreground">
                <Plug className="size-3 text-muted-foreground" aria-hidden="true" />
                {plugin.format === "codex" ? t("skills:plugins.badges.codexCompatible") : "AlphaCode"}
              </dd>
            </div>
            {plugin.websiteUrl && (
              <div className="flex items-center justify-between gap-4 px-4 py-2.5 sm:px-5">
                <dt className="text-muted-foreground">{t("skills:plugins.detail.website")}</dt>
                <dd>
                  <a
                    href={plugin.websiteUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1 text-foreground hover:underline"
                    aria-label={t("skills:plugins.detail.website")}
                  >
                    {new URL(plugin.websiteUrl).hostname}
                    <ExternalLink className="size-3 text-muted-foreground" aria-hidden="true" />
                  </a>
                </dd>
              </div>
            )}
            {plugin.privacyPolicyUrl && (
              <div className="flex items-center justify-between gap-4 px-4 py-2.5 sm:px-5">
                <dt className="text-muted-foreground">{t("skills:plugins.detail.privacyPolicy")}</dt>
                <dd>
                  <a
                    href={plugin.privacyPolicyUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1 text-muted-foreground hover:text-foreground"
                  >
                    {t("skills:plugins.detail.openLink")}
                    <ExternalLink className="size-3" aria-hidden="true" />
                  </a>
                </dd>
              </div>
            )}
            {plugin.termsOfServiceUrl && (
              <div className="flex items-center justify-between gap-4 px-4 py-2.5 sm:px-5">
                <dt className="text-muted-foreground">{t("skills:plugins.detail.termsOfService")}</dt>
                <dd>
                  <a
                    href={plugin.termsOfServiceUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1 text-muted-foreground hover:text-foreground"
                  >
                    {t("skills:plugins.detail.openLink")}
                    <ExternalLink className="size-3" aria-hidden="true" />
                  </a>
                </dd>
              </div>
            )}
          </dl>

          <p className="text-[0.6875rem] leading-5 text-muted-foreground">
            {t("skills:plugins.detail.disclaimer")}
          </p>
        </div>
      </div>
    </section>
  );
}
