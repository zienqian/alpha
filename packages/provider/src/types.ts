/** JSON-compatible values used for tool input and provider-specific options. */
export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export type JsonObject = { [key: string]: Json };

export type UserContentPart =
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'image'; readonly mediaType: string; readonly data: string };
export type ToolContentPart = UserContentPart;

export type Message =
  | { role: 'system' | 'developer'; content: string }
  | { role: 'user'; content: string | readonly UserContentPart[] }
  | { role: 'assistant'; content: string; toolCalls?: ToolCall[]; continuation?: AnthropicContinuation }
  | { role: 'tool'; toolCallId: string; content: string | readonly ToolContentPart[] };
/** Opaque protocol blocks needed to continue an Anthropic tool-use turn. */
export interface AnthropicContinuation { readonly protocol: 'anthropic-messages'; readonly content: readonly Json[] }
export interface ToolCall { id: string; name: string; arguments: JsonObject }
export interface ToolDefinition { name: string; description?: string; inputSchema: JsonObject }
export interface GenerateInput {
  messages: Message[];
  tools?: ToolDefinition[];
  maxOutputTokens?: number;
  /** Logical level mapped by model thinkingLevelMap, or sent unchanged if no map is configured. */
  thinkingLevel?: ThinkingLevel;
  temperature?: number;
  /** Request-specific headers override configured headers, ignoring case. */
  headers?: Readonly<Record<string, string>>;
  signal?: AbortSignal;
  /** Continue a stored Responses API response; send only new input messages. */
  previousResponseId?: string;
  /** Stable routing key for OpenAI prompt caching (completions and responses protocols). */
  promptCacheKey?: string;
}
export interface GenerateResult {
  /** Normalized outcome; inspect before treating text or tool calls as complete. */
  outcome: 'completed' | 'tool_calls' | 'refused' | 'incomplete' | 'unknown';
  text: string;
  toolCalls: ToolCall[];
  finishReason: string | null;
  /** Model-provided refusal text, when available. Treat as untrusted content. */
  refusal?: string;
  /** Provider's incomplete reason, when present. */
  incompleteReason?: string;
  /** Responses API response ID, usable with previousResponseId when the response is stored. */
  responseId?: string;
  /** Preserve unchanged with the assistant message when continuing an Anthropic tool-use turn. */
  continuation?: AnthropicContinuation;
  usage?: {
    inputTokens?: number;
    outputTokens?: number;
    cacheReadTokens?: number;
    cacheWriteTokens?: number;
  };
}

/** Metadata only: never expose partial arguments or reasoning as executable calls or reply text. */
export interface StreamActivity {
  kind: 'tool-input' | 'reasoning';
  /** UTF-8 bytes in this delta, not a token count or completion percentage. */
  bytes: number;
  toolName?: string;
}
/** Text/activity are provisional until finish; calls require a safe terminal outcome. */
export type StreamEvent =
  | { type: 'text-delta'; text: string }
  | { type: 'activity'; activity: StreamActivity }
  | { type: 'tool-call'; toolCall: ToolCall }
  | { type: 'finish'; result: GenerateResult };

/** Alpha's own contract. Creating a model never makes a network request. */
export interface LanguageModel {
  readonly provider: string;
  readonly modelId: string;
  /** Model capabilities and request compatibility settings. */
  readonly metadata?: ModelMetadata;
  generate(input: GenerateInput): Promise<GenerateResult>;
  stream(input: GenerateInput): AsyncIterable<StreamEvent>;
}
export type Credential = { readonly env: string } | { readonly value: string } | { readonly none: true };
export type HeaderValue = string | { readonly env: string };
export type AnthropicPromptCacheTtl = '5m' | '1h';
export interface CommonOptions {
  readonly apiKey: Credential;
  readonly baseURL?: string;
  readonly headers?: Readonly<Record<string, HeaderValue>>;
  /** Abort a streaming response if no bytes arrive within this many milliseconds. */
  readonly streamIdleTimeoutMs?: number;
}
export interface AnthropicOptions extends CommonOptions {
  readonly apiKey: Exclude<Credential, { readonly none: true }>;
  readonly maxOutputTokens?: number;
  /** Inject ephemeral cache_control breakpoints on system, tools, and conversation prefix. Defaults to true. */
  readonly promptCaching?: boolean;
  /** Ephemeral prompt cache lifetime ('5m' default, or '1h' with extended cache TTL beta header). */
  readonly promptCacheTtl?: AnthropicPromptCacheTtl;
}
export interface OpenAICompletionsOptions extends CommonOptions {
  readonly queryParams?: Readonly<Record<string, string>>;
  /** Select the output-token field expected by the endpoint. Defaults to max_tokens for compatibility. */
  readonly maxTokensField?: 'max_tokens' | 'max_completion_tokens';
  /** Request final token usage (including cached_tokens) on streaming responses via stream_options. Defaults to true. */
  readonly streamIncludeUsage?: boolean;
  /** Default prompt_cache_key sent to improve OpenAI prompt cache routing. */
  readonly promptCacheKey?: string;
}
export interface OpenAIResponsesOptions extends CommonOptions {
  readonly queryParams?: Readonly<Record<string, string>>;
  /** Default prompt_cache_key sent to improve OpenAI prompt cache routing. */
  readonly promptCacheKey?: string;
}
/** A user-authorized OAuth access token; the application owns login and renewal. */
export interface OpenAICodexResponsesOptions {
  readonly accessToken: Exclude<Credential, { readonly none: true }>;
  readonly baseURL?: string;
  readonly headers?: Readonly<Record<string, HeaderValue>>;
  /** Abort a streaming response if no bytes arrive within this many milliseconds. */
  readonly streamIdleTimeoutMs?: number;
  /** Default prompt_cache_key sent to improve OpenAI prompt cache routing. */
  readonly promptCacheKey?: string;
}
export type ThinkingLevel = 'minimal' | 'low' | 'medium' | 'high' | 'xhigh';
export interface ModelMetadata {
  readonly name?: string;
  readonly reasoning?: boolean;
  readonly input?: readonly ('text' | 'image' | 'audio' | 'video')[];
  /** USD per million tokens, supplied by the user; no automatic cost calculation. */
  readonly cost?: { readonly input: number; readonly output: number; readonly cacheRead: number; readonly cacheWrite: number };
  readonly contextWindow?: number;
  readonly maxTokens?: number;
  readonly thinkingLevelMap?: Readonly<Partial<Record<ThinkingLevel, string | null>>>;
  readonly compat?: { readonly supportsDeveloperRole?: boolean; readonly supportsReasoningEffort?: boolean };
}
export type ModelConfig = { readonly id: string } & ModelMetadata;
export type ProviderEntry = {
  readonly adapter: string;
  readonly options: Readonly<Record<string, Json>>;
  readonly models: Readonly<Record<string, ModelConfig>>;
};
export type ProviderConfig = { readonly providers: Readonly<Record<string, ProviderEntry>> };
type CheckedEntry<T extends ProviderEntry> = T & (
  T['adapter'] extends 'anthropic-messages' ? { readonly options: AnthropicOptions } :
  T['adapter'] extends 'openai-completions' ? { readonly options: OpenAICompletionsOptions } :
  T['adapter'] extends 'openai-responses' ? { readonly options: OpenAIResponsesOptions } :
  T['adapter'] extends 'openai-codex-responses' ? { readonly options: OpenAICodexResponsesOptions } : unknown
);
export type CheckedConfig<T extends ProviderConfig> = T & {
  readonly providers: { readonly [K in keyof T['providers']]: CheckedEntry<T['providers'][K]> };
};
/** Injectable HTTP call; does not require Bun-specific static fetch helpers. */
export type Fetch = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
export interface AdapterContext { getEnv(name: string): string | undefined; fetch: Fetch }
export interface ProviderAdapter {
  validate(options: Readonly<Record<string, Json>>): void;
  createModel(options: Readonly<Record<string, Json>>, modelId: string, context: AdapterContext): LanguageModel;
}
export interface CreateProviderOptions {
  readonly adapters?: Readonly<Record<string, ProviderAdapter>>;
  readonly getEnv?: (name: string) => string | undefined;
  readonly fetch?: Fetch;
}
export interface Provider<T extends ProviderConfig> {
  use<P extends keyof T['providers'] & string>(providerName: P, modelAlias: keyof T['providers'][P]['models'] & string): LanguageModel;
  list(): Array<{ name: string; adapter: string; models: Array<{ alias: string } & ModelConfig> }>;
}
