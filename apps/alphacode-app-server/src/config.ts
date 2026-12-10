import type { LanguagePreference, MemoryGlobalDefaults, ModelPreset, PermissionsSettings, SkillsSettings } from "./global-config";
import type { InteractionMode, PermissionMode, ProviderAdapterKind, ReasoningEffort } from "./chat/contracts";
import type { SessionWorktree } from "./runtime/session-worktree";

export interface AppConfig {
  language?: LanguagePreference;
  skills?: SkillsSettings;
  permissions?: PermissionsSettings;
  memory?: MemoryGlobalDefaults;
  workspaceRoot: string;
  /** Parent project workspace root when executing inside an isolated session worktree. */
  projectRoot?: string;
  /** Explicit session namespace (parent project ID) when cwd differs from the project root. */
  sessionNamespace?: string;
  /** Isolated git worktree metadata bound to this session, if active. */
  worktree?: SessionWorktree;
  projectName?: string;
  databasePath: string;
  modelId: string;
  providerId?: string;
  adapter?: ProviderAdapterKind;
  presetModels?: readonly ModelPreset[];
  reasoningEffort?: ReasoningEffort;
  interactionMode?: InteractionMode;
  contextWindow?: number;
  maxOutputTokens?: number;
  maxModelCalls?: number;
  maxBudgetUsd?: number;
  autoCompact?: boolean;
  baseURL: string;
  apiKeyEnv: string;
  noAuth: boolean;
  sessionId?: string;
  permissionMode?: PermissionMode;
  configDirectory?: string;
  globalInstructions?: string;
  globalInstructionsPath?: string;
  traceEnabled?: boolean;
}
