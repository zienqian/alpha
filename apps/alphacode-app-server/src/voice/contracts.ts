export type VoiceModelKind = "tts" | "asr" | "vad";

export type VoiceEngineKind = "matcha" | "kokoro" | "sense-voice" | "silero-vad";

export type VoiceModelStatus =
  | "not_installed"
  | "downloading"
  | "extracting"
  | "installed"
  | "error";

export interface VoiceSpeakerOption {
  readonly id: number;
  readonly label: string;
  readonly lang: "zh" | "en" | "zh-en";
  readonly gender?: "female" | "male";
}

export interface VoiceModelArtifact {
  readonly url: string;
  /** Optional mirror URLs tried in order after `url`. */
  readonly fallbackUrls?: readonly string[];
  readonly filename: string;
  /** Optional relative path inside modelDir (defaults to `filename`). */
  readonly targetPath?: string;
  readonly archive?: "tar.bz2";
  /** Optional subdirectory inside the archive whose contents flatten into modelDir. */
  readonly stripRootDir?: string;
}

export interface VoiceModelSpec {
  readonly id: string;
  readonly kind: VoiceModelKind;
  readonly engine: VoiceEngineKind;
  readonly name: string;
  readonly description: string;
  readonly sizeMb: number;
  readonly recommended?: boolean;
  readonly defaultSpeakerId: number;
  readonly speakers: readonly VoiceSpeakerOption[];
  readonly artifacts: readonly VoiceModelArtifact[];
  readonly requiredFiles: readonly string[];
}

export interface VoiceModelView {
  readonly id: string;
  readonly kind: VoiceModelKind;
  readonly engine: VoiceEngineKind;
  readonly name: string;
  readonly description: string;
  readonly sizeMb: number;
  readonly recommended?: boolean;
  readonly defaultSpeakerId: number;
  readonly speakers: readonly VoiceSpeakerOption[];
  readonly status: VoiceModelStatus;
  readonly progress: number;
  readonly downloadedBytes: number;
  readonly totalBytes: number;
  readonly error?: string;
  readonly localDir: string;
}

export interface VoiceSettings {
  readonly ttsModelId: string;
  readonly asrModelId: string;
  readonly vadModelId: string;
  readonly speakerId: number;
  readonly speed: number;
  readonly autoSpeakNotices: boolean;
}

export interface VoiceStateView {
  readonly available: boolean;
  readonly unavailableReason?: string;
  readonly activeTtsDevice?: string;
  readonly modelsDir: string;
  readonly activeTtsLoaded: string | null;
  readonly activeAsrLoaded: string | null;
  readonly activeVadLoaded: string | null;
  readonly settings: VoiceSettings;
  readonly models: readonly VoiceModelView[];
}

export interface VoiceSynthesisResult {
  readonly samples: Float32Array;
  readonly sampleRate: number;
  readonly durationMs: number;
  readonly inferenceMs: number;
  readonly modelId: string;
}

export interface VoiceTranscriptionResult {
  readonly text: string;
  readonly language?: string;
  readonly durationMs: number;
  readonly inferenceMs: number;
  readonly modelId: string;
}

export interface VadFeedEvent {
  readonly kind: "start" | "barge_in" | "end" | "cancel";
  readonly utteranceId?: string;
  readonly voicedMs?: number;
}

export interface VadFeedResult {
  readonly engine: "silero-vad" | "energy-fallback";
  readonly speaking: boolean;
  readonly events: readonly VadFeedEvent[];
}
