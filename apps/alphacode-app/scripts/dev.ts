import type { SpawnOptions } from "node:child_process";
import { createServer as createNetServer } from "node:net";
import { resolve } from "node:path";
import { createServer, type InlineConfig, type ViteDevServer } from "vite";
import electron from "vite-plugin-electron";
import { createBackend } from "../src/backend";
import { databaseArgument } from "../src/policy";
import { appDirectory, repository } from "./desktop";
import { developmentAPI } from "./dev-api";

export const DEFAULT_WEB_PORT = 5173;
export const DEFAULT_APP_PORT = 15173;

export interface DevelopmentOptions {
  browserOnly: boolean;
  database?: string;
  port: number;
  explicitPort: boolean;
  strictPort: boolean;
  electronArgs: string[];
}

export function parseDevelopmentOptions(args: readonly string[]): DevelopmentOptions {
  const browserOnly = args.includes("--web");
  const database = databaseArgument([...args]);
  let rawPort: string | undefined;
  let explicitPort = false;
  const portArgIndexes = new Set<number>();
  for (let index = 0; index < args.length; index++) {
    const value = args[index];
    if (value === undefined) continue;
    if (value === "--port") {
      explicitPort = true;
      rawPort = args[index + 1];
      portArgIndexes.add(index);
      portArgIndexes.add(index + 1);
      index++;
    } else if (value.startsWith("--port=")) {
      explicitPort = true;
      rawPort = value.slice("--port=".length);
      portArgIndexes.add(index);
    }
  }
  const port = explicitPort
    ? (rawPort && /^\d+$/.test(rawPort) ? Number(rawPort) : Number.NaN)
    : (browserOnly ? DEFAULT_WEB_PORT : DEFAULT_APP_PORT);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("INVALID_DEVELOPMENT_PORT");
  const electronArgs: string[] = [];
  for (let index = 0; index < args.length; index++) {
    if (portArgIndexes.has(index)) continue;
    const value = args[index];
    if (value === undefined) continue;
    electronArgs.push(args[index - 1] === "--database" ? database ?? value : value);
  }
  return {
    browserOnly,
    database,
    port,
    explicitPort,
    strictPort: browserOnly || explicitPort,
    electronArgs,
  };
}

async function canBindPort(port: number, host: string): Promise<boolean> {
  return new Promise((resolvePort, reject) => {
    const probe = createNetServer();
    probe.unref();
    probe.once("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "EADDRINUSE" || error.code === "EACCES") {
        resolvePort(false);
        return;
      }
      reject(error);
    });
    probe.once("listening", () => {
      probe.close(() => resolvePort(true));
    });
    probe.listen({ port, host, exclusive: true });
  });
}

export async function findAvailablePort(
  preferredPort: number,
  host = "127.0.0.1",
  maxAttempts = 100,
  probe: (port: number, host: string) => Promise<boolean> = canBindPort,
): Promise<number> {
  const endPort = Math.min(65535, preferredPort + Math.max(1, maxAttempts) - 1);
  for (let port = preferredPort; port <= endPort; port++) {
    if (await probe(port, host)) return port;
  }
  return 0;
}

export function developmentServerOrigin(server: Pick<ViteDevServer, "httpServer" | "resolvedUrls">): string {
  const address = server.httpServer?.address();
  if (address && typeof address !== "string") return `http://127.0.0.1:${address.port}`;
  const url = server.resolvedUrls?.local[0];
  if (!url) throw new Error("DEVELOPMENT_SERVER_NOT_READY");
  return new URL(url).origin;
}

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
  const options = parseDevelopmentOptions(args);
  const backend = createBackend({ root: repository, bun: process.execPath, database: options.database });
  await backend.connect();
  const web = resolve(repository, "apps/alphacode-web");
  const selectedPort = options.strictPort
    ? options.port
    : await findAvailablePort(options.port, "127.0.0.1");
  if (!options.strictPort && selectedPort !== options.port) {
    console.info(
      selectedPort === 0
        ? `[alphacode-app] Port ${options.port} is in use, selecting an ephemeral port...`
        : `[alphacode-app] Port ${options.port} is in use, using http://127.0.0.1:${selectedPort}/`,
    );
  }
  let launched = false;
  let activeServer: ViteDevServer | undefined;
  const launchElectron = async (startup: (argv?: string[], options?: SpawnOptions) => Promise<boolean>) => {
    if (!activeServer) throw new Error("DEVELOPMENT_SERVER_NOT_READY");
    const devServerURL = `${developmentServerOrigin(activeServer)}/`;
    await startup([appDirectory, ...options.electronArgs], {
      // Electron is the interactive window. On Windows, hiding its startup
      // window can swallow the first show(); reserve windowsHide for helpers.
      cwd: appDirectory, windowsHide: false,
      // The plugin normalizes loopback to localhost; use Vite's actual
      // bound origin so navigation and API origin checks agree.
      env: { ...process.env, VITE_DEV_SERVER_URL: devServerURL,
        ALPHACODE_APP_REPOSITORY: repository, ALPHACODE_APP_BUN: process.execPath, ELECTRON_RUN_AS_NODE: undefined },
    });
  };
  const server = await createServer({
    root: web, configFile: resolve(web, "vite.config.ts"),
    // Keep diagnostics in the terminal; development controls are not product UI.
    server: { host: "127.0.0.1", port: selectedPort, strictPort: options.strictPort, hmr: { overlay: false } },
    plugins: [
      { name: "alphacode-development-api", configureServer(devServer) {
        activeServer = devServer;
        devServer.middlewares.use(developmentAPI(backend, () => developmentServerOrigin(devServer)));
      } },
      ...(!options.browserOnly ? electron([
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
  activeServer = server;
  const close = () => { void server.close().finally(() => process.exit()); };
  process.once("SIGINT", close);
  process.once("SIGTERM", close);
  try { await server.listen(); server.printUrls(); }
  catch (error) { await server.close(); throw error; }
}

if (import.meta.main) await startDevelopment(process.argv.slice(2));
