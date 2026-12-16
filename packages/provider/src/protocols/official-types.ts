import type { JsonObject } from '../types';

// Request fields implemented here, based on the vendors' official API
// references. These are subsets, not complete official SDK types.
// https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create
// https://developers.openai.com/api/reference/resources/responses/methods/create
// https://platform.claude.com/docs/en/api/messages/create
export type OpenAIChatUserContentPart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string } };
export type OpenAIChatMessage =
  | { role: 'system' | 'developer'; content: string }
  | { role: 'user'; content: string | OpenAIChatUserContentPart[] }
  | { role: 'assistant'; content: string | null; tool_calls?: Array<{ id: string; type: 'function'; function: { name: string; arguments: string } }> }
  | { role: 'tool'; tool_call_id: string; content: string };
export type OpenAIResponseUserContentPart =
  | { type: 'input_text'; text: string }
  | { type: 'input_image'; image_url: string };
export type OpenAIResponseInput =
  | { role: 'system' | 'developer' | 'assistant'; content: string }
  | { role: 'user'; content: string | OpenAIResponseUserContentPart[] }
  | { type: 'function_call_output'; call_id: string; output: string | OpenAIResponseUserContentPart[] }
  | { type: 'function_call'; call_id: string; name: string; arguments: string };
export type AnthropicCacheControl = { type: 'ephemeral'; ttl?: '5m' | '1h' };
export type AnthropicSystemBlock = { type: 'text'; text: string; cache_control?: AnthropicCacheControl };
export type AnthropicToolResultBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; source: { type: 'base64'; media_type: string; data: string } };
export type AnthropicMessageBlock =
  | { type: 'text'; text: string; cache_control?: AnthropicCacheControl }
  | { type: 'image'; source: { type: 'base64'; media_type: string; data: string }; cache_control?: AnthropicCacheControl }
  | { type: 'tool_use'; id: string; name: string; input: JsonObject; cache_control?: AnthropicCacheControl }
  | { type: 'tool_result'; tool_use_id: string; content: string | AnthropicToolResultBlock[]; cache_control?: AnthropicCacheControl };
export interface OpenAIChatCompletionRequest {
  model: string;
  messages: OpenAIChatMessage[];
  max_tokens?: number;
  temperature?: number;
  tools?: Array<{ type: 'function'; function: { name: string; description?: string; parameters: JsonObject } }>;
  stream_options?: { include_usage?: boolean };
  prompt_cache_key?: string;
}

export interface OpenAIResponseRequest {
  model: string;
  input: OpenAIResponseInput[];
  max_output_tokens?: number;
  previous_response_id?: string;
  temperature?: number;
  tools?: Array<{ type: 'function'; name: string; description?: string; parameters: JsonObject }>;
  prompt_cache_key?: string;
}

export interface AnthropicMessageRequest {
  model: string;
  messages: Array<{ role: 'user' | 'assistant'; content: AnthropicMessageBlock[] }>;
  max_tokens: number;
  system?: string | AnthropicSystemBlock[];
  temperature?: number;
  tools?: Array<{ name: string; description?: string; input_schema: JsonObject; cache_control?: AnthropicCacheControl }>;
}
