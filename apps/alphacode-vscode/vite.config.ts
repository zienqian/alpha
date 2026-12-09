import { resolve } from "node:path";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const rootDir = resolve(import.meta.dirname, "webview");

export default defineConfig({
  root: rootDir,
  base: "./",
  plugins: [react()],
  server: {
    host: "127.0.0.1",
    port: 5178,
    strictPort: true,
    cors: true,
  },
  build: {
    outDir: resolve(import.meta.dirname, "dist/webview"),
    emptyOutDir: true,
    target: "es2022",
    sourcemap: false,
    cssCodeSplit: false,
  },
});
