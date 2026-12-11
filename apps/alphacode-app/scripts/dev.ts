import type { SpawnOptions } from "node:child_process";
import { resolve } from "node:path";
import { createServer, type InlineConfig } from "vite";
import electron from "vite-plugin-electron";
import { createBackend } from "../src/backend";
import { databaseArgument } from "../src/policy";
import { appDirectory, repository } from "./desktop";
import { developmentAPI } from "./dev-api";

export function desktopEntryViteConfig(name: "main" | "preload", outDir = resolve(appDirectory, "dist")): InlineConfig {
  return {
    configFile: false,
    build: {
      outDir,
      emptyOutDir: false,
      lib: false,
      rolldownOptions: {
        input: { [name]: resolve(appDirectory, `src/${name}.ts`) },
        // Build main and preload as independent self-contained CJS files:
        // package.json uses "type": "module" (so .js chunks fail under require),
        // and the sandboxed preload cannot require external local chunks.
        output: { format: "cjs", codeSplitting: false, entryFileNames: "[name].cjs", chunkFileNames: "[name]-[hash].cjs" },
      },
    },
  };
}

export async function startDevelopment(args: string[]) {
  const browserOnly = args.includes("--web");
  const database = databaseArgument(args);
  const portIndex = args.indexOf("--port");
  const port = portIndex < 0 ? 5173 : Number(args[portIndex + 1]);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("INVALID_DEVELOPMENT_PORT");
  const backend = createBackend({ root: repository, bun: process.execPath, database });
  await backend.connect();
  const web = resolve(repository, "apps/alphacode-web");
  let launched = false;
  const launchElectron = async (startup: (argv?: string[], options?: SpawnOptions) => Promise<boolean>) => {
    const electronArgs = args.filter((_value, index) => portIndex < 0 || (index !== portIndex && index !== portIndex + 1))
      .map((value, index, values) => values[index - 1] === "--database" ? database ?? value : value);
    await startup([appDirectory, ...electronArgs], {
      // Electron is the interactive window. On Windows, hiding its startup
      // window can swallow the first show(); reserve windowsHide for helpers.
      cwd: appDirectory, windowsHide: false,
      // The plugin normalizes loopback to localhost; use Vite's actual
      // bound origin so navigation and API origin checks agree.
      env: { ...process.env, VITE_DEV_SERVER_URL: `http://127.0.0.1:${port}/`,
        ALPHACODE_APP_REPOSITORY: repository, ALPHACODE_APP_BUN: process.execPath, ELECTRON_RUN_AS_NODE: undefined },
    });
  };
  const server = await createServer({
    root: web, configFile: resolve(web, "vite.config.ts"),
    // Keep diagnostics in the terminal; development controls are not product UI.
    server: { host: "127.0.0.1", port, strictPort: true, hmr: { overlay: false } },
    plugins: [
      { name: "alphacode-development-api", configureServer(server) {
        server.middlewares.use(developmentAPI(backend, () => {
          const url = server.resolvedUrls?.local[0];
          if (!url) throw new Error("DEVELOPMENT_SERVER_NOT_READY");
          return new URL(url).origin;
        }));
      } },
      ...(!browserOnly ? electron([
        {
          vite: desktopEntryViteConfig("preload"),
          async onstart({ reload, startup }) {
            if (launched) reload();
            else { launched = true; await launchElectron(startup); }
          },
        },
        {
          vite: desktopEntryViteConfig("main"),
          async onstart({ startup }) {
            launched = true;
            await launchElectron(startup);
          },
        },
      ]) : []),
    ],
  });
  const close = () => { void server.close().finally(() => process.exit()); };
  process.once("SIGINT", close);
  process.once("SIGTERM", close);
  try { await server.listen(); server.printUrls(); }
  catch (error) { await server.close(); throw error; }
}

if (import.meta.main) await startDevelopment(process.argv.slice(2));
