import { createProvider, type LanguageModel } from '@alpha/provider';

export type ModelFactory = (modelId: string) => LanguageModel;

export interface EnvModelFactoryOptions {
  readonly adapter?: 'openai-completions' | 'openai-responses' | 'anthropic';
  readonly baseURL?: string;
  readonly apiKeyEnv?: string;
  readonly noAuth?: boolean;
}

export function createEnvModelFactory(options: EnvModelFactoryOptions = {}): ModelFactory {
  const adapter = options.adapter
    ?? (process.env.ADK_PROVIDER_ADAPTER as 'openai-completions' | 'openai-responses' | 'anthropic' | undefined)
    ?? 'openai-completions';
  const baseURL = options.baseURL ?? process.env.ADK_BASE_URL ?? 'https://api.openai.com/v1';
  const apiKeyEnv = options.apiKeyEnv ?? process.env.ADK_API_KEY_ENV ?? 'OPENAI_API_KEY';
  const noAuth = options.noAuth ?? process.env.ADK_AUTH === 'none';

  return (modelId: string): LanguageModel => {
    const provider = createProvider({
      providers: {
        primary: {
          adapter,
          options: {
            apiKey: noAuth ? { none: true } : { env: apiKeyEnv },
            baseURL,
          },
          models: {
            active: { id: modelId },
          },
        },
      },
    });
    return provider.use('primary', 'active');
  };
}
