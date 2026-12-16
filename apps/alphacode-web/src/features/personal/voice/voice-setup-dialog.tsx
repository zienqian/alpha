import { useEffect, useState } from "react";
import { CheckCircle2, CircleAlert, Download, LoaderCircle, Phone, ShieldCheck, Trash2, Volume2, X } from "lucide-react";
import { useTranslation } from "@/i18n/react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { cn } from "@/lib/utils";
import type { VoiceModelView } from "./api";
import type { AlfiCallController } from "./use-alfi-call";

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
        "rounded-xl border p-3 transition-colors",
        selected
          ? "border-[#0099f7]/55 bg-[#0099f7]/[0.04]"
          : "border-border/80 bg-background hover:border-border",
      )}
    >
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-[13px] font-medium text-foreground">{model.name}</span>
            <span className="rounded-full bg-muted px-2 py-0.5 text-[10.5px] font-medium text-muted-foreground tabular-nums">
              {t("workspace:alfiVoiceSizeMb", { size: model.sizeMb })}
            </span>
            {model.recommended && (
              <span className="rounded-full bg-[#e8f5ff] px-2 py-0.5 text-[10.5px] font-medium text-[#0284d4] dark:bg-sky-950/60 dark:text-sky-300">
                {t("workspace:alfiVoiceRecommended")}
              </span>
            )}
            {selected && (
              <span className="rounded-full bg-emerald-500/12 px-2 py-0.5 text-[10.5px] font-medium text-emerald-700 dark:text-emerald-300">
                {t("workspace:alfiVoiceInUse")}
              </span>
            )}
          </div>
          <p className="mt-1 text-xs leading-relaxed text-muted-foreground">{model.description}</p>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {model.status === "installed" && (
            <>
              {onSelect && !selected && (
                <Button size="xs" variant="outline" onClick={onSelect}>
                  {t("workspace:alfiVoiceUseModel")}
                </Button>
              )}
              {model.status === "installed" && selected && (
                <CheckCircle2 className="size-4 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
              )}
              <button
                type="button"
                onClick={onDelete}
                aria-label={t("workspace:alfiVoiceDeleteModel")}
                title={t("workspace:alfiVoiceDeleteModel")}
                className="inline-flex size-7 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-muted hover:text-destructive"
              >
                <Trash2 className="size-3.5" aria-hidden="true" />
              </button>
            </>
          )}

          {model.status === "not_installed" && (
            <Button size="xs" variant="outline" onClick={onDownload}>
              <Download className="size-3.5" aria-hidden="true" />
              {t("workspace:alfiVoiceDownload")}
            </Button>
          )}

          {model.status === "error" && (
            <Button size="xs" variant="outline" onClick={onDownload}>
              <Download className="size-3.5" aria-hidden="true" />
              {t("workspace:alfiRetry")}
            </Button>
          )}

          {isBusy && (
            <Button size="xs" variant="ghost" onClick={onCancel}>
              <X className="size-3.5" aria-hidden="true" />
              {t("workspace:alfiConnectorCancel")}
            </Button>
          )}
        </div>
      </div>

      {isBusy && (
        <div className="mt-2.5 space-y-1">
          <div className="flex items-center justify-between text-[11px] text-muted-foreground tabular-nums">
            <span className="inline-flex items-center gap-1.5">
              <LoaderCircle className="size-3 animate-spin text-[#0099f7]" aria-hidden="true" />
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
          <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
            <div
              className="h-full rounded-full bg-[#0099f7] transition-[width] duration-150"
              style={{ width: `${Math.max(4, pct)}%` }}
            />
          </div>
        </div>
      )}

      {model.status === "error" && model.error && (
        <div className="mt-2 flex items-center gap-1.5 text-[11px] text-destructive">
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
  useEffect(() => {
    setInstructDraft(state?.settings?.instruct ?? "");
  }, [state?.settings?.instruct]);

  const ttsModels = state?.models?.filter(m => m.kind === "tts") ?? [];
  const asrModels = state?.models?.filter(m => m.kind === "asr") ?? [];
  const activeTts = state?.models?.find(m => m.id === state.settings?.ttsModelId);
  const activeAsr = state?.models?.find(m => m.id === state.settings?.asrModelId);
  const needsDefaultDownload = Boolean(
    state?.available
    && (activeTts?.status !== "installed" || activeAsr?.status !== "installed"),
  );
  const anyDownloading = Boolean(
    state?.models?.some(m => m.status === "downloading" || m.status === "extracting"),
  );

  return (
    <Dialog open={call.setupOpen} onOpenChange={call.setSetupOpen}>
      <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-[520px]">
        <DialogHeader>
          <DialogTitle>{t("workspace:alfiVoiceSetupTitle")}</DialogTitle>
          <DialogDescription>{t("workspace:alfiVoiceSetupSubtitle")}</DialogDescription>
        </DialogHeader>

        <div className="flex items-start gap-2.5 rounded-xl bg-emerald-500/[0.08] px-3 py-2.5 text-xs text-emerald-800 dark:text-emerald-200">
          <ShieldCheck className="mt-0.5 size-4 shrink-0 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
          <span>{t("workspace:alfiVoiceZeroQuotaHint")}</span>
        </div>

        {state && !state.available && (
          <div role="alert" className="rounded-xl border border-destructive/30 bg-destructive/5 p-3 text-xs text-destructive">
            {t("workspace:alfiVoiceEngineUnavailable")}
            {state.unavailableReason ? ` (${state.unavailableReason})` : ""}
          </div>
        )}

        {needsDefaultDownload && (
          <div className="flex items-center justify-between gap-3 rounded-xl border border-[#0099f7]/25 bg-[#0099f7]/[0.05] px-3.5 py-3">
            <div className="min-w-0">
              <div className="text-[13px] font-medium text-foreground">
                {t("workspace:alfiVoiceQuickSetupTitle")}
              </div>
              <div className="mt-0.5 text-xs text-muted-foreground">
                {t("workspace:alfiVoiceQuickSetupDesc")}
              </div>
            </div>
            <Button
              size="sm"
              disabled={anyDownloading}
              onClick={() => void call.downloadDefaultBundle()}
              className="shrink-0 bg-[#0099f7] text-white hover:bg-[#0088de]"
            >
              {anyDownloading
                ? <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />
                : <Download className="size-3.5" aria-hidden="true" />}
              {anyDownloading ? t("workspace:alfiVoiceDownloading") : t("workspace:alfiVoiceDownloadAll")}
            </Button>
          </div>
        )}

        {/* TTS Models */}
        <div className="space-y-2">
          <div className="text-xs font-medium text-muted-foreground">
            {t("workspace:alfiVoiceTtsSection")}
          </div>
          {ttsModels.map(model => (
            <ModelRow
              key={model.id}
              model={model}
              selected={state?.settings.ttsModelId === model.id}
              onSelect={() => void call.saveVoiceSettings({ ttsModelId: model.id })}
              onDownload={() => void call.startModelDownload(model.id)}
              onCancel={() => void call.cancelModelDownload(model.id)}
              onDelete={() => void call.removeModel(model.id)}
            />
          ))}
        </div>

        {/* ASR Models */}
        <div className="space-y-2">
          <div className="text-xs font-medium text-muted-foreground">
            {t("workspace:alfiVoiceAsrSection")}
          </div>
          {asrModels.map(model => (
            <ModelRow
              key={model.id}
              model={model}
              selected={state?.settings.asrModelId === model.id}
              onDownload={() => void call.startModelDownload(model.id)}
              onCancel={() => void call.cancelModelDownload(model.id)}
              onDelete={() => void call.removeModel(model.id)}
            />
          ))}
        </div>

        {/* Voice playback tuning when TTS is ready */}
        {state && activeTts?.status === "installed" && (
          <div className="space-y-3 rounded-xl border border-border/80 p-3">
            {activeTts.speakers.length > 1 && (
              <div className="space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <label className="text-xs font-medium text-foreground">
                    {t("workspace:alfiVoiceSpeakerLabel")}
                  </label>
                  {state.activeTtsDevice && (
                    <span className="rounded-full bg-muted px-2 py-0.5 text-[10.5px] text-muted-foreground">
                      {state.activeTtsDevice}
                    </span>
                  )}
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {activeTts.speakers.map(speaker => (
                    <button
                      key={speaker.id}
                      type="button"
                      onClick={() => void call.saveVoiceSettings({ speakerId: speaker.id })}
                      className={cn(
                        "rounded-full border px-2.5 py-1 text-[11.5px] transition-colors",
                        state.settings.speakerId === speaker.id
                          ? "border-[#0099f7] bg-[#0099f7]/10 font-medium text-[#0284d4] dark:text-sky-300"
                          : "border-border/80 text-muted-foreground hover:bg-muted hover:text-foreground",
                      )}
                    >
                      {speaker.label}
                    </button>
                  ))}
                </div>
              </div>
            )}

            {activeTts.supportsInstruct && (
              <div className="space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <label htmlFor="alfi-voice-instruct" className="text-xs font-medium text-foreground">
                    {t("workspace:alfiVoiceStyleLabel")}
                  </label>
                  {state.activeTtsDevice && (
                    <span className="rounded-full bg-muted px-2 py-0.5 text-[10.5px] text-muted-foreground">
                      {state.activeTtsDevice}
                    </span>
                  )}
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {STYLE_PRESET_KEYS.map(preset => {
                    const prompt = t(preset.promptKey);
                    const isSelected = instructDraft.trim() === prompt;
                    return (
                      <button
                        key={preset.labelKey}
                        type="button"
                        onClick={() => {
                          setInstructDraft(prompt);
                          void call.saveVoiceSettings({ instruct: prompt });
                        }}
                        className={cn(
                          "rounded-full border px-2.5 py-1 text-[11px] transition-colors",
                          isSelected
                            ? "border-[#0099f7] bg-[#0099f7]/10 font-medium text-[#0284d4] dark:text-sky-300"
                            : "border-border/80 text-muted-foreground hover:bg-muted hover:text-foreground",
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
                  className="h-8 text-xs"
                />
              </div>
            )}

            {!activeTts.supportsInstruct && (
              <div className="flex items-center justify-between gap-3">
                <span className="text-xs font-medium text-foreground">
                  {t("workspace:alfiVoiceSpeedLabel")}
                </span>
                <div className="flex items-center gap-1">
                  {SPEED_OPTIONS.map(speed => (
                    <button
                      key={speed}
                      type="button"
                      onClick={() => void call.saveVoiceSettings({ speed })}
                      className={cn(
                        "rounded-full px-2 py-0.5 text-[11.5px] tabular-nums transition-colors",
                        Math.abs(state.settings.speed - speed) < 0.01
                          ? "bg-[#0099f7] font-medium text-white"
                          : "bg-muted text-muted-foreground hover:text-foreground",
                      )}
                    >
                      {speed}×
                    </button>
                  ))}
                </div>
              </div>
            )}

            <div className="flex items-center justify-between gap-3">
              <div className="min-w-0">
                <div className="text-xs font-medium text-foreground">
                  {t("workspace:alfiVoiceAutoNotices")}
                </div>
                <div className="text-[11px] text-muted-foreground">
                  {t("workspace:alfiVoiceAutoNoticesDesc")}
                </div>
              </div>
              <Switch
                checked={state.settings.autoSpeakNotices}
                onCheckedChange={checked => void call.saveVoiceSettings({ autoSpeakNotices: checked })}
              />
            </div>

            <div className="flex items-center justify-between gap-2 pt-1">
              <Button
                size="sm"
                variant="outline"
                disabled={call.previewing}
                onClick={() => void call.previewVoice(t("workspace:alfiVoicePreviewSample"))}
              >
                {call.previewing
                  ? <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />
                  : <Volume2 className="size-3.5" aria-hidden="true" />}
                {t("workspace:alfiVoicePreview")}
              </Button>

              {call.modelsReady && !call.callActive && (
                <Button
                  size="sm"
                  onClick={() => {
                    call.setSetupOpen(false);
                    void call.startCall();
                  }}
                  className="bg-[#0099f7] text-white hover:bg-[#0088de]"
                >
                  <Phone className="size-3.5" aria-hidden="true" />
                  {t("workspace:alfiVoiceStartCall")}
                </Button>
              )}
            </div>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
