/**
 * Neural Silero VAD endpointing state machine (aligned with NearSide's mobile
 * VadEndpointing + SilenceEndpointing design).
 *
 * Processes 16 kHz mono PCM16 in exact 512-sample (32 ms, 1024-byte) windows:
 * - Keeps a 480 ms pre-roll ring buffer so speech onset is never clipped.
 * - Uses Silero VAD (when installed) to distinguish human voice from fans,
 *   keyboards, coughs, and room hum; falls back seamlessly to RMS energy
 *   endpointing while Silero is unavailable.
 * - In `strict` mode (while Alfi is speaking), requires sustained voiced speech
 *   (640 ms) before triggering hard barge-in, preventing echo/clicks from
 *   cutting off playback prematurely.
 */

export const VAD_SAMPLE_RATE = 16000;
export const VAD_WINDOW_SAMPLES = 512; // 32 ms at 16 kHz
export const VAD_WINDOW_MS = 32;
export const VAD_WINDOW_BYTES = VAD_WINDOW_SAMPLES * 2; // PCM16 LE

export interface VoiceActivityDetector {
  /** Judges one 512-sample (32 ms) Float32 window in [-1, 1]; returns true if voice is active. */
  accept(window: Float32Array): boolean;
  reset(): void;
  dispose(): void;
}

export interface EndpointEvent {
  readonly kind: "start" | "audio" | "end";
  readonly pcm?: Uint8Array;
  /** Number of voiced PCM bytes in this event (pauses/pre-roll excluded). */
  readonly voicedBytes?: number;
}

export interface EndpointingOptions {
  readonly preRollMs?: number;
  readonly silenceEndMs?: number;
  readonly speechPadMs?: number;
  readonly maxUtteranceMs?: number;
  readonly minSpeechMs?: number;
  readonly bargeInMs?: number;
}

function joinChunks(chunks: readonly Uint8Array[]): Uint8Array {
  let total = 0;
  for (const chunk of chunks) total += chunk.byteLength;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

function pcm16WindowToFloat32(windowBytes: Uint8Array): Float32Array {
  const view = new DataView(windowBytes.buffer, windowBytes.byteOffset, windowBytes.byteLength);
  const out = new Float32Array(VAD_WINDOW_SAMPLES);
  for (let i = 0; i < VAD_WINDOW_SAMPLES; i++) {
    out[i] = view.getInt16(i * 2, true) / 32768;
  }
  return out;
}

function computeWindowRms(windowBytes: Uint8Array): number {
  const view = new DataView(windowBytes.buffer, windowBytes.byteOffset, windowBytes.byteLength);
  let sumSq = 0;
  for (let i = 0; i < VAD_WINDOW_BYTES; i += 2) {
    const s = view.getInt16(i, true) / 32768;
    sumSq += s * s;
  }
  return Math.sqrt(sumSq / VAD_WINDOW_SAMPLES);
}

/**
 * Lightweight RMS energy endpointing used as automatic fallback when Silero VAD
 * is not installed yet.
 */
export class SilenceEndpointing {
  static readonly BARGE_IN_MS = 640;

  private readonly preRollWindows: number;
  private readonly silenceEndWindows: number;
  private readonly speechPadWindows: number;
  private readonly maxUtteranceMs: number;
  private readonly minSpeechMs: number;
  private readonly bargeInMs: number;

  private partial: Uint8Array = new Uint8Array(0);
  private pre: Uint8Array[] = [];
  private candidate: Uint8Array[] = [];
  private tail: Uint8Array[] = [];
  private elapsedMs = 0;
  private active = false;

  strict = false;

  constructor(options: EndpointingOptions = {}) {
    this.preRollWindows = Math.max(1, Math.floor((options.preRollMs ?? 480) / VAD_WINDOW_MS));
    this.silenceEndWindows = Math.max(1, Math.floor((options.silenceEndMs ?? 352) / VAD_WINDOW_MS));
    this.speechPadWindows = Math.max(0, Math.floor((options.speechPadMs ?? 64) / VAD_WINDOW_MS));
    this.maxUtteranceMs = options.maxUtteranceMs ?? 30_000;
    this.minSpeechMs = options.minSpeechMs ?? 160;
    this.bargeInMs = options.bargeInMs ?? SilenceEndpointing.BARGE_IN_MS;
  }

  get speaking(): boolean {
    return this.active || this.candidate.length > 0;
  }

  feed(pcm16: Uint8Array): EndpointEvent[] {
    if (pcm16.byteLength === 0) return [];
    const all = this.partial.byteLength > 0 ? joinChunks([this.partial, pcm16]) : pcm16;
    const events: EndpointEvent[] = [];
    let offset = 0;

    while (offset + VAD_WINDOW_BYTES <= all.byteLength) {
      const window = all.slice(offset, offset + VAD_WINDOW_BYTES);
      offset += VAD_WINDOW_BYTES;
      const rms = computeWindowRms(window);

      if (!this.active) {
        const threshold = this.candidate.length === 0 ? 0.035 : 0.02;
        if (rms < threshold) {
          this.keepPre([...this.candidate, window]);
          this.candidate = [];
          this.elapsedMs = 0;
          continue;
        }
        this.candidate.push(window);
        this.elapsedMs += VAD_WINDOW_MS;
        const needMs = this.strict ? Math.max(this.minSpeechMs, this.bargeInMs) : this.minSpeechMs;
        if (this.elapsedMs < needMs) continue;

        this.active = true;
        events.push({
          kind: "start",
          pcm: joinChunks([...this.pre, ...this.candidate]),
          voicedBytes: this.candidate.length * VAD_WINDOW_BYTES,
        });
        this.pre = [];
        this.candidate = [];
        continue;
      }

      this.elapsedMs += VAD_WINDOW_MS;
      if (rms >= 0.02) {
        events.push({
          kind: "audio",
          pcm: joinChunks([...this.tail, window]),
          voicedBytes: VAD_WINDOW_BYTES,
        });
        this.tail = [];
      } else {
        this.tail.push(window);
      }

      if (this.tail.length >= this.silenceEndWindows || this.elapsedMs >= this.maxUtteranceMs) {
        const pad = Math.min(this.tail.length, this.speechPadWindows);
        if (pad > 0) {
          events.push({ kind: "audio", pcm: joinChunks(this.tail.slice(0, pad)), voicedBytes: 0 });
        }
        this.keepPre(this.tail.slice(pad));
        this.tail = [];
        events.push({ kind: "end" });
        this.active = false;
        this.elapsedMs = 0;
      }
    }

    this.partial = offset < all.byteLength ? all.slice(offset) : new Uint8Array(0);
    return events;
  }

  reset(): void {
    this.partial = new Uint8Array(0);
    this.pre = [];
    this.candidate = [];
    this.tail = [];
    this.elapsedMs = 0;
    this.active = false;
  }

  private keepPre(windows: readonly Uint8Array[]): void {
    for (const w of windows) this.pre.push(w);
    if (this.pre.length > this.preRollWindows) {
      this.pre.splice(0, this.pre.length - this.preRollWindows);
    }
  }
}

/**
 * Neural Silero VAD endpointing matching NearSide's `VadEndpointing`:
 * - 32 ms (512-sample) windows fed to Silero VAD.
 * - Pre-roll = 480 ms, silence end = 480 ms, speech pad = 96 ms.
 * - Strict mode requires sustained voiced audio before starting a barge-in turn.
 */
export class VadEndpointing {
  private readonly preRollWindows: number;
  private readonly silenceEndWindows: number;
  private readonly speechPadWindows: number;
  private readonly maxUtteranceMs: number;
  private readonly bargeInMs: number;
  private readonly fallback: SilenceEndpointing;

  private detector: VoiceActivityDetector | null;
  private partial: Uint8Array = new Uint8Array(0);
  private pre: Uint8Array[] = [];
  private candidate: Uint8Array[] = [];
  private tail: Uint8Array[] = [];
  private elapsedMs = 0;
  private active = false;

  strict = false;

  constructor(detector: VoiceActivityDetector | null, options: EndpointingOptions = {}) {
    this.detector = detector;
    this.preRollWindows = Math.max(1, Math.floor((options.preRollMs ?? 480) / VAD_WINDOW_MS));
    this.silenceEndWindows = Math.max(1, Math.floor((options.silenceEndMs ?? 352) / VAD_WINDOW_MS));
    this.speechPadWindows = Math.max(0, Math.floor((options.speechPadMs ?? 64) / VAD_WINDOW_MS));
    this.maxUtteranceMs = options.maxUtteranceMs ?? 30_000;
    this.bargeInMs = options.bargeInMs ?? SilenceEndpointing.BARGE_IN_MS;
    this.fallback = new SilenceEndpointing(options);
  }

  get engine(): "silero-vad" | "energy-fallback" {
    return this.detector ? "silero-vad" : "energy-fallback";
  }

  get speaking(): boolean {
    return this.detector ? (this.active || this.candidate.length > 0) : this.fallback.speaking;
  }

  feed(pcm16: Uint8Array): EndpointEvent[] {
    if (pcm16.byteLength === 0) return [];
    if (!this.detector) {
      this.fallback.strict = this.strict;
      return this.fallback.feed(pcm16);
    }

    const all = this.partial.byteLength > 0 ? joinChunks([this.partial, pcm16]) : pcm16;
    const events: EndpointEvent[] = [];
    let offset = 0;

    while (offset + VAD_WINDOW_BYTES <= all.byteLength) {
      const window = all.slice(offset, offset + VAD_WINDOW_BYTES);
      offset += VAD_WINDOW_BYTES;
      const voice = this.detector.accept(pcm16WindowToFloat32(window));

      if (!this.active) {
        if (!voice) {
          this.keepPre([...this.candidate, window]);
          this.candidate = [];
          continue;
        }
        this.candidate.push(window);
        // Silero already applies minSpeechDuration (~160 ms); in strict mode require extra sustained voice.
        const needMs = this.strict ? Math.max(VAD_WINDOW_MS, this.bargeInMs - 160) : VAD_WINDOW_MS;
        if (this.candidate.length * VAD_WINDOW_MS < needMs) continue;

        this.active = true;
        this.elapsedMs = 0;
        events.push({
          kind: "start",
          pcm: joinChunks([...this.pre, ...this.candidate]),
          voicedBytes: this.candidate.length * VAD_WINDOW_BYTES,
        });
        this.pre = [];
        this.candidate = [];
        continue;
      }

      this.elapsedMs += VAD_WINDOW_MS;
      if (voice) {
        events.push({
          kind: "audio",
          pcm: joinChunks([...this.tail, window]),
          voicedBytes: VAD_WINDOW_BYTES,
        });
        this.tail = [];
      } else {
        this.tail.push(window);
      }

      if (this.tail.length >= this.silenceEndWindows || this.elapsedMs >= this.maxUtteranceMs) {
        const pad = Math.min(this.tail.length, this.speechPadWindows);
        if (pad > 0) {
          events.push({ kind: "audio", pcm: joinChunks(this.tail.slice(0, pad)), voicedBytes: 0 });
        }
        this.keepPre(this.tail.slice(pad));
        this.tail = [];
        events.push({ kind: "end" });
        this.active = false;
        this.elapsedMs = 0;
      }
    }

    this.partial = offset < all.byteLength ? all.slice(offset) : new Uint8Array(0);
    return events;
  }

  reset(): void {
    this.partial = new Uint8Array(0);
    this.pre = [];
    this.candidate = [];
    this.tail = [];
    this.elapsedMs = 0;
    this.active = false;
    this.detector?.reset();
    this.fallback.reset();
  }

  dispose(): void {
    this.reset();
    this.detector?.dispose();
    this.detector = null;
  }

  private keepPre(windows: readonly Uint8Array[]): void {
    for (const w of windows) this.pre.push(w);
    if (this.pre.length > this.preRollWindows) {
      this.pre.splice(0, this.pre.length - this.preRollWindows);
    }
  }
}
