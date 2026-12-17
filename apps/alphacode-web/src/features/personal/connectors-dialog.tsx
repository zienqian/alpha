import { useEffect, useId, useRef, useState } from "react";
import { BookOpen, CheckCircle2, CircleAlert, GitBranch, Layers, LoaderCircle, Plus, Plug, RefreshCw, Webhook } from "lucide-react";
import { useTranslation } from "@/i18n/react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { SessionApiError } from "@/features/sessions/api";
import { cn } from "@/lib/utils";
import {
  deleteAlfiConnector,
  fetchAlfiConnectors,
  saveAlfiConnector,
  testAlfiConnector,
  updateAlfiConnector,
  type PersonalConnectorType,
  type PersonalConnectorView,
} from "./api";

interface ConnectorPreset {
  readonly type: PersonalConnectorType;
  readonly label: string;
  readonly secretRequired: boolean;
  readonly descKey:
    | "workspace:alfiConnectorGithubDesc"
    | "workspace:alfiConnectorNotionDesc"
    | "workspace:alfiConnectorLinearDesc"
    | "workspace:alfiConnectorWebhookDesc"
    | "workspace:alfiConnectorMcpDesc";
  readonly Icon: typeof GitBranch;
}

const PRESETS: readonly ConnectorPreset[] = [
  { type: "github", label: "GitHub", secretRequired: true, descKey: "workspace:alfiConnectorGithubDesc", Icon: GitBranch },
  { type: "notion", label: "Notion", secretRequired: true, descKey: "workspace:alfiConnectorNotionDesc", Icon: BookOpen },
  { type: "linear", label: "Linear", secretRequired: true, descKey: "workspace:alfiConnectorLinearDesc", Icon: Layers },
  { type: "webhook", label: "Webhook", secretRequired: true, descKey: "workspace:alfiConnectorWebhookDesc", Icon: Webhook },
  { type: "mcp_http", label: "MCP", secretRequired: false, descKey: "workspace:alfiConnectorMcpDesc", Icon: Plug },
];

interface EditorState {
  readonly key: string;
  readonly id?: string;
  readonly type: PersonalConnectorType;
  readonly name: string;
  readonly secret: string;
  readonly baseUrl: string;
  readonly owner: string;
  readonly existing?: PersonalConnectorView;
}

function StatusPill({ item }: { item: PersonalConnectorView }) {
  const { t } = useTranslation();
  if (!item.enabled) {
    return (
      <span className="inline-flex items-center rounded-full bg-muted px-2 py-0.5 text-[11px] font-medium text-muted-foreground">
        {t("workspace:alfiConnectorPaused")}
      </span>
    );
  }
  return (
    <span
      className={cn(
        "inline-flex items-center rounded-full border px-2 py-0.5 text-[0.6875rem] font-medium",
        item.status === "connected"
          ? "border-status-success-border bg-status-success-bg text-status-success"
          : item.status === "error"
            ? "border-status-danger-border bg-status-danger-bg text-status-danger"
            : "border-transparent bg-muted text-muted-foreground",
      )}
    >
      {item.status === "connected"
        ? t("workspace:alfiConnectorConnected")
        : item.status === "error"
          ? t("workspace:alfiConnectorError")
          : t("workspace:alfiConnectorDisconnected")}
    </span>
  );
}

export function AlfiConnectorsDialog({
  open,
  onOpenChange,
  initialConnectors,
  onConnectorsChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  initialConnectors?: readonly PersonalConnectorView[];
  onConnectorsChange?: (connectors: PersonalConnectorView[]) => void;
}) {
  const { t } = useTranslation();
  const [connectors, setConnectors] = useState<PersonalConnectorView[]>(() => [...(initialConnectors ?? [])]);
  const connectorsRef = useRef<PersonalConnectorView[]>(connectors);
  const [editing, setEditing] = useState<EditorState | null>(null);
  const [saving, setSaving] = useState(false);
  const [testingId, setTestingId] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ ok: boolean; text: string } | null>(null);

  function commitConnectors(updater: (prev: PersonalConnectorView[]) => PersonalConnectorView[]) {
    const next = updater(connectorsRef.current);
    connectorsRef.current = next;
    setConnectors(next);
    onConnectorsChange?.(next);
  }

  useEffect(() => {
    if (!open) {
      setEditing(null);
      setFeedback(null);
      return;
    }
    let active = true;
    void fetchAlfiConnectors()
      .then(result => {
        if (!active) return;
        connectorsRef.current = result.connectors;
        setConnectors(result.connectors);
        onConnectorsChange?.(result.connectors);
      })
      .catch(() => undefined);
    return () => { active = false; };
  }, [open, onConnectorsChange]);

  function openEditor(type: PersonalConnectorType, existing?: PersonalConnectorView, createNew = false) {
    setFeedback(null);
    const preset = PRESETS.find(item => item.type === type);
    setEditing({
      key: createNew ? `new:${type}` : (existing?.id ?? type),
      id: createNew ? undefined : existing?.id,
      type,
      name: existing?.name ?? preset?.label ?? type,
      secret: "",
      baseUrl: existing?.config.baseUrl ?? "",
      owner: existing?.config.owner ?? "",
      existing: createNew ? undefined : existing,
    });
  }

  async function handleSaveAndTest() {
    if (!editing || saving) return;
    const preset = PRESETS.find(item => item.type === editing.type);
    const trimmedSecret = editing.secret.trim();
    const trimmedUrl = editing.baseUrl.trim();

    if (editing.type === "mcp_http" && !trimmedUrl) {
      setFeedback({ ok: false, text: t("workspace:alfiConnectorUrlRequired") });
      return;
    }
    if (preset?.secretRequired && !trimmedSecret && !editing.existing?.hasSecret) {
      setFeedback({ ok: false, text: t("workspace:alfiConnectorSecretRequired") });
      return;
    }

    setSaving(true);
    setFeedback(null);
    try {
      const config: Record<string, string> = {};
      if (trimmedUrl) config.baseUrl = trimmedUrl;
      if (editing.owner.trim()) config.owner = editing.owner.trim();

      const saved = await saveAlfiConnector({
        ...(editing.id ? { id: editing.id } : {}),
        type: editing.type,
        name: editing.name.trim() || undefined,
        enabled: editing.existing?.enabled ?? true,
        config,
        ...(trimmedSecret ? { secret: trimmedSecret } : {}),
      });
      const tested = await testAlfiConnector(saved.connector.id);
      commitConnectors(prev => {
        const exists = prev.some(item => item.id === tested.connector.id);
        return exists
          ? prev.map(item => item.id === tested.connector.id ? tested.connector : item)
          : [...prev, tested.connector];
      });
      setFeedback({ ok: tested.ok, text: tested.message });
      if (tested.ok) {
        setEditing(null);
      } else {
        setEditing(prev => prev ? { ...prev, id: tested.connector.id, existing: tested.connector, secret: "" } : null);
      }
    } catch (error) {
      const text = error instanceof SessionApiError && error.code === "INVALID_CONNECTOR_URL"
        ? t("workspace:alfiConnectorUrlInvalid")
        : t("workspace:alfiConnectorSaveFailed");
      setFeedback({ ok: false, text });
    } finally {
      setSaving(false);
    }
  }

  async function handleQuickTest(item: PersonalConnectorView) {
    if (testingId) return;
    setTestingId(item.id);
    setFeedback(null);
    try {
      const tested = await testAlfiConnector(item.id);
      commitConnectors(prev => prev.map(c => c.id === item.id ? tested.connector : c));
      setFeedback({ ok: tested.ok, text: tested.message });
    } catch (error) {
      const text = error instanceof SessionApiError && error.code === "INVALID_CONNECTOR_URL"
        ? t("workspace:alfiConnectorUrlInvalid")
        : t("workspace:alfiConnectorSaveFailed");
      setFeedback({ ok: false, text });
    } finally {
      setTestingId(null);
    }
  }

  async function handleToggle(item: PersonalConnectorView, nextEnabled: boolean) {
    try {
      const updated = await updateAlfiConnector(item.id, { enabled: nextEnabled });
      commitConnectors(prev => prev.map(c => c.id === item.id ? updated.connector : c));
    } catch {
      setFeedback({ ok: false, text: t("workspace:alfiConnectorSaveFailed") });
    }
  }

  async function handleDelete(id: string) {
    setSaving(true);
    setFeedback(null);
    try {
      await deleteAlfiConnector(id);
      commitConnectors(prev => prev.filter(item => item.id !== id));
      if (editing?.id === id) setEditing(null);
    } catch (error) {
      const text = error instanceof SessionApiError && error.code === "INVALID_CONNECTOR_URL"
        ? t("workspace:alfiConnectorUrlInvalid")
        : t("workspace:alfiConnectorSaveFailed");
      setFeedback({ ok: false, text });
    } finally {
      setSaving(false);
    }
  }

  const builtinPresets = PRESETS.filter(item => item.type !== "mcp_http");
  const mcpConnectors = connectors.filter(item => item.type === "mcp_http");

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[82vh] overflow-y-auto sm:max-w-[540px]">
        <DialogHeader>
          <DialogTitle>{t("workspace:alfiConnectors")}</DialogTitle>
          <DialogDescription>{t("workspace:alfiConnectorsSubtitle")}</DialogDescription>
        </DialogHeader>

        <div className="flex flex-col gap-2">
          {builtinPresets.map(preset => {
            const existing = connectors.find(item => item.type === preset.type);
            const isEditing = editing?.key === (existing?.id ?? preset.type);
            const Icon = preset.Icon;
            return (
              <div
                key={preset.type}
                className="rounded-xl border border-border/75 bg-background/60 p-3 transition-colors"
              >
                <div className="flex items-center gap-3">
                  <div className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-muted/80 text-foreground">
                    <Icon className="size-4" aria-hidden="true" />
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <span className="truncate text-[13.5px] font-medium text-foreground">
                        {existing?.name ?? preset.label}
                      </span>
                      {existing && <StatusPill item={existing} />}
                    </div>
                    <p className="truncate text-xs text-muted-foreground">
                      {existing?.statusMessage ?? t(preset.descKey)}
                    </p>
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    {existing && (
                      <>
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon-sm"
                          disabled={testingId !== null}
                          aria-label={t("workspace:alfiConnectorTest")}
                          title={t("workspace:alfiConnectorTest")}
                          onClick={() => void handleQuickTest(existing)}
                          className="size-7 rounded-full text-muted-foreground hover:text-foreground"
                        >
                          <RefreshCw className={cn("size-3.5", testingId === existing.id && "animate-spin")} aria-hidden="true" />
                        </Button>
                        <Switch
                          checked={existing.enabled}
                          onCheckedChange={checked => void handleToggle(existing, checked)}
                          aria-label={existing.name}
                        />
                      </>
                    )}
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className="h-7 rounded-full px-3 text-xs"
                      onClick={() => isEditing ? setEditing(null) : openEditor(preset.type, existing)}
                    >
                      {t("workspace:alfiConnectorConfigure")}
                    </Button>
                  </div>
                </div>

                {isEditing && editing && (
                  <ConnectorEditorPanel
                    editing={editing}
                    saving={saving}
                    onChange={setEditing}
                    onSave={() => void handleSaveAndTest()}
                    onCancel={() => setEditing(null)}
                    onDelete={existing ? () => void handleDelete(existing.id) : undefined}
                  />
                )}
              </div>
            );
          })}

          {/* Custom MCP Servers */}
          <div className="mt-1 flex flex-col gap-2">
            {mcpConnectors.map(item => {
              const isEditing = editing?.key === item.id;
              return (
                <div key={item.id} className="rounded-xl border border-border/75 bg-background/60 p-3">
                  <div className="flex items-center gap-3">
                    <div className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-muted/80 text-foreground">
                      <Plug className="size-4" aria-hidden="true" />
                    </div>
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2">
                        <span className="truncate text-[13.5px] font-medium text-foreground">{item.name}</span>
                        <StatusPill item={item} />
                      </div>
                      <p className="truncate text-xs text-muted-foreground">
                        {item.statusMessage ?? item.config.baseUrl ?? t("workspace:alfiConnectorMcpDesc")}
                      </p>
                    </div>
                    <div className="flex shrink-0 items-center gap-1.5">
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-sm"
                        disabled={testingId !== null}
                        aria-label={t("workspace:alfiConnectorTest")}
                        title={t("workspace:alfiConnectorTest")}
                        onClick={() => void handleQuickTest(item)}
                        className="size-7 rounded-full text-muted-foreground hover:text-foreground"
                      >
                        <RefreshCw className={cn("size-3.5", testingId === item.id && "animate-spin")} aria-hidden="true" />
                      </Button>
                      <Switch
                        checked={item.enabled}
                        onCheckedChange={checked => void handleToggle(item, checked)}
                        aria-label={item.name}
                      />
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="h-7 rounded-full px-3 text-xs"
                        onClick={() => isEditing ? setEditing(null) : openEditor("mcp_http", item)}
                      >
                        {t("workspace:alfiConnectorConfigure")}
                      </Button>
                    </div>
                  </div>
                  {item.discoveredTools && item.discoveredTools.length > 0 && (
                    <div className="mt-2.5 flex flex-wrap items-center gap-1 ps-12">
                      {item.discoveredTools.slice(0, 5).map(tool => (
                        <span
                          key={tool.name}
                          className="rounded-md bg-muted px-1.5 py-0.5 font-mono text-[10.5px] text-muted-foreground"
                        >
                          {tool.name}
                        </span>
                      ))}
                      {item.discoveredTools.length > 5 && (
                        <span className="px-1 py-0.5 text-[10.5px] text-muted-foreground">
                          {t("workspace:alfiConnectorToolsCount", { count: item.discoveredTools.length })}
                        </span>
                      )}
                    </div>
                  )}
                  {isEditing && editing && (
                    <ConnectorEditorPanel
                      editing={editing}
                      saving={saving}
                      onChange={setEditing}
                      onSave={() => void handleSaveAndTest()}
                      onCancel={() => setEditing(null)}
                      onDelete={() => void handleDelete(item.id)}
                    />
                  )}
                </div>
              );
            })}

            {editing?.key === "new:mcp_http" ? (
              <div className="rounded-xl border border-border/75 bg-background/60 p-3">
                <ConnectorEditorPanel
                  editing={editing}
                  saving={saving}
                  onChange={setEditing}
                  onSave={() => void handleSaveAndTest()}
                  onCancel={() => setEditing(null)}
                />
              </div>
            ) : (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-9 justify-center gap-1.5 rounded-xl border-dashed text-xs text-muted-foreground hover:text-foreground"
                onClick={() => openEditor("mcp_http", undefined, true)}
              >
                <Plus className="size-3.5" aria-hidden="true" />
                <span>{t("workspace:alfiConnectorAddMcp")}</span>
              </Button>
            )}
          </div>

          {feedback && (
            <div
              role="status"
              className={cn(
                "mt-1 flex items-center gap-2 rounded-xl border px-3 py-2 text-xs",
                feedback.ok
                  ? "border-status-success-border bg-status-success-bg text-status-success"
                  : "border-status-danger-border bg-status-danger-bg text-status-danger",
              )}
            >
              {feedback.ok
                ? <CheckCircle2 className="size-3.5 shrink-0" aria-hidden="true" />
                : <CircleAlert className="size-3.5 shrink-0" aria-hidden="true" />}
              <span>{feedback.text}</span>
            </div>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}

function ConnectorEditorPanel({
  editing,
  saving,
  onChange,
  onSave,
  onCancel,
  onDelete,
}: {
  editing: EditorState;
  saving: boolean;
  onChange: (next: EditorState) => void;
  onSave: () => void;
  onCancel: () => void;
  onDelete?: () => void;
}) {
  const { t } = useTranslation();
  const fieldPrefix = useId();
  const secretLabel = editing.type === "webhook"
    ? t("workspace:alfiConnectorWebhookLabel")
    : t("workspace:alfiConnectorTokenLabel");
  const namePlaceholder = editing.type === "webhook"
    ? t("workspace:alfiConnectorWebhookName")
    : t("workspace:alfiConnectorMcpName");

  return (
    <form
      onSubmit={event => {
        event.preventDefault();
        onSave();
      }}
      className="mt-3 flex flex-col gap-2.5 border-t border-border/60 pt-3"
    >
      {(editing.type === "mcp_http" || editing.type === "webhook") && (
        <div className="flex flex-col gap-1">
          <label htmlFor={`${fieldPrefix}-name`} className="text-xs font-medium text-muted-foreground">
            {t("workspace:alfiConnectorNameLabel")}
          </label>
          <Input
            id={`${fieldPrefix}-name`}
            value={editing.name}
            onChange={e => onChange({ ...editing, name: e.target.value })}
            placeholder={namePlaceholder}
            className="h-8 text-xs"
          />
        </div>
      )}

      {editing.type === "mcp_http" && (
        <div className="flex flex-col gap-1">
          <label htmlFor={`${fieldPrefix}-endpoint`} className="text-xs font-medium text-muted-foreground">
            {t("workspace:alfiConnectorEndpointLabel")}
          </label>
          <Input
            id={`${fieldPrefix}-endpoint`}
            value={editing.baseUrl}
            onChange={e => onChange({ ...editing, baseUrl: e.target.value })}
            placeholder="https://example.com/mcp"
            className="h-8 text-xs"
          />
        </div>
      )}

      <div className="flex flex-col gap-1">
        <label htmlFor={`${fieldPrefix}-secret`} className="text-xs font-medium text-muted-foreground">
          {secretLabel}
        </label>
        <Input
          id={`${fieldPrefix}-secret`}
          type="password"
          value={editing.secret}
          onChange={e => onChange({ ...editing, secret: e.target.value })}
          placeholder={editing.existing?.maskedSecret
            ? t("workspace:alfiConnectorTokenSaved", { masked: editing.existing.maskedSecret })
            : secretLabel}
          className="h-8 text-xs"
        />
      </div>

      {editing.type === "github" && (
        <>
          <div className="flex flex-col gap-1">
            <label htmlFor={`${fieldPrefix}-owner`} className="text-xs font-medium text-muted-foreground">
              {t("workspace:alfiConnectorOwnerLabel")}
            </label>
            <Input
              id={`${fieldPrefix}-owner`}
              value={editing.owner}
              onChange={e => onChange({ ...editing, owner: e.target.value })}
              placeholder={t("workspace:alfiConnectorOwnerLabel")}
              className="h-8 text-xs"
            />
          </div>
          <div className="flex flex-col gap-1">
            <label htmlFor={`${fieldPrefix}-base-url`} className="text-xs font-medium text-muted-foreground">
              {t("workspace:alfiConnectorBaseUrlLabel")}
            </label>
            <Input
              id={`${fieldPrefix}-base-url`}
              value={editing.baseUrl}
              onChange={e => onChange({ ...editing, baseUrl: e.target.value })}
              placeholder="https://api.github.com"
              className="h-8 text-xs"
            />
          </div>
        </>
      )}

      <div className="flex items-center justify-between gap-2 pt-1">
        <div>
          {onDelete && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={saving}
              onClick={onDelete}
              className="h-7 px-2.5 text-xs text-destructive hover:bg-destructive/10 hover:text-destructive"
            >
              {t("workspace:alfiConnectorRemove")}
            </Button>
          )}
        </div>
        <div className="flex items-center gap-1.5">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={saving}
            onClick={onCancel}
            className="h-7 rounded-full px-3 text-xs text-muted-foreground hover:text-foreground"
          >
            {t("workspace:alfiConnectorCancel")}
          </Button>
          <Button
            type="submit"
            size="sm"
            disabled={saving}
            className="h-7 rounded-full px-3.5 text-xs"
          >
            {saving ? <LoaderCircle className="me-1 size-3 motion-safe:animate-spin" aria-hidden="true" /> : null}
            {saving ? t("workspace:alfiConnectorTesting") : t("workspace:alfiConnectorSaveAndTest")}
          </Button>
        </div>
      </div>
    </form>
  );
}
