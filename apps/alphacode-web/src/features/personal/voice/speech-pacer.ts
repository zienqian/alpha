/**
 * Adaptive playback pacer for on-device TTS (ported from NearSide's SpeechPacer).
 *
 * When local synthesis runs well faster than real-time (e.g. Matcha RTF ~0.03–0.05
 * or Kokoro FP32 RTF <= 0.5), `_need()` evaluates to 0 ms and chunks play immediately
 * with zero added latency.
 *
 * When local synthesis approaches or exceeds real-time (RTF > 0.5 on slower CPUs),
 * the pacer holds playback briefly at the start of a turn (or after an underrun),
 * capped by `maxHoldMs`, until enough audio is buffered so the rest of the reply
 * flows continuously instead of stuttering clause by clause.
 */

export interface PacedAudioChunk {
  readonly samples: Float32Array;
  readonly sampleRate: number;
  readonly clauseText: string;
  readonly generation: number;
}

export interface SpeechPacerOptions {
  readonly nowMs?: () => number;
  readonly setTimer?: (callback: () => void, delayMs: number) => ReturnType<typeof setTimeout>;
  readonly clearTimer?: (handle: ReturnType<typeof setTimeout>) => void;
  /** Measured synthesis time per unit of audio from an earlier reply in this call. */
  readonly prior?: number;
  /** Maximum time playback may be held before releasing whatever is buffered. */
  readonly maxHoldMs?: number;
  /** Upper bound on target pre-buffer duration. */
  readonly maxBufferMs?: number;
}

const PUNCTUATION_PAUSE_CHARS = new Set([..."，。！？；：、,.!?;:"]);

/**
 * Rough spoken duration estimate in ms: CJK/kana ~200 ms, digits ~250 ms,
 * Latin letters ~65 ms, punctuation pauses ~150 ms. Used only as a relative
 * weight scaled by the audio actually produced in the current reply.
 */
export function estimateSpeechMs(text: string): number {
  let ms = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    if (
      (code >= 0x3040 && code <= 0x30ff)
      || (code >= 0x3400 && code <= 0x9fff)
      || (code >= 0xf900 && code <= 0xfaff)
    ) {
      ms += 200;
    } else if (code >= 0x30 && code <= 0x39) {
      ms += 250;
    } else if ((code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a)) {
      ms += 65;
    } else if (PUNCTUATION_PAUSE_CHARS.has(ch)) {
      ms += 150;
    }
  }
  return ms;
}

function chunkDurationMs(chunk: PacedAudioChunk): number {
  if (chunk.sampleRate <= 0 || chunk.samples.length === 0) return 0;
  return (chunk.samples.length / chunk.sampleRate) * 1000;
}

export class SpeechPacer {
  private readonly emit: (chunk: PacedAudioChunk) => void;
  private readonly now: () => number;
  private readonly setTimer: (callback: () => void, delayMs: number) => ReturnType<typeof setTimeout>;
  private readonly clearTimer: (handle: ReturnType<typeof setTimeout>) => void;
  private readonly prior?: number;
  private readonly maxHoldMs: number;
  private readonly maxBufferMs: number;

  private queuedEstimate = 0;
  private doneEstimate = 0;
  private doneAudioMs = 0;
  private doneSynthMs = 0;
  private audioMs = 0;
  private segmentAudioMs = 0;
  private segmentSince: number | null = null;
  private pending = 0;
  private holding = true;
  private textCompleted = false;
  private held: PacedAudioChunk[] = [];
  private heldMs = 0;
  private playEnd = 0;
  private holdSince: number | null = null;
  private holdTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(emit: (chunk: PacedAudioChunk) => void, options: SpeechPacerOptions = {}) {
    this.emit = emit;
    this.now = options.nowMs ?? (() => performance.now());
    this.setTimer = options.setTimer ?? ((cb, ms) => setTimeout(cb, ms));
    this.clearTimer = options.clearTimer ?? (id => clearTimeout(id));
    this.prior = options.prior;
    this.maxHoldMs = options.maxHoldMs ?? 2600;
    this.maxBufferMs = options.maxBufferMs ?? 6500;
  }

  /** Measured synthesis-to-audio ratio (RTF) over completed segments in this reply. */
  get rho(): number | undefined {
    return this.doneAudioMs > 0 ? this.doneSynthMs / this.doneAudioMs : undefined;
  }

  /** Mark a clause as queued for synthesis. */
  queued(text: string): void {
    this.pending += 1;
    this.queuedEstimate += estimateSpeechMs(text);
  }

  /** No more text clauses will arrive for this reply. */
  textDone(): void {
    this.textCompleted = true;
    this.check();
  }

  /** Synthesis of one queued clause has started. */
  begin(): void {
    this.segmentSince = this.now();
    this.segmentAudioMs = 0;
  }

  /** Synthesis of `text` completed (optionally with exact server-measured `synthMs`). */
  end(text: string, synthMsOverride?: number): void {
    const since = this.segmentSince;
    this.segmentSince = null;
    if (this.pending > 0) this.pending -= 1;
    if (this.segmentAudioMs > 0) {
      const measuredMs = synthMsOverride !== undefined && Number.isFinite(synthMsOverride) && synthMsOverride >= 0
        ? synthMsOverride
        : (since !== null ? Math.max(0, this.now() - since) : 0);
      this.doneSynthMs += measuredMs;
      this.doneAudioMs += this.segmentAudioMs;
      this.doneEstimate += estimateSpeechMs(text);
    }
    this.check();
  }

  /** Enqueue synthesized audio chunk; emits immediately or holds until buffer target is met. */
  add(chunk: PacedAudioChunk): void {
    const ms = chunkDurationMs(chunk);
    if (ms <= 0) return;
    this.audioMs += ms;
    this.segmentAudioMs += ms;
    const now = this.now();
    if (!this.holding && this.playEnd <= now) {
      // Playback ran dry: re-enter hold mode so subsequent clauses play smoothly.
      this.holding = true;
    }
    if (!this.holding) {
      this.release(chunk, ms, now);
      return;
    }
    this.held.push(chunk);
    this.heldMs += ms;
    if (this.holdSince === null) {
      this.holdSince = now;
      if (this.holdTimer !== null) this.clearTimer(this.holdTimer);
      this.holdTimer = this.setTimer(() => this.flush(), this.maxHoldMs);
    }
    this.check();
  }

  /** Release all currently held audio chunks immediately. */
  flush(): void {
    if (this.holdTimer !== null) {
      this.clearTimer(this.holdTimer);
      this.holdTimer = null;
    }
    this.holdSince = null;
    this.holding = false;
    const now = this.now();
    const batch = this.held;
    this.held = [];
    this.heldMs = 0;
    for (const chunk of batch) {
      this.release(chunk, chunkDurationMs(chunk), now);
    }
  }

  dispose(): void {
    if (this.holdTimer !== null) {
      this.clearTimer(this.holdTimer);
      this.holdTimer = null;
    }
    this.holdSince = null;
    this.held = [];
    this.heldMs = 0;
  }

  private release(chunk: PacedAudioChunk, ms: number, now: number): void {
    this.playEnd = Math.max(this.playEnd, now) + ms;
    this.emit(chunk);
  }

  private check(): void {
    if (!this.holding || this.held.length === 0) return;
    const now = this.now();
    const buffered = this.heldMs + Math.max(0, this.playEnd - now);
    const finished = this.textCompleted && this.pending === 0 && this.segmentSince === null;
    if (finished || buffered >= this.needMs(now)) {
      this.flush();
    }
  }

  private needMs(now: number): number {
    const known = this.rho ?? this.prior;
    const current = this.currentRho(now);
    if (known === undefined && current === undefined) {
      return this.maxBufferMs;
    }
    const pace = Math.max(known ?? 0, current ?? 0);
    const scale = this.doneEstimate > 0 ? this.doneAudioMs / this.doneEstimate : 1.0;
    const remaining = Math.max(0, this.queuedEstimate * scale - this.audioMs);
    // Starting with B buffered and R remaining at pace p, gapless playback holds when B >= R(p - 1).
    const deficit = Math.max(0, remaining * (pace - 1)) * 1.1;
    // Clauses land whole: give a cushion when synthesis runs slower than 2x real-time (pace > 0.5).
    const clause = Math.max(0, pace - 0.5) * 2500;
    return Math.min(this.maxBufferMs, deficit + clause);
  }

  private currentRho(now: number): number | undefined {
    if (this.segmentSince === null || this.segmentAudioMs <= 0) return undefined;
    const measured = Math.max(0, now - this.segmentSince) / this.segmentAudioMs;
    // First segment of a session may include warmup overhead; cap its influence.
    return this.rho === undefined && this.prior === undefined ? Math.min(measured, 1.6) : measured;
  }
}
