import type { PersonalDesktopSession } from "../personal/desktop-session";
import type { PersonalService } from "../personal/router";
import type { VoiceService } from "../voice/service";
import { sanitizeForSpeech, splitSpeechClauses } from "../voice/speech-text";
import { encodeWavPcm16 } from "../voice/wav";
import { fail, jsonBody, requiredString } from "./security";

const MAX_ASR_AUDIO_BYTES = 16 * 1024 * 1024;
const MAX_VAD_FEED_BYTES = 256 * 1024;
const MAX_TTS_TEXT_LENGTH = 2000;
const TURN_FRAME_JSON = 1;
const TURN_FRAME_AUDIO = 2;
const textEncoder = new TextEncoder();

function encodeTurnJsonFrame(payload: Record<string, unknown>): Uint8Array {
  const jsonBytes = textEncoder.encode(JSON.stringify(payload));
  const out = new Uint8Array(5 + jsonBytes.byteLength);
  out[0] = TURN_FRAME_JSON;
  new DataView(out.buffer).setUint32(1, jsonBytes.byteLength, true);
  out.set(jsonBytes, 5);
  return out;
}

function encodeTurnAudioFrame(samples: Float32Array, sampleRate: number): Uint8Array {
  const pcmBytes = samples.length * 2;
  const payloadLen = 4 + pcmBytes;
  const out = new Uint8Array(5 + payloadLen);
  const view = new DataView(out.buffer);
  out[0] = TURN_FRAME_AUDIO;
  view.setUint32(1, payloadLen, true);
  view.setUint32(5, sampleRate, true);
  let offset = 9;
  for (let i = 0; i < samples.length; i++) {
    const clamped = Math.max(-1, Math.min(1, samples[i] ?? 0));
    view.setInt16(offset, clamped < 0 ? Math.round(clamped * 0x8000) : Math.round(clamped * 0x7fff), true);
    offset += 2;
  }
  return out;
}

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

function encodePcm16Frame(samples: Float32Array): Uint8Array {
  const byteLength = samples.length * 2;
  const out = new Uint8Array(4 + byteLength);
  const view = new DataView(out.buffer);
  view.setUint32(0, byteLength, true);
  let offset = 4;
  for (let i = 0; i < samples.length; i++) {
    const clamped = Math.max(-1, Math.min(1, samples[i] ?? 0));
    view.setInt16(offset, clamped < 0 ? Math.round(clamped * 0x8000) : Math.round(clamped * 0x7fff), true);
    offset += 2;
  }
  return out;
}

export function createVoiceRoutes(options: {
  readonly service: VoiceService;
  readonly personal?: PersonalService;
  readonly desktop?: PersonalDesktopSession;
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
      const [next] = await Promise.all([
        options.service.warmup({ tts: true, asr: true }),
        options.personal?.warmupFastBrain?.().catch(() => undefined),
      ]);
      return Response.json(next);
    }

    if (path === "/api/voice/unload") {
      if (request.method !== "POST") return fail(405, "METHOD_NOT_ALLOWED");
      options.service.unload();
      return Response.json(options.service.getState());
    }

    if (path === "/api/voice/settings") {
      if (request.method !== "POST" && request.method !== "PATCH") return fail(405, "METHOD_NOT_ALLOWED");
      const body = await jsonBody(request);
      const ttsModelId = optionalString(body, "ttsModelId", 120);
      const asrModelId = optionalString(body, "asrModelId", 120);
      const vadModelId = optionalString(body, "vadModelId", 120);
      const speakerId = optionalNumber(body, "speakerId");
      const speed = optionalNumber(body, "speed");
      const autoSpeakNotices = body.autoSpeakNotices === undefined ? undefined : Boolean(body.autoSpeakNotices);
      const next = await options.service.updateSettings({
        ...(ttsModelId !== undefined ? { ttsModelId } : {}),
        ...(asrModelId !== undefined ? { asrModelId } : {}),
        ...(vadModelId !== undefined ? { vadModelId } : {}),
        ...(speakerId !== undefined ? { speakerId } : {}),
        ...(speed !== undefined ? { speed } : {}),
        ...(autoSpeakNotices !== undefined ? { autoSpeakNotices } : {}),
      });
      return Response.json(next);
    }

    // Silero VAD session lifecycle (exact NearSide 512-sample / 32ms window endpointing)
    if (path === "/api/voice/vad/session") {
      if (request.method !== "POST") return fail(405, "METHOD_NOT_ALLOWED");
      const created = await options.service.createVadSession();
      return Response.json(created, { status: 201 });
    }

    const vadFeedMatch = /^\/api\/voice\/vad\/session\/([^/]+)\/feed$/.exec(path);
    if (vadFeedMatch?.[1]) {
      if (request.method !== "POST") return fail(405, "METHOD_NOT_ALLOWED");
      const sessionId = decodeURIComponent(vadFeedMatch[1]);
      const contentLength = Number.parseInt(request.headers.get("content-length") ?? "0", 10);
      if (Number.isFinite(contentLength) && contentLength > MAX_VAD_FEED_BYTES) {
        return fail(413, "VOICE_AUDIO_TOO_LARGE");
      }
      const pcmBytes = new Uint8Array(await request.arrayBuffer());
      if (pcmBytes.byteLength > MAX_VAD_FEED_BYTES) {
        return fail(413, "VOICE_AUDIO_TOO_LARGE");
      }
      const strict = url.searchParams.get("strict") === "1" || url.searchParams.get("strict") === "true";
      const result = options.service.feedVadSession(sessionId, pcmBytes, strict);
      return Response.json(result);
    }

    const vadResetMatch = /^\/api\/voice\/vad\/session\/([^/]+)\/reset$/.exec(path);
    if (vadResetMatch?.[1]) {
      if (request.method !== "POST") return fail(405, "METHOD_NOT_ALLOWED");
      const sessionId = decodeURIComponent(vadResetMatch[1]);
      const ok = options.service.resetVadSession(sessionId);
      if (!ok) return fail(404, "VAD_SESSION_NOT_FOUND");
      return Response.json({ ok: true });
    }

    const vadDeleteMatch = /^\/api\/voice\/vad\/session\/([^/]+)$/.exec(path);
    if (vadDeleteMatch?.[1]) {
      if (request.method !== "DELETE") return fail(405, "METHOD_NOT_ALLOWED");
      const sessionId = decodeURIComponent(vadDeleteMatch[1]);
      options.service.closeVadSession(sessionId);
      return Response.json({ ok: true });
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
      const raw = body.raw === undefined ? undefined : Boolean(body.raw);

      const result = await options.service.synthesize(text, {
        ...(modelId !== undefined ? { modelId } : {}),
        ...(speakerId !== undefined ? { speakerId } : {}),
        ...(speed !== undefined ? { speed } : {}),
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

    if (path === "/api/voice/tts/stream") {
      if (request.method !== "POST") return fail(405, "METHOD_NOT_ALLOWED");
      const body = await jsonBody(request);
      const text = requiredString(body, "text", MAX_TTS_TEXT_LENGTH);
      const modelId = optionalString(body, "modelId", 120);
      const speakerId = optionalNumber(body, "speakerId");
      const speed = optionalNumber(body, "speed");
      const raw = body.raw === undefined ? undefined : Boolean(body.raw);

      const iter = options.service.synthesizeStream(text, {
        ...(modelId !== undefined ? { modelId } : {}),
        ...(speakerId !== undefined ? { speakerId } : {}),
        ...(speed !== undefined ? { speed } : {}),
        ...(raw !== undefined ? { raw } : {}),
        signal: request.signal,
      })[Symbol.asyncIterator]();

      const first = await iter.next();
      if (first.done || first.value.samples.length === 0) {
        return new Response(null, { status: 204 });
      }

      const firstChunk = first.value;
      const stream = new ReadableStream<Uint8Array>({
        async start(controller) {
          try {
            const header = new Uint8Array(4);
            new DataView(header.buffer).setUint32(0, firstChunk.sampleRate, true);
            controller.enqueue(header);
            controller.enqueue(encodePcm16Frame(firstChunk.samples));

            for (;;) {
              const next = await iter.next();
              if (next.done) break;
              if (next.value.samples.length > 0) {
                controller.enqueue(encodePcm16Frame(next.value.samples));
              }
            }
            controller.close();
          } catch (error) {
            if (!request.signal.aborted) {
              controller.error(error);
            } else {
              try { controller.close(); } catch { /* ignore */ }
            }
          }
        },
        cancel() {
          void iter.return?.().catch(() => undefined);
        },
      });

      return new Response(stream, {
        status: 200,
        headers: {
          "Content-Type": "application/octet-stream",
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

    if (path === "/api/voice/turn") {
      if (request.method !== "POST") return fail(405, "METHOD_NOT_ALLOWED");

      const contentType = (request.headers.get("content-type") ?? "").toLowerCase();
      let inputText: string | undefined;
      let rawAudio: Uint8Array | undefined;
      let audioContentType = request.headers.get("content-type") ?? undefined;
      let sampleRate = 16000;
      let requestId: string | undefined;
      let ttsModelId: string | undefined;
      let speakerId: number | undefined;
      let speed: number | undefined;
      let desktopMode = false;
      let deepThinking = false;

      const parseQueryBool = (value: string | null): boolean => value === "1" || value === "true";

      const utteranceId = url.searchParams.get("utteranceId")?.trim();
      if (utteranceId) {
        audioContentType = "audio/pcm";
        sampleRate = 16000;
        requestId = url.searchParams.get("requestId")?.slice(0, 100) || undefined;
        ttsModelId = url.searchParams.get("modelId")?.slice(0, 120) || undefined;
        desktopMode = parseQueryBool(url.searchParams.get("desktopMode"));
        deepThinking = parseQueryBool(url.searchParams.get("deepThinking"));
        const parsedSpeaker = url.searchParams.get("speakerId");
        if (parsedSpeaker !== null && Number.isInteger(Number(parsedSpeaker))) {
          speakerId = Number(parsedSpeaker);
        }
        const parsedSpeed = url.searchParams.get("speed");
        if (parsedSpeed !== null && Number.isFinite(Number(parsedSpeed))) {
          speed = Number(parsedSpeed);
        }
      } else if (contentType.includes("application/json")) {
        const body = await jsonBody(request);
        inputText = requiredString(body, "text", 65536).trim();
        requestId = optionalString(body, "requestId", 100);
        ttsModelId = optionalString(body, "modelId", 120);
        speakerId = optionalNumber(body, "speakerId");
        speed = optionalNumber(body, "speed");
        desktopMode = Boolean(body.desktopMode);
        deepThinking = Boolean(body.deepThinking);
      } else {
        const contentLength = Number.parseInt(request.headers.get("content-length") ?? "0", 10);
        if (Number.isFinite(contentLength) && contentLength > MAX_ASR_AUDIO_BYTES) {
          return fail(413, "VOICE_AUDIO_TOO_LARGE");
        }
        rawAudio = new Uint8Array(await request.arrayBuffer());
        if (rawAudio.byteLength > MAX_ASR_AUDIO_BYTES) {
          return fail(413, "VOICE_AUDIO_TOO_LARGE");
        }
        const parsedRate = Number.parseInt(url.searchParams.get("sampleRate") ?? "", 10);
        if (Number.isFinite(parsedRate) && parsedRate >= 8000 && parsedRate <= 96000) {
          sampleRate = parsedRate;
        }
        requestId = url.searchParams.get("requestId")?.slice(0, 100) || undefined;
        ttsModelId = url.searchParams.get("modelId")?.slice(0, 120) || undefined;
        desktopMode = parseQueryBool(url.searchParams.get("desktopMode"));
        deepThinking = parseQueryBool(url.searchParams.get("deepThinking"));
        const parsedSpeaker = url.searchParams.get("speakerId");
        if (parsedSpeaker !== null && Number.isInteger(Number(parsedSpeaker))) {
          speakerId = Number(parsedSpeaker);
        }
        const parsedSpeed = url.searchParams.get("speed");
        if (parsedSpeed !== null && Number.isFinite(Number(parsedSpeed))) {
          speed = Number(parsedSpeed);
        }
      }

      if (desktopMode) {
        if (!options.desktop) return fail(503, "DESKTOP_UNAVAILABLE");
      } else if (!options.personal) {
        return fail(503, "PERSONAL_UNAVAILABLE");
      }

      const personal = options.personal;
      const desktop = options.desktop;
      const turnAbort = new AbortController();
      const onRequestAbort = () => turnAbort.abort();
      request.signal.addEventListener("abort", onRequestAbort, { once: true });

      const stream = new ReadableStream<Uint8Array>({
        async start(controller) {
          const startedAt = performance.now();
          let asrMs = 0;
          let ttftMs = 0;
          let ttfaMs = 0;
          let closedStream = false;

          const enqueueFrame = (frame: Uint8Array) => {
            if (closedStream || turnAbort.signal.aborted) return;
            try {
              controller.enqueue(frame);
            } catch {
              closedStream = true;
              turnAbort.abort();
            }
          };

          try {
            let transcript = (inputText ?? "").trim();
            if (!transcript && utteranceId) {
              const asrResult = await options.service.transcribeVadUtterance(utteranceId, {
                signal: turnAbort.signal,
              });
              if (asrResult) {
                asrMs = asrResult.inferenceMs;
                transcript = asrResult.text.trim();
                enqueueFrame(encodeTurnJsonFrame({
                  type: "transcript",
                  text: transcript,
                  durationMs: asrResult.durationMs,
                  inferenceMs: asrResult.inferenceMs,
                }));
              }
            } else if (!transcript && rawAudio && rawAudio.byteLength > 0) {
              const asrResult = await options.service.transcribe(rawAudio, {
                contentType: audioContentType,
                sampleRate,
                signal: turnAbort.signal,
              });
              asrMs = asrResult.inferenceMs;
              transcript = asrResult.text.trim();
              enqueueFrame(encodeTurnJsonFrame({
                type: "transcript",
                text: transcript,
                durationMs: asrResult.durationMs,
                inferenceMs: asrResult.inferenceMs,
              }));
            } else if (transcript) {
              enqueueFrame(encodeTurnJsonFrame({
                type: "transcript",
                text: transcript,
                durationMs: 0,
                inferenceMs: 0,
              }));
            }

            const meaningful = transcript.replace(/[\s，,。.！？!?、；;：:…~～'"()（）[\]【】-]+/g, "");
            if (!meaningful) {
              enqueueFrame(encodeTurnJsonFrame({
                type: "done",
                messageId: "",
                text: "",
                handedOff: false,
                asrMs,
                ttftMs: 0,
                ttfaMs: 0,
              }));
              return;
            }

            // Concurrent in-memory LLM -> clause splitter -> on-device TTS pipeline.
            const clauseQueue: string[] = [];
            let llmFinished = false;
            let llmError: unknown;
            let wakeTts: (() => void) | null = null;
            const notifyTts = () => {
              const fn = wakeTts;
              wakeTts = null;
              fn?.();
            };

            let rawSpoken = "";
            let consumedCleanLen = 0;
            let emittedClauseCount = 0;
            let doneMessageId = "";
            let doneText = "";
            let doneHandedOff = false;

            const pushClausesFromSpoken = (flush: boolean) => {
              const cleaned = sanitizeForSpeech(rawSpoken);
              if (!cleaned) return;
              const unspoken = cleaned.length > consumedCleanLen ? cleaned.slice(consumedCleanLen) : "";
              if (!unspoken) return;
              const { clauses, remainder } = splitSpeechClauses(unspoken, {
                clauseIndex: emittedClauseCount,
                flush,
              });
              if (clauses.length > 0) {
                consumedCleanLen += unspoken.length - remainder.length;
                emittedClauseCount += clauses.length;
                for (const clause of clauses) {
                  clauseQueue.push(clause);
                  enqueueFrame(encodeTurnJsonFrame({ type: "clause-queued", text: clause }));
                }
                notifyTts();
              }
            };

            const llmTask = (async () => {
              try {
                if (desktopMode && desktop) {
                  for await (const event of desktop.streamTurn(transcript, {
                    signal: turnAbort.signal,
                    voiceMode: true,
                    deepThinking,
                  })) {
                    if (turnAbort.signal.aborted) break;
                    if (event.type === "activity") {
                      enqueueFrame(encodeTurnJsonFrame({ type: "activity", text: event.label ?? null }));
                    } else if (event.type === "text-delta") {
                      if (ttftMs === 0) {
                        ttftMs = Math.round(performance.now() - startedAt);
                      }
                      rawSpoken += event.text;
                      enqueueFrame(encodeTurnJsonFrame({ type: "text-delta", text: event.text }));
                      pushClausesFromSpoken(false);
                    } else if (event.type === "done") {
                      doneMessageId = "";
                      doneText = event.text;
                      doneHandedOff = false;
                    }
                  }
                } else if (personal) {
                  for await (const event of personal.streamFastVoiceTurn(transcript, {
                    requestId,
                    signal: turnAbort.signal,
                  })) {
                    if (turnAbort.signal.aborted) break;
                    if (event.type === "text-delta") {
                      if (ttftMs === 0) {
                        ttftMs = Math.round(performance.now() - startedAt);
                      }
                      rawSpoken += event.text;
                      enqueueFrame(encodeTurnJsonFrame({ type: "text-delta", text: event.text }));
                      pushClausesFromSpoken(false);
                    } else if (event.type === "handoff") {
                      enqueueFrame(encodeTurnJsonFrame({ type: "handoff", goal: event.goal }));
                    } else if (event.type === "done") {
                      doneMessageId = event.messageId;
                      doneText = event.text;
                      doneHandedOff = event.handedOff;
                    }
                  }
                }
                if (!turnAbort.signal.aborted) {
                  pushClausesFromSpoken(true);
                }
              } catch (error) {
                llmError = error;
              } finally {
                llmFinished = true;
                enqueueFrame(encodeTurnJsonFrame({ type: "text-done" }));
                notifyTts();
              }
            })();

            const ttsTask = (async () => {
              while (!turnAbort.signal.aborted) {
                if (clauseQueue.length === 0) {
                  if (llmFinished) break;
                  await new Promise<void>(resolve => {
                    wakeTts = resolve;
                  });
                  continue;
                }
                const clause = clauseQueue.shift();
                if (!clause) continue;
                enqueueFrame(encodeTurnJsonFrame({ type: "clause", text: clause }));
                let clauseInferenceMs = 0;
                let clauseDurationMs = 0;
                try {
                  for await (const chunk of options.service.synthesizeStream(clause, {
                    ...(ttsModelId !== undefined ? { modelId: ttsModelId } : {}),
                    ...(speakerId !== undefined ? { speakerId } : {}),
                    ...(speed !== undefined ? { speed } : {}),
                    raw: true,
                    signal: turnAbort.signal,
                  })) {
                    if (turnAbort.signal.aborted) break;
                    if (chunk.samples.length > 0) {
                      if (ttfaMs === 0) {
                        ttfaMs = Math.round(performance.now() - startedAt);
                      }
                      clauseInferenceMs += chunk.inferenceMs;
                      clauseDurationMs += chunk.durationMs;
                      enqueueFrame(encodeTurnAudioFrame(chunk.samples, chunk.sampleRate));
                    }
                  }
                  if (!turnAbort.signal.aborted) {
                    enqueueFrame(encodeTurnJsonFrame({
                      type: "clause-done",
                      text: clause,
                      inferenceMs: clauseInferenceMs,
                      durationMs: clauseDurationMs,
                    }));
                  }
                } catch (error) {
                  const code = (error as { code?: string } | undefined)?.code
                    ?? (error instanceof Error ? error.message : "VOICE_TTS_ERROR");
                  if (code === "VOICE_ABORTED" || turnAbort.signal.aborted) break;
                  enqueueFrame(encodeTurnJsonFrame({ type: "error", code }));
                }
              }
            })();

            await Promise.all([llmTask, ttsTask]);

            if (llmError && !turnAbort.signal.aborted) {
              const code = (llmError as { code?: string } | undefined)?.code
                ?? (llmError instanceof Error ? llmError.message : "VOICE_TURN_FAILED");
              if (code !== "VOICE_ABORTED") {
                enqueueFrame(encodeTurnJsonFrame({ type: "error", code }));
              }
              return;
            }

            if (!turnAbort.signal.aborted) {
              enqueueFrame(encodeTurnJsonFrame({
                type: "done",
                messageId: doneMessageId,
                text: doneText,
                handedOff: doneHandedOff,
                asrMs,
                ttftMs,
                ttfaMs,
              }));
            }
          } catch (error) {
            if (!turnAbort.signal.aborted) {
              const code = (error as { code?: string } | undefined)?.code
                ?? (error instanceof Error ? error.message : "VOICE_TURN_FAILED");
              if (code !== "VOICE_ABORTED") {
                enqueueFrame(encodeTurnJsonFrame({ type: "error", code }));
              }
            }
          } finally {
            request.signal.removeEventListener("abort", onRequestAbort);
            if (!closedStream) {
              closedStream = true;
              try { controller.close(); } catch { /* ignore */ }
            }
          }
        },
        cancel() {
          turnAbort.abort();
        },
      });

      return new Response(stream, {
        status: 200,
        headers: {
          "Content-Type": "application/octet-stream",
          "Cache-Control": "no-store",
        },
      });
    }

    return fail(404, "NOT_FOUND");
  };
}
