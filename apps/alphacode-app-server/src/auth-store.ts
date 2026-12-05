import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join } from "node:path";

export interface StoredProviderAuth {
  readonly apiKey: string;
  readonly updatedAt?: string;
}

export type AuthStoreData = Record<string, StoredProviderAuth>;

const AUTH_FILE = "auth.json";

export function authStorePath(configDirectory: string): string {
  return join(configDirectory, AUTH_FILE);
}

export function maskApiKey(key: string): string {
  const trimmed = key.trim();
  if (!trimmed) return "";
  if (trimmed.length <= 8) return "••••";
  const prefix = trimmed.slice(0, Math.min(4, trimmed.length - 4));
  const suffix = trimmed.slice(-4);
  return `${prefix}…${suffix}`;
}

export async function readAuthStore(configDirectory: string): Promise<AuthStoreData> {
  const path = authStorePath(configDirectory);
  try {
    const raw = await readFile(path, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const result: AuthStoreData = {};
    for (const [id, entry] of Object.entries(parsed as Record<string, unknown>)) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      const value = entry as Record<string, unknown>;
      if (typeof value.apiKey === "string" && value.apiKey.trim()) {
        result[id] = {
          apiKey: value.apiKey.trim(),
          ...(typeof value.updatedAt === "string" ? { updatedAt: value.updatedAt } : {}),
        };
      }
    }
    return result;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    return {};
  }
}

async function writeAuthStore(configDirectory: string, data: AuthStoreData): Promise<void> {
  await mkdir(configDirectory, { recursive: true, mode: 0o700 });
  const path = authStorePath(configDirectory);
  const temporary = `${path}.${randomUUID()}.tmp`;
  await writeFile(temporary, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
  await rename(temporary, path);
}

export async function getProviderApiKey(configDirectory: string, providerId: string): Promise<string | undefined> {
  const store = await readAuthStore(configDirectory);
  return store[providerId]?.apiKey;
}

export async function setProviderApiKey(configDirectory: string, providerId: string, apiKey: string): Promise<void> {
  const trimmed = apiKey.trim();
  if (!trimmed) return;
  const store = await readAuthStore(configDirectory);
  store[providerId] = { apiKey: trimmed, updatedAt: new Date().toISOString() };
  await writeAuthStore(configDirectory, store);
}

export async function deleteProviderApiKey(configDirectory: string, providerId: string): Promise<void> {
  const store = await readAuthStore(configDirectory);
  if (!(providerId in store)) return;
  delete store[providerId];
  await writeAuthStore(configDirectory, store);
}
