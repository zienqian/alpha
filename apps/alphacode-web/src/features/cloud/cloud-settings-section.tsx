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
    <section className="space-y-4">
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2">
          <Cloud className="size-4 text-primary" />
          <h2 className="text-sm font-semibold text-foreground">Cloud Control Plane & Nodes</h2>
        </div>
        <div className="flex items-center gap-2">
          <Button variant="ghost" size="sm" onClick={() => void loadAll()} disabled={loading}>
            <RefreshCw className="mr-1 size-3.5" />
            Refresh
          </Button>
          <Button variant="outline" size="sm" onClick={() => setCloudToken(null)}>
            <LogOut className="mr-1 size-3.5" />
            Sign Out
          </Button>
        </div>
      </div>

      <div className="rounded-xl border border-border bg-card p-4 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
          <div>
            <span className="text-muted-foreground">Account: </span>
            <span className="font-medium text-foreground">{userEmail || "Authenticated"}</span>
          </div>
          {usage && (
            <div className="text-muted-foreground">
              Today ({usage.date_utc}):{" "}
              <span className="font-medium text-foreground">{usage.total_tokens.toLocaleString()} tokens</span>
              {usage.daily_token_budget > 0 && ` / ${usage.daily_token_budget.toLocaleString()}`}
            </div>
          )}
        </div>

        <div className="h-px bg-border" />

        {/* Pair handsd node */}
        <div className="space-y-2">
          <div className="text-xs font-medium text-foreground">Pair Local or Sandbox Execution Node (`handsd`)</div>
          <div className="flex gap-2">
            <Input
              value={pairCode}
              onChange={e => setPairCode(e.target.value)}
              placeholder="Enter 8-char code (e.g. K7M2-9PXQ)"
              className="h-8 text-xs"
            />
            <Button size="sm" onClick={() => void approvePairing()}>
              Approve Pairing
            </Button>
          </div>
          {message && <p className="text-xs text-primary">{message}</p>}
        </div>

        {/* Paired Nodes List */}
        <div className="space-y-2">
          <div className="text-xs font-medium text-foreground">Connected Nodes & Workspaces ({nodes.length})</div>
          {nodes.length === 0 ? (
            <p className="text-xs text-muted-foreground">
              No nodes paired yet. Run <code>handsd init</code> &amp; <code>handsd pair</code> to connect a workspace.
            </p>
          ) : (
            <div className="space-y-2">
              {nodes.map(node => (
                <div key={node.id} className="rounded-lg border border-border p-3 space-y-2">
                  <div className="flex items-center justify-between">
                    <div className="flex items-center gap-2 text-xs">
                      <Laptop className="size-3.5 text-muted-foreground" />
                      <span className="font-medium text-foreground">{node.name}</span>
                      <span className="text-muted-foreground">
                        ({node.os}/{node.arch})
                      </span>
                      <span
                        className={`rounded-full px-2 py-0.5 text-[10px] font-medium ${
                          node.status === "online"
                            ? "bg-emerald-500/15 text-emerald-600 dark:text-emerald-400"
                            : "bg-muted text-muted-foreground"
                        }`}
                      >
                        {node.status}
                      </span>
                    </div>
                    <Button variant="ghost" size="sm" onClick={() => void revokeNode(node.id)}>
                      <Trash2 className="size-3.5 text-destructive" />
                    </Button>
                  </div>
                  {node.workspaces?.map(ws => (
                    <div key={ws.id} className="flex items-center justify-between rounded-md bg-muted/40 px-2.5 py-1.5 text-xs">
                      <span className="font-mono text-foreground">{ws.alias}</span>
                      <Select value={ws.permission_mode} onValueChange={v => void updateWorkspaceMode(ws.id, v)}>
                        <SelectTrigger className="h-7 w-28 text-xs">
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

        <div className="h-px bg-border" />

        {/* API Keys */}
        <div className="space-y-2">
          <div className="flex items-center gap-1.5 text-xs font-medium text-foreground">
            <KeyRound className="size-3.5 text-muted-foreground" />
            Cloud API Keys ({apiKeys.length})
          </div>
          <div className="flex gap-2">
            <Input
              value={keyName}
              onChange={e => setKeyName(e.target.value)}
              placeholder="Key name (e.g. CLI / CI)"
              className="h-8 text-xs"
            />
            <Button size="sm" variant="secondary" onClick={() => void createKey()}>
              <Plus className="mr-1 size-3.5" />
              Create
            </Button>
          </div>
          {newlyCreatedKey && (
            <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 p-2 text-xs font-mono break-all">
              Save this key now (shown once): {newlyCreatedKey}
            </div>
          )}
          {apiKeys.length > 0 && (
            <div className="space-y-1">
              {apiKeys.map(k => (
                <div key={k.id} className="flex items-center justify-between rounded-md bg-muted/40 px-2.5 py-1.5 text-xs">
                  <span>
                    <span className="font-medium text-foreground">{k.name}</span>{" "}
                    <span className="font-mono text-muted-foreground">({k.prefix}...)</span>
                  </span>
                  <Button variant="ghost" size="sm" onClick={() => void revokeKey(k.id)}>
                    <Trash2 className="size-3.5 text-destructive" />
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
