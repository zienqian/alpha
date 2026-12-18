import { useEffect, useRef, useState } from "react";
import { Check, CircleAlert, Download, LoaderCircle, Phone, Square, Trash2, Volume2, X } from "lucide-react";
import { useTranslation } from "@/i18n/react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Progress } from "@/components/ui/progress";
import { Switch } from "@/components/ui/switch";
import { cn } from "@/lib/utils";
import type { VoiceModelView } from "./api";
import type { AlfiCallController } from "./use-alfi-call";

type SetupTab = "voice" | "models";

const SPEED_OPTIONS = [0.9, 1.0, 1.05, 1.15, 1.25] as const;

const STYLE_PRESET_KEYS = [
  { labelKey: "workspace:alfiVoiceStyleCasual", promptKey: "workspace:alfiVoiceStyleCasualPrompt" },
  { labelKey: "workspace:alfiVoiceStyleWarm", promptKey: "workspace:alfiVoiceStyleWarmPrompt" },
  { labelKey: "workspace:alfiVoiceStyleCheerful", promptKey: "workspace:alfiVoiceStyleCheerfulPrompt" },
  { labelKey: "workspace:alfiVoiceStyleCrisp", promptKey: "workspace:alfiVoiceStyleCrispPrompt" },
  { labelKey: "workspace:alfiVoiceStyleWhisper", promptKey: "workspace:alfiVoiceStyleWhisperPrompt" },
] as const;

function formatMbNumber(bytes: number): string {
  return (bytes / (1024 * 1024)).toFixed(1);
}

function formatModelSize(sizeMb: number): string {
  if (sizeMb >= 1024) return `${(sizeMb / 1024).toFixed(1)} GB`;
  return `${sizeMb} MB`;
}

function splitSpeakerLabel(label: string): { name: string; detail?: string } {
  const match = label.match(/^(.+?)\s*[（(](.+)[）)]$/);
  const name = match?.[1]?.trim();
  const detail = match?.[2]?.trim();
  return name ? { name, detail } : { name: label.trim() };
}

function ModelRow({
  model,
  selected,
  onSelect,
  onDownload,
  onCancel,
  onDelete,
}: {
  readonly model: VoiceModelView;
  readonly selected: boolean;
  readonly onSelect?: () => void;
  readonly onDownload: () => void;
  readonly onCancel: () => void;
  readonly onDelete: () => void;
}) {
  const { t } = useTranslation();
  const isBusy = model.status === "downloading" || model.status === "extracting";
  const pct = Math.max(0, Math.min(100, Math.round(model.progress * 100)));

  return (
    <div
      className={cn(
        "px-3.5 py-3 transition-colors",
        selected ? "bg-accent/35" : "bg-transparent",
      )}
    >
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0 flex-1 space-y-0.5">
          <div className="flex items-baseline gap-2">
            <span className="truncate text-[0.8125rem] font-medium text-foreground">{model.name}</span>
            <span className="shrink-0 text-[0.6875rem] text-muted-foreground tabular-nums">
              {formatModelSize(model.sizeMb)}
              {model.recommended ? ` · ${t("workspace:alfiVoiceRecommended")}` : ""}
            </span>
          </div>
          <p className="truncate text-xs text-muted-foreground" title={model.description}>
            {model.description}
          </p>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {model.status === "installed" && (
            <>
              {selected ? (
                <span className="inline-flex items-center gap-1.5 px-2 text-xs font-medium text-status-success">
                  <span className="size-1.5 rounded-full bg-status-success" aria-hidden="true" />
                  {t("workspace:alfiVoiceInUse")}
                </span>
              ) : onSelect ? (
                <Button size="sm" variant="outline" className="h-7 rounded-lg px-2.5 text-xs" onClick={onSelect}>
                  {t("workspace:alfiVoiceUseModel")}
                </Button>
              ) : null}
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                onClick={onDelete}
                aria-label={t("workspace:alfiVoiceDeleteModel")}
                title={t("workspace:alfiVoiceDeleteModel")}
                className="size-7 rounded-lg text-muted-foreground hover:text-status-danger"
              >
                <Trash2 className="size-3.5" aria-hidden="true" />
              </Button>
            </>
          )}

          {model.status === "not_installed" && (
            <Button size="sm" variant="outline" className="h-7 gap-1.5 rounded-lg px-2.5 text-xs" onClick={onDownload}>
              <Download className="size-3.5" aria-hidden="true" />
              {t("workspace:alfiVoiceDownload")}
            </Button>
          )}

          {model.status === "error" && (
            <Button size="sm" variant="outline" className="h-7 gap-1.5 rounded-lg px-2.5 text-xs" onClick={onDownload}>
              <Download className="size-3.5" aria-hidden="true" />
              {t("workspace:alfiRetry")}
            </Button>
          )}

          {isBusy && (
            <Button size="sm" variant="ghost" className="h-7 gap-1 rounded-lg px-2 text-xs text-muted-foreground" onClick={onCancel}>
              <X className="size-3.5" aria-hidden="true" />
              {t("workspace:alfiConnectorCancel")}
            </Button>
          )}
        </div>
      </div>

      {isBusy && (
        <div className="mt-2.5 space-y-1.5">
          <div className="flex items-center justify-between text-[0.6875rem] text-muted-foreground tabular-nums">
            <span className="inline-flex items-center gap-1.5">
              <LoaderCircle className="size-3 text-foreground motion-safe:animate-spin" aria-hidden="true" />
              {model.status === "extracting"
                ? t("workspace:alfiVoiceExtracting")
                : model.totalBytes > 0
                  ? t("workspace:alfiVoiceBytesProgress", {
                    downloaded: formatMbNumber(model.downloadedBytes),
                    total: formatMbNumber(model.totalBytes),
                  })
                  : t("workspace:alfiVoiceDownloading")}
            </span>
            <span>{pct}%</span>
          </div>
          <Progress value={Math.max(4, pct)} className="h-1.5" />
        </div>
      )}

      {model.status === "error" && model.error && (
        <div className="mt-2 flex items-center gap-1.5 text-[0.6875rem] text-status-danger">
          <CircleAlert className="size-3.5 shrink-0" aria-hidden="true" />
          <span className="truncate">{model.error}</span>
        </div>
      )}
    </div>
  );
}

export function AlfiVoiceSetupDialog({ call }: { readonly call: AlfiCallController }) {
  const { t } = useTranslation();
  const state = call.voiceState;
  const [instructDraft, setInstructDraft] = useState(state?.settings?.instruct ?? "");

  const ttsModels = state?.models?.filter(m => m.kind === "tts") ?? [];
  const asrModels = state?.models?.filter(m => m.kind === "asr") ?? [];
  const activeTts = state?.models?.find(m => m.id === state.settings?.ttsModelId);
  const activeAsr = state?.models?.find(m => m.id === state.settings?.asrModelId);
  const ttsInstalled = activeTts?.status === "installed";
  const needsDefaultDownload = Boolean(
    state?.available
    && (activeTts?.status !== "installed" || activeAsr?.status !== "installed"),
  );
  const anyDownloading = Boolean(
    state?.models?.some(m => m.status === "downloading" || m.status === "extracting"),
  );

  const [tab, setTab] = useState<SetupTab>(() => (ttsInstalled && !needsDefaultDownload ? "voice" : "models"));
  const wasOpenRef = useRef(false);

  useEffect(() => {
    setInstructDraft(state?.settings?.instruct ?? "");
  }, [state?.settings?.instruct]);

  useEffect(() => {
    if (call.setupOpen && !wasOpenRef.current) {
      setTab(ttsInstalled && !needsDefaultDownload ? "voice" : "models");
    }
    wasOpenRef.current = call.setupOpen;
  }, [call.setupOpen, ttsInstalled, needsDefaultDownload]);

  return (
    <Dialog open={call.setupOpen} onOpenChange={call.setSetupOpen}>
      <DialogContent className="flex max-h-[82vh] flex-col gap-0 overflow-hidden p-0 sm:max-w-[520px]">
        {/* Fixed Header + Segmented Tab Bar */}
        <div className="shrink-0 px-6 pt-5 pb-4">
          <DialogHeader>
            <DialogTitle>{t("workspace:alfiVoiceSetupTitle")}</DialogTitle>
            <DialogDescription>{t("workspace:alfiVoiceSetupSummary")}</DialogDescription>
          </DialogHeader>

          <div
            role="tablist"
            aria-label={t("workspace:alfiVoiceSettings")}
            className="mt-4 grid grid-cols-2 gap-1 rounded-xl bg-muted/75 p-1 dark:bg-background/60"
          >
            <button
              type="button"
              role="tab"
              aria-selected={tab === "voice"}
              disabled={!ttsInstalled}
              onClick={() => setTab("voice")}
              className={cn(
                "flex h-7.5 items-center justify-center rounded-lg text-xs font-medium transition-colors focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring disabled:opacity-45",
                tab === "voice"
                  ? "bg-background text-foreground shadow-xs dark:bg-accent"
                  : "text-muted-foreground hover:text-foreground",
              )}
            >
              {t("workspace:alfiVoiceTabVoice")}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === "models"}
              onClick={() => setTab("models")}
              className={cn(
                "flex h-7.5 items-center justify-center gap-1.5 rounded-lg text-xs font-medium transition-colors focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring",
                tab === "models"
                  ? "bg-background text-foreground shadow-xs dark:bg-accent"
                  : "text-muted-foreground hover:text-foreground",
              )}
            >
              <span>{t("workspace:alfiVoiceTabModels")}</span>
              {(anyDownloading || needsDefaultDownload) && (
                <span
                  aria-hidden="true"
                  className={cn(
                    "size-1.5 rounded-full bg-foreground/70",
                    anyDownloading && "motion-safe:animate-pulse",
                  )}
                />
              )}
            </button>
          </div>
        </div>

        {/* Scrollable Content Area */}
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-6 pb-5">
          {state && !state.available && (
            <div role="alert" className="mb-4 rounded-xl border border-status-danger-border bg-status-danger-bg px-3.5 py-2.5 text-xs text-status-danger">
              {t("workspace:alfiVoiceEngineUnavailable")}
              {state.unavailableReason ? ` (${state.unavailableReason})` : ""}
            </div>
          )}

          {tab === "voice" && state && ttsInstalled && activeTts ? (
            <div className="space-y-4">
              {/* Uniform Voice Grid */}
              {(activeTts.speakers?.length ?? 0) > 1 && (
                <div className="space-y-2">
                  <div className="flex items-center justify-between gap-2 px-0.5">
                    <span className="text-xs font-medium text-foreground">
                      {t("workspace:alfiVoiceSpeakerLabel")}
                    </span>
                    <span className="truncate text-[0.6875rem] text-muted-foreground">
                      {activeTts.name}
                      {state.activeTtsDevice ? ` · ${state.activeTtsDevice}` : ""}
                    </span>
                  </div>
                  <div
                    className="grid grid-cols-2 gap-2 sm:grid-cols-3"
                    role="radiogroup"
                    aria-label={t("workspace:alfiVoiceSpeakerLabel")}
                  >
                    {activeTts.speakers.map(speaker => {
                      const isSelected = state.settings.speakerId === speaker.id;
                      const parsed = splitSpeakerLabel(speaker.label);
                      return (
                        <button
                          key={speaker.id}
                          type="button"
                          role="radio"
                          aria-checked={isSelected}
                          onClick={() => {
                            call.stopPreview();
                            void call.saveVoiceSettings({ speakerId: speaker.id });
                          }}
                          className={cn(
                            "group flex flex-col items-start gap-0.5 rounded-xl border px-3 py-2.5 text-start transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring",
                            isSelected
                              ? "border-foreground/75 bg-accent/70 text-foreground ring-1 ring-foreground/10 dark:bg-accent"
                              : "border-border/80 bg-card/60 text-foreground hover:border-input hover:bg-muted/50",
                          )}
                        >
                          <div className="flex w-full items-center justify-between gap-1.5">
                            <span className="truncate text-[0.8125rem] font-medium leading-tight">
                              {parsed.name}
                            </span>
                            <span
                              aria-hidden="true"
                              className={cn(
                                "flex size-3.5 shrink-0 items-center justify-center rounded-full transition-colors",
                                isSelected
                                  ? "bg-primary text-primary-foreground"
                                  : "border border-input/80 bg-transparent opacity-0 group-hover:opacity-60",
                              )}
                            >
                              {isSelected && <Check className="size-2.5" strokeWidth={2.6} />}
                            </span>
                          </div>
                          {parsed.detail && (
                            <span className="w-full truncate text-[0.6875rem] leading-snug text-muted-foreground">
                              {parsed.detail}
                            </span>
                          )}
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}

              {/* Playback Preferences Card */}
              <div className="divide-y divide-separator overflow-hidden rounded-xl border border-border/80 bg-card/50">
                {activeTts.supportsInstruct ? (
                  <div className="space-y-2.5 p-3.5">
                    <label htmlFor="alfi-voice-instruct" className="block text-xs font-medium text-foreground">
                      {t("workspace:alfiVoiceStyleLabel")}
                    </label>
                    <div className="flex flex-wrap gap-1.5">
                      {STYLE_PRESET_KEYS.map(preset => {
                        const prompt = t(preset.promptKey);
                        const isSelected = instructDraft.trim() === prompt;
                        return (
                          <button
                            key={preset.labelKey}
                            type="button"
                            aria-pressed={isSelected}
                            onClick={() => {
                              setInstructDraft(prompt);
                              void call.saveVoiceSettings({ instruct: prompt });
                            }}
                            className={cn(
                              "rounded-lg border px-2.5 py-1 text-xs transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring",
                              isSelected
                                ? "border-foreground/75 bg-accent font-medium text-foreground"
                                : "border-border bg-background text-muted-foreground hover:border-input hover:text-foreground dark:bg-card",
                            )}
                          >
                            {t(preset.labelKey)}
                          </button>
                        );
                      })}
                    </div>
                    <Input
                      id="alfi-voice-instruct"
                      value={instructDraft}
                      onChange={event => setInstructDraft(event.target.value)}
                      onBlur={() => {
                        if (instructDraft.trim() !== (state.settings.instruct ?? "").trim()) {
                          void call.saveVoiceSettings({ instruct: instructDraft.trim() });
                        }
                      }}
                      onKeyDown={event => {
                        if (event.key === "Enter") {
                          event.preventDefault();
                          void call.saveVoiceSettings({ instruct: instructDraft.trim() });
                        }
                      }}
                      placeholder={t("workspace:alfiVoiceStylePlaceholder")}
                      className="h-9 rounded-lg text-xs"
                    />
                  </div>
                ) : (
                  <div className="flex flex-wrap items-center justify-between gap-3 px-3.5 py-3">
                    <span className="text-xs font-medium text-foreground">
                      {t("workspace:alfiVoiceSpeedLabel")}
                    </span>
                    <div
                      className="inline-flex items-center gap-0.5 rounded-lg bg-muted/80 p-0.5 dark:bg-background/60"
                      role="radiogroup"
                      aria-label={t("workspace:alfiVoiceSpeedLabel")}
                    >
                      {SPEED_OPTIONS.map(speed => {
                        const active = Math.abs(state.settings.speed - speed) < 0.01;
                        return (
                          <button
                            key={speed}
                            type="button"
                            role="radio"
                            aria-checked={active}
                            onClick={() => void call.saveVoiceSettings({ speed })}
                            className={cn(
                              "rounded-md px-2.5 py-1 text-xs tabular-nums transition-colors focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring",
                              active
                                ? "bg-background font-medium text-foreground shadow-xs dark:bg-accent"
                                : "text-muted-foreground hover:text-foreground",
                            )}
                          >
                            {speed}×
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}

                <div className="flex items-center justify-between gap-3 px-3.5 py-3">
                  <div className="min-w-0 space-y-0.5">
                    <label htmlFor="alfi-voice-auto-notices" className="block text-xs font-medium text-foreground">
                      {t("workspace:alfiVoiceAutoNotices")}
                    </label>
                    <p className="text-[0.6875rem] leading-[1.45] text-muted-foreground">
                      {t("workspace:alfiVoiceAutoNoticesDesc")}
                    </p>
                  </div>
                  <Switch
                    id="alfi-voice-auto-notices"
                    checked={state.settings.autoSpeakNotices}
                    onCheckedChange={checked => void call.saveVoiceSettings({ autoSpeakNotices: checked })}
                  />
                </div>
              </div>

              {call.previewError && (
                <div role="alert" className="flex items-start gap-2 rounded-xl border border-status-danger-border bg-status-danger-bg px-3 py-2 text-xs text-status-danger">
                  <CircleAlert className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
                  <span>{call.previewError}</span>
                </div>
              )}
            </div>
          ) : (
            <div className="space-y-4">
              {needsDefaultDownload && (
                <div className="flex flex-col gap-3 rounded-xl border border-border bg-surface-sunken px-3.5 py-3 sm:flex-row sm:items-center sm:justify-between dark:bg-muted/25">
                  <div className="min-w-0 space-y-0.5">
                    <div className="text-[0.8125rem] font-medium text-foreground">
                      {t("workspace:alfiVoiceQuickSetupTitle")}
                    </div>
                    <div className="text-xs leading-[1.45] text-muted-foreground">
                      {t("workspace:alfiVoiceQuickSetupDesc")}
                    </div>
                  </div>
                  <Button
                    size="sm"
                    disabled={anyDownloading}
                    onClick={() => void call.downloadDefaultBundle()}
                    className="h-8 shrink-0 gap-1.5 rounded-full px-3.5 text-xs"
                  >
                    {anyDownloading
                      ? <LoaderCircle className="size-3.5 motion-safe:animate-spin" aria-hidden="true" />
                      : <Download className="size-3.5" aria-hidden="true" />}
                    {anyDownloading ? t("workspace:alfiVoiceDownloading") : t("workspace:alfiVoiceDownloadAll")}
                  </Button>
                </div>
              )}

              {/* TTS Models */}
              <div className="space-y-1.5">
                <div className="px-0.5 text-[0.6875rem] font-medium tracking-[0.04em] text-muted-foreground uppercase">
                  {t("workspace:alfiVoiceTtsSection")}
                </div>
                <div className="divide-y divide-separator overflow-hidden rounded-xl border border-border/80 bg-card/50">
                  {ttsModels.map(model => (
                    <ModelRow
                      key={model.id}
                      model={model}
                      selected={state?.settings?.ttsModelId === model.id}
                      onSelect={() => void call.saveVoiceSettings({ ttsModelId: model.id })}
                      onDownload={() => void call.startModelDownload(model.id)}
                      onCancel={() => void call.cancelModelDownload(model.id)}
                      onDelete={() => void call.removeModel(model.id)}
                    />
                  ))}
                </div>
              </div>

              {/* ASR Models */}
              <div className="space-y-1.5">
                <div className="px-0.5 text-[0.6875rem] font-medium tracking-[0.04em] text-muted-foreground uppercase">
                  {t("workspace:alfiVoiceAsrSection")}
                </div>
                <div className="divide-y divide-separator overflow-hidden rounded-xl border border-border/80 bg-card/50">
                  {asrModels.map(model => (
                    <ModelRow
                      key={model.id}
                      model={model}
                      selected={state?.settings?.asrModelId === model.id}
                      onDownload={() => void call.startModelDownload(model.id)}
                      onCancel={() => void call.cancelModelDownload(model.id)}
                      onDelete={() => void call.removeModel(model.id)}
                    />
                  ))}
                </div>
              </div>
            </div>
          )}
        </div>

        {/* Fixed Action Footer */}
        <div className="flex shrink-0 items-center justify-between gap-3 border-t border-separator bg-popover px-6 py-3.5">
          {state && ttsInstalled ? (
            <Button
              size="sm"
              variant="outline"
              className="h-8 gap-1.5 rounded-full px-3.5 text-xs"
              onClick={() => {
                if (call.previewing) {
                  call.stopPreview();
                } else {
                  void call.previewVoice(t("workspace:alfiVoicePreviewSample"), {
                    ttsModelId: state.settings.ttsModelId,
                    speakerId: state.settings.speakerId,
                    speed: state.settings.speed,
                    instruct: state.settings.instruct,
                  });
                }
              }}
            >
              {call.previewing
                ? <Square className="size-3 fill-current" aria-hidden="true" />
                : <Volume2 className="size-3.5" aria-hidden="true" />}
              {call.previewing ? t("workspace:alfiVoiceStopPreview") : t("workspace:alfiVoicePreview")}
            </Button>
          ) : (
            <span className="text-xs text-muted-foreground">
              {t("workspace:alfiVoiceLocalTag")}
            </span>
          )}

          {call.modelsReady && !call.callActive ? (
            <Button
              size="sm"
              onClick={() => {
                call.stopPreview();
                call.setSetupOpen(false);
                void call.startCall();
              }}
              className="h-8 gap-1.5 rounded-full px-4 text-xs"
            >
              <Phone className="size-3.5" aria-hidden="true" />
              {t("workspace:alfiVoiceStartCall")}
            </Button>
          ) : (
            <Button
              size="sm"
              variant="secondary"
              onClick={() => {
                call.stopPreview();
                call.setSetupOpen(false);
              }}
              className="h-8 rounded-full px-4 text-xs"
            >
              {t("workspace:alfiVoiceDone")}
            </Button>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
