import { describe, expect, it } from "bun:test";
import { parseGlobalConfig } from "../../../apps/alphacode-app-server/src/global-config";
import { agent, connect, own } from "../agent";

function toYamlScalar(value: unknown): string {
  if (typeof value === "string") return JSON.stringify(value);
  return String(value);
}

function toBlockYaml(value: unknown, indent = 0): string {
  const pad = " ".repeat(indent);
  if (Array.isArray(value)) {
    if (value.length === 0) return "[]";
    return value
      .map(item => {
        if (item && typeof item === "object" && !Array.isArray(item)) {
          const entries = Object.entries(item as Record<string, unknown>);
          const [first] = entries;
          if (!first) return `${pad}- {}`;
          const [firstKey, firstVal] = first;
          const firstLine = firstVal && typeof firstVal === "object"
            ? `${pad}- ${firstKey}:\n${toBlockYaml(firstVal, indent + 4)}`
            : `${pad}- ${firstKey}: ${toYamlScalar(firstVal)}`;
          const rest = entries.slice(1).map(([k, v]) =>
            v && typeof v === "object"
              ? `${pad}  ${k}:\n${toBlockYaml(v, indent + 4)}`
              : `${pad}  ${k}: ${toYamlScalar(v)}`,
          );
          return [firstLine, ...rest].join("\n");
        }
        return `${pad}- ${toYamlScalar(item)}`;
      })
      .join("\n");
  }
  if (value && typeof value === "object") {
    return Object.entries(value as Record<string, unknown>)
      .map(([k, v]) =>
        v && typeof v === "object"
          ? `${pad}${k}:\n${toBlockYaml(v, indent + 2)}`
          : `${pad}${k}: ${toYamlScalar(v)}`,
      )
      .join("\n");
  }
  return `${pad}${toYamlScalar(value)}`;
}

describe("magpie-agent-alphacode", () => {
  it("declares valid Magpie agent metadata and Library paths", () => {
    expect(agent.id).toBe("alphacode");
    expect(agent.name).toBe("AlphaCode");
    expect(agent.bin).toBe("alphacode");
    expect(agent.dir).toBe("~/.alphacode");
    expect(agent.config).toBe("~/.alphacode/config.yaml");
    expect(agent.format).toBe("yaml");
    expect(agent.model).toBe("model.id");
    expect(agent.ua).toContain("alphacode");
    expect(agent.icon).toMatch(/^data:image\/png;base64,/);
    expect(agent.library).toEqual({
      instructions: "~/.alphacode/AGENTS.md",
      mcp: "~/.alphacode/mcp.json",
      mcpFormat: "claude",
      skills: "~/.alphacode/skills",
    });
  });

  it("maps Magpie models and pricing into valid AlphaCode config.yaml entries", () => {
    const output = connect({
      gateway: {
        url: "http://127.0.0.1:3425",
        v1: "http://127.0.0.1:3425/v1",
        key: "magpie-alphacode",
      },
      model: {
        id: "anthropic/claude-sonnet-4-6",
        name: "Claude Sonnet 4.6",
        context: 200000,
        output: 64000,
        pricing: {
          prompt: "0.000003",
          completion: "0.000015",
          input_cache_read: "0.0000003",
          input_cache_write: "0.00000375",
        },
      },
      models: [
        {
          id: "anthropic/claude-sonnet-4-6",
          name: "Claude Sonnet 4.6",
          context: 200000,
          output: 64000,
          pricing: {
            prompt: "0.000003",
            completion: "0.000015",
            input_cache_read: "0.0000003",
            input_cache_write: "0.00000375",
          },
        },
        {
          id: "group/coding",
          name: "group/coding",
          context: 0,
          output: 0,
        },
      ],
    });

    expect(output["model.provider"]).toBe("magpie");
    expect(output["model.contextWindow"]).toBe(200000);
    expect(output["model.maxOutputTokens"]).toBe(64000);
    expect(output["providers.magpie"]).toEqual({
      name: "Magpie",
      adapter: "openai-completions",
      baseURL: "http://127.0.0.1:3425/v1",
      apiKey: { none: true },
      models: [
        {
          id: "anthropic/claude-sonnet-4-6",
          label: "Claude Sonnet 4.6",
          contextWindow: 200000,
          maxOutputTokens: 64000,
          cost: {
            input: 3,
            output: 15,
            cacheRead: 0.3,
            cacheWrite: 3.75,
          },
        },
        {
          id: "group/coding",
        },
      ],
    });

    // Simulate what Magpie writes into ~/.alphacode/config.yaml and verify AlphaCode parses it cleanly.
    const writtenYaml = toBlockYaml({
      language: "system",
      permissionMode: "ask",
      model: {
        id: "anthropic/claude-sonnet-4-6",
        provider: output["model.provider"],
        contextWindow: output["model.contextWindow"],
        maxOutputTokens: output["model.maxOutputTokens"],
      },
      providers: {
        magpie: output["providers.magpie"],
      },
    });
    const parsed = parseGlobalConfig(writtenYaml, "~/.alphacode/config.yaml");
    expect(parsed.modelId).toBe("anthropic/claude-sonnet-4-6");
    expect(parsed.defaultProviderId).toBe("magpie");
    expect(parsed.contextWindow).toBe(200000);
    expect(parsed.maxOutputTokens).toBe(64000);
    expect(parsed.providers?.magpie?.baseURL).toBe("http://127.0.0.1:3425/v1");
    expect(parsed.providers?.magpie?.authKind).toBe("none");
    expect(parsed.providers?.magpie?.models).toHaveLength(2);
    expect(parsed.providers?.magpie?.models[0]?.cost).toEqual({
      input: 3,
      output: 15,
      cacheRead: 0.3,
      cacheWrite: 3.75,
    });
  });

  it("includes selected model if absent from models list and deduplicates entries", () => {
    const output = connect({
      gateway: { url: "http://127.0.0.1:3425/" },
      model: { id: "openai/gpt-5.4", name: "GPT-5.4" },
      models: [
        { id: "deepseek/deepseek-chat" },
        { id: "deepseek/deepseek-chat" },
      ],
    });

    expect(output["providers.magpie"].baseURL).toBe("http://127.0.0.1:3425/v1");
    expect(output["providers.magpie"].models).toEqual([
      { id: "deepseek/deepseek-chat" },
      { id: "openai/gpt-5.4", label: "GPT-5.4" },
    ]);
  });

  it("lists user's own non-Magpie models from config.yaml", () => {
    const models = own({
      config: {
        model: { id: "deepseek-chat", provider: "deepseek" },
        providers: {
          magpie: {
            name: "Magpie",
            models: [{ id: "anthropic/claude-sonnet-4-6" }],
          },
          deepseek: {
            name: "DeepSeek",
            models: [{ id: "deepseek-chat", label: "DeepSeek V3" }],
          },
        },
        models: [{ id: "local-fallback" }],
      },
      model: "deepseek-chat",
    });

    expect(models).toEqual([
      { value: "deepseek-chat", model: "DeepSeek V3", direct: "DeepSeek" },
      { value: "local-fallback", model: "local-fallback" },
    ]);
  });
});
