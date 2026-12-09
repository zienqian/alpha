import { mkdirSync } from "node:fs";
import { resolve } from "node:path";

const appDir = resolve(import.meta.dir, "..");
const outDir = resolve(appDir, "dist");
mkdirSync(outDir, { recursive: true });

const result = await Bun.build({
  entrypoints: [resolve(appDir, "src/extension/extension.ts")],
  outdir: outDir,
  naming: "extension.cjs",
  target: "node",
  format: "cjs",
  external: ["vscode"],
  sourcemap: "none",
  minify: true,
});

if (!result.success) {
  for (const log of result.logs) {
    console.error(log);
  }
  process.exit(1);
}

console.log(`Built VS Code extension host: ${result.outputs.map(o => o.path).join(", ")}`);
