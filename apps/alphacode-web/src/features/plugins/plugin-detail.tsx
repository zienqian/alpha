import { useEffect, useState, type FormEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  CheckCircle2,
  ExternalLink,
  KeyRound,
  LoaderCircle,
  MoreHorizontal,
  Play,
  Power,
  RefreshCw,
  Settings2,
  Trash2,
  Unplug,
  Wrench,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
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
  type PluginIconKey,
} from "./api";
import { PluginBrandGlyph, PluginBrandIcon, PluginSkillRowIcon } from "./plugin-icon";

function openExternalUrl(url: string) {
  window.open(url, "_blank", "noopener,noreferrer");
}

function heroBannerStyle(iconKey?: PluginIconKey, brandColor?: string): React.CSSProperties {
  if (iconKey === "figma") {
    return {
      background:
        "radial-gradient(62% 125% at 14% 18%, rgba(132, 162, 255, 0.36) 0%, rgba(132, 162, 255, 0) 68%), radial-gradient(60% 120% at 88% 22%, rgba(186, 146, 255, 0.34) 0%, rgba(186, 146, 255, 0) 68%), radial-gradient(75% 100% at 50% 100%, rgba(140, 212, 255, 0.24) 0%, rgba(140, 212, 255, 0) 70%), linear-gradient(135deg, rgba(162, 180, 255, 0.18) 0%, rgba(206, 186, 255, 0.16) 100%)",
    };
  }
  if (iconKey === "github") {
    return {
      background:
        "radial-gradient(62% 125% at 16% 18%, rgba(134, 158, 255, 0.34) 0%, rgba(134, 158, 255, 0) 68%), radial-gradient(60% 120% at 86% 24%, rgba(178, 146, 255, 0.30) 0%, rgba(178, 146, 255, 0) 68%), radial-gradient(70% 100% at 50% 100%, rgba(154, 198, 255, 0.22) 0%, rgba(154, 198, 255, 0) 70%), linear-gradient(135deg, rgba(158, 178, 255, 0.16) 0%, rgba(196, 182, 255, 0.14) 100%)",
    };
  }
  if (iconKey === "linear") {
    return {
      background:
        "radial-gradient(62% 125% at 15% 20%, rgba(94, 106, 210, 0.32) 0%, rgba(94, 106, 210, 0) 70%), radial-gradient(60% 115% at 86% 85%, rgba(147, 112, 255, 0.26) 0%, rgba(147, 112, 255, 0) 70%), linear-gradient(135deg, rgba(120, 134, 240, 0.14) 0%, rgba(176, 154, 255, 0.12) 100%)",
    };
  }
  if (iconKey === "playwright") {
    return {
      background:
        "radial-gradient(60% 120% at 15% 20%, rgba(46, 173, 51, 0.24) 0%, rgba(46, 173, 51, 0) 70%), radial-gradient(55% 110% at 85% 85%, rgba(226, 87, 76, 0.18) 0%, rgba(226, 87, 76, 0) 70%), linear-gradient(135deg, rgba(120, 216, 148, 0.12) 0%, rgba(242, 168, 156, 0.10) 100%)",
    };
  }
  if (iconKey === "context7") {
    return {
      background:
        "radial-gradient(60% 120% at 18% 20%, rgba(16, 185, 129, 0.26) 0%, rgba(16, 185, 129, 0) 70%), radial-gradient(55% 110% at 84% 80%, rgba(56, 189, 248, 0.22) 0%, rgba(56, 189, 248, 0) 70%)",
    };
  }
  if (iconKey === "sentry") {
    return {
      background:
        "radial-gradient(60% 120% at 18% 20%, rgba(117, 83, 255, 0.28) 0%, rgba(117, 83, 255, 0) 70%), radial-gradient(55% 110% at 85% 85%, rgba(251, 113, 133, 0.20) 0%, rgba(251, 113, 133, 0) 70%)",
    };
  }
  const accent = brandColor ?? "#6366F1";
  return {
    background: `radial-gradient(65% 120% at 15% 15%, ${accent}28 0%, transparent 70%), radial-gradient(60% 110% at 85% 90%, ${accent}1c 0%, transparent 70%)`,
  };
}

function StatusPill({ state }: { state: PluginDetailView["connectionState"] }) {
  const { t } = useTranslation();
  if (state === "connected") {
    return (
      <span className="inline-flex items-center gap-1.5 rounded-full bg-status-success/10 px-2.5 py-0.5 text-xs font-medium text-status-success">
        <span className="size-1.5 rounded-full bg-status-success" aria-hidden="true" />
        {t("skills:plugins.status.connected")}
      </span>
    );
  }
  if (state === "ready") {
    return (
      <span className="inline-flex items-center gap-1.5 rounded-full bg-status-success/10 px-2.5 py-0.5 text-xs font-medium text-status-success">
        <span className="size-1.5 rounded-full bg-status-success" aria-hidden="true" />
        {t("skills:plugins.status.ready")}
      </span>
    );
  }
  if (state === "auth_required") {
    return (
      <span className="inline-flex items-center gap-1.5 rounded-full bg-status-warning/12 px-2.5 py-0.5 text-xs font-medium text-status-warning">
        <span className="size-1.5 rounded-full bg-status-warning" aria-hidden="true" />
        {t("skills:plugins.status.authRequired")}
      </span>
    );
  }
  if (state === "disabled") {
    return (
      <span className="inline-flex items-center gap-1.5 rounded-full bg-muted px-2.5 py-0.5 text-xs font-medium text-muted-foreground">
        <span className="size-1.5 rounded-full bg-muted-foreground/50" aria-hidden="true" />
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
  const [oauthStartedPluginId, setOauthStartedPluginId] = useState<string | null>(null);
  const [credentialsOverride, setCredentialsOverride] = useState<{ pluginId: string; open: boolean } | null>(null);
  const [credentialValues, setCredentialValues] = useState<Record<string, string>>({});
  const [testStatuses, setTestStatuses] = useState<Record<string, McpTestStatusView>>({});
  const [feedback, setFeedback] = useState<{ tone: "success" | "error"; message: string } | null>(null);

  const detailQuery = useQuery({
    queryKey: pluginDetailQueryKey(pluginId, projectId),
    queryFn: ({ signal }) => getPluginDetail(pluginId, signal, projectId),
    retry: false,
  });

  const plugin = detailQuery.data;
  const oauthStarted = oauthStartedPluginId === pluginId;
  const oauthCompleted = oauthStarted && plugin?.connectionState === "connected";
  const oauthPending = oauthStarted && !oauthCompleted;
  const displayFeedback = feedback ?? (
    oauthCompleted
      ? { tone: "success" as const, message: t("skills:plugins.status.connected") }
      : null
  );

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
        setOauthStartedPluginId(pluginId);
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
    setOauthStartedPluginId(null);
    setFeedback(null);
    try {
      const result = await installPlugin({ marketplaceId: plugin.id });
      await refreshAll();
      if (result.nextAction === "oauth") {
        await handleStartOAuth(plugin.id);
      } else if (result.nextAction === "credentials") {
        setCredentialsOverride({ pluginId: plugin.id, open: true });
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
    setOauthStartedPluginId(null);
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
    setOauthStartedPluginId(null);
    setFeedback(null);
    try {
      await uninstallPlugin(plugin.id);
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
    setOauthStartedPluginId(null);
    setFeedback(null);
    try {
      await disconnectPluginOAuth(plugin.id);
      setTestStatuses({});
      await refreshAll();
    } finally {
      setBusyAction(null);
    }
  }

  async function handleTestMcp() {
    if (!plugin || busyAction) return;
    setBusyAction("test");
    setOauthStartedPluginId(null);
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
    setOauthStartedPluginId(null);
    setFeedback(null);
    try {
      await savePluginCredentials(plugin.id, credentialValues);
      setCredentialValues({});
      setCredentialsOverride({ pluginId: plugin.id, open: false });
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
      <div className="mx-auto w-full max-w-[700px] space-y-7 px-6 py-8 sm:px-8">
        <div className="flex items-center gap-4">
          <Skeleton className="size-14 rounded-[16px]" />
          <div className="flex-1 space-y-2">
            <Skeleton className="h-6 w-36 rounded-md" />
            <Skeleton className="h-4 w-72 rounded-md" />
          </div>
          <Skeleton className="h-9 w-28 rounded-full" />
        </div>
        <Skeleton className="h-52 w-full rounded-[20px]" />
        <Skeleton className="h-24 w-full rounded-xl" />
      </div>
    );
  }

  if (detailQuery.isError || !plugin) {
    return (
      <div className="mx-auto flex w-full max-w-[700px] flex-col items-start gap-3 px-6 py-10 sm:px-8">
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
  const autoShowCredentials = Boolean(
    plugin.installed
    && plugin.connectionState === "auth_required"
    && plugin.authKind === "credential"
    && credentialFields.length > 0,
  );
  const showCredentials = credentialsOverride?.pluginId === plugin.id
    ? credentialsOverride.open
    : autoShowCredentials;

  return (
    <section className="min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto w-full max-w-[700px] space-y-7 px-6 py-8 sm:px-8 sm:py-9">
        {/* Header (matches Codex GitHub/Figma detail header) */}
        <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex min-w-0 items-center gap-4">
            <PluginBrandIcon iconKey={plugin.iconKey} brandColor={plugin.brandColor} size="lg" />
            <div className="min-w-0 space-y-1">
              <div className="flex flex-wrap items-center gap-2.5">
                <h1 className="text-[1.25rem] leading-6 font-semibold tracking-[-0.02em] text-foreground">
                  {plugin.displayName}
                </h1>
                <StatusPill state={plugin.connectionState} />
              </div>
              <p className="text-[0.8125rem] leading-5 text-muted-foreground">
                {t("skills:plugins.detail.publishedBy", { developer: plugin.developerName })}
                {tagline ? ` · ${tagline}` : ""}
              </p>
            </div>
          </div>

          <div className="flex shrink-0 flex-wrap items-center gap-2">
            {plugin.installed && (
              <>
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-sm"
                      disabled={Boolean(busyAction)}
                      aria-label={t("skills:plugins.actions.settings")}
                      className="size-8 rounded-full text-muted-foreground hover:bg-muted/70 hover:text-foreground"
                    >
                      <MoreHorizontal className="size-4" aria-hidden="true" />
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end" className="w-44">
                    <DropdownMenuItem onSelect={() => void handleToggle(!plugin.enabled)}>
                      <Power className="size-3.5" aria-hidden="true" />
                      {plugin.enabled ? t("skills:plugins.actions.disable") : t("skills:plugins.actions.enable")}
                    </DropdownMenuItem>
                    {plugin.source !== "builtin" && (
                      <>
                        <DropdownMenuSeparator />
                        <DropdownMenuItem
                          variant="destructive"
                          onSelect={() => void handleUninstall()}
                        >
                          <Trash2 className="size-3.5" aria-hidden="true" />
                          {t("skills:plugins.actions.uninstall")}
                        </DropdownMenuItem>
                      </>
                    )}
                  </DropdownMenuContent>
                </DropdownMenu>
                {credentialFields.length > 0 && (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="h-8.5 rounded-full border-border/80 bg-background px-3.5 text-xs font-medium shadow-none"
                    onClick={() => setCredentialsOverride({ pluginId: plugin.id, open: !showCredentials })}
                  >
                    <Settings2 className="size-3.5" aria-hidden="true" />
                    {t("skills:plugins.actions.settings")}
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
            ) : plugin.connectionState === "auth_required" && plugin.authKind === "credential" ? (
              <Button
                type="button"
                size="sm"
                disabled={Boolean(busyAction)}
                onClick={() => setCredentialsOverride({ pluginId: plugin.id, open: true })}
                className="h-8.5 rounded-full px-4 text-xs font-medium"
              >
                <KeyRound className="size-3.5" aria-hidden="true" />
                {t("skills:plugins.actions.configureCredentials")}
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
        {displayFeedback && (
          <div
            role="status"
            className={cn(
              "flex items-center gap-2 rounded-xl border px-3.5 py-2.5 text-xs",
              displayFeedback.tone === "success"
                ? "border-status-success/30 bg-status-success/8 text-status-success"
                : "border-status-danger/30 bg-status-danger/8 text-status-danger",
            )}
          >
            {displayFeedback.tone === "success"
              ? <CheckCircle2 className="size-3.5 shrink-0" aria-hidden="true" />
              : <AlertTriangle className="size-3.5 shrink-0" aria-hidden="true" />}
            <span>{displayFeedback.message}</span>
          </div>
        )}

        {/* Luminous Aurora Starter Prompts Banner (Codex-style frosted multi-line cards) */}
        {prompts.length > 0 && (
          <div
            className="relative overflow-hidden rounded-[20px] px-5 py-7 sm:px-10 sm:py-8"
            style={heroBannerStyle(plugin.iconKey, plugin.brandColor)}
          >
            <div className="relative z-10 mx-auto flex max-w-[480px] flex-col gap-3">
              {prompts.slice(0, 3).map(prompt => (
                <button
                  key={prompt}
                  type="button"
                  onClick={() => onUsePrompt(prompt)}
                  className="group flex w-full items-center justify-between gap-3.5 rounded-[16px] bg-background/88 px-4 py-3 text-left text-[0.8125rem] leading-5 text-foreground shadow-[0_2px_10px_rgba(0,0,0,0.05)] ring-1 ring-inset ring-black/[0.05] backdrop-blur-md transition-all duration-150 hover:-translate-y-0.5 hover:bg-background hover:shadow-[0_6px_18px_rgba(0,0,0,0.08)] dark:bg-card/85 dark:ring-white/[0.09]"
                >
                  <span className="min-w-0 flex-1">
                    <span className="me-1.5 inline-flex items-center gap-1 align-baseline font-semibold text-foreground">
                      <PluginBrandGlyph
                        iconKey={plugin.iconKey}
                        brandColor={plugin.brandColor}
                        className="inline-block size-3.5 translate-y-[2px]"
                      />
                      <span>{plugin.displayName}</span>
                    </span>
                    <span className="text-foreground/85">{prompt}</span>
                  </span>
                  <span className="flex size-6 shrink-0 items-center justify-center rounded-full bg-foreground/[0.07] text-foreground/70 transition-colors group-hover:bg-foreground group-hover:text-background">
                    <ArrowRight className="size-3.5" aria-hidden="true" />
                  </span>
                </button>
              ))}
            </div>
          </div>
        )}

        {/* Editorial Description */}
        {longDescription && (
          <p className="text-[0.875rem] leading-6.5 text-foreground/85">
            {longDescription}
          </p>
        )}

        {/* Optional / Required Credential Form */}
        {showCredentials && credentialFields.length > 0 && (
          <form onSubmit={handleSaveCredentials} className="space-y-3 rounded-2xl border border-border/75 bg-card p-5">
            <h2 className="text-sm font-semibold text-foreground">{t("skills:plugins.detail.credentialsHeading")}</h2>
            {credentialFields.map(field => (
              <div key={field.key} className="space-y-1">
                <label className="block text-xs font-medium text-foreground">{field.label}</label>
                <Input
                  type={field.secret === false ? "text" : "password"}
                  required={Boolean(field.required)}
                  value={credentialValues[field.key] ?? ""}
                  onChange={e => setCredentialValues(prev => ({ ...prev, [field.key]: e.target.value }))}
                  placeholder={field.placeholder ?? ""}
                  className="h-8.5 rounded-lg font-mono text-xs"
                />
              </div>
            ))}
            <div className="flex justify-end gap-2 pt-1">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => setCredentialsOverride({ pluginId: plugin.id, open: false })}
              >
                {t("settings:providers.cancel")}
              </Button>
              <Button type="submit" size="sm" disabled={busyAction === "credentials"}>
                {busyAction === "credentials" && <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />}
                {busyAction === "credentials" ? t("skills:plugins.actions.saving") : t("skills:plugins.actions.saveCredentials")}
              </Button>
            </div>
          </form>
        )}

        {/* Apps & MCP Section (Header + hairline divider + open rows) */}
        {plugin.mcpServers.length > 0 && (
          <div className="space-y-1">
            <div className="flex items-baseline gap-2 border-b border-border/60 pb-2.5">
              <h2 className="text-[0.9375rem] font-semibold tracking-[-0.012em] text-foreground">
                {t("skills:plugins.detail.appsHeading")}
              </h2>
              <span className="text-xs font-medium text-muted-foreground tabular-nums">
                {plugin.mcpServers.length}
              </span>
            </div>

            <div className="divide-y divide-border/45">
              {plugin.mcpServers.map(server => {
                const testResult = testStatuses[server.name];
                const endpoint = server.transport === "stdio"
                  ? [server.command, ...(server.args ?? [])].filter(Boolean).join(" ")
                  : server.url ?? "";
                const serverDesc = isZh ? (server.descriptionZh ?? server.description) : server.description;

                return (
                  <div key={server.name} className="space-y-3 py-3.5">
                    <div className="flex flex-wrap items-center justify-between gap-3">
                      <div className="flex min-w-0 flex-1 items-center gap-3.5">
                        <PluginBrandIcon iconKey={plugin.iconKey} brandColor={plugin.brandColor} size="sm" />
                        <div className="min-w-0 flex-1 space-y-0.5">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="text-[0.875rem] font-medium text-foreground">
                              {server.displayName ?? server.name}
                            </span>
                            {server.hasOAuthToken && (
                              <span className="inline-flex items-center gap-1 rounded-full bg-status-success/10 px-2 py-0.5 text-[0.625rem] font-medium text-status-success">
                                <CheckCircle2 className="size-2.5" aria-hidden="true" />
                                {t("settings:mcp.oauthConnectedBadge")}
                              </span>
                            )}
                            {testResult?.status === "connected" && (
                              <span className="inline-flex items-center gap-1 rounded-full bg-status-success/10 px-2 py-0.5 text-[0.625rem] font-medium text-status-success tabular-nums">
                                <CheckCircle2 className="size-2.5" aria-hidden="true" />
                                {t("skills:plugins.detail.toolsDiscovered", {
                                  count: testResult.tools.length,
                                  ms: testResult.latencyMs ?? 0,
                                })}
                              </span>
                            )}
                            {testResult?.status === "auth_required" && (
                              <span className="inline-flex items-center gap-1 rounded-full bg-status-warning/12 px-2 py-0.5 text-[0.625rem] font-medium text-status-warning">
                                <KeyRound className="size-2.5" aria-hidden="true" />
                                {t("settings:mcp.authRequiredBadge")}
                              </span>
                            )}
                          </div>
                          {serverDesc && (
                            <p className="text-[0.8125rem] leading-5 text-muted-foreground">{serverDesc}</p>
                          )}
                          {endpoint && (
                            <p className="truncate font-mono text-[0.75rem] text-muted-foreground/70" title={endpoint}>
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
                      <p role="alert" className="rounded-xl border border-status-danger/30 bg-status-danger/8 px-3 py-2 text-xs text-status-danger">
                        {testResult.error}
                      </p>
                    )}

                    {testResult?.status === "auth_required" && (
                      <p className="rounded-xl border border-status-warning/35 bg-status-warning/8 px-3 py-2 text-xs text-status-warning">
                        {t("skills:plugins.detail.authRequiredHint")}
                      </p>
                    )}

                    {testResult?.status === "connected" && testResult.tools.length > 0 && (
                      <ul className="max-h-52 space-y-1 overflow-y-auto rounded-xl bg-muted/35 p-2.5">
                        {testResult.tools.map(tool => (
                          <li
                            key={tool.qualifiedName}
                            className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-background/80 px-2.5 py-1.5 text-xs"
                          >
                            <span className="flex min-w-0 items-center gap-1.5">
                              <Wrench className="size-3 shrink-0 text-muted-foreground" aria-hidden="true" />
                              <code className="truncate font-mono text-foreground">{tool.name}</code>
                            </span>
                            <span className="shrink-0 rounded-full bg-muted px-2 py-0.5 text-[0.625rem] text-muted-foreground">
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
          <div className="space-y-1">
            <div className="flex items-baseline gap-2 border-b border-border/60 pb-2.5">
              <h2 className="text-[0.9375rem] font-semibold tracking-[-0.012em] text-foreground">
                {t("skills:plugins.detail.skillsHeading")}
              </h2>
              <span className="text-xs font-medium text-muted-foreground tabular-nums">
                {plugin.skills.length}
              </span>
            </div>

            <div className="divide-y divide-border/45">
              {plugin.skills.map(skill => (
                <div
                  key={skill.name}
                  className="group flex items-center justify-between gap-3 py-3"
                >
                  <div className="flex min-w-0 flex-1 items-center gap-3.5">
                    <PluginSkillRowIcon
                      skillName={skill.name}
                      iconKey={plugin.iconKey}
                      brandColor={plugin.brandColor}
                    />
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-[0.875rem] font-medium text-foreground">{skill.title}</p>
                      <p className="line-clamp-1 text-[0.8125rem] text-muted-foreground">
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
                      className="h-7.5 shrink-0 rounded-full px-3 text-xs text-muted-foreground opacity-80 transition-opacity hover:text-foreground group-hover:opacity-100"
                    >
                      {t("skills:market.useInChat")}
                    </Button>
                  )}
                </div>
              ))}
            </div>
          </div>
        )}

        {/* Information Section (Codex-style borderless key-value rows under hairline header) */}
        <div className="space-y-4">
          <div className="border-b border-border/60 pb-2.5">
            <h2 className="text-[0.9375rem] font-semibold tracking-[-0.012em] text-foreground">
              {t("skills:plugins.detail.infoHeading")}
            </h2>
          </div>

          <dl className="grid grid-cols-1 gap-y-2.5 text-[0.8125rem]">
            <div className="flex items-center gap-4">
              <dt className="w-28 shrink-0 text-muted-foreground">{t("skills:plugins.detail.developer")}</dt>
              <dd className="text-foreground">{plugin.developerName}</dd>
            </div>
            <div className="flex items-center gap-4">
              <dt className="w-28 shrink-0 text-muted-foreground">{t("skills:plugins.detail.category")}</dt>
              <dd className="text-foreground">{categoryLabel}</dd>
            </div>
            <div className="flex items-center gap-4">
              <dt className="w-28 shrink-0 text-muted-foreground">{t("skills:plugins.detail.version")}</dt>
              <dd className="font-mono text-xs text-foreground">{plugin.version}</dd>
            </div>
            <div className="flex items-center gap-4">
              <dt className="w-28 shrink-0 text-muted-foreground">{t("skills:plugins.detail.format")}</dt>
              <dd className="text-foreground">
                {plugin.format === "codex" ? t("skills:plugins.badges.codexCompatible") : "AlphaCode"}
              </dd>
            </div>
            {plugin.websiteUrl && (
              <div className="flex items-center gap-4">
                <dt className="w-28 shrink-0 text-muted-foreground">{t("skills:plugins.detail.website")}</dt>
                <dd>
                  <a
                    href={plugin.websiteUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1.5 text-muted-foreground transition-colors hover:text-foreground"
                    aria-label={t("skills:plugins.detail.website")}
                  >
                    <ExternalLink className="size-3.5" aria-hidden="true" />
                  </a>
                </dd>
              </div>
            )}
            {plugin.privacyPolicyUrl && (
              <div className="flex items-center gap-4">
                <dt className="w-28 shrink-0 text-muted-foreground">{t("skills:plugins.detail.privacyPolicy")}</dt>
                <dd>
                  <a
                    href={plugin.privacyPolicyUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1 text-muted-foreground transition-colors hover:text-foreground"
                    aria-label={t("skills:plugins.detail.privacyPolicy")}
                  >
                    <ExternalLink className="size-3.5" aria-hidden="true" />
                  </a>
                </dd>
              </div>
            )}
            {plugin.termsOfServiceUrl && (
              <div className="flex items-center gap-4">
                <dt className="w-28 shrink-0 text-muted-foreground">{t("skills:plugins.detail.termsOfService")}</dt>
                <dd>
                  <a
                    href={plugin.termsOfServiceUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1 text-muted-foreground transition-colors hover:text-foreground"
                    aria-label={t("skills:plugins.detail.termsOfService")}
                  >
                    <ExternalLink className="size-3.5" aria-hidden="true" />
                  </a>
                </dd>
              </div>
            )}
          </dl>

          <p className="pt-2 text-xs leading-5.5 text-muted-foreground/85">
            {t("skills:plugins.detail.disclaimer")}
          </p>
        </div>
      </div>
    </section>
  );
}
