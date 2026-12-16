import { createAgent } from '@alpha/adk/core';
import { createCodingAgent, testMcpServer, type McpHttpServerConfig } from '@alpha/coding-agent';
import type { BrainProviderConfig, BrainWorkspaceRef } from './contracts';
import type { ModelFactory } from './model-factory';
import { createRemoteHandsBackend } from './remote-hands';

export interface TitleRequest {
  readonly model: string;
  readonly provider?: BrainProviderConfig | null;
  readonly input: string;
}

export async function generateTitle(modelFactory: ModelFactory, req: TitleRequest): Promise<string> {
  const fallback = req.input.trim().replace(/\s+/g, ' ').slice(0, 48) || 'New Session';
  try {
    const model = modelFactory(req.model, req.provider);
    const res = await model.generate({
      messages: [
        {
          role: 'system',
          content: 'Generate a concise session title (4 to 8 words, same language as the user prompt, no quotes, no punctuation at end).',
        },
        { role: 'user', content: req.input.slice(0, 600) },
      ],
      maxOutputTokens: 32,
      temperature: 0.2,
    });
    const clean = res.text.trim().replace(/^["'「『]+|["'」』.。!！]+$/g, '').slice(0, 80);
    return clean || fallback;
  } catch {
    return fallback;
  }
}

export interface DiscoverModelsRequest {
  readonly baseURL: string;
  readonly authKind?: 'env' | 'stored' | 'none';
  readonly apiKey?: string;
  readonly apiKeyEnv?: string;
}

export async function discoverModels(req: DiscoverModelsRequest, fetchImpl: typeof globalThis.fetch = globalThis.fetch): Promise<string[]> {
  const base = req.baseURL.replace(/\/+$/, '');
  const headers: Record<string, string> = { Accept: 'application/json' };
  const token = req.authKind === 'none'
    ? undefined
    : req.apiKey || (req.apiKeyEnv ? process.env[req.apiKeyEnv] : undefined);
  if (token) {
    headers['Authorization'] = `Bearer ${token}`;
  }

  const candidates = base.endsWith('/v1') ? [`${base}/models`] : [`${base}/models`, `${base}/v1/models`];
  for (const url of candidates) {
    try {
      const resp = await fetchImpl(url, { headers, signal: AbortSignal.timeout(10_000) });
      if (!resp.ok) continue;
      const body = (await resp.json()) as { data?: Array<{ id?: string }>; models?: Array<{ id?: string; name?: string }> };
      const list = body.data?.map(m => m.id).filter((id): id is string => Boolean(id))
        ?? body.models?.map(m => m.id ?? m.name).filter((id): id is string => Boolean(id))
        ?? [];
      if (list.length > 0) {
        return Array.from(new Set(list)).sort();
      }
    } catch {
      // Try next URL candidate.
    }
  }
  return [];
}

export interface TestMCPRequest {
  readonly name: string;
  readonly url: string;
  readonly headers?: Record<string, string>;
}

export async function runTestMcpServer(req: TestMCPRequest) {
  const headers = req.headers ?? {};
  const cfg: McpHttpServerConfig = {
    name: req.name,
    transport: 'http',
    url: req.url,
    headers,
    headerKeys: Object.keys(headers),
    scope: 'user',
    sourcePath: 'cloud-postgres',
  };
  return testMcpServer(cfg, { cwd: '.', timeoutMs: 15_000 });
}

export interface AlfiTurnRequest {
  readonly model: string;
  readonly provider?: BrainProviderConfig | null;
  readonly input: string;
  readonly history?: readonly { role: string; content: string }[];
  readonly memorySummary?: string;
  readonly schedulesSummary?: string;
  readonly connectorsSummary?: string;
  readonly workspacesSummary?: string;
  readonly voiceMode?: boolean;
}

export interface AlfiTurnResponse {
  readonly bubbles: string[];
  readonly spawnTask?: {
    readonly title: string;
    readonly goal: string;
    readonly kind: 'personal_doc' | 'research' | 'coding';
    readonly workspaceAlias?: string;
  };
}

export async function runAlfiTurn(modelFactory: ModelFactory, req: AlfiTurnRequest): Promise<AlfiTurnResponse> {
  const systemPrompt = [
    'You are Alfi (阿菲), the user\'s personal AI chief of staff running in AlphaCode Cloud.',
    'Respond naturally, concisely, and warmly in the user\'s language. Separate distinct conversational bubbles with a line containing only `---` when appropriate.',
    req.voiceMode ? 'Voice mode is ON: keep replies short, spoken-friendly, and avoid markdown tables or code fences.' : '',
    req.workspacesSummary ? `Connected cloud workspaces:\n${req.workspacesSummary}` : '',
    req.schedulesSummary ? `Active schedules:\n${req.schedulesSummary}` : '',
    req.connectorsSummary ? `Configured connectors:\n${req.connectorsSummary}` : '',
    req.memorySummary ? `User long-term memory:\n${req.memorySummary}` : '',
  ].filter(Boolean).join('\n\n');

  const model = modelFactory(req.model, req.provider);
  const messages = [
    { role: 'system' as const, content: systemPrompt },
    ...(req.history ?? []).slice(-20).map(h => ({
      role: (h.role === 'assistant' ? 'assistant' : 'user') as 'user' | 'assistant',
      content: h.content,
    })),
    { role: 'user' as const, content: req.input },
  ];

  const result = await model.generate({ messages, maxOutputTokens: 2048 });
  const raw = result.text.trim() || '收到，我随时待命。';
  const bubbles = raw
    .split(/\n---\n/)
    .map(b => b.trim())
    .filter(Boolean);

  return { bubbles: bubbles.length > 0 ? bubbles : [raw] };
}

export interface TeamTurnRequest {
  readonly model: string;
  readonly provider?: BrainProviderConfig | null;
  readonly employee: {
    readonly slug: string;
    readonly name: string;
    readonly role: string;
    readonly bio: string;
    readonly toolPolicy: string;
    readonly skills?: readonly string[];
  };
  readonly roomTitle: string;
  readonly roomGoal: string;
  readonly cultureRules?: readonly string[];
  readonly history: readonly { author: string; content: string }[];
  readonly directive: string;
  readonly workspace?: BrainWorkspaceRef | null;
  readonly handsGatewayUrl?: string;
  readonly internalToken: string;
}

export async function runTeamEmployeeTurn(
  modelFactory: ModelFactory,
  req: TeamTurnRequest,
  fetchImpl?: typeof globalThis.fetch,
): Promise<{ content: string; traceSummary: string }> {
  const model = modelFactory(req.model, req.provider);
  const culture = req.cultureRules && req.cultureRules.length > 0
    ? `\n\n# Team Engineering Culture\n${req.cultureRules.map(r => `- ${r}`).join('\n')}`
    : '';
  const systemPrompt = [
    `You are ${req.employee.name} (${req.employee.role}) in an AlphaCode Cloud Agent Team.`,
    req.employee.bio,
    `Room: ${req.roomTitle}`,
    req.roomGoal ? `Goal: ${req.roomGoal}` : '',
    culture,
    'Deliver clear, concrete, actionable engineering output for your role. Respond in the same language as the user.',
  ].filter(Boolean).join('\n');

  const transcript = req.history
    .slice(-24)
    .map(m => `[${m.author}]: ${m.content}`)
    .join('\n\n');
  const prompt = `${transcript ? `Conversation so far:\n${transcript}\n\n` : ''}Current instruction:\n${req.directive}`;

  // If this employee has workspace access and a workspace is bound, let them inspect/work via RemoteHands!
  if (req.workspace && req.handsGatewayUrl && req.employee.toolPolicy !== 'hr_admin') {
    const hands = createRemoteHandsBackend({
      gatewayUrl: req.handsGatewayUrl,
      internalToken: req.internalToken,
      nodeId: req.workspace.nodeId,
      workspaceId: req.workspace.workspaceId,
      os: req.workspace.os,
      readOnly: req.employee.toolPolicy === 'readonly_doc' || req.workspace.readOnly,
      fetch: fetchImpl,
    });
    const agent = await createCodingAgent({
      model,
      cwd: req.workspace.alias,
      hands,
      instructions: systemPrompt,
      projectInstructions: false,
      limits: { maxModelCalls: 8, maxToolCalls: 16 },
      policy: {
        decide(action) {
          if (action.kind === 'read' || action.kind === 'search') return 'allow';
          if (req.employee.toolPolicy === 'readonly_doc') return 'deny';
          return req.workspace!.permissionMode === 'full' ? 'allow' : 'deny';
        },
      },
    });
    try {
      const res = await agent.prompt(prompt);
      const toolCalls = agent.state.messages.filter(m => m.role === 'toolResult').length;
      return {
        content: res.text.trim() || `(${req.employee.name} completed review)`,
        traceSummary: `status=${res.status}, toolCalls=${toolCalls}`,
      };
    } finally {
      await agent.close();
    }
  }

  const agent = await createAgent({
    model,
    instructions: systemPrompt,
    limits: { maxModelCalls: 2, maxToolCalls: 0 },
  });
  try {
    const res = await agent.prompt(prompt);
    return {
      content: res.text.trim() || `(${req.employee.name} responded)`,
      traceSummary: `status=${res.status}`,
    };
  } finally {
    await agent.close();
  }
}

export interface MemoryDreamRequest {
  readonly model: string;
  readonly provider?: BrainProviderConfig | null;
  readonly rollouts: readonly string[];
  readonly existingTopics: readonly { slug: string; name: string; description: string }[];
}

export interface MemoryDreamTopic {
  readonly slug: string;
  readonly name: string;
  readonly description: string;
  readonly body: string;
  readonly memType: string;
}

export async function consolidateMemoryDream(
  modelFactory: ModelFactory,
  req: MemoryDreamRequest,
): Promise<MemoryDreamTopic[]> {
  if (req.rollouts.length === 0) return [];
  const model = modelFactory(req.model, req.provider);
  const res = await model.generate({
    messages: [
      {
        role: 'system',
        content:
          'You consolidate session takeaways into durable memory topics. Return ONLY a JSON array of objects with keys: slug (lowercase-kebab), name, description, body, memType (preference|architecture|workflow|reference). Max 5 concise topics.',
      },
      {
        role: 'user',
        content: `Existing topics:\n${JSON.stringify(req.existingTopics)}\n\nNew rollouts:\n${req.rollouts.join('\n---\n')}`,
      },
    ],
    maxOutputTokens: 2048,
    temperature: 0.2,
  });
  const text = res.text.trim();
  const match = text.match(/\[[\s\S]*\]/);
  if (!match) return [];
  try {
    const parsed = JSON.parse(match[0]) as MemoryDreamTopic[];
    return Array.isArray(parsed) ? parsed.filter(t => t && typeof t.slug === 'string' && typeof t.body === 'string') : [];
  } catch {
    return [];
  }
}
