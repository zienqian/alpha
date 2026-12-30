import { useCallback, useEffect, useState } from "react";
import { Cloud, KeyRound, Laptop, LogOut, Plus, RefreshCw, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useTranslation } from "@/i18n/react";
import { cn } from "@/lib/utils";
import { isCloudMode, setCloudToken } from "./cloud-auth";

interface CloudWorkspace {
  id: string;
  alias: string;
  remote_id: string;
  read_only: boolean;
  permission_mode: "ask" | "auto" | "full";
}

interface CloudNode {
  id: string;
  name: string;
  kind: string;
  os: string;
  arch: string;
  status: string;
  workspaces: CloudWorkspace[];
}

interface CloudAPIKey {
  id: string;
  name: string;
  prefix: string;
  created_at: string;
}

interface CloudUsage {
  date_utc: string;
  input_tokens: number;
  output_tokens: number;
  total_tokens: number;
  daily_token_budget: number;
}

async function fetchCloudOverview() {
  const [meRes, nodesRes, keysRes, usageRes] = await Promise.all([
    fetch("/api/v1/auth/me").then(r => r.json()).catch(() => null),
    fetch("/api/v1/nodes").then(r => r.json()).catch(() => null),
    fetch("/api/v1/api-keys").then(r => r.json()).catch(() => null),
    fetch("/api/v1/usage/summary").then(r => r.json()).catch(() => null),
  ]);
  return {
    email: typeof meRes?.data?.email === "string" ? meRes.data.email : null,
    nodes: Array.isArray(nodesRes?.data?.items) ? (nodesRes.data.items as CloudNode[]) : null,
    apiKeys: Array.isArray(keysRes?.data?.items) ? (keysRes.data.items as CloudAPIKey[]) : null,
    usage: (usageRes?.data as CloudUsage | undefined) ?? null,
  };
}

export function CloudSettingsSection() {
  const { t } = useTranslation();
  const [nodes, setNodes] = useState<CloudNode[]>([]);
  const [apiKeys, setApiKeys] = useState<CloudAPIKey[]>([]);
  const [usage, setUsage] = useState<CloudUsage | null>(null);
  const [userEmail, setUserEmail] = useState<string>("");
  const [pairCode, setPairCode] = useState("");
  const [keyName, setKeyName] = useState("");
  const [newlyCreatedKey, setNewlyCreatedKey] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [loading, setLoading] = useState(() => isCloudMode());

  const applyOverview = useCallback((overview: Awaited<ReturnType<typeof fetchCloudOverview>>) => {
    if (overview.email) setUserEmail(overview.email);
    if (overview.nodes) setNodes(overview.nodes);
    if (overview.apiKeys) setApiKeys(overview.apiKeys);
    if (overview.usage) setUsage(overview.usage);
  }, []);

  const loadAll = useCallback(async () => {
    if (!isCloudMode()) return;
    setLoading(true);
    try {
      applyOverview(await fetchCloudOverview());
    } finally {
      setLoading(false);
    }
  }, [applyOverview]);

  useEffect(() => {
    if (!isCloudMode()) return;
    let active = true;
    void fetchCloudOverview()
      .then(overview => {
        if (active) applyOverview(overview);
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => { active = false; };
  }, [applyOverview]);

  if (!isCloudMode()) return null;

  const approvePairing = async () => {
    if (!pairCode.trim()) return;
    setMessage(null);
    const resp = await fetch("/api/v1/nodes/pair/approve", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ user_code: pairCode.trim().toUpperCase() }),
    });
    const json = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      setMessage(json?.error?.message || t("settings:cloud.pairingFailed"));
      return;
    }
    setPairCode("");
    setMessage(t("settings:cloud.pairedSuccess"));
    void loadAll();
  };

  const revokeNode = async (id: string) => {
    await fetch(`/api/v1/nodes/${encodeURIComponent(id)}`, { method: "DELETE" });
    void loadAll();
  };

  const updateWorkspaceMode = async (wsId: string, mode: string) => {
    await fetch(`/api/v1/workspaces/${encodeURIComponent(wsId)}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ permission_mode: mode }),
    });
    void loadAll();
  };

  const createKey = async () => {
    if (!keyName.trim()) return;
    const resp = await fetch("/api/v1/api-keys", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: keyName.trim() }),
    });
    const json = await resp.json().catch(() => ({}));
    if (resp.ok && json?.data?.raw_key) {
      setNewlyCreatedKey(json.data.raw_key);
      setKeyName("");
      void loadAll();
    }
  };

  const revokeKey = async (id: string) => {
    await fetch(`/api/v1/api-keys/${encodeURIComponent(id)}`, { method: "DELETE" });
    void loadAll();
  };

  return (
    <section aria-labelledby="settings-cloud" className="min-w-0">
      <div className="mb-2.5 flex items-center justify-between gap-3">
        <h2
          id="settings-cloud"
          className="text-[0.9375rem] leading-6 font-semibold tracking-[-0.01em] text-foreground"
        >
          {t("settings:cloud.sectionTitle")}
        </h2>
        <div className="flex items-center gap-1.5">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-7 gap-1.5 rounded-full px-2.5 text-xs text-muted-foreground hover:text-foreground"
            onClick={() => void loadAll()}
            disabled={loading}
          >
            <RefreshCw className={cn("size-3.5", loading && "motion-safe:animate-spin")} aria-hidden="true" />
            {t("settings:cloud.refresh")}
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-7 gap-1.5 rounded-full px-3 text-xs"
            onClick={() => setCloudToken(null)}
          >
            <LogOut className="size-3.5" aria-hidden="true" />
            {t("settings:cloud.signOut")}
          </Button>
        </div>
      </div>

      <div className="divide-y divide-separator overflow-hidden rounded-2xl border border-border bg-card">
        <div className="flex flex-col gap-3 p-4 sm:flex-row sm:items-center sm:justify-between sm:p-5">
          <div className="flex min-w-0 items-start gap-3">
            <span
              aria-hidden="true"
              className="flex size-8 shrink-0 items-center justify-center rounded-xl border border-border/80 bg-background text-muted-foreground shadow-[0_1px_2px_oklch(0_0_0/0.03)] dark:bg-card"
            >
              <Cloud className="size-4" />
            </span>
            <div className="min-w-0 space-y-0.5">
              <p className="text-[0.8125rem] leading-[1.4] font-medium text-foreground">
                {userEmail || t("settings:cloud.authenticatedFallback")}
              </p>
              {usage && (
                <p className="text-xs leading-[1.5] text-muted-foreground tabular-nums">
                  {t("settings:cloud.todayUsage", { date: usage.date_utc })}{" "}
                  <span className="font-medium text-foreground">
                    {t("settings:cloud.tokensCount", { total: usage.total_tokens.toLocaleString() })}
                  </span>
                  {usage.daily_token_budget > 0 && t("settings:cloud.tokensBudgetSuffix", { budget: usage.daily_token_budget.toLocaleString() })}
                </p>
              )}
            </div>
          </div>
        </div>

        {/* Pair handsd node */}
        <div className="space-y-2.5 p-4 sm:p-5">
          <label htmlFor="cloud-pair-code" className="block text-xs font-medium text-foreground">
            {t("settings:cloud.pairNodeLabel", { tool: "handsd" })}
          </label>
          <div className="flex flex-col gap-2 sm:flex-row">
            <Input
              id="cloud-pair-code"
              value={pairCode}
              onChange={e => setPairCode(e.target.value)}
              placeholder={t("settings:cloud.pairCodePlaceholder")}
              className="h-9 rounded-lg font-mono text-xs"
            />
            <Button
              type="button"
              size="sm"
              className="h-9 shrink-0 rounded-full px-4 text-xs"
              onClick={() => void approvePairing()}
            >
              {t("settings:cloud.approvePairing")}
            </Button>
          </div>
          {message && (
            <p role="status" className="text-xs text-muted-foreground">
              {message}
            </p>
          )}
        </div>

        {/* Paired Nodes List */}
        <div className="space-y-2.5 p-4 sm:p-5">
          <div className="text-xs font-medium text-foreground">
            {t("settings:cloud.connectedNodesHeading", { count: nodes.length })}
          </div>
          {nodes.length === 0 ? (
            <p className="text-xs leading-[1.5] text-muted-foreground">
              {t("settings:cloud.noNodesHint", { initCmd: "handsd init", pairCmd: "handsd pair" })}
            </p>
          ) : (
            <div className="space-y-2">
              {nodes.map(node => (
                <div key={node.id} className="space-y-2 rounded-xl border border-border/80 bg-surface-sunken p-3 dark:bg-muted/20">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex min-w-0 flex-wrap items-center gap-2 text-xs">
                      <Laptop className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                      <span className="truncate font-medium text-foreground">{node.name}</span>
                      <span className="font-mono text-[0.6875rem] text-muted-foreground">
                        {node.os}/{node.arch}
                      </span>
                      <span
                        className={cn(
                          "inline-flex items-center rounded-full border px-2 py-0.5 text-[0.6875rem] font-medium",
                          node.status === "online"
                            ? "border-status-success-border bg-status-success-bg text-status-success"
                            : "border-border bg-muted text-muted-foreground",
                        )}
                      >
                        {node.status}
                      </span>
                    </div>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-sm"
                      aria-label={t("settings:cloud.revokeNodeAria", { name: node.name })}
                      className="rounded-full text-muted-foreground hover:text-status-danger"
                      onClick={() => void revokeNode(node.id)}
                    >
                      <Trash2 className="size-3.5" aria-hidden="true" />
                    </Button>
                  </div>
                  {node.workspaces?.map(ws => (
                    <div
                      key={ws.id}
                      className="flex items-center justify-between gap-2 rounded-lg border border-border/70 bg-background px-2.5 py-1.5 text-xs dark:bg-card"
                    >
                      <span className="truncate font-mono text-foreground">{ws.alias}</span>
                      <Select value={ws.permission_mode} onValueChange={v => void updateWorkspaceMode(ws.id, v)}>
                        <SelectTrigger className="h-7 w-28 rounded-md text-xs">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="ask">{t("settings:permissions.ask.short")}</SelectItem>
                          <SelectItem value="auto">{t("settings:permissions.auto.short")}</SelectItem>
                          <SelectItem value="full">{t("settings:permissions.full.short")}</SelectItem>
                        </SelectContent>
                      </Select>
                    </div>
                  ))}
                </div>
              ))}
            </div>
          )}
        </div>

        {/* API Keys */}
        <div className="space-y-2.5 p-4 sm:p-5">
          <div className="flex items-center gap-1.5 text-xs font-medium text-foreground">
            <KeyRound className="size-3.5 text-muted-foreground" aria-hidden="true" />
            <label htmlFor="cloud-api-key-name">{t("settings:cloud.apiKeysHeading", { count: apiKeys.length })}</label>
          </div>
          <div className="flex flex-col gap-2 sm:flex-row">
            <Input
              id="cloud-api-key-name"
              value={keyName}
              onChange={e => setKeyName(e.target.value)}
              placeholder={t("settings:cloud.apiKeyNamePlaceholder")}
              className="h-9 rounded-lg text-xs"
            />
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="h-9 shrink-0 gap-1.5 rounded-full px-3.5 text-xs"
              onClick={() => void createKey()}
            >
              <Plus className="size-3.5" aria-hidden="true" />
              {t("settings:cloud.createKey")}
            </Button>
          </div>
          {newlyCreatedKey && (
            <div
              role="status"
              className="rounded-xl border border-status-warning-border bg-status-warning-bg px-3 py-2 font-mono text-xs break-all text-status-warning"
            >
              {t("settings:cloud.saveKeyOnce", { key: newlyCreatedKey })}
            </div>
          )}
          {apiKeys.length > 0 && (
            <div className="space-y-1.5">
              {apiKeys.map(k => (
                <div
                  key={k.id}
                  className="flex items-center justify-between gap-2 rounded-xl border border-border/80 bg-surface-sunken px-3 py-2 text-xs dark:bg-muted/20"
                >
                  <span className="min-w-0 truncate">
                    <span className="font-medium text-foreground">{k.name}</span>{" "}
                    <span className="font-mono text-muted-foreground">
                      {t("settings:cloud.keyPrefixMasked", { prefix: k.prefix })}
                    </span>
                  </span>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    aria-label={t("settings:cloud.revokeKeyAria", { name: k.name })}
                    className="rounded-full text-muted-foreground hover:text-status-danger"
                    onClick={() => void revokeKey(k.id)}
                  >
                    <Trash2 className="size-3.5" aria-hidden="true" />
                  </Button>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </section>
  );
}
