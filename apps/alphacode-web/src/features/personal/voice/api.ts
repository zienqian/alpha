import { SessionApiError } from "@/features/sessions/api";
import { subscribeSnapshots } from "@/features/sessions/stream";
import type { ConnectionStatus } from "@/features/sessions/application/session-gateway";

export type VoiceModelKind = "tts" | "asr" | "vad";
export type VoiceEngineKind = "matcha" | "kokoro" | "sense-voice" | "silero-vad";
export type VoiceModelStatus = "not_installed" | "downloading" | "extracting" | "installed" | "error";

export interface VoiceSpeakerOption {
  readonly id: number;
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

export interface VoiceTranscriptionResponse {
  readonly text: string;
  readonly language?: string;
  readonly durationMs: number;
  readonly inferenceMs: number;
  readonly modelId: string;
}

export interface VadSessionInfo {
  readonly sessionId: string;
  readonly engine: "silero-vad" | "energy-fallback";
}

export interface VadFeedEvent {
  readonly kind: "start" | "barge_in" | "end" | "cancel";
  readonly utteranceId?: string;
  readonly voicedMs?: number;
}

export interface VadFeedResponse {
  readonly engine: "silero-vad" | "energy-fallback";
  readonly speaking: boolean;
  readonly events: readonly VadFeedEvent[];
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

export function createVoiceVadSession(signal?: AbortSignal): Promise<VadSessionInfo> {
  return requestJson<VadSessionInfo>("/api/voice/vad/session", {
    method: "POST",
    signal,
  });
}

export function feedVoiceVadSession(
  sessionId: string,
  pcm16Bytes: Uint8Array,
  strict: boolean,
  signal?: AbortSignal,
): Promise<VadFeedResponse> {
  const body = pcm16Bytes.buffer.slice(
    pcm16Bytes.byteOffset,
    pcm16Bytes.byteOffset + pcm16Bytes.byteLength,
  ) as ArrayBuffer;
  return requestJson<VadFeedResponse>(
    `/api/voice/vad/session/${encodeURIComponent(sessionId)}/feed?strict=${strict ? "1" : "0"}`,
    {
      method: "POST",
      signal,
      headers: { "Content-Type": "application/octet-stream" },
      body,
    },
  );
}

export function resetVoiceVadSession(sessionId: string): Promise<{ ok: true }> {
  return requestJson<{ ok: true }>(
    `/api/voice/vad/session/${encodeURIComponent(sessionId)}/reset`,
    { method: "POST" },
  );
}

export function closeVoiceVadSession(sessionId: string): Promise<{ ok: true }> {
  return requestJson<{ ok: true }>(
    `/api/voice/vad/session/${encodeURIComponent(sessionId)}`,
    { method: "DELETE" },
  );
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
    }),
  });
  if (response.status === 204) return null;
  if (!response.ok) {
    const payload = await response.json().catch(() => ({})) as { code?: string };
    throw new SessionApiError(response.status, payload.code ?? `HTTP_${response.status}`);
  }
  return response.arrayBuffer();
}

export interface VoiceAudioChunk {
  readonly samples: Float32Array;
  readonly sampleRate: number;
}

function concatBytes(a: Uint8Array, b: Uint8Array): Uint8Array {
  if (a.byteLength === 0) return b;
  if (b.byteLength === 0) return a;
  const out = new Uint8Array(a.byteLength + b.byteLength);
  out.set(a, 0);
  out.set(b, a.byteLength);
  return out;
}

function pcm16ToFloat32(bytes: Uint8Array): Float32Array {
  const count = Math.floor(bytes.byteLength / 2);
  const view = new DataView(bytes.buffer, bytes.byteOffset, count * 2);
  const out = new Float32Array(count);
  for (let i = 0; i < count; i++) {
    out[i] = view.getInt16(i * 2, true) / 32768;
  }
  return out;
}

export async function synthesizeVoiceStream(
  options: {
    readonly text: string;
    readonly modelId?: string;
    readonly speakerId?: number;
    readonly speed?: number;
    readonly signal?: AbortSignal;
  },
  onChunk: (chunk: VoiceAudioChunk) => void | Promise<void>,
): Promise<void> {
  const response = await fetch("/api/voice/tts/stream", {
    method: "POST",
    credentials: "omit",
    redirect: "error",
    cache: "no-store",
    signal: options.signal,
    headers: {
      "Content-Type": "application/json",
      Accept: "application/octet-stream, application/json",
    },
    body: JSON.stringify({
      text: options.text,
      ...(options.modelId ? { modelId: options.modelId } : {}),
      ...(options.speakerId !== undefined ? { speakerId: options.speakerId } : {}),
      ...(options.speed !== undefined ? { speed: options.speed } : {}),
    }),
  });
  if (response.status === 204) return;
  if (!response.ok) {
    const payload = await response.json().catch(() => ({})) as { code?: string };
    throw new SessionApiError(response.status, payload.code ?? `HTTP_${response.status}`);
  }
  if (!response.body) return;

  const reader = response.body.getReader();
  let buf: Uint8Array = new Uint8Array(0);
  let sampleRate = 0;

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (value && value.byteLength > 0) {
        buf = concatBytes(buf, value);
      }

      if (sampleRate === 0 && buf.byteLength >= 4) {
        sampleRate = new DataView(buf.buffer, buf.byteOffset, 4).getUint32(0, true);
        buf = buf.subarray(4);
      }

      while (sampleRate > 0 && buf.byteLength >= 4) {
        const frameBytes = new DataView(buf.buffer, buf.byteOffset, 4).getUint32(0, true);
        if (buf.byteLength < 4 + frameBytes) break;
        const payload = buf.subarray(4, 4 + frameBytes);
        buf = buf.subarray(4 + frameBytes);
        const samples = pcm16ToFloat32(payload);
        if (samples.length > 0) {
          await onChunk({ samples, sampleRate });
        }
      }

      if (done) break;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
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

const TURN_FRAME_JSON = 1;
const TURN_FRAME_AUDIO = 2;

export type VoiceTurnJsonEvent =
  | { readonly type: "transcript"; readonly text: string; readonly durationMs: number; readonly inferenceMs: number }
  | { readonly type: "activity"; readonly text: string | null }
  | { readonly type: "text-delta"; readonly text: string }
  | { readonly type: "clause-queued"; readonly text: string }
  | { readonly type: "clause"; readonly text: string }
  | { readonly type: "clause-done"; readonly text: string; readonly inferenceMs: number; readonly durationMs: number }
  | { readonly type: "text-done" }
  | { readonly type: "handoff"; readonly goal: string }
  | {
      readonly type: "done";
      readonly messageId: string;
      readonly text: string;
      readonly handedOff: boolean;
      readonly asrMs: number;
      readonly ttftMs: number;
      readonly ttfaMs: number;
    }
  | { readonly type: "error"; readonly code: string };

export interface VoiceTurnStreamHandlers {
  readonly onEvent: (event: VoiceTurnJsonEvent) => void;
  readonly onAudio: (chunk: VoiceAudioChunk) => void | Promise<void>;
}

/**
 * Decode a single `/api/voice/turn` framed binary chunk stream incrementally.
 * Wire format per frame: `[u8 frameType][u32 payloadLen LE][payload]`.
 */
export function createVoiceTurnFrameDecoder(handlers: VoiceTurnStreamHandlers) {
  const textDecoder = new TextDecoder();
  let buf: Uint8Array = new Uint8Array(0);

  return {
    async push(chunk: Uint8Array): Promise<void> {
      if (chunk.byteLength > 0) {
        buf = concatBytes(buf, chunk);
      }

      while (buf.byteLength >= 5) {
        const frameType = buf[0];
        const payloadLen = new DataView(buf.buffer, buf.byteOffset + 1, 4).getUint32(0, true);
        if (buf.byteLength < 5 + payloadLen) break;

        const payload = buf.subarray(5, 5 + payloadLen);
        buf = buf.subarray(5 + payloadLen);

        if (frameType === TURN_FRAME_JSON) {
          const parsed = JSON.parse(textDecoder.decode(payload)) as VoiceTurnJsonEvent;
          handlers.onEvent(parsed);
        } else if (frameType === TURN_FRAME_AUDIO && payload.byteLength >= 4) {
          const sampleRate = new DataView(payload.buffer, payload.byteOffset, 4).getUint32(0, true);
          const samples = pcm16ToFloat32(payload.subarray(4));
          if (sampleRate > 0 && samples.length > 0) {
            await handlers.onAudio({ samples, sampleRate });
          }
        }
      }
    },
  };
}

/**
 * Single-roundtrip Fast-Slow Dual Brain voice turn:
 * Silero VAD utteranceId (or raw WAV) -> Local SenseVoice ASR -> Fast Brain LLM -> Local Kokoro/Matcha TTS.
 */
export async function runVoiceTurnStream(
  input: { readonly utteranceId: string } | { readonly wavBytes: Uint8Array },
  options: {
    readonly requestId?: string;
    readonly sampleRate?: number;
    readonly modelId?: string;
    readonly speakerId?: number;
    readonly speed?: number;
    readonly desktopMode?: boolean;
    readonly deepThinking?: boolean;
    readonly signal?: AbortSignal;
  },
  handlers: VoiceTurnStreamHandlers,
): Promise<void> {
  const params = new URLSearchParams();
  if ("utteranceId" in input) {
    params.set("utteranceId", input.utteranceId);
  } else if (options.sampleRate) {
    params.set("sampleRate", String(options.sampleRate));
  }
  if (options.requestId) params.set("requestId", options.requestId);
  if (options.modelId) params.set("modelId", options.modelId);
  if (options.speakerId !== undefined) params.set("speakerId", String(options.speakerId));
  if (options.speed !== undefined) params.set("speed", String(options.speed));
  if (options.desktopMode) params.set("desktopMode", "1");
  if (options.deepThinking) params.set("deepThinking", "1");
  const qs = params.toString();

  const isUtteranceRef = "utteranceId" in input;
  const body = isUtteranceRef
    ? undefined
    : (input.wavBytes.buffer.slice(
        input.wavBytes.byteOffset,
        input.wavBytes.byteOffset + input.wavBytes.byteLength,
      ) as ArrayBuffer);

  const response = await fetch(`/api/voice/turn${qs ? `?${qs}` : ""}`, {
    method: "POST",
    credentials: "omit",
    redirect: "error",
    cache: "no-store",
    signal: options.signal,
    headers: {
      ...(isUtteranceRef ? {} : { "Content-Type": "audio/wav" }),
      Accept: "application/octet-stream, application/json",
    },
    ...(body ? { body } : {}),
  });

  if (!response.ok) {
    const payload = await response.json().catch(() => ({})) as { code?: string };
    throw new SessionApiError(response.status, payload.code ?? `HTTP_${response.status}`);
  }
  if (!response.body) return;

  const reader = response.body.getReader();
  const decoder = createVoiceTurnFrameDecoder(handlers);

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (value && value.byteLength > 0) {
        await decoder.push(value);
      }
      if (done) break;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}
