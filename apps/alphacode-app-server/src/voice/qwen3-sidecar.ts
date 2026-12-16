import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { pcm16BytesToFloat32 } from "./wav";

interface WorkerResponse {
  readonly id?: string;
  readonly ok: boolean;
  readonly error?: string;
  readonly device?: string;
  readonly sampleRate?: number;
  readonly pcm16Base64?: string;
  readonly inferenceMs?: number;
  readonly speakers?: readonly string[];
}

export interface Qwen3CustomTtsHandle {
  readonly sampleRate: number;
  readonly device: string;
  synthesize(options: {
    readonly text: string;
    readonly speaker: string;
    readonly instruct?: string;
    readonly language?: string;
    readonly signal?: AbortSignal;
  }): Promise<{ samples: Float32Array; sampleRate: number }>;
  close(): Promise<void>;
}

export function resolveQwen3PythonPath(configDirectory: string): string | undefined {
  const envOverride = process.env.ALPHACODE_QWEN3_TTS_PYTHON?.trim();
  if (envOverride && existsSync(envOverride)) return envOverride;

  const venvRoot = join(configDirectory, "voice-runtimes", "qwen3-tts", ".venv");
  const candidate = process.platform === "win32"
    ? join(venvRoot, "Scripts", "python.exe")
    : join(venvRoot, "bin", "python");
  return existsSync(candidate) ? candidate : undefined;
}

function resolveWorkerScriptPath(): string {
  const currentDir = dirname(fileURLToPath(import.meta.url));
  const localScript = join(currentDir, "qwen3-tts-worker.py");
  if (existsSync(localScript)) return localScript;
  // When running from compiled dist/, fall back to src/voice/qwen3-tts-worker.py.
  const srcFallback = join(currentDir, "..", "..", "src", "voice", "qwen3-tts-worker.py");
  if (existsSync(srcFallback)) return srcFallback;
  return localScript;
}

function detectQwenLanguage(text: string): string {
  if (/[\u4e00-\u9fff]/.test(text)) return "Chinese";
  if (/[a-zA-Z]/.test(text)) return "English";
  return "Auto";
}

export async function createQwen3CustomTtsHandle(options: {
  readonly configDirectory: string;
  readonly modelDir: string;
}): Promise<Qwen3CustomTtsHandle> {
  const pythonPath = resolveQwen3PythonPath(options.configDirectory);
  if (!pythonPath) {
    throw Object.assign(new Error("QWEN3_RUNTIME_NOT_INSTALLED"), {
      status: 503,
      code: "QWEN3_RUNTIME_NOT_INSTALLED",
    });
  }

  const scriptPath = resolveWorkerScriptPath();
  if (!existsSync(scriptPath)) {
    throw Object.assign(new Error("QWEN3_WORKER_SCRIPT_MISSING"), {
      status: 500,
      code: "QWEN3_WORKER_SCRIPT_MISSING",
    });
  }

  const child: ChildProcessWithoutNullStreams = spawn(pythonPath, ["-u", scriptPath], {
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
    env: {
      ...process.env,
      PYTHONUTF8: "1",
      PYTHONIOENCODING: "utf-8",
      PYTORCH_CUDA_ALLOC_CONF: process.env.PYTORCH_CUDA_ALLOC_CONF ?? "max_split_size_mb:128",
    },
  });

  const pending = new Map<string, {
    resolve: (value: WorkerResponse) => void;
    reject: (reason: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  }>();
  let stdoutBuffer = "";
  let stderrTail = "";
  let closed = false;

  const failAllPending = (reason: Error) => {
    for (const [id, waiter] of pending.entries()) {
      clearTimeout(waiter.timer);
      waiter.reject(reason);
      pending.delete(id);
    }
  };

  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    stdoutBuffer += chunk;
    let newlineIdx: number;
    while ((newlineIdx = stdoutBuffer.indexOf("\n")) !== -1) {
      const line = stdoutBuffer.slice(0, newlineIdx).trim();
      stdoutBuffer = stdoutBuffer.slice(newlineIdx + 1);
      if (!line) continue;
      try {
        const parsed = JSON.parse(line) as WorkerResponse;
        if (parsed.id) {
          const waiter = pending.get(parsed.id);
          if (!waiter) continue;
          clearTimeout(waiter.timer);
          pending.delete(parsed.id);
          if (parsed.ok) {
            waiter.resolve(parsed);
          } else {
            waiter.reject(new Error(parsed.error ?? "QWEN3_TTS_ERROR"));
          }
        }
      } catch {
        // Ignore non-JSON noise on stdout.
      }
    }
  });

  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => {
    stderrTail = (stderrTail + chunk).slice(-2000);
  });

  child.on("error", err => {
    closed = true;
    failAllPending(err);
  });

  child.on("exit", code => {
    closed = true;
    failAllPending(new Error(`QWEN3_WORKER_EXITED_${code ?? "unknown"}${stderrTail ? `: ${stderrTail.slice(-240)}` : ""}`));
  });

  function sendRpc(payload: Record<string, unknown>, timeoutMs: number, signal?: AbortSignal): Promise<WorkerResponse> {
    if (closed) return Promise.reject(new Error("QWEN3_WORKER_CLOSED"));
    if (signal?.aborted) {
      return Promise.reject(Object.assign(new Error("VOICE_ABORTED"), { status: 499, code: "VOICE_ABORTED" }));
    }
    const id = randomUUID();
    return new Promise<WorkerResponse>((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error("QWEN3_TTS_TIMEOUT"));
      }, timeoutMs);
      timer.unref?.();

      const onAbort = () => {
        if (pending.has(id)) {
          clearTimeout(timer);
          pending.delete(id);
          reject(Object.assign(new Error("VOICE_ABORTED"), { status: 499, code: "VOICE_ABORTED" }));
        }
      };
      signal?.addEventListener("abort", onAbort, { once: true });

      pending.set(id, {
        timer,
        resolve: res => {
          signal?.removeEventListener("abort", onAbort);
          resolve(res);
        },
        reject: err => {
          signal?.removeEventListener("abort", onAbort);
          reject(err);
        },
      });

      child.stdin.write(`${JSON.stringify({ ...payload, id })}\n`, "utf8");
    });
  }

  let initRes: WorkerResponse;
  try {
    initRes = await sendRpc({ cmd: "init", modelDir: options.modelDir }, 120_000);
  } catch (error) {
    child.kill();
    throw error;
  }

  const device = initRes.device ?? "cpu";
  let sampleRate = initRes.sampleRate ?? 24000;

  return {
    get sampleRate() {
      return sampleRate;
    },
    device,

    async synthesize(req) {
      const res = await sendRpc(
        {
          cmd: "synthesize",
          text: req.text,
          speaker: req.speaker,
          instruct: req.instruct ?? "",
          language: req.language ?? detectQwenLanguage(req.text),
        },
        60_000,
        req.signal,
      );
      sampleRate = res.sampleRate ?? sampleRate;
      if (!res.pcm16Base64) {
        return { samples: new Float32Array(0), sampleRate };
      }
      const bytes = new Uint8Array(Buffer.from(res.pcm16Base64, "base64"));
      return {
        samples: pcm16BytesToFloat32(bytes),
        sampleRate,
      };
    },

    async close() {
      if (closed) return;
      try {
        await Promise.race([
          sendRpc({ cmd: "shutdown" }, 2000).catch(() => undefined),
          new Promise(resolve => setTimeout(resolve, 1500)),
        ]);
      } finally {
        closed = true;
        if (!child.killed) child.kill();
        failAllPending(new Error("QWEN3_WORKER_CLOSED"));
      }
    },
  };
}
