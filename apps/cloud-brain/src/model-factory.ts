import {
  createProvider,
  type Credential,
  type GenerateInput,
  type LanguageModel,
  type ThinkingLevel,
  type UserContentPart,
} from '@alpha/provider';
import type { BrainAttachment, BrainProviderConfig, ReasoningEffort } from './contracts';

export type ModelFactory = (modelId: string, providerConfig?: BrainProviderConfig | null) => LanguageModel;

export interface EnvModelFactoryOptions {
  readonly adapter?: 'openai-completions' | 'openai-responses' | 'anthropic' | 'anthropic-messages';
  readonly baseURL?: string;
  readonly apiKeyEnv?: string;
  readonly noAuth?: boolean;
}

function normalizeAdapter(adapter?: string): 'openai-completions' | 'openai-responses' | 'anthropic-messages' {
  if (adapter === 'anthropic' || adapter === 'anthropic-messages') {
    return 'anthropic-messages';
  }
  if (adapter === 'openai-responses') {
    return 'openai-responses';
  }
  return 'openai-completions';
}

export function buildLanguageModel(
  modelId: string,
  config: BrainProviderConfig,
  sessionCacheKey?: string,
): LanguageModel {
  const adapter = normalizeAdapter(config.adapter);
  let apiKey: Credential;
  if (config.authKind === 'none') {
    apiKey = { none: true };
  } else if (config.authKind === 'stored' && config.apiKey) {
    apiKey = { value: config.apiKey };
  } else {
    apiKey = { env: config.apiKeyEnv || 'OPENAI_API_KEY' };
  }

  const metadata = {
    ...(config.contextWindow ? { contextWindow: config.contextWindow } : {}),
    ...(config.maxOutputTokens ? { maxTokens: config.maxOutputTokens } : {}),
  };

  if (adapter === 'anthropic-messages') {
    const resolvedKey: Exclude<Credential, { readonly none: true }> =
      'none' in apiKey ? { env: config.apiKeyEnv || 'ANTHROPIC_API_KEY' } : apiKey;
    return createProvider({
      providers: {
        primary: {
          adapter: 'anthropic-messages',
          options: {
            baseURL: config.baseURL,
            apiKey: resolvedKey,
            maxOutputTokens: config.maxOutputTokens ?? 8192,
            streamIdleTimeoutMs: 120_000,
          },
          models: {
            active: { id: modelId, ...metadata },
          },
        },
      },
    }).use('primary', 'active');
  }

  if (adapter === 'openai-responses') {
    return createProvider({
      providers: {
        primary: {
          adapter: 'openai-responses',
          options: {
            baseURL: config.baseURL,
            apiKey,
            ...(sessionCacheKey ? { promptCacheKey: sessionCacheKey } : {}),
            streamIdleTimeoutMs: 120_000,
          },
          models: {
            active: { id: modelId, ...metadata },
          },
        },
      },
    }).use('primary', 'active');
  }

  return createProvider({
    providers: {
      primary: {
        adapter: 'openai-completions',
        options: {
          baseURL: config.baseURL,
          apiKey,
          ...(sessionCacheKey && config.baseURL.includes('api.openai.com') ? { promptCacheKey: sessionCacheKey } : {}),
          streamIdleTimeoutMs: 120_000,
        },
        models: {
          active: { id: modelId, ...metadata },
        },
      },
    },
  }).use('primary', 'active');
}

export function createEnvModelFactory(options: EnvModelFactoryOptions = {}): ModelFactory {
  const defaultAdapter = normalizeAdapter(
    options.adapter ?? process.env.ADK_PROVIDER_ADAPTER ?? 'openai-completions',
  );
  const defaultBaseURL = options.baseURL ?? process.env.ADK_BASE_URL ?? 'https://api.openai.com/v1';
  const defaultApiKeyEnv = options.apiKeyEnv ?? process.env.ADK_API_KEY_ENV ?? 'OPENAI_API_KEY';
  const defaultNoAuth = options.noAuth ?? process.env.ADK_AUTH === 'none';

  return (modelId: string, providerConfig?: BrainProviderConfig | null): LanguageModel => {
    if (providerConfig && providerConfig.baseURL) {
      return buildLanguageModel(modelId, providerConfig);
    }
    return buildLanguageModel(modelId, {
      adapter: defaultAdapter,
      baseURL: defaultBaseURL,
      authKind: defaultNoAuth ? 'none' : 'env',
      apiKeyEnv: defaultApiKeyEnv,
    });
  };
}

/** Wraps a LanguageModel to apply reasoningEffort (thinkingLevel) and multimodal attachments on the latest user turn. */
export function wrapModelWithRuntimeOptions(
  base: LanguageModel,
  opts: {
    readonly reasoningEffort?: ReasoningEffort;
    readonly attachments?: readonly BrainAttachment[];
  },
): LanguageModel {
  const thinkingLevel: ThinkingLevel | undefined =
    opts.reasoningEffort && opts.reasoningEffort !== 'off' ? opts.reasoningEffort : undefined;
  const attachments = opts.attachments ?? [];

  if (!thinkingLevel && attachments.length === 0) {
    return base;
  }

  let attachmentsInjected = false;

  const transformInput = (input: GenerateInput): GenerateInput => {
    let nextMessages = input.messages;

    if (attachments.length > 0 && !attachmentsInjected) {
      // Find the last user message and enrich it with image/text parts.
      const lastUserIdx = [...input.messages].map((m, i) => (m.role === 'user' ? i : -1)).filter(i => i >= 0).pop();
      if (lastUserIdx !== undefined) {
        attachmentsInjected = true;
        const orig = input.messages[lastUserIdx];
        if (orig.role === 'user') {
          const parts: UserContentPart[] = [];
          if (typeof orig.content === 'string') {
            parts.push({ type: 'text', text: orig.content });
          } else {
            parts.push(...orig.content);
          }
          for (const att of attachments) {
            if (att.mediaType.startsWith('image/') && att.dataBase64) {
              parts.push({ type: 'image', mediaType: att.mediaType, data: att.dataBase64 });
            } else if (att.textContent) {
              parts.push({
                type: 'text',
                text: `\n<attachment name="${att.name}" mediaType="${att.mediaType}">\n${att.textContent}\n</attachment>`,
              });
            }
          }
          nextMessages = input.messages.map((m, idx) =>
            idx === lastUserIdx ? { role: 'user' as const, content: parts } : m,
          );
        }
      }
    }

    return {
      ...input,
      messages: nextMessages,
      ...(thinkingLevel && !input.thinkingLevel ? { thinkingLevel } : {}),
    };
  };

  return {
    provider: base.provider,
    modelId: base.modelId,
    metadata: base.metadata,
    generate(input) {
      return base.generate(transformInput(input));
    },
    stream(input) {
      return base.stream(transformInput(input));
    },
  };
}
