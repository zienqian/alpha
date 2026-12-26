import type { LanguagePreference, MemoryGlobalDefaults, ModelPreset, PermissionsSettings, PluginsSettings, SkillsSettings } from "./global-config";
import type { InteractionMode, PermissionMode, ProviderAdapterKind, ReasoningEffort } from "./chat/contracts";
import type { SessionWorktree } from "./runtime/session-worktree";

export interface AppConfig {
  language?: LanguagePreference;
  skills?: SkillsSettings;
  permissions?: PermissionsSettings;
  plugins?: PluginsSettings;
  profile?: string;
  ephemeralPlugins?: readonly string[];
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
  /** Default foreground command execution timeout in ms (`null` disables the deadline; defaults to 120_000 ms, matching Claude Code). */
  commandTimeoutMs?: number | null;
  /** Maximum foreground command timeout in ms that the model may request via `timeoutMs` (defaults to 600_000 ms, matching Claude Code). */
  commandMaxTimeoutMs?: number | null;
  /** Enable Claude Code-style background commands (auto-background on timeout, runInBackground, task_output, task_stop). Defaults to true. */
  backgroundCommands?: boolean;
  /** Enable event-driven `monitor` tool inside `@alpha/tool-bash` when background commands are enabled. Defaults to true. */
  monitorCommands?: boolean;
  /** Optional maximum lifetime in ms for `monitor` watches (defaults to 1_800_000 = 30m; headless exec may cap at 600_000 = 10m). */
  monitorMaxTimeoutMs?: number;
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
