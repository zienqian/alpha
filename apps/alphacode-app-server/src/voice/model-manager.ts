import { execFile } from "node:child_process";
import { createWriteStream, existsSync } from "node:fs";
import { cp, mkdir, open, readdir, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { VOICE_MODEL_CATALOG, findVoiceModelSpec } from "./catalog";
import type { VoiceModelArtifact, VoiceModelSpec, VoiceModelStatus, VoiceModelView } from "./contracts";

const execFileAsync = promisify(execFile);

const RANGE_THRESHOLD_BYTES = 8 * 1024 * 1024;
const RANGE_CONCURRENCY = 6;
const MODELSCOPE_HOST_SUFFIX = "modelscope.cn";

export interface VoiceModelDownloadProgress {
  readonly status: VoiceModelStatus;
  readonly progress: number;
  readonly downloadedBytes: number;
  readonly totalBytes: number;
  readonly error?: string;
}

export type VoiceFileDownloader = (
  url: string,
  destinationPath: string,
  options: {
    readonly signal: AbortSignal;
    readonly onProgress: (downloadedBytes: number, totalBytes: number) => void;
  },
) => Promise<void>;

export interface VoiceModelManager {
  readonly modelsDir: string;
  listModels(): readonly VoiceModelView[];
  isInstalled(modelId: string): boolean;
  modelDir(modelId: string): string;
  startDownload(modelId: string): Promise<VoiceModelView>;
  cancelDownload(modelId: string): boolean;
  deleteModel(modelId: string): Promise<boolean>;
  hasActiveDownloads(): boolean;
  close(): void;
}

type BunFetchInit = RequestInit & { proxy?: string };

function fetchInitForUrl(rawUrl: string, signal: AbortSignal, headers?: Record<string, string>): BunFetchInit {
  const host = new URL(rawUrl).hostname.toLowerCase();
  const isModelScope = host === MODELSCOPE_HOST_SUFFIX || host.endsWith(`.${MODELSCOPE_HOST_SUFFIX}`);
  return {
    signal,
    redirect: "follow",
    headers: {
      "User-Agent": "AlphaCode-Voice/1.0",
      Accept: "application/octet-stream, */*",
      ...headers,
    },
    // Domestic China CDN mirrors are orders of magnitude faster direct than through an overseas proxy.
    ...(isModelScope ? { proxy: "" } : {}),
  };
}

async function downloadSingleStream(
  rawUrl: string,
  destinationPath: string,
  options: {
    readonly signal: AbortSignal;
    readonly onProgress: (downloadedBytes: number, totalBytes: number) => void;
  },
): Promise<void> {
  const response = await fetch(rawUrl, fetchInitForUrl(rawUrl, options.signal));
  if (!response.ok || !response.body) {
    throw new Error(`DOWNLOAD_HTTP_${response.status}`);
  }

  const totalBytes = Number.parseInt(response.headers.get("content-length") ?? "0", 10) || 0;
  let downloadedBytes = 0;
  const reader = response.body.getReader();
  const out = createWriteStream(destinationPath);

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      options.signal.throwIfAborted();
      if (value && value.byteLength > 0) {
        if (!out.write(value)) {
          await new Promise<void>((resolve, reject) => {
            const onDrain = () => {
              out.off("error", onError);
              resolve();
            };
            const onError = (err: Error) => {
              out.off("drain", onDrain);
              reject(err);
            };
            out.once("drain", onDrain);
            out.once("error", onError);
          });
        }
        downloadedBytes += value.byteLength;
        options.onProgress(downloadedBytes, totalBytes);
      }
    }
    await new Promise<void>((resolve, reject) => {
      out.once("finish", resolve);
      out.once("error", reject);
      out.end();
    });
    options.onProgress(downloadedBytes, totalBytes || downloadedBytes);
  } catch (error) {
    out.destroy();
    await reader.cancel().catch(() => undefined);
    throw options.signal.aborted ? new Error("DOWNLOAD_ABORTED") : error;
  }
}

async function downloadParallelRanges(
  finalUrl: string,
  totalBytes: number,
  destinationPath: string,
  options: {
    readonly signal: AbortSignal;
    readonly onProgress: (downloadedBytes: number, totalBytes: number) => void;
  },
): Promise<void> {
  const fh = await open(destinationPath, "w");
  let downloadedBytes = 0;

  try {
    await fh.truncate(totalBytes);
    const partSize = Math.ceil(totalBytes / RANGE_CONCURRENCY);
    const ranges: Array<{ start: number; end: number }> = [];
    for (let start = 0; start < totalBytes; start += partSize) {
      ranges.push({ start, end: Math.min(totalBytes - 1, start + partSize - 1) });
    }

    await Promise.all(
      ranges.map(async range => {
        const res = await fetch(
          finalUrl,
          fetchInitForUrl(finalUrl, options.signal, { Range: `bytes=${range.start}-${range.end}` }),
        );
        if (res.status !== 206 || !res.body) {
          throw new Error(`DOWNLOAD_RANGE_HTTP_${res.status}`);
        }
        const reader = res.body.getReader();
        let position = range.start;
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            options.signal.throwIfAborted();
            if (value && value.byteLength > 0) {
              await fh.write(value, 0, value.byteLength, position);
              position += value.byteLength;
              downloadedBytes += value.byteLength;
              options.onProgress(downloadedBytes, totalBytes);
            }
          }
        } catch (error) {
          await reader.cancel().catch(() => undefined);
          throw error;
        }
      }),
    );
    options.onProgress(totalBytes, totalBytes);
  } finally {
    await fh.close().catch(() => undefined);
  }
}

async function downloadWithFastFetch(
  rawUrl: string,
  destinationPath: string,
  options: {
    readonly signal: AbortSignal;
    readonly onProgress: (downloadedBytes: number, totalBytes: number) => void;
  },
): Promise<void> {
  options.signal.throwIfAborted();

  // Probe content-length & range support via HEAD so large files accelerate across parallel streams.
  try {
    const head = await fetch(rawUrl, {
      ...fetchInitForUrl(rawUrl, options.signal),
      method: "HEAD",
    });
    const totalBytes = Number.parseInt(head.headers.get("content-length") ?? "0", 10) || 0;
    const acceptRanges = (head.headers.get("accept-ranges") ?? "").toLowerCase();
    const finalUrl = head.url || rawUrl;

    if (head.ok && totalBytes >= RANGE_THRESHOLD_BYTES && acceptRanges.includes("bytes")) {
      try {
        await downloadParallelRanges(finalUrl, totalBytes, destinationPath, options);
        return;
      } catch (error) {
        if (options.signal.aborted) throw new Error("DOWNLOAD_ABORTED", { cause: error });
        // Fall back gracefully to single-stream download.
      }
    }
  } catch (error) {
    if (options.signal.aborted) throw new Error("DOWNLOAD_ABORTED", { cause: error });
  }

  await downloadSingleStream(rawUrl, destinationPath, options);
}

async function downloadArtifactWithFallback(
  artifact: VoiceModelArtifact,
  destinationPath: string,
  downloadFile: VoiceFileDownloader,
  options: {
    readonly signal: AbortSignal;
    readonly onProgress: (downloadedBytes: number, totalBytes: number) => void;
  },
): Promise<void> {
  const candidates = [artifact.url, ...(artifact.fallbackUrls ?? [])];
  let lastError: unknown;
  for (const url of candidates) {
    options.signal.throwIfAborted();
    try {
      await downloadFile(url, destinationPath, options);
      return;
    } catch (error) {
      if (options.signal.aborted) throw new Error("DOWNLOAD_ABORTED", { cause: error });
      lastError = error;
    }
  }
  throw lastError instanceof Error ? lastError : new Error("DOWNLOAD_FAILED");
}

async function extractTarBz2(archivePath: string, targetDir: string, signal: AbortSignal): Promise<void> {
  await mkdir(targetDir, { recursive: true });
  await execFileAsync("tar", ["-xjf", archivePath, "-C", targetDir], {
    signal,
    windowsHide: true,
    maxBuffer: 4 * 1024 * 1024,
  });
}

function checkModelFilesPresent(dir: string, spec: VoiceModelSpec): boolean {
  if (!existsSync(dir)) return false;
  for (const required of spec.requiredFiles) {
    if (existsSync(join(dir, required))) continue;
    // Allow unquantized fallback for SenseVoice (model.onnx) or Matcha (model.onnx).
    if (required === "model.int8.onnx" && existsSync(join(dir, "model.onnx"))) continue;
    if (required === "model-steps-3.onnx" && existsSync(join(dir, "model.onnx"))) continue;
    return false;
  }
  return true;
}

export function createVoiceModelManager(options: {
  readonly modelsDir: string;
  readonly downloader?: VoiceFileDownloader;
  readonly onChanged: () => void;
}): VoiceModelManager {
  const downloadFile = options.downloader ?? downloadWithFastFetch;
  const progressByModel = new Map<string, VoiceModelDownloadProgress>();
  const activeControllers = new Map<string, AbortController>();

  function getModelDir(modelId: string): string {
    return join(options.modelsDir, modelId);
  }

  function buildView(spec: VoiceModelSpec): VoiceModelView {
    const localDir = getModelDir(spec.id);
    const live = progressByModel.get(spec.id);
    const installed = checkModelFilesPresent(localDir, spec);
    if (live && (live.status === "downloading" || live.status === "extracting" || live.status === "error")) {
      return {
        id: spec.id,
        kind: spec.kind,
        engine: spec.engine,
        name: spec.name,
        description: spec.description,
        sizeMb: spec.sizeMb,
        recommended: spec.recommended,
        supportsInstruct: spec.supportsInstruct,
        defaultSpeakerId: spec.defaultSpeakerId,
        speakers: spec.speakers,
        status: live.status,
        progress: live.progress,
        downloadedBytes: live.downloadedBytes,
        totalBytes: live.totalBytes,
        ...(live.error ? { error: live.error } : {}),
        localDir,
      };
    }
    return {
      id: spec.id,
      kind: spec.kind,
      engine: spec.engine,
      name: spec.name,
      description: spec.description,
      sizeMb: spec.sizeMb,
      recommended: spec.recommended,
      supportsInstruct: spec.supportsInstruct,
      defaultSpeakerId: spec.defaultSpeakerId,
      speakers: spec.speakers,
      status: installed ? "installed" : "not_installed",
      progress: installed ? 1 : 0,
      downloadedBytes: 0,
      totalBytes: 0,
      localDir,
    };
  }

  async function runDownload(spec: VoiceModelSpec, controller: AbortController): Promise<void> {
    const stagingRoot = join(options.modelsDir, ".staging", `${spec.id}-${Date.now()}`);
    const stagingOutput = join(stagingRoot, "output");
    const finalDir = getModelDir(spec.id);

    try {
      await mkdir(stagingOutput, { recursive: true });
      const artifactCount = spec.artifacts.length;
      let lastNotify = 0;

      for (let idx = 0; idx < artifactCount; idx++) {
        const artifact = spec.artifacts[idx];
        if (!artifact) continue;
        const partPath = join(stagingRoot, artifact.filename);
        const baseWeight = idx / artifactCount;
        const sliceWeight = 0.88 / artifactCount;

        progressByModel.set(spec.id, {
          status: "downloading",
          progress: Math.min(0.88, baseWeight * 0.88),
          downloadedBytes: 0,
          totalBytes: 0,
        });
        options.onChanged();

        await downloadArtifactWithFallback(artifact, partPath, downloadFile, {
          signal: controller.signal,
          onProgress(downloadedBytes, totalBytes) {
            const now = Date.now();
            if (now - lastNotify < 140 && totalBytes > 0 && downloadedBytes < totalBytes) return;
            lastNotify = now;
            const artifactRatio = totalBytes > 0 ? Math.min(1, downloadedBytes / totalBytes) : 0;
            progressByModel.set(spec.id, {
              status: "downloading",
              progress: Math.min(0.88, baseWeight * 0.88 + artifactRatio * sliceWeight),
              downloadedBytes,
              totalBytes,
            });
            options.onChanged();
          },
        });

        controller.signal.throwIfAborted();

        if (artifact.archive === "tar.bz2") {
          progressByModel.set(spec.id, {
            status: "extracting",
            progress: 0.9,
            downloadedBytes: 0,
            totalBytes: 0,
          });
          options.onChanged();

          const extractDir = join(stagingRoot, `extract-${idx}`);
          await extractTarBz2(partPath, extractDir, controller.signal);

          // Flatten top-level archive folder into stagingOutput.
          let sourceRoot = extractDir;
          if (artifact.stripRootDir && existsSync(join(extractDir, artifact.stripRootDir))) {
            sourceRoot = join(extractDir, artifact.stripRootDir);
          } else {
            const entries = await readdir(extractDir, { withFileTypes: true });
            const singleDir = entries.length === 1 && entries[0]?.isDirectory() ? entries[0].name : undefined;
            if (singleDir) sourceRoot = join(extractDir, singleDir);
          }
          await cp(sourceRoot, stagingOutput, { recursive: true, force: true });
        } else {
          const destPath = join(stagingOutput, artifact.targetPath ?? artifact.filename);
          await mkdir(dirname(destPath), { recursive: true });
          await rename(partPath, destPath);
        }
      }

      if (!checkModelFilesPresent(stagingOutput, spec)) {
        throw new Error("MODEL_FILES_INCOMPLETE");
      }

      await mkdir(options.modelsDir, { recursive: true });
      await rm(finalDir, { recursive: true, force: true });
      await rename(stagingOutput, finalDir);
      progressByModel.delete(spec.id);
      options.onChanged();
    } catch (error) {
      if (controller.signal.aborted) {
        progressByModel.delete(spec.id);
      } else {
        const message = error instanceof Error ? error.message : String(error);
        progressByModel.set(spec.id, {
          status: "error",
          progress: 0,
          downloadedBytes: 0,
          totalBytes: 0,
          error: message,
        });
      }
      options.onChanged();
    } finally {
      activeControllers.delete(spec.id);
      await rm(stagingRoot, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  return {
    modelsDir: options.modelsDir,

    listModels() {
      return VOICE_MODEL_CATALOG.map(buildView);
    },

    isInstalled(modelId: string) {
      const spec = findVoiceModelSpec(modelId);
      if (!spec) return false;
      return checkModelFilesPresent(getModelDir(modelId), spec);
    },

    modelDir: getModelDir,

    async startDownload(modelId: string) {
      const spec = findVoiceModelSpec(modelId);
      if (!spec) throw Object.assign(new Error("VOICE_MODEL_NOT_FOUND"), { status: 404, code: "VOICE_MODEL_NOT_FOUND" });
      if (checkModelFilesPresent(getModelDir(spec.id), spec)) {
        progressByModel.delete(spec.id);
        return buildView(spec);
      }
      if (activeControllers.has(spec.id)) {
        return buildView(spec);
      }
      const controller = new AbortController();
      activeControllers.set(spec.id, controller);
      progressByModel.set(spec.id, {
        status: "downloading",
        progress: 0,
        downloadedBytes: 0,
        totalBytes: 0,
      });
      options.onChanged();
      void runDownload(spec, controller);
      return buildView(spec);
    },

    cancelDownload(modelId: string) {
      const controller = activeControllers.get(modelId);
      if (!controller) return false;
      controller.abort();
      activeControllers.delete(modelId);
      progressByModel.delete(modelId);
      options.onChanged();
      return true;
    },

    async deleteModel(modelId: string) {
      const spec = findVoiceModelSpec(modelId);
      if (!spec) return false;
      const controller = activeControllers.get(modelId);
      if (controller) {
        controller.abort();
        activeControllers.delete(modelId);
      }
      progressByModel.delete(modelId);
      await rm(getModelDir(modelId), { recursive: true, force: true });
      options.onChanged();
      return true;
    },

    hasActiveDownloads() {
      return activeControllers.size > 0;
    },

    close() {
      for (const controller of activeControllers.values()) {
        controller.abort();
      }
      activeControllers.clear();
    },
  };
}
