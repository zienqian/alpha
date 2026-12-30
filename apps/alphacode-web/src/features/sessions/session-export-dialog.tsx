import { useEffect, useId, useMemo, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { AlertCircle, Check, Copy, Download, FileCode2, FileText, RefreshCw, ShieldCheck } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import { useTranslation } from "@/i18n/react";
import { cn } from "@/lib/utils";
import { exportSession, type SessionExportFormat } from "./api";

const PREVIEW_CHAR_LIMIT = 24_000;

function formatExportBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export interface SessionExportDialogProps {
  sessionId: string | undefined;
  sessionTitle?: string;
  onOpenChange: (open: boolean) => void;
}

export function SessionExportDialog({ sessionId, sessionTitle, onOpenChange }: SessionExportDialogProps) {
  const { t } = useTranslation();
  const open = Boolean(sessionId);
  const [format, setFormat] = useState<SessionExportFormat>("markdown");
  const [includeTools, setIncludeTools] = useState(true);
  const [includeToolOutputs, setIncludeToolOutputs] = useState(true);
  const [redactSecrets, setRedactSecrets] = useState(true);
  const feedbackKey = `${sessionId ?? ""}|${format}|${includeTools}|${includeToolOutputs}|${redactSecrets}`;
  const [feedback, setFeedback] = useState<{
    key: string;
    copied: boolean;
    copyError: boolean;
    statusMessage: string;
  }>({ key: feedbackKey, copied: false, copyError: false, statusMessage: "" });
  const copied = feedback.key === feedbackKey && feedback.copied;
  const copyError = feedback.key === feedbackKey && feedback.copyError;
  const statusMessage = feedback.key === feedbackKey ? feedback.statusMessage : "";
  const copiedTimerRef = useRef<number | undefined>(undefined);
  const toolsSwitchId = useId();
  const outputsSwitchId = useId();
  const redactSwitchId = useId();

  useEffect(() => () => {
    if (copiedTimerRef.current !== undefined) window.clearTimeout(copiedTimerRef.current);
  }, []);

  const exportQuery = useQuery({
    queryKey: ["session-export", sessionId, format, includeTools, includeToolOutputs, redactSecrets],
    queryFn: ({ signal }) => exportSession(
      sessionId!,
      {
        format,
        includeTools,
        includeToolOutputs: includeTools && includeToolOutputs,
        redactSecrets,
      },
      signal,
    ),
    enabled: open,
    staleTime: 0,
    gcTime: 0,
    retry: false,
  });

  const payload = exportQuery.data;
  const previewText = useMemo(() => {
    if (!payload) return "";
    if (payload.content.length <= PREVIEW_CHAR_LIMIT) return payload.content;
    return `${payload.content.slice(0, PREVIEW_CHAR_LIMIT)}\n…`;
  }, [payload]);
  const previewTruncated = Boolean(payload && payload.content.length > PREVIEW_CHAR_LIMIT);

  async function handleCopy() {
    if (!payload) return;
    const activeKey = feedbackKey;
    try {
      await navigator.clipboard.writeText(payload.content);
      setFeedback({
        key: activeKey,
        copied: true,
        copyError: false,
        statusMessage: t("sessions:export.copiedStatus", { filename: payload.filename }),
      });
      if (copiedTimerRef.current !== undefined) window.clearTimeout(copiedTimerRef.current);
      copiedTimerRef.current = window.setTimeout(() => {
        setFeedback(previous => (previous.key === activeKey ? { ...previous, copied: false } : previous));
      }, 2000);
    } catch {
      setFeedback({
        key: activeKey,
        copied: false,
        copyError: true,
        statusMessage: t("sessions:export.copyFailed"),
      });
    }
  }

  function handleDownload() {
    if (!payload) return;
    const blob = new Blob([payload.content], { type: payload.mimeType });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = payload.filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    setFeedback(previous => ({
      key: feedbackKey,
      copied: previous.key === feedbackKey ? previous.copied : false,
      copyError: previous.key === feedbackKey ? previous.copyError : false,
      statusMessage: t("sessions:export.downloadedStatus", { filename: payload.filename }),
    }));
  }

  const formatOptions: readonly { value: SessionExportFormat; label: string; hint: string; icon: typeof FileText }[] = [
    {
      value: "markdown",
      label: t("sessions:export.formatMarkdown"),
      hint: t("sessions:export.formatMarkdownHint"),
      icon: FileText,
    },
    {
      value: "json",
      label: t("sessions:export.formatJson"),
      hint: t("sessions:export.formatJsonHint"),
      icon: FileCode2,
    },
  ];

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>{t("sessions:export.title")}</DialogTitle>
          <DialogDescription>
            {sessionTitle?.trim()
              ? t("sessions:export.descriptionNamed", { title: sessionTitle.trim() })
              : t("sessions:export.description")}
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4">
          <fieldset className="space-y-2">
            <legend className="text-xs font-medium text-muted-foreground">{t("sessions:export.formatLegend")}</legend>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              {formatOptions.map(option => {
                const Icon = option.icon;
                const selected = format === option.value;
                return (
                  <label
                    key={option.value}
                    className={cn(
                      "flex cursor-pointer items-start gap-2.5 rounded-xl border px-3 py-2.5 text-start transition-colors duration-150 ease-out",
                      "has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring/50",
                      selected
                        ? "border-foreground/30 bg-accent/60 text-foreground"
                        : "border-border/70 bg-background/60 text-foreground hover:bg-accent/35",
                    )}
                  >
                    <input
                      type="radio"
                      name="session-export-format"
                      value={option.value}
                      checked={selected}
                      onChange={() => setFormat(option.value)}
                      className="sr-only"
                    />
                    <Icon className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                    <span className="min-w-0 space-y-0.5">
                      <span className="block text-[0.8125rem] leading-[1.35] font-medium">{option.label}</span>
                      <span className="block text-xs leading-[1.4] text-muted-foreground">{option.hint}</span>
                    </span>
                  </label>
                );
              })}
            </div>
          </fieldset>

          <div className="space-y-2 rounded-xl border border-border/70 bg-muted/25 p-3">
            <div className="flex items-center justify-between gap-3">
              <label htmlFor={toolsSwitchId} className="min-w-0 flex-1 cursor-pointer text-[0.8125rem] leading-[1.4] text-foreground">
                <span className="block font-medium">{t("sessions:export.includeTools")}</span>
                <span className="block text-xs text-muted-foreground">{t("sessions:export.includeToolsHint")}</span>
              </label>
              <Switch id={toolsSwitchId} checked={includeTools} onCheckedChange={setIncludeTools} />
            </div>

            <div className={cn("flex items-center justify-between gap-3 border-t border-border/50 pt-2", !includeTools && "opacity-55")}>
              <label htmlFor={outputsSwitchId} className={cn("min-w-0 flex-1 text-[0.8125rem] leading-[1.4] text-foreground", includeTools ? "cursor-pointer" : "cursor-not-allowed")}>
                <span className="block font-medium">{t("sessions:export.includeToolOutputs")}</span>
                <span className="block text-xs text-muted-foreground">{t("sessions:export.includeToolOutputsHint")}</span>
              </label>
              <Switch
                id={outputsSwitchId}
                checked={includeTools && includeToolOutputs}
                disabled={!includeTools}
                onCheckedChange={setIncludeToolOutputs}
              />
            </div>

            <div className="flex items-center justify-between gap-3 border-t border-border/50 pt-2">
              <label htmlFor={redactSwitchId} className="min-w-0 flex-1 cursor-pointer text-[0.8125rem] leading-[1.4] text-foreground">
                <span className="block font-medium">{t("sessions:export.redactSecrets")}</span>
                <span className="block text-xs text-muted-foreground">{t("sessions:export.redactSecretsHint")}</span>
              </label>
              <Switch id={redactSwitchId} checked={redactSecrets} onCheckedChange={setRedactSecrets} />
            </div>
          </div>

          <div className="space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
              <span className="font-medium text-foreground">{t("sessions:export.previewHeading")}</span>
              {payload ? (
                <div className="flex flex-wrap items-center gap-2 tabular-nums">
                  <span>{t("sessions:export.statsMessages", { count: payload.userMessages + payload.assistantMessages })}</span>
                  {includeTools ? <span>{t("sessions:export.statsTools", { count: payload.toolCalls })}</span> : null}
                  <span>{formatExportBytes(payload.bytes)}</span>
                  {payload.redactedCount > 0 ? (
                    <span className="inline-flex items-center gap-1 rounded-md border border-border/70 bg-accent/60 px-1.5 py-0.5 text-[11px] font-medium text-foreground">
                      <ShieldCheck className="size-3 shrink-0" aria-hidden="true" />
                      {t("sessions:export.redactedBadge", { count: payload.redactedCount })}
                    </span>
                  ) : null}
                </div>
              ) : null}
            </div>

            {exportQuery.isPending ? (
              <div role="status" aria-label={t("sessions:export.loading")} className="space-y-2 rounded-xl border border-border/70 bg-muted/20 p-3">
                <Skeleton className="h-4 w-2/5 rounded-sm" />
                <Skeleton className="h-3.5 w-full rounded-sm" />
                <Skeleton className="h-3.5 w-4/5 rounded-sm" />
                <Skeleton className="h-3.5 w-3/4 rounded-sm" />
              </div>
            ) : exportQuery.isError ? (
              <div role="alert" className="flex items-center justify-between gap-3 rounded-xl border border-status-danger/30 bg-status-danger/5 px-3 py-2.5 text-xs text-status-danger">
                <span className="inline-flex items-center gap-2">
                  <AlertCircle className="size-4 shrink-0" aria-hidden="true" />
                  <span>{t("sessions:export.loadFailed")}</span>
                </span>
                <Button type="button" variant="outline" size="xs" onClick={() => { void exportQuery.refetch(); }}>
                  <RefreshCw className="size-3" aria-hidden="true" />
                  {t("sessions:git.retry")}
                </Button>
              </div>
            ) : (
              <div className="space-y-1">
                <pre
                  tabIndex={0}
                  aria-label={t("sessions:export.previewRegion")}
                  className="max-h-56 overflow-auto overscroll-contain rounded-xl border border-border/70 bg-muted/30 p-3 font-mono text-xs leading-[1.5] whitespace-pre-wrap break-words text-foreground focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:outline-none"
                >
                  {previewText}
                </pre>
                {previewTruncated ? (
                  <p className="text-[11px] text-muted-foreground">{t("sessions:export.previewTruncated")}</p>
                ) : null}
              </div>
            )}
          </div>
        </div>

        <DialogFooter className="flex-col-reverse gap-2 sm:flex-row sm:items-center sm:justify-between">
          <div className="min-h-4 flex-1 text-xs">
            <p role="status" aria-live="polite" className={cn("truncate", copyError ? "text-status-danger" : "text-muted-foreground")}>
              {statusMessage}
            </p>
          </div>
          <div className="flex flex-wrap items-center justify-end gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={!payload || exportQuery.isFetching}
              onClick={() => { void handleCopy(); }}
            >
              {copied ? <Check className="size-3.5" aria-hidden="true" /> : <Copy className="size-3.5" aria-hidden="true" />}
              {copied ? t("sessions:export.copied") : t("sessions:export.copyAction")}
            </Button>
            <Button
              type="button"
              size="sm"
              disabled={!payload || exportQuery.isFetching}
              onClick={handleDownload}
            >
              <Download className="size-3.5" aria-hidden="true" />
              {t("sessions:export.downloadAction")}
            </Button>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
