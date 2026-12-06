import { randomUUID } from "node:crypto";
import { deleteProviderApiKey, getProviderApiKey, maskApiKey, setProviderApiKey } from "../auth-store";
import type {
  ConnectorCatalogItem,
  PersonalConnectorRecord,
  PersonalConnectorStatus,
  PersonalConnectorType,
  PersonalConnectorView,
} from "./contracts";
import type { PersonalStore } from "./store";

export const CONNECTOR_TYPES: readonly PersonalConnectorType[] = ["github", "notion", "linear", "webhook", "mcp_http"];

export const CONNECTOR_CATALOG: readonly ConnectorCatalogItem[] = Object.freeze([
  {
    type: "github",
    defaultName: "GitHub",
    secretRequired: true,
    configFields: ["baseUrl", "owner"],
    operations: ["list_notifications", "list_prs", "list_issues", "search"],
  },
  {
    type: "notion",
    defaultName: "Notion",
    secretRequired: true,
    configFields: [],
    operations: ["search", "read_page", "create_page"],
  },
  {
    type: "linear",
    defaultName: "Linear",
    secretRequired: true,
    configFields: [],
    operations: ["my_issues", "search_issues"],
  },
  {
    type: "webhook",
    defaultName: "Webhook (飞书 / Slack / 钉钉)",
    secretRequired: true,
    configFields: ["channel"],
    operations: ["send_message"],
  },
  {
    type: "mcp_http",
    defaultName: "MCP Server (HTTP)",
    secretRequired: false,
    configFields: ["baseUrl"],
    operations: ["list_tools", "call_tool"],
  },
]);

export function isConnectorType(value: unknown): value is PersonalConnectorType {
  return typeof value === "string" && (CONNECTOR_TYPES as readonly string[]).includes(value);
}

export function isExternalWriteConnectorOp(type: PersonalConnectorType, operation: string): boolean {
  if (type === "webhook" && operation === "send_message") return true;
  return false;
}

function authKeyForConnector(id: string): string {
  return `connector:${id}`;
}

function assertHttpUrl(raw: string, fieldName = "URL"): string {
  const trimmed = raw.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw Object.assign(new Error(`INVALID_${fieldName}`), { status: 400, code: "INVALID_CONNECTOR_URL" });
  }
  if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || !parsed.hostname) {
    throw Object.assign(new Error(`INVALID_${fieldName}`), { status: 400, code: "INVALID_CONNECTOR_URL" });
  }
  return trimmed.replace(/\/+$/, "");
}

function sanitizeConfig(raw?: Record<string, unknown>, existing?: Readonly<Record<string, string>>): Record<string, string> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { ...(existing ?? {}) };
  const out: Record<string, string> = {};
  if (existing?.discoveredTools) out.discoveredTools = existing.discoveredTools;
  for (const key of ["baseUrl", "channel", "owner"] as const) {
    const value = raw[key];
    if (typeof value === "string" && value.trim()) {
      out[key] = key === "baseUrl" ? assertHttpUrl(value, "BASE_URL") : value.trim().slice(0, 200);
    }
  }
  return out;
}

interface DiscoveredMcpTool {
  readonly name: string;
  readonly description?: string;
}

function parseDiscoveredTools(raw?: string): DiscoveredMcpTool[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object"))
      .filter(item => typeof item.name === "string" && item.name.trim().length > 0)
      .slice(0, 40)
      .map(item => ({
        name: String(item.name).trim(),
        ...(typeof item.description === "string" && item.description.trim()
          ? { description: item.description.trim().slice(0, 140) }
          : {}),
      }));
  } catch {
    return [];
  }
}

function extractNotionRichText(arr: unknown): string {
  if (!Array.isArray(arr)) return "";
  return arr
    .map(item => (item && typeof item === "object" ? (item as { plain_text?: unknown }).plain_text : ""))
    .filter((part): part is string => typeof part === "string")
    .join("");
}

function extractNotionTitle(item: Record<string, unknown>): string {
  const direct = extractNotionRichText(item.title);
  if (direct.trim()) return direct.trim();
  const props = item.properties;
  if (props && typeof props === "object" && !Array.isArray(props)) {
    for (const value of Object.values(props as Record<string, unknown>)) {
      if (!value || typeof value !== "object") continue;
      const prop = value as Record<string, unknown>;
      if (prop.type === "title") {
        const text = extractNotionRichText(prop.title);
        if (text.trim()) return text.trim();
      }
    }
  }
  return "Untitled";
}

function extractNotionBlocksText(data: unknown): string {
  const results = (data as { results?: Record<string, unknown>[] } | undefined)?.results;
  if (!Array.isArray(results)) return "";
  const lines: string[] = [];
  for (const block of results) {
    const type = typeof block.type === "string" ? block.type : "";
    const content = type ? (block[type] as Record<string, unknown> | undefined) : undefined;
    const text = content ? extractNotionRichText(content.rich_text).trim() : "";
    if (!text) continue;
    if (type === "heading_1") lines.push(`# ${text}`);
    else if (type === "heading_2") lines.push(`## ${text}`);
    else if (type === "heading_3") lines.push(`### ${text}`);
    else if (type === "bulleted_list_item") lines.push(`- ${text}`);
    else if (type === "numbered_list_item") lines.push(`1. ${text}`);
    else if (type === "to_do") lines.push(`- [${content?.checked ? "x" : " "}] ${text}`);
    else lines.push(text);
  }
  return lines.join("\n").slice(0, 7000);
}

function parseJsonRpcPayload(text: string, contentType: string | null): Record<string, unknown> | undefined {
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  if (contentType?.includes("text/event-stream") || trimmed.startsWith("event:") || trimmed.startsWith("data:")) {
    // Streamable HTTP MCP servers may wrap JSON-RPC responses in SSE frames.
    const frames = trimmed.split(/\r?\n\r?\n/);
    let lastJson: Record<string, unknown> | undefined;
    for (const frame of frames) {
      const dataLines = frame
        .split(/\r?\n/)
        .filter(line => line.startsWith("data:"))
        .map(line => line.slice(5).trim())
        .filter(Boolean);
      if (dataLines.length === 0) continue;
      const joined = dataLines.join("\n");
      if (joined === "[DONE]") continue;
      try {
        const parsed = JSON.parse(joined) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          lastJson = parsed as Record<string, unknown>;
        }
      } catch {
        // Ignore non-JSON SSE keepalives.
      }
    }
    return lastJson;
  }
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

export interface ConnectorManager {
  listViews(): Promise<PersonalConnectorView[]>;
  find(idOrType: string): PersonalConnectorRecord | undefined;
  upsert(input: {
    id?: string;
    type: PersonalConnectorType;
    name?: string;
    enabled?: boolean;
    config?: Record<string, unknown>;
    secret?: string;
  }): Promise<PersonalConnectorView>;
  update(id: string, patch: {
    name?: string;
    enabled?: boolean;
    config?: Record<string, unknown>;
    secret?: string | null;
  }): Promise<PersonalConnectorView>;
  remove(id: string): Promise<boolean>;
  test(id: string): Promise<{ ok: boolean; status: PersonalConnectorStatus; message: string; connector: PersonalConnectorView }>;
  call(idOrType: string, operation: string, params?: Record<string, unknown>): Promise<string>;
  getConnectedSummary(): string[];
}

export function createConnectorManager(options: {
  readonly store: PersonalStore;
  readonly configDirectory: () => string;
  readonly fetchImpl?: typeof fetch;
  readonly onChanged: () => void;
}): ConnectorManager {
  const doFetch = options.fetchImpl ?? fetch;

  async function toView(record: PersonalConnectorRecord): Promise<PersonalConnectorView> {
    const secret = await getProviderApiKey(options.configDirectory(), authKeyForConnector(record.id));
    const discoveredTools = parseDiscoveredTools(record.config.discoveredTools);
    const publicConfig: Record<string, string> = {};
    for (const [k, v] of Object.entries(record.config)) {
      if (k !== "discoveredTools") publicConfig[k] = v;
    }
    return {
      id: record.id,
      type: record.type,
      name: record.name,
      enabled: record.enabled,
      config: publicConfig,
      hasSecret: Boolean(secret),
      ...(secret ? { maskedSecret: maskApiKey(secret) } : {}),
      status: record.status,
      ...(record.statusMessage ? { statusMessage: record.statusMessage } : {}),
      ...(record.lastCheckedAt ? { lastCheckedAt: record.lastCheckedAt } : {}),
      ...(discoveredTools.length > 0 ? { discoveredTools } : {}),
    };
  }

  function findConnector(idOrType: string): PersonalConnectorRecord | undefined {
    const exact = options.store.getConnector(idOrType);
    if (exact) return exact;
    const lower = idOrType.trim().toLowerCase();
    return options.store.listConnectors().find(
      item => item.enabled && (item.type === lower || item.name.toLowerCase() === lower),
    );
  }

  async function fetchJson(url: string, init: RequestInit): Promise<{
    ok: boolean;
    status: number;
    data: unknown;
    text: string;
    headers: Headers;
  }> {
    const response = await doFetch(url, {
      ...init,
      signal: AbortSignal.timeout(15_000),
    });
    const text = await response.text();
    let data: unknown;
    try {
      data = JSON.parse(text);
    } catch {
      data = undefined;
    }
    return { ok: response.ok, status: response.status, data, text, headers: response.headers };
  }

  /** Spec-compliant MCP Streamable HTTP RPC call with initialize handshake & SSE response parsing. */
  async function mcpRpcCall(
    endpoint: string,
    secret: string | undefined,
    method: string,
    params: Record<string, unknown>,
  ): Promise<{ ok: boolean; status: number; result?: unknown; error?: string }> {
    const baseHeaders: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...(secret ? { Authorization: `Bearer ${secret}` } : {}),
    };

    let sessionId: string | undefined;
    // Try MCP initialize handshake first; if server is stateless and rejects initialize, proceed directly.
    const initRes = await doFetch(endpoint, {
      method: "POST",
      headers: baseHeaders,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: `init-${randomUUID().slice(0, 8)}`,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "alphacode-alfi", version: "1.0.0" },
        },
      }),
      signal: AbortSignal.timeout(15_000),
    }).catch(() => undefined);

    if (initRes?.ok) {
      sessionId = initRes.headers.get("mcp-session-id") ?? initRes.headers.get("Mcp-Session-Id") ?? undefined;
      await doFetch(endpoint, {
        method: "POST",
        headers: { ...baseHeaders, ...(sessionId ? { "Mcp-Session-Id": sessionId } : {}) },
        body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: {} }),
        signal: AbortSignal.timeout(5_000),
      }).catch(() => undefined);
    }

    const response = await doFetch(endpoint, {
      method: "POST",
      headers: { ...baseHeaders, ...(sessionId ? { "Mcp-Session-Id": sessionId } : {}) },
      body: JSON.stringify({ jsonrpc: "2.0", id: randomUUID(), method, params }),
      signal: AbortSignal.timeout(15_000),
    });
    const text = await response.text();
    const payload = parseJsonRpcPayload(text, response.headers.get("content-type"));
    if (!response.ok) {
      const rpcErr = (payload?.error as { message?: string } | undefined)?.message;
      return { ok: false, status: response.status, error: rpcErr || `HTTP ${response.status}` };
    }
    if (!payload) {
      return { ok: false, status: response.status, error: "MCP 服务返回了无法解析的非 JSON-RPC 响应" };
    }
    if (payload.error && typeof payload.error === "object") {
      const msg = (payload.error as { message?: string }).message ?? "JSON-RPC error";
      return { ok: false, status: response.status, error: msg };
    }
    return { ok: true, status: response.status, result: payload.result };
  }

  async function runTest(record: PersonalConnectorRecord, secret: string | undefined): Promise<{
    ok: boolean;
    message: string;
    configPatch?: Record<string, string>;
  }> {
    if (record.type === "github") {
      if (!secret) return { ok: false, message: "请先填写 GitHub Personal Access Token。" };
      const base = record.config.baseUrl || "https://api.github.com";
      const res = await fetchJson(`${base}/user`, {
        method: "GET",
        headers: {
          Authorization: `Bearer ${secret}`,
          Accept: "application/vnd.github+json",
          "User-Agent": "AlphaCode-Alfi",
        },
      });
      if (!res.ok) return { ok: false, message: `GitHub 验证失败 (HTTP ${res.status})` };
      const login = (res.data as { login?: string } | undefined)?.login;
      return { ok: true, message: login ? `已连接 GitHub (@${login})` : "已连接 GitHub" };
    }

    if (record.type === "notion") {
      if (!secret) return { ok: false, message: "请先填写 Notion Integration Token。" };
      const res = await fetchJson("https://api.notion.com/v1/users/me", {
        method: "GET",
        headers: {
          Authorization: `Bearer ${secret}`,
          "Notion-Version": "2022-06-28",
        },
      });
      if (!res.ok) return { ok: false, message: `Notion 验证失败 (HTTP ${res.status})` };
      const name = (res.data as { name?: string } | undefined)?.name;
      return { ok: true, message: name ? `已连接 Notion (${name})` : "已连接 Notion" };
    }

    if (record.type === "linear") {
      if (!secret) return { ok: false, message: "请先填写 Linear API Key。" };
      const res = await fetchJson("https://api.linear.app/graphql", {
        method: "POST",
        headers: {
          Authorization: secret,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ query: "query { viewer { id name } }" }),
      });
      if (!res.ok) return { ok: false, message: `Linear 验证失败 (HTTP ${res.status})` };
      const viewer = (res.data as { data?: { viewer?: { name?: string } } } | undefined)?.data?.viewer;
      if (!viewer) return { ok: false, message: "Linear API Key 无效" };
      return { ok: true, message: viewer.name ? `已连接 Linear (${viewer.name})` : "已连接 Linear" };
    }

    if (record.type === "webhook") {
      if (!secret) return { ok: false, message: "请先填写 Webhook URL。" };
      try {
        const parsed = assertHttpUrl(secret, "WEBHOOK_URL");
        const host = new URL(parsed).hostname;
        return { ok: true, message: `Webhook 就绪 (${host})` };
      } catch {
        return { ok: false, message: "Webhook URL 格式无效，需要以 https:// 或 http:// 开头。" };
      }
    }

    if (record.type === "mcp_http") {
      const endpoint = record.config.baseUrl;
      if (!endpoint) return { ok: false, message: "请先填写 MCP Server HTTP 地址。" };
      const res = await mcpRpcCall(endpoint, secret, "tools/list", {});
      if (!res.ok) return { ok: false, message: `MCP 连接失败：${res.error}` };
      const rawTools = (res.result as { tools?: Record<string, unknown>[] } | undefined)?.tools;
      const tools: DiscoveredMcpTool[] = Array.isArray(rawTools)
        ? rawTools
            .filter(item => typeof item?.name === "string" && item.name.trim())
            .slice(0, 40)
            .map(item => ({
              name: String(item.name).trim(),
              ...(typeof item.description === "string" && item.description.trim()
                ? { description: item.description.trim().slice(0, 140) }
                : {}),
            }))
        : [];
      return {
        ok: true,
        message: tools.length > 0 ? `已连接 MCP（发现 ${tools.length} 个工具）` : "已连接 MCP 服务",
        configPatch: { discoveredTools: JSON.stringify(tools) },
      };
    }

    return { ok: false, message: "不支持的连接器类型" };
  }

  async function executeOperation(
    record: PersonalConnectorRecord,
    secret: string | undefined,
    operation: string,
    params: Record<string, unknown>,
  ): Promise<string> {
    if (record.type === "github") {
      if (!secret) return JSON.stringify({ ok: false, error: "MISSING_SECRET" });
      const base = record.config.baseUrl || "https://api.github.com";
      const headers = {
        Authorization: `Bearer ${secret}`,
        Accept: "application/vnd.github+json",
        "User-Agent": "AlphaCode-Alfi",
      };
      if (operation === "list_notifications") {
        const res = await fetchJson(`${base}/notifications?per_page=15`, { method: "GET", headers });
        if (!res.ok) return JSON.stringify({ ok: false, status: res.status, error: res.text.slice(0, 300) });
        const list = Array.isArray(res.data)
          ? res.data.slice(0, 15).map((n: Record<string, unknown>) => ({
              repo: (n.repository as { full_name?: string } | undefined)?.full_name,
              reason: n.reason,
              title: (n.subject as { title?: string } | undefined)?.title,
              type: (n.subject as { type?: string } | undefined)?.type,
              unread: n.unread,
              updatedAt: n.updated_at,
            }))
          : [];
        return JSON.stringify({ ok: true, notifications: list });
      }
      if (operation === "list_prs" || operation === "list_issues" || operation === "search") {
        const query = typeof params.query === "string" && params.query.trim()
          ? params.query.trim()
          : operation === "list_prs"
            ? `is:pr is:open${record.config.owner ? ` user:${record.config.owner}` : ""}`
            : `is:issue is:open${record.config.owner ? ` user:${record.config.owner}` : ""}`;
        const res = await fetchJson(`${base}/search/issues?q=${encodeURIComponent(query)}&per_page=15`, { method: "GET", headers });
        if (!res.ok) return JSON.stringify({ ok: false, status: res.status, error: res.text.slice(0, 300) });
        const items = ((res.data as { items?: Record<string, unknown>[] } | undefined)?.items ?? []).slice(0, 15).map(item => ({
          number: item.number,
          title: item.title,
          state: item.state,
          url: item.html_url,
          updatedAt: item.updated_at,
        }));
        return JSON.stringify({ ok: true, items });
      }
      return JSON.stringify({ ok: false, error: `UNSUPPORTED_OPERATION: ${operation}` });
    }

    if (record.type === "notion") {
      if (!secret) return JSON.stringify({ ok: false, error: "MISSING_SECRET" });
      const headers = {
        Authorization: `Bearer ${secret}`,
        "Notion-Version": "2022-06-28",
        "Content-Type": "application/json",
      };
      if (operation === "search") {
        const query = typeof params.query === "string" ? params.query : "";
        const res = await fetchJson("https://api.notion.com/v1/search", {
          method: "POST",
          headers,
          body: JSON.stringify({ query, page_size: 12 }),
        });
        if (!res.ok) return JSON.stringify({ ok: false, status: res.status, error: res.text.slice(0, 300) });
        const results = ((res.data as { results?: Record<string, unknown>[] } | undefined)?.results ?? []).map(item => ({
          id: item.id,
          object: item.object,
          title: extractNotionTitle(item),
          url: item.url,
          lastEdited: item.last_edited_time,
        }));
        return JSON.stringify({ ok: true, results });
      }
      if (operation === "read_page") {
        const pageId = typeof params.pageId === "string" ? params.pageId.trim() : "";
        if (!pageId) return JSON.stringify({ ok: false, error: "PAGE_ID_REQUIRED" });
        const res = await fetchJson(`https://api.notion.com/v1/blocks/${encodeURIComponent(pageId)}/children?page_size=50`, {
          method: "GET",
          headers,
        });
        if (!res.ok) return JSON.stringify({ ok: false, status: res.status, error: res.text.slice(0, 300) });
        const content = extractNotionBlocksText(res.data);
        return JSON.stringify({ ok: true, pageId, content: content || "(页面暂无文本内容)" });
      }
      if (operation === "create_page") {
        const parentPageId = typeof params.parentPageId === "string" ? params.parentPageId.trim() : "";
        const title = typeof params.title === "string" ? params.title.trim() : "";
        const content = typeof params.content === "string" ? params.content.trim() : "";
        if (!parentPageId || !title) {
          return JSON.stringify({ ok: false, error: "PARENT_PAGE_ID_AND_TITLE_REQUIRED" });
        }
        const children = content
          ? content.split(/\n+/).slice(0, 30).map(line => ({
              object: "block",
              type: "paragraph",
              paragraph: { rich_text: [{ type: "text", text: { content: line.slice(0, 1800) } }] },
            }))
          : [];
        const res = await fetchJson("https://api.notion.com/v1/pages", {
          method: "POST",
          headers,
          body: JSON.stringify({
            parent: { page_id: parentPageId },
            properties: { title: { title: [{ text: { content: title.slice(0, 200) } }] } },
            ...(children.length > 0 ? { children } : {}),
          }),
        });
        if (!res.ok) return JSON.stringify({ ok: false, status: res.status, error: res.text.slice(0, 300) });
        const created = res.data as { id?: string; url?: string } | undefined;
        return JSON.stringify({ ok: true, id: created?.id, url: created?.url });
      }
      return JSON.stringify({ ok: false, error: `UNSUPPORTED_OPERATION: ${operation}` });
    }

    if (record.type === "linear") {
      if (!secret) return JSON.stringify({ ok: false, error: "MISSING_SECRET" });
      const query = operation === "search_issues" && typeof params.query === "string"
        ? {
            query: `query($q: String!) { issueSearch(query: $q, first: 15) { nodes { identifier title state { name } url priority } } }`,
            variables: { q: params.query },
          }
        : {
            query: "query { viewer { assignedIssues(first: 15) { nodes { identifier title state { name } url priority } } } }",
          };
      const res = await fetchJson("https://api.linear.app/graphql", {
        method: "POST",
        headers: { Authorization: secret, "Content-Type": "application/json" },
        body: JSON.stringify(query),
      });
      if (!res.ok) return JSON.stringify({ ok: false, status: res.status, error: res.text.slice(0, 300) });
      return JSON.stringify({ ok: true, data: res.data }).slice(0, 8000);
    }

    if (record.type === "webhook") {
      if (!secret) return JSON.stringify({ ok: false, error: "MISSING_SECRET" });
      if (operation !== "send_message") return JSON.stringify({ ok: false, error: `UNSUPPORTED_OPERATION: ${operation}` });
      const text = typeof params.text === "string" ? params.text.trim() : "";
      if (!text) return JSON.stringify({ ok: false, error: "TEXT_REQUIRED" });
      const url = assertHttpUrl(secret, "WEBHOOK_URL");
      const isFeishu = /feishu\.cn|larksuite\.com/i.test(url);
      const isDingTalk = /dingtalk\.com/i.test(url);
      const body = isFeishu
        ? { msg_type: "text", content: { text } }
        : isDingTalk
          ? { msgtype: "text", text: { content: text } }
          : { text, content: text };
      const res = await fetchJson(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      if (!res.ok) return JSON.stringify({ ok: false, status: res.status, error: res.text.slice(0, 300) });
      return JSON.stringify({ ok: true, delivered: true });
    }

    if (record.type === "mcp_http") {
      const endpoint = record.config.baseUrl;
      if (!endpoint) return JSON.stringify({ ok: false, error: "BASE_URL_REQUIRED" });
      if (operation === "list_tools") {
        const res = await mcpRpcCall(endpoint, secret, "tools/list", {});
        if (!res.ok) return JSON.stringify({ ok: false, error: res.error });
        return JSON.stringify({ ok: true, result: res.result }).slice(0, 8000);
      }
      const toolName = typeof params.tool === "string" && params.tool.trim() ? params.tool.trim() : operation;
      const toolArgs = params.arguments && typeof params.arguments === "object" && !Array.isArray(params.arguments)
        ? params.arguments as Record<string, unknown>
        : {};
      const res = await mcpRpcCall(endpoint, secret, "tools/call", { name: toolName, arguments: toolArgs });
      if (!res.ok) return JSON.stringify({ ok: false, error: res.error });
      return JSON.stringify({ ok: true, result: res.result }).slice(0, 8000);
    }

    return JSON.stringify({ ok: false, error: "UNSUPPORTED_CONNECTOR" });
  }

  return {
    find: findConnector,

    async listViews() {
      const records = options.store.listConnectors();
      return Promise.all(records.map(toView));
    },

    async upsert(input) {
      const catalog = CONNECTOR_CATALOG.find(item => item.type === input.type);
      if (!catalog) throw Object.assign(new Error("INVALID_CONNECTOR_TYPE"), { status: 400, code: "INVALID_CONNECTOR_TYPE" });
      const id = input.id?.trim() || (input.type === "mcp_http" ? `mcp-${randomUUID().slice(0, 8)}` : input.type);
      const existing = options.store.getConnector(id);
      const now = new Date().toISOString();
      const config = sanitizeConfig(input.config, existing?.config);
      if (input.type === "mcp_http" && !config.baseUrl) {
        throw Object.assign(new Error("BASE_URL_REQUIRED"), { status: 400, code: "INVALID_CONNECTOR_URL" });
      }
      if (input.secret !== undefined && input.secret.trim()) {
        const trimmedSecret = input.secret.trim();
        if (input.type === "webhook") assertHttpUrl(trimmedSecret, "WEBHOOK_URL");
        await setProviderApiKey(options.configDirectory(), authKeyForConnector(id), trimmedSecret);
      }
      const hasSecret = Boolean(await getProviderApiKey(options.configDirectory(), authKeyForConnector(id)));
      if (catalog.secretRequired && !hasSecret) {
        throw Object.assign(new Error("CONNECTOR_SECRET_REQUIRED"), { status: 400, code: "CONNECTOR_SECRET_REQUIRED" });
      }
      const record: PersonalConnectorRecord = {
        id,
        type: input.type,
        name: input.name?.trim().slice(0, 80) || existing?.name || catalog.defaultName,
        enabled: input.enabled ?? existing?.enabled ?? true,
        config,
        status: existing?.status ?? (hasSecret || !catalog.secretRequired ? "connected" : "disconnected"),
        statusMessage: existing?.statusMessage,
        lastCheckedAt: existing?.lastCheckedAt,
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
      };
      const saved = options.store.upsertConnector(record);
      options.onChanged();
      return toView(saved);
    },

    async update(id, patch) {
      const existing = options.store.getConnector(id);
      if (!existing) throw Object.assign(new Error("CONNECTOR_NOT_FOUND"), { status: 404, code: "CONNECTOR_NOT_FOUND" });
      if (patch.secret === null) {
        await deleteProviderApiKey(options.configDirectory(), authKeyForConnector(id));
      } else if (typeof patch.secret === "string" && patch.secret.trim()) {
        const trimmedSecret = patch.secret.trim();
        if (existing.type === "webhook") assertHttpUrl(trimmedSecret, "WEBHOOK_URL");
        await setProviderApiKey(options.configDirectory(), authKeyForConnector(id), trimmedSecret);
      }
      const saved = options.store.upsertConnector({
        ...existing,
        name: patch.name?.trim().slice(0, 80) || existing.name,
        enabled: patch.enabled ?? existing.enabled,
        config: patch.config ? sanitizeConfig(patch.config, existing.config) : existing.config,
        updatedAt: new Date().toISOString(),
      });
      options.onChanged();
      return toView(saved);
    },

    async remove(id) {
      await deleteProviderApiKey(options.configDirectory(), authKeyForConnector(id));
      const deleted = options.store.deleteConnector(id);
      if (deleted) options.onChanged();
      return deleted;
    },

    async test(id) {
      const existing = options.store.getConnector(id);
      if (!existing) throw Object.assign(new Error("CONNECTOR_NOT_FOUND"), { status: 404, code: "CONNECTOR_NOT_FOUND" });
      const secret = await getProviderApiKey(options.configDirectory(), authKeyForConnector(id));
      const now = new Date().toISOString();
      let ok: boolean;
      let message: string;
      let configPatch: Record<string, string> | undefined;
      try {
        const result = await runTest(existing, secret);
        ok = result.ok;
        message = result.message;
        configPatch = result.configPatch;
      } catch (error) {
        ok = false;
        message = error instanceof Error ? error.message : String(error);
      }
      const status: PersonalConnectorStatus = ok ? "connected" : "error";
      const updated = options.store.upsertConnector({
        ...existing,
        config: configPatch ? { ...existing.config, ...configPatch } : existing.config,
        status,
        statusMessage: message,
        lastCheckedAt: now,
        updatedAt: now,
      });
      options.onChanged();
      return { ok, status, message, connector: await toView(updated) };
    },

    async call(idOrType, operation, params = {}) {
      const record = findConnector(idOrType);
      if (!record) {
        return JSON.stringify({ ok: false, error: "CONNECTOR_NOT_FOUND", available: options.store.listConnectors().map(c => ({ id: c.id, type: c.type, name: c.name, enabled: c.enabled })) });
      }
      if (!record.enabled) {
        return JSON.stringify({ ok: false, error: "CONNECTOR_DISABLED", connectorId: record.id });
      }
      const secret = await getProviderApiKey(options.configDirectory(), authKeyForConnector(record.id));
      try {
        return await executeOperation(record, secret, operation, params);
      } catch (error) {
        return JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) });
      }
    },

    getConnectedSummary() {
      return options.store
        .listConnectors()
        .filter(item => item.enabled)
        .map(item => {
          const tools = parseDiscoveredTools(item.config.discoveredTools);
          const toolHint = tools.length > 0 ? `, tools=[${tools.slice(0, 8).map(t => t.name).join(", ")}]` : "";
          return `${item.name} (${item.id}, type=${item.type}${toolHint})`;
        });
    },
  };
}
