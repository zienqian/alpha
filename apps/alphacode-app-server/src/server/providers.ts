import type {
  CustomProviderSummary,
  DiscoverModelsInput,
  PermissionMode,
  ProviderAdapterKind,
  ProviderAuthKind,
  ProviderCatalog,
  ProviderModelSummary,
  ReasoningEffort,
} from "../chat/contracts";
import {
  deleteProviderApiKey,
  getProviderApiKey,
  maskApiKey,
  readAuthStore,
  setProviderApiKey,
} from "../auth-store";
import {
  deleteCustomProviderConfig,
  globalConfigDirectory,
  readGlobalDefaults,
  removeProviderModelConfig,
  setDefaultModelConfig,
  setOnboardingDismissed,
  updateGlobalDefaultsConfig,
  upsertCustomProviderConfig,
  upsertProviderModelConfig,
  type CustomProviderConfig,
  type GlobalDefaultsConfigPatch,
  type ModelPreset,
} from "../global-config";
import { fail, jsonBody } from "./security";

function isAdapter(value: unknown): value is ProviderAdapterKind {
  return value === "openai-completions" || value === "openai-responses" || value === "anthropic-messages";
}

function isAuthKind(value: unknown): value is ProviderAuthKind {
  return value === "env" || value === "stored" || value === "none";
}

function isEffort(value: unknown): value is ReasoningEffort {
  return value === "off" || value === "minimal" || value === "low" || value === "medium" || value === "high" || value === "xhigh";
}

function isPermissionMode(value: unknown): value is PermissionMode {
  return value === "ask" || value === "auto" || value === "full";
}

function hasControlBreak(value: string): boolean {
  return value.includes("\r") || value.includes("\n") || value.includes("\0");
}

function parseModelInput(raw: unknown): ModelPreset {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw fail(400, "INVALID_CONFIG");
  const record = raw as Record<string, unknown>;
  const id = typeof record.id === "string" ? record.id.trim() : "";
  if (!id || id.length > 200 || hasControlBreak(id)) throw fail(400, "INVALID_CONFIG");
  const label = typeof record.label === "string" && record.label.trim() ? record.label.trim().slice(0, 80) : undefined;
  let reasoningEffort: ReasoningEffort | undefined;
  if (record.reasoningEffort !== undefined) {
    if (!isEffort(record.reasoningEffort)) throw fail(400, "INVALID_CONFIG");
    reasoningEffort = record.reasoningEffort;
  }
  let contextWindow: number | undefined;
  if (record.contextWindow !== undefined) {
    if (typeof record.contextWindow !== "number" || !Number.isSafeInteger(record.contextWindow) || record.contextWindow <= 0) {
      throw fail(400, "INVALID_CONFIG");
    }
    contextWindow = record.contextWindow;
  }
  let maxOutputTokens: number | undefined;
  if (record.maxOutputTokens !== undefined) {
    if (typeof record.maxOutputTokens !== "number" || !Number.isSafeInteger(record.maxOutputTokens) || record.maxOutputTokens <= 0) {
      throw fail(400, "INVALID_CONFIG");
    }
    maxOutputTokens = record.maxOutputTokens;
  }
  return {
    id,
    ...(label ? { label } : {}),
    ...(reasoningEffort && reasoningEffort !== "off" ? { reasoningEffort } : {}),
    ...(contextWindow ? { contextWindow } : {}),
    ...(maxOutputTokens ? { maxOutputTokens } : {}),
  };
}

export async function buildProviderCatalog(configDirectory: string): Promise<ProviderCatalog> {
  const [defaults, authStore] = await Promise.all([
    readGlobalDefaults(configDirectory),
    readAuthStore(configDirectory),
  ]);
  const providers: CustomProviderSummary[] = Object.values(defaults.providers ?? {}).map(provider => {
    const stored = authStore[provider.id]?.apiKey;
    const envVal = provider.apiKeyEnv ? process.env[provider.apiKeyEnv] : undefined;
    const authConfigured = provider.authKind === "none"
      ? true
      : provider.authKind === "stored"
        ? Boolean(stored)
        : Boolean(envVal && envVal.trim());
    return {
      id: provider.id,
      name: provider.name,
      adapter: provider.adapter,
      baseURL: provider.baseURL,
      authKind: provider.authKind,
      ...(provider.apiKeyEnv ? { apiKeyEnv: provider.apiKeyEnv } : {}),
      authConfigured,
      ...(provider.authKind === "stored" && stored ? { maskedKey: maskApiKey(stored) } : {}),
      models: provider.models,
    };
  });
  const hasCustomConfigured = providers.some(provider => provider.authConfigured);
  const effectiveModelId = process.env.ADK_MODEL?.trim() || defaults.modelId;
  const effectiveAuth = process.env.ADK_AUTH;
  const effectiveApiKeyEnv = process.env.ADK_API_KEY_ENV ?? defaults.apiKeyEnv ?? "OPENAI_API_KEY";
  const effectiveNoAuth = effectiveAuth
    ? effectiveAuth === "none"
    : process.env.ADK_API_KEY_ENV !== undefined
      ? false
      : defaults.noAuth ?? false;
  const hasLegacyConfigured = Boolean(
    effectiveModelId
    && (effectiveNoAuth || Boolean(process.env[effectiveApiKeyEnv]?.trim())),
  );
  const hasConfiguredProvider = hasCustomConfigured || hasLegacyConfigured;
  const onboardingDismissed = defaults.onboardingDismissed === true;
  const needsOnboarding = !hasConfiguredProvider && !onboardingDismissed;

  return {
    ...(defaults.modelId ? { defaultModelId: defaults.modelId } : {}),
    ...(defaults.defaultProviderId ? { defaultProviderId: defaults.defaultProviderId } : {}),
    defaultReasoningEffort: defaults.reasoningEffort ?? "off",
    defaultPermissionMode: defaults.permissionMode ?? "ask",
    presetModels: defaults.models ?? [],
    providers,
    hasConfiguredProvider,
    onboardingDismissed,
    needsOnboarding,
  };
}

async function discoverModels(configDirectory: string, input: DiscoverModelsInput): Promise<readonly string[]> {
  const defaults = await readGlobalDefaults(configDirectory);
  const existing = input.providerId ? defaults.providers?.[input.providerId] : undefined;
  const baseURL = (input.baseURL ?? existing?.baseURL ?? "").trim().replace(/\/+$/, "");
  if (!baseURL) fail(400, "INVALID_BASE_URL");
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(baseURL);
    if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") fail(400, "INVALID_BASE_URL");
  } catch {
    fail(400, "INVALID_BASE_URL");
  }
  const adapter: ProviderAdapterKind = input.adapter ?? existing?.adapter ?? "openai-completions";
  const authKind: ProviderAuthKind = input.authKind ?? existing?.authKind ?? "none";
  let token: string | undefined;
  if (input.apiKey?.trim()) {
    token = input.apiKey.trim();
  } else if (authKind === "stored" && input.providerId) {
    token = await getProviderApiKey(configDirectory, input.providerId);
  } else if (authKind === "env") {
    const envName = input.apiKeyEnv?.trim() || existing?.apiKeyEnv;
    if (envName) token = process.env[envName]?.trim();
  }

  const headers: Record<string, string> = { accept: "application/json" };
  if (token) {
    if (adapter === "anthropic-messages") {
      headers["x-api-key"] = token;
      headers["anthropic-version"] = "2023-06-01";
    } else {
      headers.authorization = `Bearer ${token}`;
    }
  }

  const candidateEndpoints = [
    `${baseURL}/models`,
    ...(!baseURL.endsWith("/v1") ? [`${baseURL}/v1/models`] : []),
  ];
  let response: Response | undefined;
  let lastStatus = 0;
  for (const endpoint of candidateEndpoints) {
    let attempt: Response;
    try {
      attempt = await fetch(endpoint, { headers, signal: AbortSignal.timeout(8000) });
    } catch {
      throw fail(502, "PROVIDER_UNREACHABLE");
    }
    if (attempt.ok) {
      response = attempt;
      break;
    }
    lastStatus = attempt.status;
    if (attempt.status === 401 || attempt.status === 403) {
      throw fail(401, "PROVIDER_DISCOVER_FAILED");
    }
  }
  if (!response) {
    throw fail(lastStatus === 401 || lastStatus === 403 ? 401 : 502, "PROVIDER_DISCOVER_FAILED");
  }
  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    throw fail(502, "PROVIDER_DISCOVER_FAILED");
  }
  const ids = new Set<string>();
  if (payload && typeof payload === "object") {
    const record = payload as { data?: unknown; models?: unknown };
    if (Array.isArray(record.data)) {
      for (const item of record.data) {
        if (item && typeof item === "object" && typeof (item as { id?: unknown }).id === "string") {
          const id = ((item as { id: string }).id).trim();
          if (id) ids.add(id);
        }
      }
    }
    if (Array.isArray(record.models)) {
      for (const item of record.models) {
        if (typeof item === "string" && item.trim()) ids.add(item.trim());
        else if (item && typeof item === "object") {
          const modelObj = item as { id?: unknown; name?: unknown };
          const id = typeof modelObj.id === "string" ? modelObj.id.trim() : typeof modelObj.name === "string" ? modelObj.name.trim() : "";
          if (id) ids.add(id);
        }
      }
    }
  }
  return [...ids].sort((a, b) => a.localeCompare(b));
}

export function createProviderRoutes(options: {
  readonly configDirectory?: string;
  readonly onChanged?: () => void;
  readonly onDefaultModelChanged?: (modelId: string, providerId?: string) => Promise<void> | void;
  readonly onDefaultsChanged?: (patch: GlobalDefaultsConfigPatch) => Promise<void> | void;
  readonly onProviderDeleted?: (providerId: string) => Promise<void> | void;
}) {
  const resolveDir = () => options.configDirectory ?? globalConfigDirectory();

  return async (request: Request, url: URL): Promise<Response> => {
    const dir = resolveDir();
    const path = url.pathname;

    if (path === "/api/settings/onboarding/dismiss") {
      if (request.method !== "POST") return fail(405, "METHOD_NOT_ALLOWED");
      await setOnboardingDismissed(dir, true);
      options.onChanged?.();
      return Response.json(await buildProviderCatalog(dir));
    }

    if (path === "/api/settings/defaults") {
      if (request.method !== "PATCH" && request.method !== "POST") return fail(405, "METHOD_NOT_ALLOWED");
      const body = await jsonBody(request);
      const patch: {
        modelId?: string;
        providerId?: string | null;
        reasoningEffort?: ReasoningEffort;
        permissionMode?: PermissionMode;
      } = {};
      if (body.modelId !== undefined) {
        const modelId = typeof body.modelId === "string" ? body.modelId.trim() : "";
        if (!modelId || modelId.length > 200 || hasControlBreak(modelId)) return fail(400, "INVALID_CONFIG");
        patch.modelId = modelId;
      }
      if (body.providerId !== undefined) {
        if (body.providerId === null || body.providerId === "" || body.providerId === "default") {
          patch.providerId = null;
        } else if (typeof body.providerId === "string") {
          const providerId = body.providerId.trim();
          if (!providerId || providerId.length > 64 || !/^[A-Za-z0-9._-]+$/.test(providerId)) {
            return fail(400, "INVALID_CONFIG");
          }
          patch.providerId = providerId;
        } else {
          return fail(400, "INVALID_CONFIG");
        }
      }
      if (body.reasoningEffort !== undefined) {
        if (!isEffort(body.reasoningEffort)) return fail(400, "INVALID_REASONING_EFFORT");
        patch.reasoningEffort = body.reasoningEffort;
      }
      if (body.permissionMode !== undefined) {
        if (!isPermissionMode(body.permissionMode)) return fail(400, "INVALID_PERMISSION_MODE");
        patch.permissionMode = body.permissionMode;
      }
      if (Object.keys(patch).length === 0) return fail(400, "INVALID_CONFIG");
      await updateGlobalDefaultsConfig(dir, patch);
      if (options.onDefaultsChanged) {
        await options.onDefaultsChanged(patch);
      } else if (patch.modelId !== undefined) {
        await options.onDefaultModelChanged?.(patch.modelId, patch.providerId ?? undefined);
      }
      options.onChanged?.();
      return Response.json(await buildProviderCatalog(dir));
    }

    if (path === "/api/settings/default-model") {
      if (request.method !== "POST") return fail(405, "METHOD_NOT_ALLOWED");
      const body = await jsonBody(request);
      const modelId = typeof body.modelId === "string" ? body.modelId.trim() : "";
      if (!modelId || modelId.length > 200 || hasControlBreak(modelId)) return fail(400, "INVALID_CONFIG");
      const providerId = typeof body.providerId === "string" && body.providerId.trim() ? body.providerId.trim() : undefined;
      await setDefaultModelConfig(dir, modelId, providerId);
      await options.onDefaultModelChanged?.(modelId, providerId === "default" ? undefined : providerId);
      options.onChanged?.();
      return Response.json(await buildProviderCatalog(dir));
    }

    if (path === "/api/settings/providers/discover") {
      if (request.method !== "POST") return fail(405, "METHOD_NOT_ALLOWED");
      const body = await jsonBody(request);
      const models = await discoverModels(dir, {
        providerId: typeof body.providerId === "string" ? body.providerId.trim() : undefined,
        baseURL: typeof body.baseURL === "string" ? body.baseURL.trim() : undefined,
        adapter: isAdapter(body.adapter) ? body.adapter : undefined,
        authKind: isAuthKind(body.authKind) ? body.authKind : undefined,
        apiKeyEnv: typeof body.apiKeyEnv === "string" ? body.apiKeyEnv.trim() : undefined,
        apiKey: typeof body.apiKey === "string" ? body.apiKey.trim() : undefined,
      });
      return Response.json({ models });
    }

    if (path === "/api/settings/providers/test") {
      if (request.method !== "POST") return fail(405, "METHOD_NOT_ALLOWED");
      const body = await jsonBody(request);
      const started = performance.now();
      try {
        const models = await discoverModels(dir, {
          providerId: typeof body.providerId === "string" ? body.providerId.trim() : undefined,
          baseURL: typeof body.baseURL === "string" ? body.baseURL.trim() : undefined,
          adapter: isAdapter(body.adapter) ? body.adapter : undefined,
          authKind: isAuthKind(body.authKind) ? body.authKind : undefined,
          apiKeyEnv: typeof body.apiKeyEnv === "string" ? body.apiKeyEnv.trim() : undefined,
          apiKey: typeof body.apiKey === "string" ? body.apiKey.trim() : undefined,
        });
        return Response.json({
          ok: true,
          latencyMs: Math.max(1, Math.round(performance.now() - started)),
          modelCount: models.length,
        });
      } catch (error) {
        let code = "CONNECTION_FAILED";
        let message = error instanceof Error ? error.message : "Connection failed";
        if (error instanceof Response) {
          const payload = await error.json().catch(() => null) as { code?: string; message?: string } | null;
          if (payload?.code) code = payload.code;
          if (payload?.message) message = payload.message;
        }
        return Response.json({
          ok: false,
          latencyMs: Math.max(1, Math.round(performance.now() - started)),
          code,
          message,
        });
      }
    }

    if (path === "/api/settings/providers") {
      if (request.method === "GET") {
        return Response.json(await buildProviderCatalog(dir));
      }
      if (request.method === "POST") {
        const body = await jsonBody(request);
        const id = typeof body.id === "string" ? body.id.trim() : "";
        if (!id || id.length > 64 || !/^[A-Za-z0-9._-]+$/.test(id) || id === "default") {
          return fail(400, "INVALID_CONFIG");
        }
        const name = typeof body.name === "string" && body.name.trim() ? body.name.trim().slice(0, 80) : id;
        const adapter: ProviderAdapterKind = isAdapter(body.adapter) ? body.adapter : "openai-completions";
        const baseURL = typeof body.baseURL === "string" ? body.baseURL.trim() : "";
        try {
          if (!baseURL || !["http:", "https:"].includes(new URL(baseURL).protocol)) return fail(400, "INVALID_BASE_URL");
        } catch {
          return fail(400, "INVALID_BASE_URL");
        }
        const authKind: ProviderAuthKind = isAuthKind(body.authKind) ? body.authKind : "none";
        if (adapter === "anthropic-messages" && authKind === "none") {
          return fail(400, "CREDENTIAL_REQUIRED");
        }
        let apiKeyEnv: string | undefined;
        if (authKind === "env") {
          const envName = typeof body.apiKeyEnv === "string" ? body.apiKeyEnv.trim() : "";
          if (!envName || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(envName)) return fail(400, "INVALID_CONFIG");
          apiKeyEnv = envName;
        }
        const existingDefaults = await readGlobalDefaults(dir);
        const existingProvider = existingDefaults.providers?.[id];
        let models: readonly ProviderModelSummary[] = existingProvider?.models ?? [];
        if (Array.isArray(body.models)) {
          models = body.models.map(parseModelInput);
        }
        const setDefaultModelId = typeof body.setDefaultModelId === "string" && body.setDefaultModelId.trim()
          ? body.setDefaultModelId.trim()
          : undefined;
        if (setDefaultModelId && !models.some(item => item.id === setDefaultModelId)) {
          models = [{ id: setDefaultModelId }, ...models];
        }
        if (authKind === "stored") {
          const rawKey = typeof body.apiKey === "string" ? body.apiKey.trim() : "";
          if (rawKey) {
            await setProviderApiKey(dir, id, rawKey);
          } else if (!await getProviderApiKey(dir, id)) {
            return fail(400, "CREDENTIAL_REQUIRED");
          }
        } else {
          await deleteProviderApiKey(dir, id);
        }
        const configEntry: CustomProviderConfig = {
          id,
          name,
          adapter,
          baseURL,
          authKind,
          ...(apiKeyEnv ? { apiKeyEnv } : {}),
          models,
        };
        await upsertCustomProviderConfig(dir, configEntry, setDefaultModelId);
        if (setDefaultModelId) {
          await options.onDefaultModelChanged?.(setDefaultModelId, id);
        }
        options.onChanged?.();
        return Response.json(await buildProviderCatalog(dir), { status: existingProvider ? 200 : 201 });
      }
      return fail(405, "METHOD_NOT_ALLOWED");
    }

    const providerModelMatch = /^\/api\/settings\/providers\/([^/]+)\/models(?:\/(.+))?$/.exec(path);
    if (providerModelMatch?.[1]) {
      const providerId = decodeURIComponent(providerModelMatch[1]);
      const modelId = providerModelMatch[2] ? decodeURIComponent(providerModelMatch[2]) : undefined;
      if (!modelId && request.method === "POST") {
        const body = await jsonBody(request);
        const model = parseModelInput(body);
        await upsertProviderModelConfig(dir, providerId, model);
        options.onChanged?.();
        return Response.json(await buildProviderCatalog(dir), { status: 201 });
      }
      if (modelId && request.method === "DELETE") {
        await removeProviderModelConfig(dir, providerId, modelId);
        options.onChanged?.();
        return Response.json(await buildProviderCatalog(dir));
      }
      return fail(405, "METHOD_NOT_ALLOWED");
    }

    const providerMatch = /^\/api\/settings\/providers\/([^/]+)$/.exec(path);
    if (providerMatch?.[1]) {
      if (request.method !== "DELETE") return fail(405, "METHOD_NOT_ALLOWED");
      const providerId = decodeURIComponent(providerMatch[1]);
      await deleteCustomProviderConfig(dir, providerId);
      await deleteProviderApiKey(dir, providerId);
      await options.onProviderDeleted?.(providerId);
      options.onChanged?.();
      return Response.json(await buildProviderCatalog(dir));
    }

    return fail(404, "NOT_FOUND");
  };
}
