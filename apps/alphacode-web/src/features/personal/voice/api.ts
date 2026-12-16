import { SessionApiError } from "@/features/sessions/api";
import { subscribeSnapshots } from "@/features/sessions/stream";
import type { ConnectionStatus } from "@/features/sessions/application/session-gateway";

export type VoiceModelKind = "tts" | "asr";
export type VoiceEngineKind = "matcha" | "kokoro" | "qwen3-custom" | "sense-voice";
export type VoiceModelStatus = "not_installed" | "downloading" | "extracting" | "installed" | "error";

export interface VoiceSpeakerOption {
  readonly id: number;
  readonly voiceKey?: string;
  readonly label: string;
  readonly lang: "zh" | "en" | "zh-en";
  readonly gender?: "female" | "male";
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
  readonly instruct?: string;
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

export interface VoiceTranscriptionResponse {
  readonly text: string;
  readonly language?: string;
  readonly durationMs: number;
  readonly inferenceMs: number;
  readonly modelId: string;
}

async function requestJson<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, {
    credentials: "omit",
    redirect: "error",
    cache: "no-store",
    ...init,
    headers: {
      Accept: "application/json",
      ...(init?.body && typeof init.body === "string" ? { "Content-Type": "application/json" } : {}),
      ...init?.headers,
    },
  });
  const isJson = response.headers.get("content-type")?.includes("application/json");
  const payload = isJson ? await response.json().catch(() => ({})) as { code?: string } : {};
  if (!response.ok) {
    throw new SessionApiError(response.status, payload.code ?? `HTTP_${response.status}`);
  }
  if (!isJson) {
    throw new SessionApiError(response.status, "API_UNAVAILABLE");
  }
  return payload as T;
}

export function isVoiceStateView(value: unknown): value is VoiceStateView {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  return Array.isArray(record.models) && Boolean(record.settings && typeof record.settings === "object");
}

export async function fetchVoiceState(): Promise<VoiceStateView> {
  const payload = await requestJson<unknown>("/api/voice/state");
  if (!isVoiceStateView(payload)) {
    throw new SessionApiError(200, "VOICE_UNAVAILABLE");
  }
  return payload;
}

export function subscribeVoiceState(
  receive: (state: VoiceStateView) => void,
  signal: AbortSignal,
  onConnection?: (status: ConnectionStatus) => void,
): Promise<void> {
  return subscribeSnapshots<unknown>(
    "/api/voice/events",
    payload => {
      if (isVoiceStateView(payload)) receive(payload);
    },
    signal,
    onConnection,
  );
}

export function updateVoiceSettings(patch: Partial<VoiceSettings>): Promise<VoiceStateView> {
  return requestJson<VoiceStateView>("/api/voice/settings", {
    method: "POST",
    body: JSON.stringify(patch),
  });
}

export async function warmupVoiceEngine(signal?: AbortSignal): Promise<VoiceStateView | null> {
  const payload = await requestJson<unknown>("/api/voice/warmup", {
    method: "POST",
    signal,
  });
  return isVoiceStateView(payload) ? payload : null;
}

export function downloadVoiceModel(modelId: string): Promise<{ model: VoiceModelView; state: VoiceStateView }> {
  return requestJson<{ model: VoiceModelView; state: VoiceStateView }>(
    `/api/voice/models/${encodeURIComponent(modelId)}/download`,
    { method: "POST" },
  );
}

export function cancelVoiceDownload(modelId: string): Promise<{ ok: true; state: VoiceStateView }> {
  return requestJson<{ ok: true; state: VoiceStateView }>(
    `/api/voice/models/${encodeURIComponent(modelId)}/cancel`,
    { method: "POST" },
  );
}

export function deleteVoiceModel(modelId: string): Promise<{ ok: true; state: VoiceStateView }> {
  return requestJson<{ ok: true; state: VoiceStateView }>(
    `/api/voice/models/${encodeURIComponent(modelId)}`,
    { method: "DELETE" },
  );
}

export async function synthesizeVoiceClause(options: {
  readonly text: string;
  readonly modelId?: string;
  readonly speakerId?: number;
  readonly speed?: number;
  readonly instruct?: string;
  readonly signal?: AbortSignal;
}): Promise<ArrayBuffer | null> {
  const response = await fetch("/api/voice/tts", {
    method: "POST",
    credentials: "omit",
    redirect: "error",
    cache: "no-store",
    signal: options.signal,
    headers: {
      "Content-Type": "application/json",
      Accept: "audio/wav, application/json",
    },
    body: JSON.stringify({
      text: options.text,
      ...(options.modelId ? { modelId: options.modelId } : {}),
      ...(options.speakerId !== undefined ? { speakerId: options.speakerId } : {}),
      ...(options.speed !== undefined ? { speed: options.speed } : {}),
      ...(options.instruct !== undefined ? { instruct: options.instruct } : {}),
    }),
  });
  if (response.status === 204) return null;
  if (!response.ok) {
    const payload = await response.json().catch(() => ({})) as { code?: string };
    throw new SessionApiError(response.status, payload.code ?? `HTTP_${response.status}`);
  }
  return response.arrayBuffer();
}

export async function transcribeVoiceAudio(
  wavBytes: Uint8Array,
  options: { readonly sampleRate?: number; readonly signal?: AbortSignal } = {},
): Promise<VoiceTranscriptionResponse> {
  const query = options.sampleRate ? `?sampleRate=${encodeURIComponent(String(options.sampleRate))}` : "";
  const body = wavBytes.buffer.slice(wavBytes.byteOffset, wavBytes.byteOffset + wavBytes.byteLength) as ArrayBuffer;
  return requestJson<VoiceTranscriptionResponse>(`/api/voice/asr${query}`, {
    method: "POST",
    signal: options.signal,
    headers: {
      "Content-Type": "audio/wav",
    },
    body,
  });
}
