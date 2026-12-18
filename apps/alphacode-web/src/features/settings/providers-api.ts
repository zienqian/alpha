import { SessionApiError, type PermissionMode, type ReasoningEffort } from "@/features/sessions/api";

export type ProviderAdapterKind = "openai-completions" | "openai-responses" | "anthropic-messages";
export type ProviderAuthKind = "env" | "stored" | "none";

export interface ProviderModelSummary {
  readonly id: string;
  readonly label?: string;
  readonly reasoningEffort?: ReasoningEffort;
  readonly contextWindow?: number;
  readonly maxOutputTokens?: number;
}

export interface CustomProviderSummary {
  readonly id: string;
  readonly name: string;
  readonly adapter: ProviderAdapterKind;
  readonly baseURL: string;
  readonly authKind: ProviderAuthKind;
  readonly apiKeyEnv?: string;
  readonly authConfigured: boolean;
  readonly maskedKey?: string;
  readonly models: readonly ProviderModelSummary[];
}

export interface ProviderCatalog {
  readonly defaultModelId?: string;
  readonly defaultProviderId?: string;
  readonly defaultReasoningEffort?: ReasoningEffort;
  readonly defaultPermissionMode?: PermissionMode;
  readonly presetModels: readonly ProviderModelSummary[];
  readonly providers: readonly CustomProviderSummary[];
  readonly hasConfiguredProvider?: boolean;
  readonly onboardingDismissed?: boolean;
  readonly needsOnboarding?: boolean;
}

export interface UpdateGlobalDefaultsInput {
  readonly modelId?: string;
  readonly providerId?: string;
  readonly reasoningEffort?: ReasoningEffort;
  readonly permissionMode?: PermissionMode;
}

export interface SaveCustomProviderInput {
  readonly id: string;
  readonly name: string;
  readonly adapter: ProviderAdapterKind;
  readonly baseURL: string;
  readonly authKind: ProviderAuthKind;
  readonly apiKeyEnv?: string;
  readonly apiKey?: string;
  readonly models?: readonly ProviderModelSummary[];
  readonly setDefaultModelId?: string;
}

export interface DiscoverModelsInput {
  readonly providerId?: string;
  readonly baseURL?: string;
  readonly adapter?: ProviderAdapterKind;
  readonly authKind?: ProviderAuthKind;
  readonly apiKeyEnv?: string;
  readonly apiKey?: string;
}

async function requestJson<T>(
  path: string,
  signal: AbortSignal,
  body?: unknown,
  method = body === undefined ? "GET" : "POST",
): Promise<T> {
  const response = await fetch(path, {
    method,
    signal,
    credentials: "omit",
    redirect: "error",
    cache: "no-store",
    headers: {
      Accept: "application/json",
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!response.ok) {
    const errorBody = await response.json().catch(() => ({})) as { code?: string };
    throw new SessionApiError(response.status, errorBody.code ?? `HTTP_${response.status}`);
  }
  if (!response.headers.get("content-type")?.includes("application/json")) {
    throw new SessionApiError(response.status, "API_UNAVAILABLE");
  }
  return await response.json() as T;
}

export const providerCatalogQueryKey = ["settings", "providers"] as const;

export function getProviderCatalog(signal: AbortSignal): Promise<ProviderCatalog> {
  return requestJson<ProviderCatalog>("/api/settings/providers", signal);
}

export function saveCustomProvider(input: SaveCustomProviderInput): Promise<ProviderCatalog> {
  return requestJson<ProviderCatalog>("/api/settings/providers", AbortSignal.timeout(15_000), input, "POST");
}

export function deleteCustomProvider(providerId: string): Promise<ProviderCatalog> {
  return requestJson<ProviderCatalog>(
    `/api/settings/providers/${encodeURIComponent(providerId)}`,
    AbortSignal.timeout(15_000),
    undefined,
    "DELETE",
  );
}

export function addProviderModel(providerId: string, model: ProviderModelSummary): Promise<ProviderCatalog> {
  return requestJson<ProviderCatalog>(
    `/api/settings/providers/${encodeURIComponent(providerId)}/models`,
    AbortSignal.timeout(15_000),
    model,
    "POST",
  );
}

export function removeProviderModel(providerId: string, modelId: string): Promise<ProviderCatalog> {
  return requestJson<ProviderCatalog>(
    `/api/settings/providers/${encodeURIComponent(providerId)}/models/${encodeURIComponent(modelId)}`,
    AbortSignal.timeout(15_000),
    undefined,
    "DELETE",
  );
}

export function setDefaultModel(modelId: string, providerId?: string): Promise<ProviderCatalog> {
  return requestJson<ProviderCatalog>(
    "/api/settings/default-model",
    AbortSignal.timeout(15_000),
    { modelId, ...(providerId ? { providerId } : {}) },
    "POST",
  );
}

export function updateGlobalDefaults(input: UpdateGlobalDefaultsInput): Promise<ProviderCatalog> {
  return requestJson<ProviderCatalog>(
    "/api/settings/defaults",
    AbortSignal.timeout(15_000),
    input,
    "PATCH",
  );
}

export async function discoverProviderModels(input: DiscoverModelsInput): Promise<readonly string[]> {
  const result = await requestJson<{ models?: readonly string[] }>(
    "/api/settings/providers/discover",
    AbortSignal.timeout(15_000),
    input,
    "POST",
  );
  return result.models ?? [];
}

export interface ProviderConnectionTestResult {
  readonly ok: boolean;
  readonly latencyMs: number;
  readonly modelCount?: number;
  readonly code?: string;
  readonly message?: string;
}

export function testProviderConnection(input: DiscoverModelsInput): Promise<ProviderConnectionTestResult> {
  return requestJson<ProviderConnectionTestResult>(
    "/api/settings/providers/test",
    AbortSignal.timeout(15_000),
    input,
    "POST",
  );
}

export function dismissOnboarding(): Promise<ProviderCatalog> {
  return requestJson<ProviderCatalog>(
    "/api/settings/onboarding/dismiss",
    AbortSignal.timeout(10_000),
    {},
    "POST",
  );
}
