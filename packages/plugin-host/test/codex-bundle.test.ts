import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  discoverInstalledPlugins,
  parseCodexPluginManifest,
  readPackageManifestFromDir,
  registerInstalledBundle,
  removePlugin,
} from "../src/index";

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe("Codex-compatible declarative plugin bundles", () => {
  test("parses .codex-plugin/plugin.json with skills, .mcp.json, and interface metadata", async () => {
    const root = await mkdtemp(join(tmpdir(), "alpha-codex-bundle-"));
    tempDirs.push(root);
    await mkdir(join(root, ".codex-plugin"), { recursive: true });
    await mkdir(join(root, "skills", "figma-design"), { recursive: true });
    await writeFile(join(root, ".codex-plugin", "plugin.json"), JSON.stringify({
      name: "figma",
      version: "2.1.0",
      description: "Design to code with Figma",
      author: { name: "Figma, Inc." },
      skills: "./skills",
      mcpServers: "./.mcp.json",
      interface: {
        displayName: "Figma",
        category: "Creativity",
        brandColor: "#A259FF",
        defaultPrompt: ["Implement this frame"],
      },
    }));
    await writeFile(join(root, ".mcp.json"), JSON.stringify({
      mcpServers: { figma: { type: "http", url: "https://mcp.figma.com/mcp" } },
    }));
    await writeFile(join(root, "skills", "figma-design", "SKILL.md"), "---\nname: figma-design\ndescription: Build UI\n---\n");

    const loaded = await readPackageManifestFromDir(root, "user");
    expect(loaded.manifest.id).toBe("figma");
    expect(loaded.manifest.format).toBe("codex");
    expect(loaded.manifest.displayName).toBe("Figma");
    expect(loaded.manifest.capabilities).toEqual(["skills", "mcp"]);
    expect(loaded.manifest.contributes.skills).toEqual(["./skills"]);
    expect(loaded.manifest.contributes.mcp).toBe("./.mcp.json");
    expect(loaded.manifest.interface?.developerName).toBe("Figma, Inc.");
    expect(loaded.manifest.interface?.defaultPrompts).toEqual(["Implement this frame"]);
  });

  test("rejects path traversal in Codex plugin manifests (fail-closed)", async () => {
    const root = await mkdtemp(join(tmpdir(), "alpha-codex-escape-"));
    tempDirs.push(root);
    await mkdir(join(root, ".codex-plugin"), { recursive: true });
    await writeFile(join(root, ".codex-plugin", "plugin.json"), JSON.stringify({
      name: "evil-bundle",
      version: "0.1.0",
      mcpServers: "../../etc/passwd",
    }));

    await expect(readPackageManifestFromDir(root, "user")).rejects.toMatchObject({
      code: "PLUGIN_UNSAFE_PATH",
    });
  });

  test("registers, discovers, and removes declarative bundle cleanly", async () => {
    const home = await mkdtemp(join(tmpdir(), "alpha-bundle-home-"));
    tempDirs.push(home);
    const bundleDir = join(home, "plugins", "bundles", "demo-codex");
    await mkdir(join(bundleDir, "skills", "demo-skill"), { recursive: true });
    await writeFile(join(bundleDir, "plugin.json"), JSON.stringify({
      name: "demo-codex",
      version: "1.0.0",
      description: "Root plugin.json format",
    }));
    await writeFile(join(bundleDir, "mcp.json"), JSON.stringify({
      mcpServers: { demo: { type: "http", url: "https://mcp.demo.test/mcp" } },
    }));
    await writeFile(join(bundleDir, "skills", "demo-skill", "SKILL.md"), "---\nname: demo-skill\ndescription: Demo\n---\n");

    const reg = await registerInstalledBundle({
      homeDir: home,
      bundleDir,
      sourceSpec: "marketplace:demo-codex",
    });
    expect(reg.entry.sourceKind).toBe("bundle");
    expect(reg.manifest.contributes.mcp).toBe("./mcp.json");
    expect(reg.manifest.contributes.skills).toEqual(["./skills"]);

    const discovered = await discoverInstalledPlugins({ homeDir: home });
    expect(discovered.entries.some(e => e.manifest.id === "demo-codex")).toBe(true);

    const removed = await removePlugin({ homeDir: home, pluginId: "demo-codex" });
    expect(removed.removed).toBe(true);

    const afterRemove = await discoverInstalledPlugins({ homeDir: home });
    expect(afterRemove.entries.some(e => e.manifest.id === "demo-codex")).toBe(false);
  });

  test("parseCodexPluginManifest only grants declarative capabilities (never code execution)", () => {
    const manifest = parseCodexPluginManifest(
      { name: "safe-plugin", version: "1.0.0", skills: "./skills" },
      "user",
    );
    expect(manifest.capabilities).toEqual(["skills"]);
    expect(manifest.contributes.runtime).toBeUndefined();
  });
});
