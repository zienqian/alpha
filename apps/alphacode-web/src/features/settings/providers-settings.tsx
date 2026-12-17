import { useState, type FormEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Check,
  Cpu,
  KeyRound,
  LoaderCircle,
  Pencil,
  Plus,
  RefreshCw,
  Server,
  Star,
  Trash2,
  X,
} from "lucide-react";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useTranslation } from "@/i18n/react";
import { cn } from "@/lib/utils";
import {
  addProviderModel,
  deleteCustomProvider,
  discoverProviderModels,
  getProviderCatalog,
  providerCatalogQueryKey,
  removeProviderModel,
  saveCustomProvider,
  setDefaultModel,
  type CustomProviderSummary,
  type ProviderAdapterKind,
  type ProviderAuthKind,
  type ProviderModelSummary,
} from "./providers-api";
import { MagpiePanel } from "./magpie-panel";

const PROVIDER_TEMPLATES = [
  {
    id: "deepseek",
    labelKey: "settings:providers.templates.deepseek",
    name: "DeepSeek",
    adapter: "openai-completions",
    baseURL: "https://api.deepseek.com/v1",
    authKind: "stored",
    apiKeyEnv: "DEEPSEEK_API_KEY",
    defaultModelId: "deepseek-chat",
  },
  {
    id: "openrouter",
    labelKey: "settings:providers.templates.openrouter",
    name: "OpenRouter",
    adapter: "openai-completions",
    baseURL: "https://openrouter.ai/api/v1",
    authKind: "stored",
    apiKeyEnv: "OPENROUTER_API_KEY",
    defaultModelId: "anthropic/claude-sonnet-4",
  },
  {
    id: "ollama",
    labelKey: "settings:providers.templates.ollama",
    name: "Ollama",
    adapter: "openai-completions",
    baseURL: "http://127.0.0.1:11434/v1",
    authKind: "none",
    apiKeyEnv: "",
    defaultModelId: "qwen2.5-coder:14b",
  },
  {
    id: "magpie",
    labelKey: "settings:providers.templates.magpie",
    name: "Magpie",
    adapter: "openai-completions",
    baseURL: "http://127.0.0.1:3425/v1",
    authKind: "none",
    apiKeyEnv: "",
    defaultModelId: "",
  },
  {
    id: "anthropic",
    labelKey: "settings:providers.templates.anthropic",
    name: "Anthropic",
    adapter: "anthropic-messages",
    baseURL: "https://api.anthropic.com/v1",
    authKind: "stored",
    apiKeyEnv: "ANTHROPIC_API_KEY",
    defaultModelId: "claude-sonnet-4-20250514",
  },
  {
    id: "openai",
    labelKey: "settings:providers.templates.openai",
    name: "OpenAI",
    adapter: "openai-responses",
    baseURL: "https://api.openai.com/v1",
    authKind: "stored",
    apiKeyEnv: "OPENAI_API_KEY",
    defaultModelId: "gpt-5.4",
  },
  {
    id: "custom",
    labelKey: "settings:providers.templates.custom",
    name: "",
    adapter: "openai-completions",
    baseURL: "https://api.example.com/v1",
    authKind: "stored",
    apiKeyEnv: "CUSTOM_API_KEY",
    defaultModelId: "",
  },
] as const;

type TemplateItem = (typeof PROVIDER_TEMPLATES)[number];

interface FormState {
  id: string;
  name: string;
  adapter: ProviderAdapterKind;
  baseURL: string;
  authKind: ProviderAuthKind;
  apiKey: string;
  existingMaskedKey?: string;
  apiKeyEnv: string;
  defaultModelId: string;
  setAsDefault: boolean;
}

const emptyForm: FormState = {
  id: "deepseek",
  name: "DeepSeek",
  adapter: "openai-completions",
  baseURL: "https://api.deepseek.com/v1",
  authKind: "stored",
  apiKey: "",
  apiKeyEnv: "DEEPSEEK_API_KEY",
  defaultModelId: "deepseek-chat",
  setAsDefault: true,
};

function isAdapter(value: string): value is ProviderAdapterKind {
  return value === "openai-completions" || value === "openai-responses" || value === "anthropic-messages";
}

function isAuthKind(value: string): value is ProviderAuthKind {
  return value === "stored" || value === "env" || value === "none";
}

export function ProvidersSettingsSection() {
  const { t } = useTranslation();
  const client = useQueryClient();
  const catalogQuery = useQuery({
    queryKey: providerCatalogQueryKey,
    queryFn: ({ signal }) => getProviderCatalog(signal),
    retry: false,
  });

  const [dialogOpen, setDialogOpen] = useState(false);
  const [editingProvider, setEditingProvider] = useState<CustomProviderSummary | null>(null);
  const [selectedTemplateId, setSelectedTemplateId] = useState<string>("deepseek");
  const [form, setForm] = useState<FormState>(emptyForm);
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const [discovering, setDiscovering] = useState(false);
  const [discoveredModels, setDiscoveredModels] = useState<readonly string[]>([]);
  const [discoverError, setDiscoverError] = useState<string | null>(null);

  const [addingModelFor, setAddingModelFor] = useState<string | null>(null);
  const [newModelId, setNewModelId] = useState("");
  const [newModelLabel, setNewModelLabel] = useState("");
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [sectionError, setSectionError] = useState<string | null>(null);

  const [discoverDialogProvider, setDiscoverDialogProvider] = useState<CustomProviderSummary | null>(null);
  const [discoverDialogModels, setDiscoverDialogModels] = useState<readonly string[]>([]);
  const [discoverDialogLoading, setDiscoverDialogLoading] = useState(false);
  const [discoverDialogFilter, setDiscoverDialogFilter] = useState("");
  const [discoverDialogError, setDiscoverDialogError] = useState<string | null>(null);

  const [deleteTarget, setDeleteTarget] = useState<CustomProviderSummary | null>(null);

  const catalog = catalogQuery.data;
  const providers = catalog?.providers ?? [];

  function openCreateDialog(template: TemplateItem = PROVIDER_TEMPLATES[0]) {
    setEditingProvider(null);
    setSelectedTemplateId(template.id);
    setForm({
      id: template.id === "custom" ? "" : template.id,
      name: template.name,
      adapter: template.adapter,
      baseURL: template.baseURL,
      authKind: template.authKind,
      apiKey: "",
      existingMaskedKey: undefined,
      apiKeyEnv: template.apiKeyEnv,
      defaultModelId: template.defaultModelId,
      setAsDefault: true,
    });
    setFormError(null);
    setDiscoverError(null);
    setDiscoveredModels([]);
    setDialogOpen(true);
  }

  function applyTemplate(template: TemplateItem) {
    setSelectedTemplateId(template.id);
    setForm(previous => ({
      ...previous,
      id: template.id === "custom" ? "" : template.id,
      name: template.name,
      adapter: template.adapter,
      baseURL: template.baseURL,
      authKind: template.authKind,
      apiKeyEnv: template.apiKeyEnv,
      defaultModelId: template.defaultModelId,
    }));
    setFormError(null);
    setDiscoverError(null);
    setDiscoveredModels([]);
  }

  function openEditDialog(provider: CustomProviderSummary) {
    setEditingProvider(provider);
    setSelectedTemplateId(provider.id);
    setForm({
      id: provider.id,
      name: provider.name,
      adapter: provider.adapter,
      baseURL: provider.baseURL,
      authKind: provider.authKind,
      apiKey: "",
      existingMaskedKey: provider.maskedKey,
      apiKeyEnv: provider.apiKeyEnv ?? "",
      defaultModelId: provider.models[0]?.id ?? "",
      setAsDefault: catalog?.defaultProviderId === provider.id,
    });
    setFormError(null);
    setDiscoverError(null);
    setDiscoveredModels([]);
    setDialogOpen(true);
  }

  async function handleFormDiscover() {
    setDiscovering(true);
    setDiscoverError(null);
    try {
      const list = await discoverProviderModels({
        providerId: editingProvider?.id,
        baseURL: form.baseURL.trim(),
        adapter: form.adapter,
        authKind: form.authKind,
        apiKeyEnv: form.apiKeyEnv.trim() || undefined,
        apiKey: form.apiKey.trim() || undefined,
      });
      setDiscoveredModels(list);
      if (list.length === 0) {
        setDiscoverError(t("settings:providers.discoverEmpty"));
      } else if (!form.defaultModelId.trim() && list[0]) {
        setForm(previous => ({ ...previous, defaultModelId: list[0] ?? "" }));
      }
    } catch {
      setDiscoverError(t("settings:providers.discoverFailed"));
    } finally {
      setDiscovering(false);
    }
  }

  async function handleSaveProvider(event: FormEvent) {
    event.preventDefault();
    const id = form.id.trim();
    if (!id || !/^[A-Za-z0-9._-]+$/.test(id) || id === "default") {
      setFormError(t("settings:providers.invalidId"));
      return;
    }
    const baseURL = form.baseURL.trim();
    try {
      const parsed = new URL(baseURL);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new Error("protocol");
    } catch {
      setFormError(t("settings:providers.invalidUrl"));
      return;
    }
    if (form.adapter === "anthropic-messages" && form.authKind === "none") {
      setFormError(t("settings:providers.anthropicNeedsAuth"));
      return;
    }
    if (form.authKind === "stored" && !form.apiKey.trim() && !form.existingMaskedKey) {
      setFormError(t("settings:providers.apiKeyRequired"));
      return;
    }
    if (form.authKind === "env" && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(form.apiKeyEnv.trim())) {
      setFormError(t("settings:providers.invalidEnv"));
      return;
    }

    const defaultModel = form.defaultModelId.trim();
    const models: ProviderModelSummary[] = editingProvider ? [...editingProvider.models] : [];
    if (defaultModel && !models.some(item => item.id === defaultModel)) {
      models.unshift({ id: defaultModel });
    }

    setSaving(true);
    setFormError(null);
    try {
      const updated = await saveCustomProvider({
        id,
        name: form.name.trim() || id,
        adapter: form.adapter,
        baseURL,
        authKind: form.authKind,
        ...(form.authKind === "env" ? { apiKeyEnv: form.apiKeyEnv.trim() } : {}),
        ...(form.authKind === "stored" && form.apiKey.trim() ? { apiKey: form.apiKey.trim() } : {}),
        models,
        ...(form.setAsDefault && defaultModel ? { setDefaultModelId: defaultModel } : {}),
      });
      client.setQueryData(providerCatalogQueryKey, updated);
      setDialogOpen(false);
    } catch {
      setFormError(t("settings:providers.saveFailed"));
    } finally {
      setSaving(false);
    }
  }

  async function handleDeleteProvider(provider: CustomProviderSummary) {
    setBusyAction(`delete:${provider.id}`);
    setSectionError(null);
    try {
      const updated = await deleteCustomProvider(provider.id);
      client.setQueryData(providerCatalogQueryKey, updated);
      setDeleteTarget(null);
    } catch {
      setSectionError(t("settings:providers.deleteFailed"));
    } finally {
      setBusyAction(null);
    }
  }

  async function handleSetDefault(modelId: string, providerId?: string) {
    setBusyAction(`default:${providerId ?? "default"}:${modelId}`);
    setSectionError(null);
    try {
      const updated = await setDefaultModel(modelId, providerId);
      client.setQueryData(providerCatalogQueryKey, updated);
    } catch {
      setSectionError(t("settings:providers.saveFailed"));
    } finally {
      setBusyAction(null);
    }
  }

  async function handleRemoveModel(providerId: string, modelId: string) {
    setBusyAction(`rm:${providerId}:${modelId}`);
    setSectionError(null);
    try {
      const updated = await removeProviderModel(providerId, modelId);
      client.setQueryData(providerCatalogQueryKey, updated);
    } catch {
      setSectionError(t("settings:providers.saveFailed"));
    } finally {
      setBusyAction(null);
    }
  }

  async function handleAddModelSubmit(providerId: string, event: FormEvent) {
    event.preventDefault();
    const id = newModelId.trim();
    if (!id) return;
    setBusyAction(`add:${providerId}`);
    setSectionError(null);
    try {
      const updated = await addProviderModel(providerId, {
        id,
        ...(newModelLabel.trim() ? { label: newModelLabel.trim() } : {}),
      });
      client.setQueryData(providerCatalogQueryKey, updated);
      setNewModelId("");
      setNewModelLabel("");
      setAddingModelFor(null);
    } catch {
      setSectionError(t("settings:providers.saveFailed"));
    } finally {
      setBusyAction(null);
    }
  }

  async function openDiscoverDialog(provider: CustomProviderSummary) {
    setDiscoverDialogProvider(provider);
    setDiscoverDialogModels([]);
    setDiscoverDialogFilter("");
    setDiscoverDialogError(null);
    setDiscoverDialogLoading(true);
    try {
      const list = await discoverProviderModels({ providerId: provider.id });
      setDiscoverDialogModels(list);
      if (list.length === 0) setDiscoverDialogError(t("settings:providers.discoverEmpty"));
    } catch {
      setDiscoverDialogError(t("settings:providers.discoverFailed"));
    } finally {
      setDiscoverDialogLoading(false);
    }
  }

  async function handleImportDiscoveredModel(provider: CustomProviderSummary, modelId: string) {
    setBusyAction(`import:${provider.id}:${modelId}`);
    try {
      const updated = await addProviderModel(provider.id, { id: modelId });
      client.setQueryData(providerCatalogQueryKey, updated);
      setDiscoverDialogProvider(updated.providers.find(item => item.id === provider.id) ?? provider);
    } catch {
      setDiscoverDialogError(t("settings:providers.saveFailed"));
    } finally {
      setBusyAction(null);
    }
  }

  const defaultDisplay = catalog?.defaultModelId
    ? (catalog.defaultProviderId ? `${catalog.defaultProviderId}/${catalog.defaultModelId}` : catalog.defaultModelId)
    : null;

  const filteredDiscoverList = discoverDialogFilter.trim()
    ? discoverDialogModels.filter(id => id.toLowerCase().includes(discoverDialogFilter.trim().toLowerCase()))
    : discoverDialogModels;

  return (
    <section aria-labelledby="settings-providers" className="mt-8">
      <div className="mb-2.5 flex items-center justify-between gap-3 px-0.5">
        <h2 id="settings-providers" className="text-[0.6875rem] font-medium tracking-[0.04em] text-muted-foreground uppercase">
          {t("settings:providers.sectionTitle")}
        </h2>
        {providers.length > 0 && (
          <Button size="sm" variant="outline" className="h-7 gap-1.5 rounded-full px-3 text-xs" onClick={() => openCreateDialog()}>
            <Plus className="size-3.5" aria-hidden="true" />
            {t("settings:providers.addProvider")}
          </Button>
        )}
      </div>

      <div className="mb-3">
        <MagpiePanel mode="settings" />
      </div>

      <div className="divide-y divide-separator overflow-hidden rounded-2xl border border-border bg-card">
        <div className="flex flex-col gap-2 p-4 sm:flex-row sm:items-center sm:justify-between sm:p-5">
          <div className="flex min-w-0 items-start gap-3">
            <span aria-hidden="true" className="flex size-8 shrink-0 items-center justify-center rounded-xl border border-border/80 bg-background text-muted-foreground shadow-[0_1px_2px_oklch(0_0_0/0.03)] dark:bg-card">
              <Cpu className="size-4" />
            </span>
            <div className="min-w-0 space-y-0.5">
              <p className="text-[0.8125rem] leading-[1.4] font-medium text-foreground">
                {t("settings:providers.defaultModelLabel")}
              </p>
              <p className="text-xs leading-[1.5] text-muted-foreground">
                {t("settings:providers.syncHint")}
              </p>
            </div>
          </div>
          {defaultDisplay && (
            <span className="inline-flex shrink-0 items-center gap-1.5 rounded-full border border-border/80 bg-muted/50 px-3 py-1 text-xs font-medium text-foreground">
              <Star className="size-3 fill-current text-foreground" aria-hidden="true" />
              {defaultDisplay}
            </span>
          )}
        </div>

        {sectionError && (
          <div role="alert" className="px-4 py-2.5 text-xs text-status-danger sm:px-5">
            {sectionError}
          </div>
        )}

        {providers.length === 0 && !catalogQuery.isPending && (
          <div className="flex flex-col items-start justify-between gap-3 p-4 sm:flex-row sm:items-center sm:p-5">
            <p className="text-xs leading-[1.5] text-muted-foreground">
              {t("settings:providers.empty")}
            </p>
            <Button size="sm" className="h-8 gap-1.5 rounded-full px-3.5 text-xs" onClick={() => openCreateDialog()}>
              <Plus className="size-3.5" aria-hidden="true" />
              {t("settings:providers.addProvider")}
            </Button>
          </div>
        )}

        {providers.map(provider => {
          const authBadge = provider.authKind === "none"
            ? { label: t("settings:providers.authNoneShort"), tone: "text-muted-foreground border-border" }
            : provider.authKind === "stored"
              ? provider.authConfigured
                ? {
                  label: provider.maskedKey
                    ? t("settings:providers.authStoredMasked", { masked: provider.maskedKey })
                    : t("settings:providers.authStoredSet"),
                  tone: "text-status-success border-status-success-border bg-status-success-bg",
                }
                : { label: t("settings:providers.authMissing"), tone: "text-status-warning border-status-warning-border bg-status-warning-bg" }
              : provider.authConfigured
                ? { label: `$${provider.apiKeyEnv ?? "ENV"}`, tone: "text-status-success border-status-success-border bg-status-success-bg" }
                : { label: t("settings:providers.authEnvMissing", { env: provider.apiKeyEnv ?? "ENV" }), tone: "text-status-warning border-status-warning-border bg-status-warning-bg" };

          return (
            <div key={provider.id} className="p-4 sm:p-5">
              <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
                <div className="flex min-w-0 items-start gap-3">
                  <span aria-hidden="true" className="flex size-8 shrink-0 items-center justify-center rounded-xl border border-border/80 bg-background text-muted-foreground shadow-[0_1px_2px_oklch(0_0_0/0.03)] dark:bg-card">
                    <Server className="size-4" />
                  </span>
                  <div className="min-w-0 space-y-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="text-[0.8125rem] font-medium text-foreground">{provider.name}</span>
                      <span className="rounded-full bg-muted px-2 py-0.5 text-[0.6875rem] text-muted-foreground">
                        {provider.adapter}
                      </span>
                      <span className={cn("inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[0.6875rem]", authBadge.tone)}>
                        {provider.authKind !== "none" && <KeyRound className="size-2.5" aria-hidden="true" />}
                        {authBadge.label}
                      </span>
                    </div>
                    <p className="truncate font-mono text-xs text-muted-foreground">{provider.baseURL}</p>
                  </div>
                </div>
                <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                  <Button
                    size="sm"
                    variant="outline"
                    className="h-7 gap-1 rounded-full px-2.5 text-xs"
                    disabled={Boolean(busyAction)}
                    onClick={() => { void openDiscoverDialog(provider); }}
                  >
                    <RefreshCw className="size-3" aria-hidden="true" />
                    {t("settings:providers.fetchModels")}
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    className="h-7 gap-1 rounded-full px-2.5 text-xs"
                    disabled={Boolean(busyAction)}
                    onClick={() => openEditDialog(provider)}
                  >
                    <Pencil className="size-3" aria-hidden="true" />
                    {t("settings:providers.edit")}
                  </Button>
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <Button
                        size="icon-xs"
                        variant="ghost"
                        className="size-7 rounded-full text-muted-foreground hover:text-status-danger"
                        disabled={Boolean(busyAction)}
                        aria-label={t("settings:providers.deleteProviderAria", { name: provider.name })}
                        onClick={() => setDeleteTarget(provider)}
                      >
                        <Trash2 className="size-3.5" aria-hidden="true" />
                      </Button>
                    </TooltipTrigger>
                    <TooltipContent>{t("settings:providers.deleteProviderAria", { name: provider.name })}</TooltipContent>
                  </Tooltip>
                </div>
              </div>

              <div className="mt-3 flex flex-wrap items-center gap-1.5 ps-0 sm:ps-11">
                {provider.models.map(model => {
                  const isDefault = catalog?.defaultProviderId === provider.id && catalog?.defaultModelId === model.id;
                  return (
                    <span
                      key={model.id}
                      className={cn(
                        "inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-xs transition-colors",
                        isDefault
                          ? "border-foreground/30 bg-accent font-medium text-foreground"
                          : "border-border/80 bg-muted/40 text-foreground",
                      )}
                    >
                      <Tooltip>
                        <TooltipTrigger asChild>
                          <button
                            type="button"
                            className="inline-flex items-center gap-1 text-left transition-opacity hover:opacity-80 disabled:opacity-50"
                            disabled={Boolean(busyAction) || isDefault}
                            aria-label={t("settings:providers.setDefaultAria", { modelId: model.id })}
                            onClick={() => { void handleSetDefault(model.id, provider.id); }}
                          >
                            <Star className={cn("size-3", isDefault ? "fill-current text-foreground" : "text-muted-foreground")} aria-hidden="true" />
                            <span>{model.id}</span>
                            {model.label && <span className="font-sans text-[0.6875rem] text-muted-foreground">· {model.label}</span>}
                          </button>
                        </TooltipTrigger>
                        <TooltipContent>{isDefault ? t("settings:providers.isDefault") : t("settings:providers.setDefault")}</TooltipContent>
                      </Tooltip>
                      <Tooltip>
                        <TooltipTrigger asChild>
                          <button
                            type="button"
                            className="ms-0.5 rounded-full p-0.5 text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-50"
                            disabled={Boolean(busyAction)}
                            aria-label={t("settings:providers.removeModelAria", { modelId: model.id })}
                            onClick={() => { void handleRemoveModel(provider.id, model.id); }}
                          >
                            <X className="size-2.5" aria-hidden="true" />
                          </button>
                        </TooltipTrigger>
                        <TooltipContent>{t("settings:providers.removeModelAria", { modelId: model.id })}</TooltipContent>
                      </Tooltip>
                    </span>
                  );
                })}
                {addingModelFor === provider.id ? (
                  <form className="flex flex-wrap items-center gap-1.5" onSubmit={event => { void handleAddModelSubmit(provider.id, event); }}>
                    <Input
                      value={newModelId}
                      onChange={event => setNewModelId(event.target.value)}
                      placeholder={t("settings:providers.modelIdPlaceholder")}
                      aria-label={t("settings:providers.fieldModelId")}
                      className="h-7 w-44 rounded-lg font-mono text-xs"
                      autoFocus
                    />
                    <Input
                      value={newModelLabel}
                      onChange={event => setNewModelLabel(event.target.value)}
                      placeholder={t("settings:providers.modelLabelPlaceholder")}
                      aria-label={t("settings:providers.fieldModelLabel")}
                      className="h-7 w-28 rounded-lg text-xs"
                    />
                    <Button type="submit" size="sm" className="h-7 rounded-lg px-2.5 text-xs" disabled={!newModelId.trim() || Boolean(busyAction)}>
                      {t("settings:providers.add")}
                    </Button>
                    <Button type="button" size="sm" variant="ghost" className="h-7 rounded-lg px-2 text-xs" onClick={() => { setAddingModelFor(null); setNewModelId(""); setNewModelLabel(""); }}>
                      {t("settings:providers.cancel")}
                    </Button>
                  </form>
                ) : (
                  <button
                    type="button"
                    className="inline-flex items-center gap-1 rounded-full border border-dashed border-border px-2.5 py-0.5 text-xs text-muted-foreground transition-colors hover:border-input hover:text-foreground"
                    onClick={() => { setAddingModelFor(provider.id); setNewModelId(""); setNewModelLabel(""); }}
                  >
                    <Plus className="size-3" aria-hidden="true" />
                    {t("settings:providers.addModel")}
                  </button>
                )}
              </div>
            </div>
          );
        })}
      </div>

      {/* Add / Edit Provider Dialog */}
      <Dialog open={dialogOpen} onOpenChange={setDialogOpen}>
        <DialogContent className="sm:max-w-xl">
          <DialogHeader>
            <DialogTitle>
              {editingProvider
                ? t("settings:providers.editTitle", { name: editingProvider.name })
                : t("settings:providers.createTitle")}
            </DialogTitle>
            <DialogDescription>
              {t("settings:providers.dialogDescription")}
            </DialogDescription>
          </DialogHeader>

          <form className="space-y-4" onSubmit={event => { void handleSaveProvider(event); }}>
            {!editingProvider && (
              <div className="space-y-1.5">
                <span className="block text-xs font-medium text-muted-foreground">
                  {t("settings:providers.quickTemplates")}
                </span>
                <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-3">
                  {PROVIDER_TEMPLATES.map(template => {
                    const active = selectedTemplateId === template.id;
                    return (
                      <button
                        key={template.id}
                        type="button"
                        onClick={() => applyTemplate(template)}
                        className={cn(
                          "rounded-lg border px-2.5 py-1.5 text-start text-xs transition-colors",
                          active
                            ? "border-foreground bg-background font-medium text-foreground"
                            : "border-border bg-background/60 text-muted-foreground hover:border-input hover:text-foreground",
                        )}
                      >
                        {t(template.labelKey)}
                      </button>
                    );
                  })}
                </div>
              </div>
            )}

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <label htmlFor="provider-id" className="block text-xs font-medium text-foreground">
                  {t("settings:providers.fieldId")}
                </label>
                <Input
                  id="provider-id"
                  value={form.id}
                  disabled={Boolean(editingProvider)}
                  onChange={event => setForm(prev => ({ ...prev, id: event.target.value }))}
                  placeholder={t("settings:providers.idPlaceholder")}
                  className="h-9 rounded-lg font-mono text-xs"
                />
              </div>
              <div className="space-y-1.5">
                <label htmlFor="provider-name" className="block text-xs font-medium text-foreground">
                  {t("settings:providers.fieldName")}
                </label>
                <Input
                  id="provider-name"
                  value={form.name}
                  onChange={event => setForm(prev => ({ ...prev, name: event.target.value }))}
                  placeholder={t("settings:providers.namePlaceholder")}
                  className="h-9 rounded-lg text-xs"
                />
              </div>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <label htmlFor="provider-adapter" className="block text-xs font-medium text-foreground">
                  {t("settings:providers.fieldAdapter")}
                </label>
                <Select
                  value={form.adapter}
                  onValueChange={value => {
                    if (!isAdapter(value)) return;
                    setForm(prev => ({
                      ...prev,
                      adapter: value,
                      authKind: value === "anthropic-messages" && prev.authKind === "none" ? "stored" : prev.authKind,
                    }));
                  }}
                >
                  <SelectTrigger id="provider-adapter" className="h-9 w-full rounded-lg font-mono text-xs">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="openai-completions">{t("settings:providers.adapterCompletions")}</SelectItem>
                    <SelectItem value="openai-responses">{t("settings:providers.adapterResponses")}</SelectItem>
                    <SelectItem value="anthropic-messages">{t("settings:providers.adapterAnthropic")}</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-1.5">
                <label htmlFor="provider-auth" className="block text-xs font-medium text-foreground">
                  {t("settings:providers.fieldAuth")}
                </label>
                <Select
                  value={form.authKind}
                  onValueChange={value => { if (isAuthKind(value)) setForm(prev => ({ ...prev, authKind: value })); }}
                >
                  <SelectTrigger id="provider-auth" className="h-9 w-full rounded-lg text-xs">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="stored">{t("settings:providers.authStored")}</SelectItem>
                    <SelectItem value="env">{t("settings:providers.authEnv")}</SelectItem>
                    {form.adapter !== "anthropic-messages" && (
                      <SelectItem value="none">{t("settings:providers.authNone")}</SelectItem>
                    )}
                  </SelectContent>
                </Select>
              </div>
            </div>

            <div className="space-y-1.5">
              <label htmlFor="provider-baseurl" className="block text-xs font-medium text-foreground">
                {t("settings:providers.fieldBaseUrl")}
              </label>
              <Input
                id="provider-baseurl"
                value={form.baseURL}
                onChange={event => setForm(prev => ({ ...prev, baseURL: event.target.value }))}
                placeholder="https://api.deepseek.com/v1"
                className="h-9 rounded-lg font-mono text-xs"
              />
            </div>

            {form.authKind === "stored" && (
              <div className="space-y-1.5">
                <label htmlFor="provider-apikey" className="block text-xs font-medium text-foreground">
                  {t("settings:providers.fieldApiKey")}
                </label>
                <Input
                  id="provider-apikey"
                  type="password"
                  autoComplete="off"
                  value={form.apiKey}
                  onChange={event => setForm(prev => ({ ...prev, apiKey: event.target.value }))}
                  placeholder={form.existingMaskedKey
                    ? t("settings:providers.keepSavedKey", { masked: form.existingMaskedKey })
                    : t("settings:providers.apiKeyPlaceholder")}
                  className="h-9 rounded-lg font-mono text-xs"
                />
              </div>
            )}

            {form.authKind === "env" && (
              <div className="space-y-1.5">
                <label htmlFor="provider-apikey-env" className="block text-xs font-medium text-foreground">
                  {t("settings:providers.fieldApiKeyEnv")}
                </label>
                <Input
                  id="provider-apikey-env"
                  value={form.apiKeyEnv}
                  onChange={event => setForm(prev => ({ ...prev, apiKeyEnv: event.target.value }))}
                  placeholder={t("settings:providers.envPlaceholder")}
                  className="h-9 rounded-lg font-mono text-xs"
                />
              </div>
            )}

            <div className="space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <label htmlFor="provider-default-model" className="block text-xs font-medium text-foreground">
                  {t("settings:providers.fieldDefaultModel")}
                </label>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className="h-6 gap-1 px-2 text-xs text-muted-foreground hover:text-foreground"
                  disabled={discovering || !form.baseURL.trim()}
                  onClick={() => { void handleFormDiscover(); }}
                >
                  {discovering
                    ? <LoaderCircle className="size-3 animate-spin" aria-hidden="true" />
                    : <RefreshCw className="size-3" aria-hidden="true" />}
                  {t("settings:providers.fetchModels")}
                </Button>
              </div>
              <Input
                id="provider-default-model"
                value={form.defaultModelId}
                onChange={event => setForm(prev => ({ ...prev, defaultModelId: event.target.value }))}
                placeholder={t("settings:providers.modelIdPlaceholder")}
                className="h-9 rounded-lg font-mono text-xs"
              />
              {discoverError && <p role="alert" className="text-xs text-status-danger">{discoverError}</p>}
              {discoveredModels.length > 0 && (
                <div className="max-h-28 overflow-y-auto overscroll-contain rounded-lg border border-border bg-background p-2">
                  <div className="flex flex-wrap gap-1.5">
                    {discoveredModels.map(id => {
                      const picked = form.defaultModelId === id;
                      return (
                        <button
                          key={id}
                          type="button"
                          onClick={() => setForm(prev => ({ ...prev, defaultModelId: id }))}
                          className={cn(
                            "rounded-full border px-2 py-0.5 font-mono text-[0.6875rem] transition-colors",
                            picked
                              ? "border-foreground bg-primary text-primary-foreground"
                              : "border-border bg-card text-foreground hover:bg-muted",
                          )}
                        >
                          {id}
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}
            </div>

            {formError && <p role="alert" className="text-xs text-status-danger">{formError}</p>}

            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => setDialogOpen(false)} disabled={saving}>
                {t("settings:providers.cancel")}
              </Button>
              <Button type="submit" disabled={saving}>
                {saving && <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />}
                {t("settings:providers.save")}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* Live Discover Models Dialog for an existing provider */}
      <Dialog open={Boolean(discoverDialogProvider)} onOpenChange={open => { if (!open) setDiscoverDialogProvider(null); }}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>
              {t("settings:providers.discoverDialogTitle", { name: discoverDialogProvider?.name ?? "" })}
            </DialogTitle>
            <DialogDescription>
              {t("settings:providers.discoverDialogDescription")}
            </DialogDescription>
          </DialogHeader>
          <Input
            value={discoverDialogFilter}
            onChange={event => setDiscoverDialogFilter(event.target.value)}
            placeholder={t("settings:providers.discoverFilterPlaceholder")}
            className="h-8 rounded-lg text-xs"
          />
          {discoverDialogLoading ? (
            <div className="flex items-center gap-2 py-6 text-xs text-muted-foreground">
              <LoaderCircle className="size-4 animate-spin" aria-hidden="true" />
              {t("settings:providers.discovering")}
            </div>
          ) : discoverDialogError ? (
            <p role="alert" className="py-4 text-xs text-status-danger">{discoverDialogError}</p>
          ) : (
            <div className="max-h-64 divide-y divide-separator overflow-y-auto overscroll-contain rounded-xl border border-border bg-background">
              {filteredDiscoverList.map(id => {
                const alreadyAdded = Boolean(discoverDialogProvider?.models.some(item => item.id === id));
                return (
                  <div key={id} className="flex items-center justify-between gap-2 px-3 py-2">
                    <span className="min-w-0 truncate font-mono text-xs text-foreground">{id}</span>
                    {alreadyAdded ? (
                      <span className="inline-flex shrink-0 items-center gap-1 text-xs text-status-success">
                        <Check className="size-3" aria-hidden="true" />
                        {t("settings:providers.added")}
                      </span>
                    ) : (
                      <Button
                        size="sm"
                        variant="outline"
                        className="h-6 shrink-0 rounded-md px-2 text-xs"
                        disabled={Boolean(busyAction)}
                        onClick={() => { if (discoverDialogProvider) void handleImportDiscoveredModel(discoverDialogProvider, id); }}
                      >
                        {t("settings:providers.add")}
                      </Button>
                    )}
                  </div>
                );
              })}
            </div>
          )}
          <DialogFooter>
            <Button variant="outline" onClick={() => setDiscoverDialogProvider(null)}>
              {t("common:close")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Delete Provider Confirmation */}
      <AlertDialog open={Boolean(deleteTarget)} onOpenChange={open => { if (!open) setDeleteTarget(null); }}>
        <AlertDialogContent size="sm">
          <AlertDialogHeader>
            <AlertDialogTitle>{t("settings:providers.deleteTitle")}</AlertDialogTitle>
            <AlertDialogDescription>
              {t("settings:providers.deleteDescription", { name: deleteTarget?.name ?? "" })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("settings:providers.cancel")}</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              onClick={() => { if (deleteTarget) void handleDeleteProvider(deleteTarget); }}
            >
              {t("settings:providers.deleteConfirm")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  );
}
