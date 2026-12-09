import type { LanguagePreference, MemoryGlobalDefaults, ModelPreset, PermissionsSettings, SkillsSettings } from "./global-config";
import type { InteractionMode, PermissionMode, ProviderAdapterKind, ReasoningEffort } from "./chat/contracts";

export interface AppConfig {
  language?: LanguagePreference;
  skills?: SkillsSettings;
  permissions?: PermissionsSettings;
  memory?: MemoryGlobalDefaults;
  workspaceRoot: string;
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
