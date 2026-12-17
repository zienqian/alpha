import { useCallback, useEffect, useState } from "react";
import { Cloud, KeyRound, Laptop, LogOut, Plus, RefreshCw, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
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

export function CloudSettingsSection() {
  const [nodes, setNodes] = useState<CloudNode[]>([]);
  const [apiKeys, setApiKeys] = useState<CloudAPIKey[]>([]);
  const [usage, setUsage] = useState<CloudUsage | null>(null);
  const [userEmail, setUserEmail] = useState<string>("");
  const [pairCode, setPairCode] = useState("");
  const [keyName, setKeyName] = useState("");
  const [newlyCreatedKey, setNewlyCreatedKey] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  const loadAll = useCallback(async () => {
    if (!isCloudMode()) return;
    setLoading(true);
    try {
      const [meRes, nodesRes, keysRes, usageRes] = await Promise.all([
        fetch("/api/v1/auth/me").then(r => r.json()).catch(() => null),
        fetch("/api/v1/nodes").then(r => r.json()).catch(() => null),
        fetch("/api/v1/api-keys").then(r => r.json()).catch(() => null),
        fetch("/api/v1/usage/summary").then(r => r.json()).catch(() => null),
      ]);
      if (meRes?.data?.email) setUserEmail(meRes.data.email);
      if (Array.isArray(nodesRes?.data?.items)) setNodes(nodesRes.data.items);
      if (Array.isArray(keysRes?.data?.items)) setApiKeys(keysRes.data.items);
      if (usageRes?.data) setUsage(usageRes.data);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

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
      setMessage(json?.error?.message || "Pairing failed");
      return;
    }
    setPairCode("");
    setMessage("Device paired successfully!");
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
    <section aria-labelledby="settings-cloud" className="mt-8">
      <div className="mb-2.5 flex items-center justify-between gap-3 px-0.5">
        <h2
          id="settings-cloud"
          className="text-[0.6875rem] font-medium tracking-[0.04em] text-muted-foreground uppercase"
        >
          Cloud Control Plane &amp; Nodes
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
            <RefreshCw className={`size-3.5 ${loading ? "motion-safe:animate-spin" : ""}`} aria-hidden="true" />
            Refresh
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-7 gap-1.5 rounded-full px-3 text-xs"
            onClick={() => setCloudToken(null)}
          >
            <LogOut className="size-3.5" aria-hidden="true" />
            Sign Out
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
                {userEmail || "Authenticated"}
              </p>
              {usage && (
                <p className="text-xs leading-[1.5] text-muted-foreground tabular-nums">
                  Today ({usage.date_utc}):{" "}
                  <span className="font-medium text-foreground">{usage.total_tokens.toLocaleString()} tokens</span>
                  {usage.daily_token_budget > 0 && ` / ${usage.daily_token_budget.toLocaleString()}`}
                </p>
              )}
            </div>
          </div>
        </div>

        {/* Pair handsd node */}
        <div className="space-y-2.5 p-4 sm:p-5">
          <label htmlFor="cloud-pair-code" className="block text-xs font-medium text-foreground">
            Pair Local or Sandbox Execution Node (<code className="font-mono">handsd</code>)
          </label>
          <div className="flex flex-col gap-2 sm:flex-row">
            <Input
              id="cloud-pair-code"
              value={pairCode}
              onChange={e => setPairCode(e.target.value)}
              placeholder="Enter 8-char code (e.g. K7M2-9PXQ)"
              className="h-9 rounded-lg font-mono text-xs"
            />
            <Button
              type="button"
              size="sm"
              className="h-9 shrink-0 rounded-full px-4 text-xs"
              onClick={() => void approvePairing()}
            >
              Approve Pairing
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
            Connected Nodes &amp; Workspaces ({nodes.length})
          </div>
          {nodes.length === 0 ? (
            <p className="text-xs leading-[1.5] text-muted-foreground">
              No nodes paired yet. Run <code className="font-mono text-foreground/85">handsd init</code> &amp;{" "}
              <code className="font-mono text-foreground/85">handsd pair</code> to connect a workspace.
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
                        className={`inline-flex items-center rounded-full border px-2 py-0.5 text-[0.6875rem] font-medium ${
                          node.status === "online"
                            ? "border-status-success-border bg-status-success-bg text-status-success"
                            : "border-border bg-muted text-muted-foreground"
                        }`}
                      >
                        {node.status}
                      </span>
                    </div>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-sm"
                      aria-label={`Revoke node ${node.name}`}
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
                          <SelectItem value="ask">ask</SelectItem>
                          <SelectItem value="auto">auto</SelectItem>
                          <SelectItem value="full">full</SelectItem>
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
            <label htmlFor="cloud-api-key-name">Cloud API Keys ({apiKeys.length})</label>
          </div>
          <div className="flex flex-col gap-2 sm:flex-row">
            <Input
              id="cloud-api-key-name"
              value={keyName}
              onChange={e => setKeyName(e.target.value)}
              placeholder="Key name (e.g. CLI / CI)"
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
              Create
            </Button>
          </div>
          {newlyCreatedKey && (
            <div
              role="status"
              className="rounded-xl border border-status-warning-border bg-status-warning-bg px-3 py-2 font-mono text-xs break-all text-status-warning"
            >
              Save this key now (shown once): {newlyCreatedKey}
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
                    <span className="font-mono text-muted-foreground">({k.prefix}...)</span>
                  </span>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    aria-label={`Revoke API key ${k.name}`}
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
