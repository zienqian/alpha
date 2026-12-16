export type VoiceModelKind = "tts" | "asr";

export type VoiceEngineKind = "matcha" | "kokoro" | "qwen3-custom" | "sense-voice";

export type VoiceModelStatus =
  | "not_installed"
  | "downloading"
  | "extracting"
  | "installed"
  | "error";

export interface VoiceSpeakerOption {
  readonly id: number;
  readonly voiceKey?: string;
  readonly label: string;
  readonly lang: "zh" | "en" | "zh-en";
  readonly gender?: "female" | "male";
}

export interface VoiceModelArtifact {
  readonly url: string;
  /** Optional mirror URLs tried in order before falling back to `url` (or vice versa). */
  readonly fallbackUrls?: readonly string[];
  /** Skip HTTP proxy for domestic China CDN mirrors when direct access is faster. */
  readonly directIfNoProxy?: boolean;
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
  readonly supportsInstruct?: boolean;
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
  readonly supportsInstruct?: boolean;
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
  readonly speakerId: number;
  readonly speed: number;
  readonly instruct: string;
  readonly autoSpeakNotices: boolean;
}

export interface VoiceStateView {
  readonly available: boolean;
  readonly unavailableReason?: string;
  readonly qwen3RuntimeReady?: boolean;
  readonly activeTtsDevice?: string;
  readonly modelsDir: string;
  readonly activeTtsLoaded: string | null;
  readonly activeAsrLoaded: string | null;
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
