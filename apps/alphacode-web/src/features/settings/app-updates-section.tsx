import { ArrowDownToLine, CheckCircle2, FolderOpen, LoaderCircle, RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { useLanguage } from "@/i18n/provider";
import { useTranslation } from "@/i18n/react";
import { useAppUpdater } from "@/features/updates/app-updater-context";
import { updateErrorMessageKey } from "@/features/updates/app-update-prompt";

function formatCheckedTime(value: string | undefined, locale: string): string | undefined {
  if (!value) return undefined;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return undefined;
  try {
    return new Intl.DateTimeFormat(locale, {
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    }).format(date);
  } catch {
    return undefined;
  }
}

export function AppUpdatesSettingsSection() {
  const { t } = useTranslation();
  const { formatLocale } = useLanguage();
  const {
    supported,
    state,
    setDialogOpen,
    checkForUpdates,
    revealDownload,
    setAutoCheck,
  } = useAppUpdater();

  if (!supported || !state) return null;

  const checkedTime = formatCheckedTime(state.lastCheckedAt, formatLocale);
  const checking = state.status === "checking";

  const statusLine = state.status === "checking"
    ? t("settings:updates.statusChecking")
    : state.status === "available" && state.latestVersion
      ? t("settings:updates.statusAvailable", { version: state.latestVersion })
      : state.status === "downloading" && state.latestVersion
        ? t("settings:updates.statusDownloading", { version: state.latestVersion })
        : state.status === "downloaded" && state.latestVersion
          ? t("settings:updates.statusDownloaded", { version: state.latestVersion })
          : state.status === "up-to-date"
            ? t("settings:updates.statusUpToDate")
            : state.status === "error"
              ? t(updateErrorMessageKey(state.errorCode))
              : t("settings:updates.statusIdle");

  return (
    <section aria-labelledby="settings-updates-section" className="min-w-0">
      <h2
        id="settings-updates-section"
        className="mb-2.5 text-[0.9375rem] leading-6 font-semibold tracking-[-0.01em] text-foreground"
      >
        {t("settings:updates.sectionTitle")}
      </h2>
      <div className="divide-y divide-separator overflow-hidden rounded-xl border border-border/85 bg-card">
        <div className="flex flex-col gap-3 px-4 py-3.5 sm:flex-row sm:items-center sm:justify-between sm:gap-6 sm:px-5 sm:py-4">
          <div className="min-w-0 space-y-0.5">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-[0.875rem] leading-5 font-medium text-foreground">
                {t("settings:updates.versionLabel", { version: state.currentVersion })}
              </span>
              {state.status === "up-to-date" && (
                <span className="inline-flex items-center gap-1 rounded-full bg-status-success-bg px-2 py-0.5 text-[11px] font-medium text-status-success">
                  <CheckCircle2 className="size-3" aria-hidden="true" />
                  {t("settings:updates.upToDateBadge")}
                </span>
              )}
              {(state.status === "available" || state.status === "downloaded") && state.latestVersion && (
                <span className="inline-flex items-center gap-1 rounded-full bg-primary/10 px-2 py-0.5 text-[11px] font-medium text-primary tabular-nums">
                  <ArrowDownToLine className="size-3" aria-hidden="true" />
                  {t("settings:updates.newVersionBadge", { version: state.latestVersion })}
                </span>
              )}
            </div>
            <p className={state.status === "error" ? "text-xs leading-[1.5] text-status-danger" : "text-xs leading-[1.5] text-muted-foreground"}>
              {statusLine}
              {checkedTime && state.status !== "checking" && (
                <> · {t("settings:updates.lastChecked", { time: checkedTime })}</>
              )}
            </p>
          </div>

          <div className="flex shrink-0 items-center gap-2">
            {state.status === "downloaded" ? (
              <Button size="sm" onClick={() => { void revealDownload(); }}>
                <FolderOpen className="size-3.5" aria-hidden="true" />
                {t("workspace:update.openFolder")}
              </Button>
            ) : state.status === "available" || state.status === "downloading" ? (
              <Button size="sm" onClick={() => setDialogOpen(true)}>
                <ArrowDownToLine className="size-3.5" aria-hidden="true" />
                {t("settings:updates.viewUpdate")}
              </Button>
            ) : (
              <Button
                size="sm"
                variant="outline"
                disabled={checking}
                onClick={() => { void checkForUpdates(); }}
              >
                {checking
                  ? <LoaderCircle className="size-3.5 motion-safe:animate-spin" aria-hidden="true" />
                  : <RefreshCw className="size-3.5" aria-hidden="true" />}
                {checking ? t("settings:updates.checkingButton") : t("settings:updates.checkNow")}
              </Button>
            )}
          </div>
        </div>

        <div className="flex items-center justify-between gap-4 px-4 py-3.5 sm:gap-6 sm:px-5 sm:py-4">
          <div className="min-w-0 space-y-0.5">
            <label htmlFor="settings-updates-auto-check" className="block text-[0.875rem] leading-5 font-medium text-foreground">
              {t("settings:updates.autoCheckLabel")}
            </label>
            <p className="text-xs leading-[1.5] text-muted-foreground">
              {t("settings:updates.autoCheckDescription")}
            </p>
          </div>
          <Switch
            id="settings-updates-auto-check"
            checked={state.autoCheck}
            onCheckedChange={checked => { void setAutoCheck(checked); }}
          />
        </div>
      </div>
    </section>
  );
}
