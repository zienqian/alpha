import type { JsonObject } from "@alpha/adk/core";
import {
  KERNEL_SINGLETON_SLOTS,
  PLUGIN_API_VERSION,
  PLUGIN_CAPABILITIES,
  PluginError,
  createPluginError,
  formatPluginQualifiedToolName,
  parsePluginQualifiedToolName,
  sanitizePluginSegment,
  type HostAgentFactoryService,
  type HostManagedAgentHandle,
  type HostManagedAgentRunResult,
  type HostManagedAgentUsage,
  type HostSpawnAgentOptions,
  type HostWakeupEvent,
  type HostWakeupService,
  type HostWorktreeMergeResult,
  type HostWorktreeRef,
  type HostWorktreeService,
  type KernelSingletonSlot,
  type PluginActivationStatus,
  type PluginAuthMetadata,
  type PluginCapability,
  type PluginContributes,
  type PluginCredentialField,
  type PluginDiagnostic,
  type PluginErrorCode,
  type PluginInterfaceMetadata,
  type PluginManifest,
  type PluginServiceMap,
  type PluginSlashCommand,
  type PluginSourceKind,
  type PluginUiPanelContribution,
  type RuntimePluginContext,
  type RuntimePluginDefinition,
  type ServerPluginDefinition,
  type ServerPluginHost,
  type ServerRouteContext,
  type SlashCommandContext,
  type SlashCommandResult,
} from "./contracts";

export function defineRuntimePlugin<Config = JsonObject>(
  definition: RuntimePluginDefinition<Config>,
): RuntimePluginDefinition<Config> {
  return Object.freeze({ ...definition });
}

export function defineServerPlugin<Config = JsonObject>(
  definition: ServerPluginDefinition<Config>,
): ServerPluginDefinition<Config> {
  return Object.freeze({ ...definition });
}

export {
  KERNEL_SINGLETON_SLOTS,
  PLUGIN_API_VERSION,
  PLUGIN_CAPABILITIES,
  PluginError,
  createPluginError,
  formatPluginQualifiedToolName,
  parsePluginQualifiedToolName,
  sanitizePluginSegment,
};

export type {
  HostAgentFactoryService,
  HostManagedAgentHandle,
  HostManagedAgentRunResult,
  HostManagedAgentUsage,
  HostSpawnAgentOptions,
  HostWakeupEvent,
  HostWakeupService,
  HostWorktreeMergeResult,
  HostWorktreeRef,
  HostWorktreeService,
  KernelSingletonSlot,
  PluginActivationStatus,
  PluginAuthMetadata,
  PluginCapability,
  PluginContributes,
  PluginCredentialField,
  PluginDiagnostic,
  PluginErrorCode,
  PluginInterfaceMetadata,
  PluginManifest,
  PluginServiceMap,
  PluginSlashCommand,
  PluginSourceKind,
  PluginUiPanelContribution,
  RuntimePluginContext,
  RuntimePluginDefinition,
  ServerPluginDefinition,
  ServerPluginHost,
  ServerRouteContext,
  SlashCommandContext,
  SlashCommandResult,
};
