import type { Json, Message, Usage } from '@alpha/adk/core';
import type { CodingPreview } from '@alpha/coding-agent';

export type WorkspacePermissionMode = 'ask' | 'auto' | 'full';

export interface BrainWorkspaceRef {
  readonly nodeId: string;
  readonly workspaceId: string;
  readonly alias: string;
  readonly readOnly: boolean;
  readonly permissionMode: WorkspacePermissionMode;
  readonly os?: string;
}

export interface BrainRunRequest {
  readonly runId: string;
  readonly sessionId: string;
  readonly requestId: string;
  readonly model: string;
  readonly systemPrompt?: string;
  readonly maxSteps?: number;
  readonly input: string;
  readonly historyMessages?: readonly Message[];
  readonly workspace?: BrainWorkspaceRef | null;
  readonly handsGatewayUrl?: string;
}

export type BrainEvent =
  | { readonly type: 'run.started'; readonly run_id: string; readonly session_id: string; readonly model: string }
  | { readonly type: 'model.delta'; readonly run_id: string; readonly text: string }
  | { readonly type: 'tool.started'; readonly run_id: string; readonly call_id: string; readonly name: string; readonly preview?: CodingPreview }
  | { readonly type: 'approval.required'; readonly run_id: string; readonly call_id: string; readonly name: string; readonly preview: CodingPreview; readonly digest: string }
  | { readonly type: 'approval.resolved'; readonly run_id: string; readonly call_id: string; readonly allow: boolean }
  | { readonly type: 'tool.output'; readonly run_id: string; readonly call_id: string; readonly channel: 'stdout' | 'stderr'; readonly text: string }
  | { readonly type: 'tool.completed'; readonly run_id: string; readonly call_id: string; readonly status: string }
  | { readonly type: 'run.completed'; readonly run_id: string; readonly text: string; readonly new_messages: readonly Message[]; readonly usage?: Usage }
  | { readonly type: 'run.cancelled'; readonly run_id: string; readonly text: string; readonly new_messages: readonly Message[]; readonly usage?: Usage }
  | { readonly type: 'run.failed'; readonly run_id: string; readonly error_code: string; readonly message: string; readonly new_messages: readonly Message[]; readonly usage?: Usage; readonly detail?: Json };
