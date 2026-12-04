#!/usr/bin/env bun
import { fileURLToPath } from "node:url";

const args = process.argv.slice(2);
const path = (relative: string) => fileURLToPath(new URL(relative, import.meta.url));
const doubleDashIndex = args.indexOf("--");
const flagSlice = doubleDashIndex === -1 ? args : args.slice(0, doubleDashIndex);
const informational = flagSlice.some(arg => ["--help", "-h", "--version", "-v"].includes(arg));
const watch = flagSlice.includes("--watch") && !informational;
const forwardedArgs = doubleDashIndex === -1
  ? args.filter(arg => arg !== "--watch")
  : [...args.slice(0, doubleDashIndex).filter(arg => arg !== "--watch"), ...args.slice(doubleDashIndex)];
// Set source resolution before importing shared packages, including help.
// Linked development commands must also work before any dist files exist.
const child = Bun.spawn([
  process.execPath,
  "--no-env-file", `--env-file=${path("../../../.env.local")}`,
  `--config=${path("../../../bunfig.toml")}`,
  `--tsconfig-override=${path("../tsconfig.json")}`,
  "--conditions=alpha-source",
  ...(watch ? ["--watch"] : []),
  path("../src/index.tsx"), ...forwardedArgs,
], { cwd: process.cwd(), stdin: "inherit", stdout: "inherit", stderr: "inherit" });
// The terminal delivers Ctrl+C to both processes; the TUI owns that decision.
const interrupt = () => { /* Let the TUI cancel/save before this launcher exits. */ };
const terminate = () => { child.kill("SIGTERM"); };
process.on("SIGINT", interrupt);
process.on("SIGTERM", terminate);
try { process.exitCode = await child.exited; }
finally { process.off("SIGINT", interrupt); process.off("SIGTERM", terminate); }
