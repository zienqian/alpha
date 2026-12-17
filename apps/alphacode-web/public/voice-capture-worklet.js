// Dedicated real-time audio thread processor for Alfi voice calls.
// Downsamples microphone input to 16 kHz in ~20 ms (320-sample) zero-copy frames
// so React rendering and JSON parsing never jitter audio capture.

const TARGET_RATE = 16000;
const FRAME_SAMPLES_16K = 320; // 20 ms at 16 kHz

class VoiceCaptureProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this._ratio = sampleRate / TARGET_RATE;
    this._inBuf = new Float32Array(Math.ceil(FRAME_SAMPLES_16K * this._ratio) + 256);
    this._inLen = 0;
  }

  process(inputs) {
    const channel = inputs[0]?.[0];
    if (!channel || channel.length === 0) return true;

    const needed = this._inLen + channel.length;
    if (needed > this._inBuf.length) {
      const next = new Float32Array(Math.max(needed, this._inBuf.length * 2));
      next.set(this._inBuf.subarray(0, this._inLen), 0);
      this._inBuf = next;
    }
    this._inBuf.set(channel, this._inLen);
    this._inLen += channel.length;

    const chunkIn = Math.max(1, Math.round(FRAME_SAMPLES_16K * this._ratio));
    while (this._inLen >= chunkIn) {
      const out = new Float32Array(FRAME_SAMPLES_16K);
      if (sampleRate === TARGET_RATE) {
        out.set(this._inBuf.subarray(0, FRAME_SAMPLES_16K));
      } else {
        const ratio = this._ratio;
        for (let i = 0; i < FRAME_SAMPLES_16K; i++) {
          const start = Math.floor(i * ratio);
          const end = Math.min(chunkIn, Math.max(start + 1, Math.floor((i + 1) * ratio)));
          let sum = 0;
          for (let j = start; j < end; j++) {
            sum += this._inBuf[j];
          }
          out[i] = sum / (end - start);
        }
      }
      this._inBuf.copyWithin(0, chunkIn, this._inLen);
      this._inLen -= chunkIn;
      this.port.postMessage(out, [out.buffer]);
    }

    return true;
  }
}

registerProcessor("voice-capture-processor", VoiceCaptureProcessor);
