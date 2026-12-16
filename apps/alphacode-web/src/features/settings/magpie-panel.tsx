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
    <div className="rounded-xl border border-border/75 bg-background/70 px-3 py-2.5">
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5">
          <span className="truncate text-xs font-medium text-foreground">{provider.name}</span>
          {provider.kind && (
            <Badge variant="outline" className="h-4 px-1.5 text-[10px] font-normal">
              {provider.kind}
            </Badge>
          )}
        </div>
        <span
          className={cn(
            "shrink-0 text-[11px] font-medium",
            provider.status === "error"
              ? "text-destructive"
              : provider.status === "limited"
                ? "text-amber-600 dark:text-amber-400"
                : "text-emerald-600 dark:text-emerald-400",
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
        <p className="mt-1 truncate text-[11px] text-destructive" title={provider.error}>
          {provider.error}
        </p>
      ) : provider.windows.length > 0 ? (
        <div className="mt-2 space-y-1.5">
          {provider.windows.slice(0, 3).map((win, idx) => {
            const reset = formatResetTimeRemaining(win.resetsAt ?? win.runsOutAt);
            const pct = win.remainingPercent;
            return (
              <div key={`${provider.provider}-${win.label ?? idx}`} className="space-y-1">
                <div className="flex items-center justify-between gap-2 text-[11px] text-muted-foreground">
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
                      "h-1.5",
                      pct <= 10
                        ? "[&>div]:bg-destructive"
                        : pct <= 25
                          ? "[&>div]:bg-amber-500"
                          : "",
                    )}
                  />
                )}
              </div>
            );
          })}
        </div>
      ) : (
        <p className="mt-1 text-[11px] text-muted-foreground">{t("settings:magpie.noWindowDetails")}</p>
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
        "rounded-2xl border border-border/80 bg-card/60",
        mode === "onboarding" ? "flex h-full flex-col p-5" : "p-4",
      )}
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="inline-flex size-6 shrink-0 items-center justify-center rounded-lg bg-foreground/8 text-foreground">
              <Sparkles className="size-3.5" aria-hidden="true" />
            </span>
            <h3 className="text-sm font-medium text-foreground">
              {t("settings:magpie.title")}
            </h3>
            {mode === "onboarding" && (
              <Badge variant="secondary" className="h-5 px-2 text-[10px] font-medium">
                {t("settings:magpie.recommendedBadge")}
              </Badge>
            )}
            {status?.state === "running" && (
              <Badge variant="outline" className="h-5 gap-1 border-emerald-500/40 px-2 text-[10px] font-medium text-emerald-700 dark:text-emerald-400">
                <span className="size-1.5 rounded-full bg-emerald-500" aria-hidden="true" />
                {status.alreadyConnected
                  ? t("settings:magpie.stateConnected")
                  : t("settings:magpie.stateRunning")}
              </Badge>
            )}
            {status?.state === "installed_stopped" && (
              <Badge variant="outline" className="h-5 px-2 text-[10px] font-medium text-muted-foreground">
                {t("settings:magpie.stateStopped")}
              </Badge>
            )}
          </div>
          <p className="text-xs leading-relaxed text-muted-foreground">
            {t("settings:magpie.description")}
          </p>
        </div>

        <Button
          type="button"
          size="sm"
          variant="ghost"
          disabled={statusQuery.isFetching || overviewQuery.isFetching || isInstalling || startingGateway}
          onClick={() => void refreshAll()}
          className="h-7 shrink-0 gap-1.5 px-2 text-xs text-muted-foreground"
        >
          <RefreshCw
            className={cn("size-3.5", (statusQuery.isFetching || overviewQuery.isFetching) && "motion-safe:animate-spin")}
            aria-hidden="true"
          />
          {t("settings:magpie.refresh")}
        </Button>
      </div>

      {statusQuery.isPending && (
        <div className="mt-4 flex items-center gap-2 text-xs text-muted-foreground">
          <LoaderCircle className="size-3.5 motion-safe:animate-spin" aria-hidden="true" />
          <span>{t("settings:magpie.detecting")}</span>
        </div>
      )}

      {!statusQuery.isPending && status?.state === "not_installed" && (
        <div className="mt-4 space-y-3">
          <div className="flex items-start gap-2 rounded-xl border border-border/70 bg-muted/35 px-3 py-2.5 text-xs leading-relaxed text-muted-foreground">
            <ShieldCheck className="mt-0.5 size-3.5 shrink-0 text-foreground/75" aria-hidden="true" />
            <span>{t("settings:magpie.privacyNotice")}</span>
          </div>

          {isInstalling && (
            <div className="space-y-2 rounded-xl border border-border/70 bg-background/70 p-3">
              <div className="flex items-center justify-between gap-2 text-xs">
                <span className="flex items-center gap-1.5 font-medium text-foreground">
                  <LoaderCircle className="size-3.5 motion-safe:animate-spin" aria-hidden="true" />
                  {installPhaseLabel ?? t("settings:magpie.phaseFetching")}
                </span>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className="h-6 px-2 text-[11px]"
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
            <div className="space-y-2 rounded-xl border border-destructive/30 bg-destructive/5 p-3 text-xs">
              <div className="flex items-start gap-1.5 text-destructive">
                <AlertCircle className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
                <span>{t("settings:magpie.installFailedManual")}</span>
              </div>
              <div className="flex items-center gap-1.5 rounded-lg border border-border/70 bg-background/90 px-2.5 py-1.5 font-mono text-[11px] text-foreground">
                <span className="min-w-0 flex-1 truncate select-all">{installJob.installCommand}</span>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className="h-6 shrink-0 gap-1 px-1.5 text-[11px]"
                  onClick={() => void handleCopyInstallCommand()}
                >
                  {copiedCommand ? <Check className="size-3" aria-hidden="true" /> : <Copy className="size-3" aria-hidden="true" />}
                  {copiedCommand ? t("settings:magpie.copied") : t("settings:magpie.copyCommand")}
                </Button>
              </div>
            </div>
          )}

          <div className="flex flex-wrap items-center gap-2 pt-1">
            <Button
              type="button"
              size="sm"
              disabled={isInstalling || startingGateway}
              onClick={() => void handleStartInstall()}
              className="gap-1.5"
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
        <div className="mt-4 space-y-3">
          <p className="text-xs text-muted-foreground">
            {t("settings:magpie.stoppedHint")}
            {status.version ? ` · ${status.version}` : ""}
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              size="sm"
              disabled={startingGateway}
              onClick={() => void handleStartGateway()}
              className="gap-1.5"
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
        <div className="mt-4 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-muted-foreground">
            <span className="font-mono">{status.baseURL}</span>
            <span>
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
                <div className="space-y-1.5">
                  <div className="text-[11px] font-medium text-muted-foreground">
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
                <div className="flex flex-wrap items-center gap-2 pt-1">
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={() => setModelPickerOpen(true)}
                    className="h-7.5 gap-1.5 text-xs"
                  >
                    <CheckCircle2 className="size-3.5" aria-hidden="true" />
                    {t("settings:magpie.syncModels", { count: availableModels.length })}
                  </Button>
                </div>
              )}

              {(mode === "onboarding" || !status.alreadyConnected || modelPickerOpen) && (
                <div className="space-y-2.5 rounded-xl border border-border/75 bg-background/60 p-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-xs font-medium text-foreground">
                      {t("settings:magpie.availableModels", { count: availableModels.length })}
                    </span>
                    {availableModels.length > 6 && (
                      <Input
                        value={modelFilter}
                        onChange={event => setModelFilter(event.target.value)}
                        placeholder={t("settings:magpie.filterModels")}
                        className="h-7 w-44 text-xs"
                      />
                    )}
                  </div>

                  {availableModels.length === 0 ? (
                    <p className="text-xs text-muted-foreground">
                      {t("settings:magpie.noModelsFound")}
                    </p>
                  ) : (
                    <>
                      <div className="max-h-40 space-y-1 overflow-y-auto pr-1">
                        {filteredModels.map(id => {
                          const checked = selectedModels.includes(id);
                          return (
                            <button
                              key={id}
                              type="button"
                              onClick={() => toggleModel(id)}
                              className={cn(
                                "flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-start text-xs transition-colors",
                                checked
                                  ? "bg-accent text-foreground font-medium"
                                  : "text-muted-foreground hover:bg-muted/60 hover:text-foreground",
                              )}
                            >
                              <span className="truncate font-mono">{id}</span>
                              {checked && <Check className="size-3.5 shrink-0 text-foreground" aria-hidden="true" />}
                            </button>
                          );
                        })}
                      </div>

                      {selectedModels.length > 0 && (
                        <div className="flex flex-wrap items-center gap-2 pt-1">
                          <span className="text-[11px] text-muted-foreground">
                            {t("settings:magpie.defaultModel")}
                          </span>
                          <Select value={defaultModelId || selectedModels[0]} onValueChange={setDefaultModelId}>
                            <SelectTrigger className="h-7 min-w-0 flex-1 text-xs">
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

                  <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
                    {mode === "settings" && status.alreadyConnected && (
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        className="h-7.5 text-xs"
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
                      className="h-8 gap-1.5 text-xs"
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
        <p role="alert" className="mt-3 text-xs text-destructive">
          {actionError}
        </p>
      )}
    </div>
  );
}
