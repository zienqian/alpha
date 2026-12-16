import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";

const cloudMode = process.env.VITE_CLOUD_MODE === "true";
const cloudTarget = process.env.VITE_CLOUD_SERVER_URL || "http://127.0.0.1:8080";

export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) },
    dedupe: ["react", "react-dom"],
  },
  server: {
    host: "127.0.0.1",
    port: 5173,
    strictPort: true,
    ...(cloudMode
      ? {
          proxy: {
            "/api": { target: cloudTarget, changeOrigin: true, ws: true },
            "/healthz": { target: cloudTarget, changeOrigin: true },
            "/readyz": { target: cloudTarget, changeOrigin: true },
            "/metrics": { target: cloudTarget, changeOrigin: true },
            "/console": { target: cloudTarget, changeOrigin: true },
          },
        }
      : {}),
  },
  preview: { host: "127.0.0.1", port: 4173, strictPort: true },
  build: { target: "es2022", sourcemap: false },
  test: {
    environment: "jsdom",
    maxWorkers: 4,
    testTimeout: 15_000,
    include: ["test/**/*.test.ts", "test/**/*.test.tsx"],
    setupFiles: ["./test/setup.ts"],
    environmentOptions: { jsdom: { pretendToBeVisual: true } },
  },
});
