import { describe, expect, test } from "bun:test";
import {
  PLUGIN_API_VERSION,
  defineRuntimePlugin,
  formatPluginQualifiedToolName,
  parsePluginQualifiedToolName,
  sanitizePluginSegment,
} from "../src/index";

describe("@alpha/plugin-sdk", () => {
  test("defineRuntimePlugin freezes definition and preserves metadata", () => {
    const plugin = defineRuntimePlugin({
      id: "@acme/alphacode-plugin-demo",
      apiVersion: PLUGIN_API_VERSION,
      capabilities: ["agent.tools"],
      setup() {},
    });
    expect(Object.isFrozen(plugin)).toBe(true);
    expect(plugin.id).toBe("@acme/alphacode-plugin-demo");
    expect(plugin.apiVersion).toBe(1);
  });

  test("qualifies and parses third-party plugin tool names deterministically", () => {
    expect(sanitizePluginSegment("@acme/alphacode-plugin-postgres")).toBe("acme_alphacode_plugin_postgres");
    const qualified = formatPluginQualifiedToolName("@acme/postgres", "pg_query");
    expect(qualified).toBe("plugin__acme_postgres__pg_query");
    expect(parsePluginQualifiedToolName(qualified)).toEqual({
      pluginSlug: "acme_postgres",
      toolName: "pg_query",
    });
    expect(parsePluginQualifiedToolName("read_file")).toBeUndefined();
    expect(parsePluginQualifiedToolName("plugin__broken")).toBeUndefined();
  });
});
