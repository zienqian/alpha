import { AlertCircle, ArrowDownToLine, CheckCircle2, ExternalLink, FolderOpen, LoaderCircle, RefreshCw, ShieldCheck, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Progress } from "@/components/ui/progress";
import { ScrollArea } from "@/components/ui/scroll-area";
import type { DesktopAppUpdateErrorCode, DesktopAppUpdateState } from "@/components/desktop-titlebar";
import { useLanguage } from "@/i18n/provider";
import { useTranslation } from "@/i18n/react";
import { useAppUpdater } from "./app-updater-context";

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${mb.toFixed(1)} MB`;
  return `${(mb / 1024).toFixed(2)} GB`;
}

function downloadPercent(state: DesktopAppUpdateState): number | undefined {
  if (typeof state.downloadedBytes !== "number" || typeof state.totalBytes !== "number" || state.totalBytes <= 0) {
    return undefined;
  }
  return Math.max(0, Math.min(100, Math.round((state.downloadedBytes / state.totalBytes) * 100)));
}

function formatPublishedDate(publishedAt: string | undefined, locale: string): string | undefined {
  if (!publishedAt) return undefined;
  const date = new Date(publishedAt);
  if (Number.isNaN(date.getTime())) return undefined;
  try {
    return new Intl.DateTimeFormat(locale, { year: "numeric", month: "short", day: "numeric" }).format(date);
  } catch {
    return undefined;
  }
}

export function updateErrorMessageKey(code?: DesktopAppUpdateErrorCode) {
  switch (code) {
    case "RATE_LIMITED":
      return "workspace:update.errorRateLimited" as const;
    case "INVALID_RELEASE":
      return "workspace:update.errorInvalidRelease" as const;
    case "NO_ASSET":
      return "workspace:update.errorNoAsset" as const;
    case "CHECKSUM_MISMATCH":
      return "workspace:update.errorChecksumMismatch" as const;
    case "DOWNLOAD_FAILED":
      return "workspace:update.errorDownloadFailed" as const;
    default:
      return "workspace:update.errorNetwork" as const;
  }
}

export function AppUpdateBanner() {
  const { t } = useTranslation();
  const {
    state,
    showPromptBanner,
    setDialogOpen,
    downloadUpdate,
    cancelDownload,
    openReleasePage,
    revealDownload,
    dismiss,
  } = useAppUpdater();

  if (!showPromptBanner || !state || !state.latestVersion) return null;

  const percent = downloadPercent(state);
  const isDownloading = state.status === "downloading";
  const isDownloaded = state.status === "downloaded";

  return (
    <aside
      role="status"
      aria-live="polite"
      aria-label={t("workspace:update.bannerLabel")}
      className="fixed end-4 bottom-4 z-40 w-[340px] max-w-[calc(100vw-2rem)] rounded-xl border border-border/85 bg-card/95 p-3.5 text-card-foreground shadow-(--shadow-overlay) backdrop-blur-md"
    >
      <div className="flex items-start gap-3">
        <div className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary">
          {isDownloaded ? (
            <CheckCircle2 className="size-icon text-status-success" aria-hidden="true" />
          ) : isDownloading ? (
            <LoaderCircle className="size-icon motion-safe:animate-spin" aria-hidden="true" />
          ) : (
            <ArrowDownToLine className="size-icon" aria-hidden="true" />
          )}
        </div>
        <div className="min-w-0 flex-1 space-y-2">
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0">
              <p className="truncate text-[0.8125rem] leading-5 font-semibold text-foreground">
                {isDownloaded
                  ? t("workspace:update.bannerDownloadedTitle", { version: state.latestVersion })
                  : isDownloading
                    ? t("workspace:update.bannerDownloadingTitle", { version: state.latestVersion })
                    : t("workspace:update.bannerAvailableTitle", { version: state.latestVersion })}
              </p>
              <p className="mt-0.5 text-xs leading-4 text-muted-foreground tabular-nums">
                {isDownloading
                  ? percent !== undefined
                    ? t("workspace:update.downloadProgressPercent", {
                      percent,
                      downloaded: formatBytes(state.downloadedBytes ?? 0),
                      total: formatBytes(state.totalBytes ?? 0),
                    })
                    : t("workspace:update.downloadingBytes", { downloaded: formatBytes(state.downloadedBytes ?? 0) })
                  : isDownloaded
                    ? t("workspace:update.bannerDownloadedHint")
                    : t("workspace:update.versionTransition", {
                      current: state.currentVersion,
                      latest: state.latestVersion,
                    })}
              </p>
            </div>
            {!isDownloading && (
              <Button
                variant="ghost"
                size="icon-sm"
                className="-mt-1 -me-1 size-6 shrink-0 text-muted-foreground hover:text-foreground"
                aria-label={t("workspace:update.remindLater")}
                title={t("workspace:update.remindLater")}
                onClick={() => { void dismiss(); }}
              >
                <X className="size-3.5" aria-hidden="true" />
              </Button>
            )}
          </div>

          {isDownloading && (
            <Progress value={percent ?? 0} aria-label={t("workspace:update.downloadProgressLabel")} />
          )}

          <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
            {isDownloaded ? (
              <>
                <Button size="sm" className="h-7 px-2.5 text-xs" onClick={() => { void revealDownload(); }}>
                  <FolderOpen className="size-3.5" aria-hidden="true" />
                  {t("workspace:update.openFolder")}
                </Button>
                <Button size="sm" variant="ghost" className="h-7 px-2 text-xs" onClick={() => setDialogOpen(true)}>
                  {t("workspace:update.viewDetails")}
                </Button>
              </>
            ) : isDownloading ? (
              <>
                <Button size="sm" variant="outline" className="h-7 px-2.5 text-xs" onClick={() => { void cancelDownload(); }}>
                  {t("workspace:cancel")}
                </Button>
                <Button size="sm" variant="ghost" className="h-7 px-2 text-xs" onClick={() => setDialogOpen(true)}>
                  {t("workspace:update.viewDetails")}
                </Button>
              </>
            ) : (
              <>
                {state.hasDirectDownload ? (
                  <Button size="sm" className="h-7 px-2.5 text-xs" onClick={() => { void downloadUpdate(); }}>
                    <ArrowDownToLine className="size-3.5" aria-hidden="true" />
                    {t("workspace:update.downloadNow")}
                  </Button>
                ) : (
                  <Button size="sm" className="h-7 px-2.5 text-xs" onClick={() => { void openReleasePage(); }}>
                    <ExternalLink className="size-3.5" aria-hidden="true" />
                    {t("workspace:update.openReleasePage")}
                  </Button>
                )}
                <Button size="sm" variant="ghost" className="h-7 px-2 text-xs" onClick={() => setDialogOpen(true)}>
                  {t("workspace:update.viewDetails")}
                </Button>
              </>
            )}
          </div>
        </div>
      </div>
    </aside>
  );
}

export function AppUpdateDialog() {
  const { t } = useTranslation();
  const { formatLocale } = useLanguage();
  const {
    supported,
    state,
    dialogOpen,
    setDialogOpen,
    checkForUpdates,
    downloadUpdate,
    cancelDownload,
    openReleasePage,
    revealDownload,
    dismiss,
    skipVersion,
  } = useAppUpdater();

  if (!supported) return null;

  const status = state?.status ?? "idle";
  const currentVersion = state?.currentVersion ?? "";
  const latestVersion = state?.latestVersion;
  const percent = state ? downloadPercent(state) : undefined;
  const publishedDate = formatPublishedDate(state?.publishedAt, formatLocale);
  const isDownloadError = state?.errorCode === "DOWNLOAD_FAILED" || state?.errorCode === "CHECKSUM_MISMATCH";

  const title = status === "checking"
    ? t("workspace:update.checkingTitle")
    : status === "up-to-date"
      ? t("workspace:update.upToDateTitle")
      : status === "available"
        ? t("workspace:update.availableTitle", { version: latestVersion ?? "" })
        : status === "downloading"
          ? t("workspace:update.downloadingTitle", { version: latestVersion ?? "" })
          : status === "downloaded"
            ? t("workspace:update.downloadedTitle", { version: latestVersion ?? "" })
            : status === "error"
              ? t("workspace:update.errorTitle")
              : t("workspace:update.dialogTitle");

  const description = status === "checking"
    ? t("workspace:update.checkingDescription", { current: currentVersion })
    : status === "up-to-date"
      ? t("workspace:update.upToDateDescription", { current: currentVersion })
      : status === "available" && latestVersion
        ? t("workspace:update.versionTransition", { current: currentVersion, latest: latestVersion })
        : status === "downloading" && latestVersion
          ? t("workspace:update.downloadingDescription", { version: latestVersion })
          : status === "downloaded" && latestVersion
            ? t("workspace:update.downloadedDescription", { version: latestVersion })
            : status === "error"
              ? t(updateErrorMessageKey(state?.errorCode))
              : t("workspace:update.currentVersionLabel", { current: currentVersion });

  return (
    <Dialog open={dialogOpen} onOpenChange={setDialogOpen}>
      <DialogContent className="sm:max-w-[480px]">
        <DialogHeader>
          <div className="flex items-center gap-2.5">
            {status === "checking" || status === "downloading" ? (
              <LoaderCircle className="size-4.5 shrink-0 text-primary motion-safe:animate-spin" aria-hidden="true" />
            ) : status === "up-to-date" || status === "downloaded" ? (
              <CheckCircle2 className="size-4.5 shrink-0 text-status-success" aria-hidden="true" />
            ) : status === "error" ? (
              <AlertCircle className="size-4.5 shrink-0 text-status-danger" aria-hidden="true" />
            ) : (
              <ArrowDownToLine className="size-4.5 shrink-0 text-primary" aria-hidden="true" />
            )}
            <DialogTitle className="text-base">{title}</DialogTitle>
          </div>
          <DialogDescription className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs tabular-nums">
            <span>{description}</span>
            {publishedDate && (status === "available" || status === "downloading" || status === "downloaded") && (
              <span>· {publishedDate}</span>
            )}
            {typeof state?.assetSize === "number" && state.assetSize > 0 && status === "available" && (
              <span>· {formatBytes(state.assetSize)}</span>
            )}
          </DialogDescription>
        </DialogHeader>

        {status === "downloading" && state && (
          <div className="space-y-2 py-1">
            <Progress value={percent ?? 0} aria-label={t("workspace:update.downloadProgressLabel")} />
            <div className="flex items-center justify-between text-xs text-muted-foreground tabular-nums">
              <span>
                {percent !== undefined
                  ? t("workspace:update.downloadProgressPercent", {
                    percent,
                    downloaded: formatBytes(state.downloadedBytes ?? 0),
                    total: formatBytes(state.totalBytes ?? 0),
                  })
                  : t("workspace:update.downloadingBytes", { downloaded: formatBytes(state.downloadedBytes ?? 0) })}
              </span>
            </div>
          </div>
        )}

        {status === "downloaded" && state?.downloadedPath && (
          <div className="space-y-2 rounded-lg border border-border/80 bg-muted/40 p-3 text-xs">
            {state.checksumVerified && (
              <div className="flex items-center gap-1.5 font-medium text-status-success">
                <ShieldCheck className="size-3.5 shrink-0" aria-hidden="true" />
                <span>{t("workspace:update.checksumVerified")}</span>
              </div>
            )}
            <p className="break-all font-mono text-[11px] text-muted-foreground">{state.downloadedPath}</p>
            <p className="leading-relaxed text-muted-foreground">{t("workspace:update.installInstructions")}</p>
          </div>
        )}

        {state?.releaseNotes && (status === "available" || status === "downloading" || status === "downloaded") && (
          <div className="space-y-1.5">
            <p className="text-xs font-medium text-foreground">{t("workspace:update.releaseNotes")}</p>
            <ScrollArea className="max-h-52 rounded-lg border border-border/80 bg-muted/30">
              <pre className="p-3 font-sans text-xs leading-relaxed whitespace-pre-wrap break-words text-muted-foreground">
                {state.releaseNotes}
              </pre>
            </ScrollArea>
          </div>
        )}

        <DialogFooter className="gap-2 sm:justify-between">
          {status === "available" ? (
            <>
              <div className="flex items-center gap-1">
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="text-xs text-muted-foreground"
                  onClick={() => { void skipVersion(); }}
                >
                  {t("workspace:update.skipVersion")}
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="text-xs text-muted-foreground"
                  onClick={() => {
                    void dismiss();
                    setDialogOpen(false);
                  }}
                >
                  {t("workspace:update.remindLater")}
                </Button>
              </div>
              <div className="flex items-center gap-2">
                {state?.releaseUrl && state.hasDirectDownload && (
                  <Button type="button" variant="outline" size="sm" onClick={() => { void openReleasePage(); }}>
                    <ExternalLink className="size-3.5" aria-hidden="true" />
                    {t("workspace:update.openReleasePage")}
                  </Button>
                )}
                {state?.hasDirectDownload ? (
                  <Button type="button" size="sm" onClick={() => { void downloadUpdate(); }}>
                    <ArrowDownToLine className="size-3.5" aria-hidden="true" />
                    {t("workspace:update.downloadNow")}
                  </Button>
                ) : (
                  <Button type="button" size="sm" onClick={() => { void openReleasePage(); }}>
                    <ExternalLink className="size-3.5" aria-hidden="true" />
                    {t("workspace:update.openReleasePage")}
                  </Button>
                )}
              </div>
            </>
          ) : status === "downloading" ? (
            <div className="flex w-full justify-end gap-2">
              <Button type="button" variant="outline" size="sm" onClick={() => { void cancelDownload(); }}>
                {t("workspace:cancel")}
              </Button>
            </div>
          ) : status === "downloaded" ? (
            <div className="flex w-full justify-end gap-2">
              {state?.releaseUrl && (
                <Button type="button" variant="outline" size="sm" onClick={() => { void openReleasePage(); }}>
                  <ExternalLink className="size-3.5" aria-hidden="true" />
                  {t("workspace:update.openReleasePage")}
                </Button>
              )}
              <Button type="button" size="sm" onClick={() => { void revealDownload(); }}>
                <FolderOpen className="size-3.5" aria-hidden="true" />
                {t("workspace:update.openFolder")}
              </Button>
            </div>
          ) : status === "error" ? (
            <div className="flex w-full justify-end gap-2">
              {state?.releaseUrl && (
                <Button type="button" variant="outline" size="sm" onClick={() => { void openReleasePage(); }}>
                  <ExternalLink className="size-3.5" aria-hidden="true" />
                  {t("workspace:update.openReleasePage")}
                </Button>
              )}
              <Button
                type="button"
                size="sm"
                onClick={() => {
                  if (isDownloadError && state?.hasDirectDownload) void downloadUpdate();
                  else void checkForUpdates();
                }}
              >
                <RefreshCw className="size-3.5" aria-hidden="true" />
                {t("workspace:update.retry")}
              </Button>
            </div>
          ) : (
            <div className="flex w-full justify-end gap-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={status === "checking"}
                onClick={() => { void checkForUpdates(); }}
              >
                <RefreshCw className="size-3.5" aria-hidden="true" />
                {t("workspace:update.checkAgain")}
              </Button>
              <Button type="button" size="sm" onClick={() => setDialogOpen(false)}>
                {t("workspace:closeDialog")}
              </Button>
            </div>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
