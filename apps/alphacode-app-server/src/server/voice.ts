import type { VoiceService } from "../voice/service";
import { encodeWavPcm16 } from "../voice/wav";
import { fail, jsonBody, requiredString } from "./security";

const MAX_ASR_AUDIO_BYTES = 16 * 1024 * 1024;
const MAX_TTS_TEXT_LENGTH = 2000;

function optionalString(body: Record<string, unknown>, key: string, maxLength: number): string | undefined {
  const value = body[key];
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.length > maxLength) return fail(400, "INVALID_INPUT");
  return value;
}

function optionalNumber(body: Record<string, unknown>, key: string): number | undefined {
  const value = body[key];
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value)) return fail(400, "INVALID_INPUT");
  return value;
}

export function createVoiceRoutes(options: {
  readonly service: VoiceService;
  readonly stream: (read: () => unknown, signal: AbortSignal) => Response;
}) {
  return async (request: Request, url: URL): Promise<Response> => {
    const path = url.pathname;

    if (path === "/api/voice/state") {
      if (request.method !== "GET") return fail(405, "METHOD_NOT_ALLOWED");
      return Response.json(options.service.getState());
    }

    if (path === "/api/voice/events") {
      if (request.method !== "GET") return fail(405, "METHOD_NOT_ALLOWED");
      return options.stream(() => options.service.getState(), request.signal);
    }

    if (path === "/api/voice/warmup") {
      if (request.method !== "POST") return fail(405, "METHOD_NOT_ALLOWED");
      const next = await options.service.warmup({ tts: true, asr: true });
      return Response.json(next);
    }

    if (path === "/api/voice/settings") {
      if (request.method !== "POST" && request.method !== "PATCH") return fail(405, "METHOD_NOT_ALLOWED");
      const body = await jsonBody(request);
      const ttsModelId = optionalString(body, "ttsModelId", 120);
      const asrModelId = optionalString(body, "asrModelId", 120);
      const speakerId = optionalNumber(body, "speakerId");
      const speed = optionalNumber(body, "speed");
      const instruct = optionalString(body, "instruct", 240);
      const autoSpeakNotices = body.autoSpeakNotices === undefined ? undefined : Boolean(body.autoSpeakNotices);
      const next = await options.service.updateSettings({
        ...(ttsModelId !== undefined ? { ttsModelId } : {}),
        ...(asrModelId !== undefined ? { asrModelId } : {}),
        ...(speakerId !== undefined ? { speakerId } : {}),
        ...(speed !== undefined ? { speed } : {}),
        ...(instruct !== undefined ? { instruct } : {}),
        ...(autoSpeakNotices !== undefined ? { autoSpeakNotices } : {}),
      });
      return Response.json(next);
    }

    const downloadMatch = /^\/api\/voice\/models\/([^/]+)\/download$/.exec(path);
    if (downloadMatch?.[1]) {
      if (request.method !== "POST") return fail(405, "METHOD_NOT_ALLOWED");
      const modelId = decodeURIComponent(downloadMatch[1]);
      const model = await options.service.startDownload(modelId);
      return Response.json({ model, state: options.service.getState() }, { status: 202 });
    }

    const cancelDownloadMatch = /^\/api\/voice\/models\/([^/]+)\/cancel$/.exec(path);
    if (cancelDownloadMatch?.[1]) {
      if (request.method !== "POST") return fail(405, "METHOD_NOT_ALLOWED");
      const modelId = decodeURIComponent(cancelDownloadMatch[1]);
      options.service.cancelDownload(modelId);
      return Response.json({ ok: true, state: options.service.getState() });
    }

    const modelItemMatch = /^\/api\/voice\/models\/([^/]+)$/.exec(path);
    if (modelItemMatch?.[1]) {
      if (request.method !== "DELETE") return fail(405, "METHOD_NOT_ALLOWED");
      const modelId = decodeURIComponent(modelItemMatch[1]);
      const deleted = await options.service.deleteModel(modelId);
      if (!deleted) return fail(404, "VOICE_MODEL_NOT_FOUND");
      return Response.json({ ok: true, state: options.service.getState() });
    }

    if (path === "/api/voice/tts") {
      if (request.method !== "POST") return fail(405, "METHOD_NOT_ALLOWED");
      const body = await jsonBody(request);
      const text = requiredString(body, "text", MAX_TTS_TEXT_LENGTH);
      const modelId = optionalString(body, "modelId", 120);
      const speakerId = optionalNumber(body, "speakerId");
      const speed = optionalNumber(body, "speed");
      const instruct = optionalString(body, "instruct", 240);
      const raw = body.raw === undefined ? undefined : Boolean(body.raw);

      const result = await options.service.synthesize(text, {
        ...(modelId !== undefined ? { modelId } : {}),
        ...(speakerId !== undefined ? { speakerId } : {}),
        ...(speed !== undefined ? { speed } : {}),
        ...(instruct !== undefined ? { instruct } : {}),
        ...(raw !== undefined ? { raw } : {}),
        signal: request.signal,
      });

      if (result.samples.length === 0) {
        return new Response(null, { status: 204 });
      }

      const wav = encodeWavPcm16(result.samples, result.sampleRate);
      return new Response(Buffer.from(wav), {
        status: 200,
        headers: {
          "Content-Type": "audio/wav",
          "Cache-Control": "no-store",
        },
      });
    }

    if (path === "/api/voice/asr") {
      if (request.method !== "POST") return fail(405, "METHOD_NOT_ALLOWED");
      const contentLength = Number.parseInt(request.headers.get("content-length") ?? "0", 10);
      if (Number.isFinite(contentLength) && contentLength > MAX_ASR_AUDIO_BYTES) {
        return fail(413, "VOICE_AUDIO_TOO_LARGE");
      }
      const rawBuffer = new Uint8Array(await request.arrayBuffer());
      if (rawBuffer.byteLength === 0) {
        return Response.json({ text: "", durationMs: 0, inferenceMs: 0, modelId: options.service.getState().settings.asrModelId });
      }
      if (rawBuffer.byteLength > MAX_ASR_AUDIO_BYTES) {
        return fail(413, "VOICE_AUDIO_TOO_LARGE");
      }
      const sampleRateParam = url.searchParams.get("sampleRate");
      const parsedSampleRate = sampleRateParam ? Number.parseInt(sampleRateParam, 10) : undefined;
      const sampleRate = parsedSampleRate && Number.isFinite(parsedSampleRate) && parsedSampleRate >= 8000 && parsedSampleRate <= 96000
        ? parsedSampleRate
        : 16000;
      const modelId = url.searchParams.get("modelId") ?? undefined;
      const result = await options.service.transcribe(rawBuffer, {
        contentType: request.headers.get("content-type") ?? undefined,
        sampleRate,
        modelId,
        signal: request.signal,
      });
      return Response.json(result);
    }

    return fail(404, "NOT_FOUND");
  };
}
