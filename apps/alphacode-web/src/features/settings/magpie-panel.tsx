import { useEffect, useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertCircle,
  Check,
  CheckCircle2,
  Copy,
  Download,
  LoaderCircle,
  Play,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  X,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Progress } from "@/components/ui/progress";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useTranslation } from "@/i18n/react";
import { cn } from "@/lib/utils";
import {
  cancelMagpieInstall,
  connectMagpie,
  formatBytes,
  formatResetTimeRemaining,
  getMagpieInstallStatus,
  getMagpieOverview,
  getMagpieStatus,
  magpieOverviewQueryKey,
  magpieStatusQueryKey,
  pickPrimaryQuotaWindow,
  startMagpieGateway,
  startMagpieInstall,
  type MagpieInstallJob,
  type MagpieQuotaProvider,
} from "./magpie-api";
import { providerCatalogQueryKey, type ProviderCatalog } from "./providers-api";

export function MagpieQuotaCard({ provider }: { provider: MagpieQuotaProvider }) {
  const { t } = useTranslation();
  const primary = pickPrimaryQuotaWindow(provider);

  return (
    <div className="rounded-xl border border-border/80 bg-surface-sunken px-3 py-2.5 dark:bg-muted/20">
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5">
          <span className="truncate text-xs font-medium text-foreground">{provider.name}</span>
          {provider.kind && (
            <Badge variant="outline" className="h-4 border-border/80 bg-background px-1.5 text-[0.625rem] font-normal text-muted-foreground dark:bg-card">
              {provider.kind}
            </Badge>
          )}
        </div>
        <span
          className={cn(
            "shrink-0 text-[0.6875rem] font-medium tabular-nums",
            provider.status === "error"
              ? "text-status-danger"
              : provider.status === "limited"
                ? "text-status-warning"
                : "text-status-success",
          )}
        >
          {provider.status === "error"
            ? t("settings:magpie.quotaStatusError")
            : provider.status === "limited"
              ? t("settings:magpie.quotaStatusLimited")
              : primary?.remainingPercent !== undefined
                ? t("settings:magpie.remainingPercent", { percent: primary.remainingPercent })
                : t("settings:magpie.quotaStatusOk")}
        </span>
      </div>

      {provider.error ? (
        <p className="mt-1.5 truncate text-[0.6875rem] text-status-danger" title={provider.error}>
          {provider.error}
        </p>
      ) : provider.windows.length > 0 ? (
        <div className="mt-2 space-y-1.5">
          {provider.windows.slice(0, 3).map((win, idx) => {
            const reset = formatResetTimeRemaining(win.resetsAt ?? win.runsOutAt);
            const pct = win.remainingPercent;
            return (
              <div key={`${provider.provider}-${win.label ?? idx}`} className="space-y-1">
                <div className="flex items-center justify-between gap-2 text-[0.6875rem] text-muted-foreground">
                  <span className="truncate">{win.label ?? t("settings:magpie.defaultWindow")}</span>
                  <span className="shrink-0 tabular-nums">
                    {pct !== undefined ? `${pct}%` : win.remaining !== undefined ? `${win.remaining}${win.unit ? ` ${win.unit}` : ""}` : ""}
                    {reset ? ` · ${t("settings:magpie.resetsIn", { time: reset })}` : ""}
                  </span>
                </div>
                {pct !== undefined && (
                  <Progress
                    value={pct}
                    className={cn(
                      "h-1.5 bg-border/60",
                      pct <= 10
                        ? "[&_[data-slot=progress-indicator]]:bg-status-danger"
                        : pct <= 25
                          ? "[&_[data-slot=progress-indicator]]:bg-status-warning"
                          : "",
                    )}
                  />
                )}
              </div>
            );
          })}
        </div>
      ) : (
        <p className="mt-1.5 text-[0.6875rem] text-muted-foreground">{t("settings:magpie.noWindowDetails")}</p>
      )}
    </div>
  );
}

export function MagpiePanel({
  mode,
  onConnected,
}: {
  mode: "onboarding" | "settings";
  onConnected?: (catalog: ProviderCatalog) => void;
}) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();

  const statusQuery = useQuery({
    queryKey: magpieStatusQueryKey,
    queryFn: ({ signal }) => getMagpieStatus(signal),
    retry: false,
    staleTime: 15_000,
  });

  const status = statusQuery.data;
  const shouldFetchOverview = status?.state === "running";

  const overviewQuery = useQuery({
    queryKey: magpieOverviewQueryKey,
    queryFn: ({ signal }) => getMagpieOverview(signal),
    enabled: shouldFetchOverview,
    retry: false,
    staleTime: 30_000,
  });

  const [installJob, setInstallJob] = useState<MagpieInstallJob | null>(null);
  const [startingGateway, setStartingGateway] = useState(false);
  const [connecting, setConnecting] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [copiedCommand, setCopiedCommand] = useState(false);
  const [modelPickerOpen, setModelPickerOpen] = useState(mode === "onboarding");
  const [modelFilter, setModelFilter] = useState("");
  const [selectedModels, setSelectedModels] = useState<string[]>([]);
  const [defaultModelId, setDefaultModelId] = useState("");
  const initializedModelsRef = useRef(false);
  const autoStartedAfterInstallRef = useRef(false);

  const overview = overviewQuery.data;
  const availableModels = useMemo(() => overview?.models ?? [], [overview?.models]);
  const quotaProviders = useMemo(() => overview?.providers ?? [], [overview?.providers]);

  useEffect(() => {
    if (availableModels.length === 0 || initializedModelsRef.current) return;
    initializedModelsRef.current = true;
    const initial = availableModels.slice(0, 12);
    setSelectedModels(initial);
    setDefaultModelId(initial[0] ?? "");
  }, [availableModels]);

  const isInstalling = Boolean(
    installJob && (
      installJob.phase === "fetching_release"
      || installJob.phase === "downloading"
      || installJob.phase === "verifying"
      || installJob.phase === "installing"
    ),
  );

  useEffect(() => {
    if (!isInstalling) return;
    let cancelled = false;
    const timer = setInterval(() => {
      void getMagpieInstallStatus(AbortSignal.timeout(5000))
        .then(next => {
          if (cancelled) return;
          setInstallJob(next);
          if (next.phase === "done" && !autoStartedAfterInstallRef.current) {
            autoStartedAfterInstallRef.current = true;
            void handleStartGatewayAfterInstall();
          }
        })
        .catch(() => undefined);
    }, 450);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [isInstalling]);

  async function refreshAll() {
    setActionError(null);
    initializedModelsRef.current = false;
    await queryClient.invalidateQueries({ queryKey: magpieStatusQueryKey });
    await queryClient.invalidateQueries({ queryKey: magpieOverviewQueryKey });
  }

  async function handleStartGatewayAfterInstall() {
    setStartingGateway(true);
    setActionError(null);
    try {
      const nextStatus = await startMagpieGateway();
      queryClient.setQueryData(magpieStatusQueryKey, nextStatus);
      await queryClient.invalidateQueries({ queryKey: magpieOverviewQueryKey });
      setModelPickerOpen(true);
    } catch {
      setActionError(t("settings:magpie.startFailed"));
      await queryClient.invalidateQueries({ queryKey: magpieStatusQueryKey });
    } finally {
      setStartingGateway(false);
    }
  }

  async function handleStartInstall() {
    setActionError(null);
    autoStartedAfterInstallRef.current = false;
    try {
      const job = await startMagpieInstall();
      setInstallJob(job);
      if (job.phase === "done") {
        autoStartedAfterInstallRef.current = true;
        await handleStartGatewayAfterInstall();
      }
    } catch {
      setActionError(t("settings:magpie.installFailed"));
    }
  }

  async function handleCancelInstall() {
    try {
      const job = await cancelMagpieInstall();
      setInstallJob(job);
    } catch {
      // Ignore cancel error.
    }
  }

  async function handleStartGateway() {
    setStartingGateway(true);
    setActionError(null);
    try {
      const nextStatus = await startMagpieGateway();
      queryClient.setQueryData(magpieStatusQueryKey, nextStatus);
      await queryClient.invalidateQueries({ queryKey: magpieOverviewQueryKey });
      setModelPickerOpen(true);
    } catch {
      setActionError(t("settings:magpie.startFailed"));
    } finally {
      setStartingGateway(false);
    }
  }

  async function handleConnect() {
    setConnecting(true);
    setActionError(null);
    try {
      const chosenIds = selectedModels.length > 0 ? selectedModels : availableModels.slice(0, 12);
      const chosenDefault = defaultModelId && chosenIds.includes(defaultModelId)
        ? defaultModelId
        : chosenIds[0];
      const updated = await connectMagpie({
        baseURL: status?.baseURL,
        models: chosenIds.map(id => ({ id })),
        defaultModelId: chosenDefault,
      });
      queryClient.setQueryData(providerCatalogQueryKey, updated);
      await queryClient.invalidateQueries({ queryKey: magpieStatusQueryKey });
      if (mode === "settings") setModelPickerOpen(false);
      onConnected?.(updated);
    } catch {
      setActionError(t("settings:magpie.connectFailed"));
    } finally {
      setConnecting(false);
    }
  }

  function toggleModel(id: string) {
    setSelectedModels(previous => {
      const exists = previous.includes(id);
      const next = exists ? previous.filter(item => item !== id) : [...previous, id];
      if (exists && defaultModelId === id) {
        setDefaultModelId(next[0] ?? "");
      } else if (!exists && !defaultModelId) {
        setDefaultModelId(id);
      }
      return next;
    });
  }

  async function handleCopyInstallCommand() {
    const command = installJob?.installCommand ?? status?.installCommand;
    if (!command) return;
    try {
      await navigator.clipboard.writeText(command);
      setCopiedCommand(true);
      setTimeout(() => setCopiedCommand(false), 1800);
    } catch {
      // Clipboard unavailable.
    }
  }

  const filteredModels = useMemo(() => {
    const query = modelFilter.trim().toLowerCase();
    if (!query) return availableModels;
    return availableModels.filter(id => id.toLowerCase().includes(query));
  }, [availableModels, modelFilter]);

  const downloadProgress = installJob?.totalBytes && installJob.totalBytes > 0
    ? Math.min(100, Math.round((installJob.downloadedBytes / installJob.totalBytes) * 100))
    : undefined;

  const installPhaseLabel = installJob
    ? installJob.phase === "fetching_release"
      ? t("settings:magpie.phaseFetching")
      : installJob.phase === "downloading"
        ? installJob.totalBytes
          ? t("settings:magpie.phaseDownloadingProgress", {
              downloaded: formatBytes(installJob.downloadedBytes),
              total: formatBytes(installJob.totalBytes),
            })
          : t("settings:magpie.phaseDownloading", { downloaded: formatBytes(installJob.downloadedBytes) })
        : installJob.phase === "verifying"
          ? t("settings:magpie.phaseVerifying")
          : installJob.phase === "installing"
            ? t("settings:magpie.phaseInstalling")
            : null
    : null;

  return (
    <div
      className={cn(
        "divide-y divide-separator overflow-hidden rounded-2xl border border-border bg-card",
        mode === "onboarding" && "flex h-full flex-col",
      )}
    >
      <div className="flex items-start justify-between gap-3 p-4 sm:p-5">
        <div className="flex min-w-0 items-start gap-3">
          <span
            aria-hidden="true"
            className="flex size-8 shrink-0 items-center justify-center rounded-xl border border-border/80 bg-background text-muted-foreground shadow-[0_1px_2px_oklch(0_0_0/0.03)] dark:bg-card"
          >
            <Sparkles className="size-4" />
          </span>
          <div className="min-w-0 space-y-1">
            <div className="flex flex-wrap items-center gap-1.5">
              <h3 className="text-[0.8125rem] leading-[1.4] font-medium text-foreground">
                {t("settings:magpie.title")}
              </h3>
              {mode === "onboarding" && (
                <span className="inline-flex items-center rounded-full border border-border bg-muted/60 px-2 py-0.5 text-[0.6875rem] font-medium text-foreground">
                  {t("settings:magpie.recommendedBadge")}
                </span>
              )}
              {status?.state === "running" && (
                <span className="inline-flex items-center gap-1.5 rounded-full border border-status-success-border bg-status-success-bg px-2 py-0.5 text-[0.6875rem] font-medium text-status-success">
                  <span className="size-1.5 rounded-full bg-status-success" aria-hidden="true" />
                  {status.alreadyConnected
                    ? t("settings:magpie.stateConnected")
                    : t("settings:magpie.stateRunning")}
                </span>
              )}
              {status?.state === "installed_stopped" && (
                <span className="inline-flex items-center rounded-full border border-border bg-muted/50 px-2 py-0.5 text-[0.6875rem] font-medium text-muted-foreground">
                  {t("settings:magpie.stateStopped")}
                </span>
              )}
            </div>
            <p className="text-xs leading-[1.5] text-muted-foreground">
              {t("settings:magpie.description")}
            </p>
          </div>
        </div>

        <Button
          type="button"
          size="sm"
          variant="ghost"
          disabled={statusQuery.isFetching || overviewQuery.isFetching || isInstalling || startingGateway}
          onClick={() => void refreshAll()}
          className="h-7 shrink-0 gap-1.5 rounded-full px-2.5 text-xs text-muted-foreground hover:text-foreground"
        >
          <RefreshCw
            className={cn("size-3.5", (statusQuery.isFetching || overviewQuery.isFetching) && "motion-safe:animate-spin")}
            aria-hidden="true"
          />
          {t("settings:magpie.refresh")}
        </Button>
      </div>

      <div className={cn("space-y-3 p-4 sm:p-5", mode === "onboarding" && "flex flex-1 flex-col")}>
        {statusQuery.isPending && (
          <div className="flex items-center gap-2 text-xs text-muted-foreground">
            <LoaderCircle className="size-3.5 motion-safe:animate-spin" aria-hidden="true" />
            <span>{t("settings:magpie.detecting")}</span>
          </div>
        )}

        {!statusQuery.isPending && status?.state === "not_installed" && (
          <div className={cn("space-y-3", mode === "onboarding" && "flex flex-1 flex-col")}>
            <div className="flex items-start gap-2.5 rounded-xl border border-border/75 bg-surface-sunken px-3 py-2.5 text-xs leading-[1.5] text-muted-foreground dark:bg-muted/20">
              <ShieldCheck className="mt-0.5 size-3.5 shrink-0 text-foreground/75" aria-hidden="true" />
              <span>{t("settings:magpie.privacyNotice")}</span>
            </div>

            {isInstalling && (
              <div className="space-y-2 rounded-xl border border-border/80 bg-surface-sunken p-3 dark:bg-muted/20">
                <div className="flex items-center justify-between gap-2 text-xs">
                  <span className="flex items-center gap-1.5 font-medium text-foreground">
                    <LoaderCircle className="size-3.5 motion-safe:animate-spin" aria-hidden="true" />
                    {installPhaseLabel ?? t("settings:magpie.phaseFetching")}
                  </span>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    className="h-6 rounded-full px-2 text-[0.6875rem] text-muted-foreground hover:text-foreground"
                    onClick={() => void handleCancelInstall()}
                  >
                    <X className="size-3" aria-hidden="true" />
                    {t("settings:magpie.cancelInstall")}
                  </Button>
                </div>
                <Progress value={downloadProgress ?? 20} className="h-1.5" />
              </div>
            )}

            {installJob?.phase === "failed" && (
              <div className="space-y-2 rounded-xl border border-status-danger-border bg-status-danger-bg p-3 text-xs">
                <div className="flex items-start gap-1.5 text-status-danger">
                  <AlertCircle className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
                  <span>{t("settings:magpie.installFailedManual")}</span>
                </div>
                <div className="flex items-center gap-1.5 rounded-lg border border-border bg-background px-2.5 py-1.5 font-mono text-[0.6875rem] text-foreground">
                  <span className="min-w-0 flex-1 truncate select-all">{installJob.installCommand}</span>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    className="h-6 shrink-0 gap-1 rounded-md px-1.5 text-[0.6875rem]"
                    onClick={() => void handleCopyInstallCommand()}
                  >
                    {copiedCommand ? <Check className="size-3 text-status-success" aria-hidden="true" /> : <Copy className="size-3" aria-hidden="true" />}
                    {copiedCommand ? t("settings:magpie.copied") : t("settings:magpie.copyCommand")}
                  </Button>
                </div>
              </div>
            )}

            <div className={cn("flex flex-wrap items-center gap-2 pt-1", mode === "onboarding" && "mt-auto pt-2")}>
              <Button
                type="button"
                size="sm"
                disabled={isInstalling || startingGateway}
                onClick={() => void handleStartInstall()}
                className="h-8 gap-1.5 rounded-full px-3.5 text-xs"
              >
                {isInstalling || startingGateway
                  ? <LoaderCircle className="size-3.5 motion-safe:animate-spin" aria-hidden="true" />
                  : <Download className="size-3.5" aria-hidden="true" />}
                {startingGateway
                  ? t("settings:magpie.startingGateway")
                  : t("settings:magpie.installAndDiscover")}
              </Button>
            </div>
          </div>
        )}

        {!statusQuery.isPending && status?.state === "installed_stopped" && (
          <div className={cn("space-y-3", mode === "onboarding" && "flex flex-1 flex-col")}>
            <p className="text-xs leading-[1.5] text-muted-foreground">
              {t("settings:magpie.stoppedHint")}
              {status.version ? ` · ${status.version}` : ""}
            </p>
            <div className={cn("flex flex-wrap items-center gap-2", mode === "onboarding" && "mt-auto pt-2")}>
              <Button
                type="button"
                size="sm"
                disabled={startingGateway}
                onClick={() => void handleStartGateway()}
                className="h-8 gap-1.5 rounded-full px-3.5 text-xs"
              >
                {startingGateway
                  ? <LoaderCircle className="size-3.5 motion-safe:animate-spin" aria-hidden="true" />
                  : <Play className="size-3.5" aria-hidden="true" />}
                {startingGateway
                  ? t("settings:magpie.startingGateway")
                  : t("settings:magpie.startAndDiscover")}
              </Button>
            </div>
          </div>
        )}

        {!statusQuery.isPending && status?.state === "running" && (
          <div className={cn("space-y-3", mode === "onboarding" && "flex flex-1 flex-col")}>
            <div className="flex flex-wrap items-center justify-between gap-2 text-[0.6875rem] text-muted-foreground">
              <span className="truncate font-mono">{status.baseURL}</span>
              <span className="shrink-0">
                {status.managedByApp
                  ? t("settings:magpie.lifecycleManaged")
                  : t("settings:magpie.lifecycleExternal")}
              </span>
            </div>

            {overviewQuery.isPending ? (
              <div className="flex items-center gap-2 text-xs text-muted-foreground">
                <LoaderCircle className="size-3.5 motion-safe:animate-spin" aria-hidden="true" />
                <span>{t("settings:magpie.loadingOverview")}</span>
              </div>
            ) : (
              <>
                {quotaProviders.length > 0 && (
                  <div className="space-y-2">
                    <div className="text-[0.6875rem] font-medium text-muted-foreground">
                      {t("settings:magpie.discoveredQuotas", { count: quotaProviders.length })}
                    </div>
                    <div className="grid gap-2 sm:grid-cols-2">
                      {quotaProviders.map(provider => (
                        <MagpieQuotaCard key={`${provider.provider}-${provider.name}`} provider={provider} />
                      ))}
                    </div>
                  </div>
                )}

                {mode === "settings" && status.alreadyConnected && !modelPickerOpen && (
                  <div className="flex flex-wrap items-center gap-2 pt-0.5">
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      onClick={() => setModelPickerOpen(true)}
                      className="h-7.5 gap-1.5 rounded-full px-3 text-xs"
                    >
                      <CheckCircle2 className="size-3.5" aria-hidden="true" />
                      {t("settings:magpie.syncModels", { count: availableModels.length })}
                    </Button>
                  </div>
                )}

                {(mode === "onboarding" || !status.alreadyConnected || modelPickerOpen) && (
                  <div className="space-y-3 rounded-xl border border-border/80 bg-surface-sunken p-3 dark:bg-muted/15">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="text-xs font-medium text-foreground">
                        {t("settings:magpie.availableModels", { count: availableModels.length })}
                      </span>
                      {availableModels.length > 6 && (
                        <Input
                          value={modelFilter}
                          onChange={event => setModelFilter(event.target.value)}
                          placeholder={t("settings:magpie.filterModels")}
                          className="h-7.5 w-44 rounded-lg bg-background text-xs"
                        />
                      )}
                    </div>

                    {availableModels.length === 0 ? (
                      <p className="text-xs text-muted-foreground">
                        {t("settings:magpie.noModelsFound")}
                      </p>
                    ) : (
                      <>
                        <div className="max-h-44 space-y-0.5 overflow-y-auto overscroll-contain pe-1">
                          {filteredModels.map(id => {
                            const checked = selectedModels.includes(id);
                            return (
                              <button
                                key={id}
                                type="button"
                                aria-pressed={checked}
                                onClick={() => toggleModel(id)}
                                className={cn(
                                  "flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-start text-xs transition-colors focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring",
                                  checked
                                    ? "bg-background font-medium text-foreground ring-1 ring-border dark:bg-card"
                                    : "text-muted-foreground hover:bg-accent/60 hover:text-foreground",
                                )}
                              >
                                <span className="truncate font-mono">{id}</span>
                                <span
                                  aria-hidden="true"
                                  className={cn(
                                    "flex size-4 shrink-0 items-center justify-center rounded-full transition-colors",
                                    checked
                                      ? "bg-primary text-primary-foreground"
                                      : "border border-input bg-background",
                                  )}
                                >
                                  {checked && <Check className="size-2.5" strokeWidth={2.5} />}
                                </span>
                              </button>
                            );
                          })}
                        </div>

                        {selectedModels.length > 0 && (
                          <div className="flex flex-wrap items-center gap-2 border-t border-separator pt-2.5">
                            <span className="text-xs text-muted-foreground">
                              {t("settings:magpie.defaultModel")}
                            </span>
                            <Select value={defaultModelId || selectedModels[0]} onValueChange={setDefaultModelId}>
                              <SelectTrigger className="h-8 min-w-0 flex-1 rounded-lg bg-background font-mono text-xs">
                                <SelectValue />
                              </SelectTrigger>
                              <SelectContent>
                                {selectedModels.map(id => (
                                  <SelectItem key={id} value={id} className="font-mono text-xs">
                                    {id}
                                  </SelectItem>
                                ))}
                              </SelectContent>
                            </Select>
                          </div>
                        )}
                      </>
                    )}

                    <div className="flex flex-wrap items-center justify-end gap-2 pt-0.5">
                      {mode === "settings" && status.alreadyConnected && (
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          className="h-7.5 rounded-full px-3 text-xs"
                          onClick={() => setModelPickerOpen(false)}
                        >
                          {t("settings:providers.cancel")}
                        </Button>
                      )}
                      <Button
                        type="button"
                        size="sm"
                        disabled={connecting || availableModels.length === 0 || selectedModels.length === 0}
                        onClick={() => void handleConnect()}
                        className="h-8 gap-1.5 rounded-full px-3.5 text-xs"
                      >
                        {connecting && <LoaderCircle className="size-3.5 motion-safe:animate-spin" aria-hidden="true" />}
                        {status.alreadyConnected
                          ? t("settings:magpie.updateProvider")
                          : t("settings:magpie.connectAndUse")}
                      </Button>
                    </div>
                  </div>
                )}
              </>
            )}
          </div>
        )}

        {actionError && (
          <p role="alert" className="text-xs text-status-danger">
            {actionError}
          </p>
        )}
      </div>
    </div>
  );
}
