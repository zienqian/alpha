import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { resolve } from "node:path";
import {
  defaultDescriptorPath,
  loopbackRequestJson,
  parseDescriptor,
  resolveServerEntry,
  ServerApiError,
  type ServerDescriptor,
} from "../src/extension/server-bridge";

describe("parseDescriptor", () => {
  const validToken = "a".repeat(48);

  test("accepts valid loopback v2 descriptor", () => {
    const parsed = parseDescriptor({
      origin: "http://127.0.0.1:43210",
      token: validToken,
      instanceId: "inst-1",
      protocolVersion: 2,
    });
    expect(parsed.origin).toBe("http://127.0.0.1:43210");
  });

  test("rejects non-loopback origin or wrong protocol version", () => {
    expect(() =>
      parseDescriptor({
        origin: "http://example.com:43210",
        token: validToken,
        instanceId: "inst-1",
        protocolVersion: 2,
      }),
    ).toThrow(ServerApiError);

    expect(() =>
      parseDescriptor({
        origin: "http://127.0.0.1:43210",
        token: validToken,
        instanceId: "inst-1",
        protocolVersion: 1,
      }),
    ).toThrow(ServerApiError);
  });
});

describe("resolveServerEntry", () => {
  test("discovers apps/alphacode-app-server from monorepo extension path", () => {
    const extensionPath = resolve(import.meta.dir, "..");
    const entry = resolveServerEntry(extensionPath, undefined, []);
    expect(entry.entry).toContain("alphacode-app-server");
  });

  test("computes expected default server.json descriptor path", () => {
    const p = defaultDescriptorPath("/tmp/custom/sessions.db");
    expect(p).toMatch(/\.sessions\.db\.server[\\/]server\.json$/);
  });
});

describe("loopbackRequestJson", () => {
  let server: Server;
  let descriptor: ServerDescriptor;
  const token = "t".repeat(48);

  beforeAll(async () => {
    server = createServer((req, res) => {
      if (req.headers.authorization !== `Bearer ${token}`) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ code: "UNAUTHORIZED" }));
        return;
      }
      if (req.url === "/api/info") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, protocolVersion: 2 }));
        return;
      }
      if (req.url === "/api/redirect") {
        res.writeHead(302, { location: "http://127.0.0.1:1/other" });
        res.end();
        return;
      }
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ code: "NOT_FOUND" }));
    });

    await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
    const { port } = server.address() as AddressInfo;
    descriptor = {
      origin: `http://127.0.0.1:${port}`,
      token,
      instanceId: "test-inst",
      protocolVersion: 2,
    };
  });

  afterAll(async () => {
    await new Promise<void>(done => server.close(() => done()));
  });

  test("forwards authenticated JSON request over loopback", async () => {
    const info = await loopbackRequestJson<{ ok: boolean; protocolVersion: number }>(
      descriptor,
      "/api/info",
      "GET",
    );
    expect(info).toEqual({ ok: true, protocolVersion: 2 });
  });

  test("rejects redirects and surfaces server error codes", async () => {
    await expect(loopbackRequestJson(descriptor, "/api/redirect", "GET")).rejects.toMatchObject({
      code: "SERVER_REDIRECT_REJECTED",
    });

    await expect(loopbackRequestJson(descriptor, "/api/missing", "GET")).rejects.toMatchObject({
      status: 404,
      code: "NOT_FOUND",
    });
  });

  test("rejects non-/api paths", async () => {
    await expect(loopbackRequestJson(descriptor, "/other", "GET")).rejects.toMatchObject({
      code: "INVALID_API_PATH",
    });
  });
});
