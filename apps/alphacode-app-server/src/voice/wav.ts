/**
 * Minimal, zero-dependency 16-bit PCM WAV encoder/decoder and linear resampler
 * for local voice synthesis (TTS) and recognition (ASR).
 */

export function encodeWavPcm16(samples: Float32Array, sampleRate: number): Uint8Array {
  const numChannels = 1;
  const bitsPerSample = 16;
  const bytesPerSample = bitsPerSample / 8;
  const blockAlign = numChannels * bytesPerSample;
  const byteRate = sampleRate * blockAlign;
  const dataSize = samples.length * bytesPerSample;
  const buffer = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buffer);

  writeAscii(view, 0, "RIFF");
  view.setUint32(4, 36 + dataSize, true);
  writeAscii(view, 8, "WAVE");

  writeAscii(view, 12, "fmt ");
  view.setUint32(16, 16, true); // PCM chunk size
  view.setUint16(20, 1, true); // PCM format
  view.setUint16(22, numChannels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, byteRate, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, bitsPerSample, true);

  writeAscii(view, 36, "data");
  view.setUint32(40, dataSize, true);

  let offset = 44;
  for (let i = 0; i < samples.length; i++) {
    const sample = Math.max(-1, Math.min(1, samples[i] ?? 0));
    const int16 = sample < 0 ? Math.round(sample * 0x8000) : Math.round(sample * 0x7fff);
    view.setInt16(offset, int16, true);
    offset += 2;
  }

  return new Uint8Array(buffer);
}

export function decodeWavToFloat32(bytes: Uint8Array): { samples: Float32Array; sampleRate: number } {
  if (bytes.byteLength < 44) {
    throw new Error("INVALID_WAV_TOO_SHORT");
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (readAscii(view, 0, 4) !== "RIFF" || readAscii(view, 8, 4) !== "WAVE") {
    throw new Error("INVALID_WAV_HEADER");
  }

  let audioFormat = 1;
  let numChannels = 1;
  let sampleRate = 16000;
  let bitsPerSample = 16;
  let dataOffset = -1;
  let dataSize = 0;

  let cursor = 12;
  while (cursor + 8 <= bytes.byteLength) {
    const chunkId = readAscii(view, cursor, 4);
    const chunkSize = view.getUint32(cursor + 4, true);
    const bodyStart = cursor + 8;
    if (bodyStart + chunkSize > bytes.byteLength) break;

    if (chunkId === "fmt " && chunkSize >= 16) {
      audioFormat = view.getUint16(bodyStart, true);
      numChannels = view.getUint16(bodyStart + 2, true);
      sampleRate = view.getUint32(bodyStart + 4, true);
      bitsPerSample = view.getUint16(bodyStart + 14, true);
    } else if (chunkId === "data") {
      dataOffset = bodyStart;
      dataSize = chunkSize;
      break;
    }

    cursor = bodyStart + chunkSize + (chunkSize % 2);
  }

  if (dataOffset < 0 || numChannels < 1 || sampleRate < 1000) {
    throw new Error("INVALID_WAV_CHUNKS");
  }

  if (audioFormat === 1 && bitsPerSample === 16) {
    const frameBytes = numChannels * 2;
    const frameCount = Math.floor(dataSize / frameBytes);
    const out = new Float32Array(frameCount);
    for (let i = 0; i < frameCount; i++) {
      let sum = 0;
      for (let ch = 0; ch < numChannels; ch++) {
        sum += view.getInt16(dataOffset + i * frameBytes + ch * 2, true) / 32768;
      }
      out[i] = sum / numChannels;
    }
    return { samples: out, sampleRate };
  }

  if (audioFormat === 3 && bitsPerSample === 32) {
    const frameBytes = numChannels * 4;
    const frameCount = Math.floor(dataSize / frameBytes);
    const out = new Float32Array(frameCount);
    for (let i = 0; i < frameCount; i++) {
      let sum = 0;
      for (let ch = 0; ch < numChannels; ch++) {
        sum += view.getFloat32(dataOffset + i * frameBytes + ch * 4, true);
      }
      out[i] = Math.max(-1, Math.min(1, sum / numChannels));
    }
    return { samples: out, sampleRate };
  }

  throw new Error(`UNSUPPORTED_WAV_FORMAT_${audioFormat}_${bitsPerSample}`);
}

export function pcm16BytesToFloat32(bytes: Uint8Array): Float32Array {
  const count = Math.floor(bytes.byteLength / 2);
  const view = new DataView(bytes.buffer, bytes.byteOffset, count * 2);
  const out = new Float32Array(count);
  for (let i = 0; i < count; i++) {
    out[i] = view.getInt16(i * 2, true) / 32768;
  }
  return out;
}

export function resampleLinear(samples: Float32Array, fromRate: number, toRate: number): Float32Array {
  if (fromRate === toRate || samples.length === 0) return samples;
  const ratio = fromRate / toRate;
  const outLength = Math.max(1, Math.round(samples.length / ratio));
  const out = new Float32Array(outLength);
  for (let i = 0; i < outLength; i++) {
    const srcIndex = i * ratio;
    const lower = Math.floor(srcIndex);
    const upper = Math.min(lower + 1, samples.length - 1);
    const frac = srcIndex - lower;
    out[i] = (samples[lower] ?? 0) * (1 - frac) + (samples[upper] ?? 0) * frac;
  }
  return out;
}

/**
 * Trim excess leading and trailing digital silence synthesized by ONNX TTS engines
 * (typically 60–170 ms lead + 110–145 ms trail per clause) down to tight natural
 * margins with a 3 ms half-cosine fade so consecutive clauses flow seamlessly
 * with zero clicks or robotic dead-air gaps.
 */
export function trimSpeechSilence(
  samples: Float32Array,
  sampleRate: number,
  options: {
    readonly threshold?: number;
    readonly keepLeadMs?: number;
    readonly keepTrailMs?: number;
    readonly fadeMs?: number;
  } = {},
): Float32Array {
  if (samples.length === 0 || sampleRate <= 0) return samples;
  const threshold = options.threshold ?? 0.006;
  const keepLeadSamples = Math.round((sampleRate * (options.keepLeadMs ?? 15)) / 1000);
  const keepTrailSamples = Math.round((sampleRate * (options.keepTrailMs ?? 40)) / 1000);
  const fadeSamples = Math.max(1, Math.round((sampleRate * (options.fadeMs ?? 3)) / 1000));

  let firstActive = -1;
  for (let i = 0; i < samples.length; i++) {
    if (Math.abs(samples[i] ?? 0) >= threshold) {
      firstActive = i;
      break;
    }
  }
  if (firstActive < 0) return samples;

  let lastActive = firstActive;
  for (let i = samples.length - 1; i >= firstActive; i--) {
    if (Math.abs(samples[i] ?? 0) >= threshold) {
      lastActive = i;
      break;
    }
  }

  const start = Math.max(0, firstActive - keepLeadSamples);
  const end = Math.min(samples.length, lastActive + 1 + keepTrailSamples);
  if (start === 0 && end === samples.length) return samples;

  const trimmed = samples.slice(start, end);
  if (start > 0) {
    const n = Math.min(fadeSamples, trimmed.length);
    for (let i = 0; i < n; i++) {
      const gain = 0.5 * (1 - Math.cos((Math.PI * i) / n));
      trimmed[i] = (trimmed[i] ?? 0) * gain;
    }
  }
  if (end < samples.length) {
    const n = Math.min(fadeSamples, trimmed.length);
    const base = trimmed.length - n;
    for (let i = 0; i < n; i++) {
      const gain = 0.5 * (1 + Math.cos((Math.PI * i) / n));
      trimmed[base + i] = (trimmed[base + i] ?? 0) * gain;
    }
  }
  return trimmed;
}

function writeAscii(view: DataView, offset: number, value: string) {
  for (let i = 0; i < value.length; i++) {
    view.setUint8(offset + i, value.charCodeAt(i));
  }
}

function readAscii(view: DataView, offset: number, length: number): string {
  let out = "";
  for (let i = 0; i < length; i++) {
    out += String.fromCharCode(view.getUint8(offset + i));
  }
  return out;
}
