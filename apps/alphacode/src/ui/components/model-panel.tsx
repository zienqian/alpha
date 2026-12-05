import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useKeyboard, useTerminalDimensions } from "@opentui/react";
import type {
  CustomProviderSummary,
  ProviderAdapterKind,
  ProviderAuthKind,
  ProviderCatalog,
  ReasoningEffort,
  SessionManager,
} from "@alpha/alphacode-app-server/contracts";
import { useTranslation } from "../../i18n/react";
import { colors } from "../theme";

export interface ModelOption {
  readonly id: string;
  readonly label?: string;
  readonly reasoningEffort?: ReasoningEffort;
}

export const REASONING_EFFORTS: readonly ReasoningEffort[] = ["off", "minimal", "low", "medium", "high", "xhigh"];
const ADAPTERS: readonly ProviderAdapterKind[] = ["openai-completions", "openai-responses", "anthropic-messages"];
const AUTH_KINDS: readonly ProviderAuthKind[] = ["stored", "env", "none"];

const PROVIDER_TEMPLATES = [
  {
    id: "custom",
    titleKey: "chat:providers.templateCustom",
    subtitleKey: "chat:providers.templateCustomSub",
    name: "",
    adapter: "openai-completions",
    baseURL: "https://api.example.com/v1",
    authKind: "stored",
    apiKeyEnv: "CUSTOM_API_KEY",
    defaultModelId: "",
  },
  {
    id: "deepseek",
    titleKey: "chat:providers.templateDeepSeek",
    subtitleKey: "chat:providers.templateDeepSeekSub",
    name: "DeepSeek",
    adapter: "openai-completions",
    baseURL: "https://api.deepseek.com/v1",
    authKind: "stored",
    apiKeyEnv: "DEEPSEEK_API_KEY",
    defaultModelId: "deepseek-chat",
  },
  {
    id: "openrouter",
    titleKey: "chat:providers.templateOpenRouter",
    subtitleKey: "chat:providers.templateOpenRouterSub",
    name: "OpenRouter",
    adapter: "openai-completions",
    baseURL: "https://openrouter.ai/api/v1",
    authKind: "stored",
    apiKeyEnv: "OPENROUTER_API_KEY",
    defaultModelId: "anthropic/claude-sonnet-4",
  },
  {
    id: "ollama",
    titleKey: "chat:providers.templateOllama",
    subtitleKey: "chat:providers.templateOllamaSub",
    name: "Ollama",
    adapter: "openai-completions",
    baseURL: "http://127.0.0.1:11434/v1",
    authKind: "none",
    apiKeyEnv: "",
    defaultModelId: "qwen2.5-coder:14b",
  },
  {
    id: "anthropic",
    titleKey: "chat:providers.templateAnthropic",
    subtitleKey: "chat:providers.templateAnthropicSub",
    name: "Anthropic",
    adapter: "anthropic-messages",
    baseURL: "https://api.anthropic.com/v1",
    authKind: "stored",
    apiKeyEnv: "ANTHROPIC_API_KEY",
    defaultModelId: "claude-sonnet-4-20250514",
  },
  {
    id: "openai",
    titleKey: "chat:providers.templateOpenAI",
    subtitleKey: "chat:providers.templateOpenAISub",
    name: "OpenAI",
    adapter: "openai-responses",
    baseURL: "https://api.openai.com/v1",
    authKind: "stored",
    apiKeyEnv: "OPENAI_API_KEY",
    defaultModelId: "gpt-5.4",
  },
] as const;

type ProviderTemplate = (typeof PROVIDER_TEMPLATES)[number];

type PanelView =
  | { readonly kind: "models" }
  | { readonly kind: "providers" }
  | { readonly kind: "templates"; readonly returnTo: "models" | "providers" }
  | { readonly kind: "provider-form"; readonly editing: boolean; readonly returnTo: "models" | "providers" }
  | { readonly kind: "add-model"; readonly returnTo: "models" | "providers" }
  | {
    readonly kind: "discover";
    readonly target: "provider-form" | "add-model" | "provider-list";
    readonly providerId?: string;
    readonly editing?: boolean;
    readonly returnTo?: "models" | "providers";
  };

interface ProviderFormState {
  readonly id: string;
  readonly name: string;
  readonly adapter: ProviderAdapterKind;
  readonly baseURL: string;
  readonly authKind: ProviderAuthKind;
  readonly apiKey: string;
  readonly existingMaskedKey?: string;
  readonly apiKeyEnv: string;
  readonly defaultModelId: string;
}

interface AddModelFormState {
  readonly providerId: string;
  readonly modelId: string;
  readonly label: string;
}

type ProviderFieldKey = "id" | "name" | "adapter" | "baseURL" | "authKind" | "apiKey" | "apiKeyEnv" | "defaultModelId";
type AddModelFieldKey = "providerId" | "modelId" | "label";

type ModelRow =
  | {
    readonly kind: "model";
    readonly key: string;
    readonly id: string;
    readonly providerId?: string;
    readonly providerName?: string;
    readonly label?: string;
    readonly reasoningEffort?: ReasoningEffort;
    readonly custom: boolean;
    readonly removable: boolean;
  }
  | { readonly kind: "action"; readonly key: string; readonly action: "connect-provider" | "add-model" };

type ProviderRow =
  | { readonly kind: "provider"; readonly provider: CustomProviderSummary }
  | { readonly kind: "action"; readonly action: "connect-provider" };

function sanitizePrintable(raw: string): string {
  return Array.from(raw.replace(/[\r\n]+/g, ""))
    .filter(char => {
      const code = char.codePointAt(0) ?? 0;
      return code >= 32 && code !== 127;
    })
    .join("");
}

function dropLastChar(text: string): string {
  return Array.from(text).slice(0, -1).join("");
}

function maskInput(text: string): string {
  const len = Array.from(text).length;
  return len > 0 ? "•".repeat(Math.min(len, 32)) : "";
}

function providerFieldsFor(form: ProviderFormState, editing: boolean): readonly ProviderFieldKey[] {
  const list: ProviderFieldKey[] = [];
  if (!editing) list.push("id");
  list.push("name", "adapter", "baseURL", "authKind");
  if (form.authKind === "stored") list.push("apiKey");
  else if (form.authKind === "env") list.push("apiKeyEnv");
  list.push("defaultModelId");
  return list;
}

function authBadge(provider: CustomProviderSummary, t: (key: string) => string): { text: string; color: string } {
  if (provider.authKind === "none") return { text: t("chat:providers.badgeNoAuth"), color: colors.muted };
  if (provider.authKind === "stored") {
    return provider.authConfigured
      ? { text: provider.maskedKey ? `✓ ${provider.maskedKey}` : t("chat:providers.badgeKeySet"), color: colors.success }
      : { text: t("chat:providers.badgeKeyMissing"), color: colors.warning };
  }
  const envLabel = provider.apiKeyEnv ? `$${provider.apiKeyEnv}` : "$ENV";
  return provider.authConfigured
    ? { text: `✓ ${envLabel}`, color: colors.success }
    : { text: `⚠ ${envLabel}`, color: colors.warning };
}

export function ModelPanel(props: {
  currentModelId: string;
  currentProviderId?: string;
  initialTab?: "models" | "providers";
  manager?: SessionManager;
  recentModels: readonly string[];
  presetModels?: readonly ModelOption[];
  reasoningEffort?: ReasoningEffort;
  busy: boolean;
  saving: boolean;
  onSelect: (modelId: string, providerId?: string, presetEffort?: ReasoningEffort, forceReload?: boolean) => void;
  onEffortChange?: (effort: ReasoningEffort) => void;
  onNotify?: (text: string, tone?: "muted" | "accent" | "success" | "warning" | "error") => void;
  onReadClipboardText?: () => Promise<string | undefined>;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const dimensions = useTerminalDimensions();
  const canManageProviders = Boolean(props.manager?.getProviderCatalog && props.manager?.saveCustomProvider);

  const [view, setView] = useState<PanelView>(() => ({
    kind: props.initialTab === "providers" && canManageProviders ? "providers" : "models",
  }));
  const [catalog, setCatalog] = useState<ProviderCatalog | undefined>(undefined);
  const [working, setWorking] = useState(false);
  const [errorText, setErrorText] = useState<string | undefined>(undefined);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | undefined>(undefined);

  // Models tab state
  const [query, setQuery] = useState("");
  const [modelSelected, setModelSelected] = useState(0);

  // Providers / templates tab state
  const [providerSelected, setProviderSelected] = useState(0);
  const [templateSelected, setTemplateSelected] = useState(0);

  // Provider form state
  const [providerForm, setProviderForm] = useState<ProviderFormState>({
    id: "",
    name: "",
    adapter: "openai-completions",
    baseURL: "",
    authKind: "stored",
    apiKey: "",
    apiKeyEnv: "",
    defaultModelId: "",
  });
  const [providerFieldIndex, setProviderFieldIndex] = useState(0);

  // Add model form state
  const [addModelForm, setAddModelForm] = useState<AddModelFormState>({
    providerId: "default",
    modelId: "",
    label: "",
  });
  const [addModelFieldIndex, setAddModelFieldIndex] = useState(0);

  // Discover state
  const [discoveredModels, setDiscoveredModels] = useState<readonly string[]>([]);
  const [discoverQuery, setDiscoverQuery] = useState("");
  const [discoverSelected, setDiscoverSelected] = useState(0);

  const currentEffort: ReasoningEffort = props.reasoningEffort ?? "off";
  const providers = useMemo(() => catalog?.providers ?? [], [catalog]);

  const refreshCatalog = useCallback(async () => {
    if (!props.manager?.getProviderCatalog) return;
    try {
      const next = await props.manager.getProviderCatalog();
      setCatalog(next);
    } catch {
      /* Keep static presets if catalog cannot be fetched. */
    }
  }, [props.manager]);

  useEffect(() => {
    if (!canManageProviders) return;
    void refreshCatalog();
  }, [canManageProviders, refreshCatalog]);

  const modelRows = useMemo<readonly ModelRow[]>(() => {
    const entries: Array<Extract<ModelRow, { kind: "model" }>> = [];
    const seen = new Set<string>();
    const addEntry = (entry: Omit<Extract<ModelRow, { kind: "model" }>, "kind" | "key">) => {
      const key = `${entry.providerId ?? ""}::${entry.id}`;
      if (!entry.id || seen.has(key)) return;
      seen.add(key);
      entries.push({ ...entry, kind: "model", key });
    };

    // 1. Custom providers' models
    for (const provider of providers) {
      for (const model of provider.models) {
        addEntry({
          id: model.id,
          providerId: provider.id,
          providerName: provider.name,
          label: model.label,
          reasoningEffort: model.reasoningEffort,
          custom: false,
          removable: canManageProviders,
        });
      }
    }

    // 2. Default workspace presets (from catalog or props)
    const defaultPresets = catalog?.presetModels?.length ? catalog.presetModels : (props.presetModels ?? []);
    for (const preset of defaultPresets) {
      addEntry({
        id: preset.id,
        providerId: undefined,
        providerName: providers.length > 0 ? t("chat:providers.defaultBadge") : undefined,
        label: preset.label,
        reasoningEffort: preset.reasoningEffort,
        custom: false,
        removable: Boolean(canManageProviders && catalog?.presetModels?.some(item => item.id === preset.id)),
      });
    }

    // 3. Current active model & recent models
    const currentProvider = props.currentProviderId ? providers.find(item => item.id === props.currentProviderId) : undefined;
    addEntry({
      id: props.currentModelId,
      providerId: props.currentProviderId,
      providerName: currentProvider?.name ?? (props.currentProviderId || (providers.length > 0 ? t("chat:providers.defaultBadge") : undefined)),
      custom: false,
      removable: false,
    });
    for (const id of props.recentModels) {
      if (entries.some(item => item.id === id)) continue;
      addEntry({
        id,
        providerId: undefined,
        providerName: providers.length > 0 ? t("chat:providers.defaultBadge") : undefined,
        custom: false,
        removable: false,
      });
    }

    // Keep active (providerId, modelId) pinned at the top.
    const currentKey = `${props.currentProviderId ?? ""}::${props.currentModelId}`;
    const ordered: Array<Extract<ModelRow, { kind: "model" }>> = [];
    const currentEntry = entries.find(item => item.key === currentKey);
    if (currentEntry) ordered.push(currentEntry);
    for (const item of entries) {
      if (item.key !== currentKey) ordered.push(item);
    }

    const trimmed = query.trim();
    const lower = trimmed.toLowerCase();
    const filtered = trimmed
      ? ordered.filter(item =>
        item.id.toLowerCase().includes(lower)
        || (item.label?.toLowerCase().includes(lower) ?? false)
        || (item.providerId?.toLowerCase().includes(lower) ?? false)
        || (item.providerName?.toLowerCase().includes(lower) ?? false)
        || (item.providerId ? `${item.providerId}/${item.id}`.toLowerCase().includes(lower) : false))
      : ordered;

    const exactMatch = trimmed
      ? ordered.some(item => item.id === trimmed || (item.providerId && `${item.providerId}/${item.id}` === trimmed))
      : true;

    const result: ModelRow[] = [...filtered];
    if (trimmed && !exactMatch) {
      result.unshift({
        kind: "model",
        key: `custom::${trimmed}`,
        id: trimmed,
        providerId: props.currentProviderId,
        custom: true,
        removable: false,
      });
    }

    if (canManageProviders && !trimmed) {
      result.push({ kind: "action", key: "action::connect-provider", action: "connect-provider" });
      if (providers.length > 0) {
        result.push({ kind: "action", key: "action::add-model", action: "add-model" });
      }
    }
    return result;
  }, [providers, catalog, props.presetModels, props.currentModelId, props.currentProviderId, props.recentModels, query, canManageProviders, t]);

  const providerRows = useMemo<readonly ProviderRow[]>(() => [
    ...providers.map(provider => ({ kind: "provider" as const, provider })),
    { kind: "action" as const, action: "connect-provider" as const },
  ], [providers]);

  const filteredDiscovered = useMemo(() => {
    const trimmed = discoverQuery.trim().toLowerCase();
    if (!trimmed) return discoveredModels;
    return discoveredModels.filter(id => id.toLowerCase().includes(trimmed));
  }, [discoveredModels, discoverQuery]);

  const clampedModelIdx = modelRows.length ? Math.min(modelSelected, modelRows.length - 1) : 0;
  const clampedProviderIdx = providerRows.length ? Math.min(providerSelected, providerRows.length - 1) : 0;
  const clampedTemplateIdx = Math.min(templateSelected, PROVIDER_TEMPLATES.length - 1);
  const clampedDiscoverIdx = filteredDiscovered.length ? Math.min(discoverSelected, filteredDiscovered.length - 1) : 0;

  const openTemplateForm = useCallback((template: ProviderTemplate, returnTo: "models" | "providers") => {
    setErrorText(undefined);
    setProviderForm({
      id: template.id === "custom" ? "" : template.id,
      name: template.id === "custom" ? "" : template.name,
      adapter: template.adapter,
      baseURL: template.baseURL,
      authKind: template.authKind,
      apiKey: "",
      existingMaskedKey: undefined,
      apiKeyEnv: template.apiKeyEnv,
      defaultModelId: template.defaultModelId,
    });
    // Jump straight to ID for Custom, API Key for stored templates, or Default Model for local Ollama.
    setProviderFieldIndex(template.id === "custom" ? 0 : 5);
    setView({ kind: "provider-form", editing: false, returnTo });
  }, []);

  const openEditProviderForm = useCallback((provider: CustomProviderSummary, returnTo: "models" | "providers") => {
    setErrorText(undefined);
    const preferredModel = props.currentProviderId === provider.id && provider.models.some(item => item.id === props.currentModelId)
      ? props.currentModelId
      : (provider.models[0]?.id ?? "");
    setProviderForm({
      id: provider.id,
      name: provider.name,
      adapter: provider.adapter,
      baseURL: provider.baseURL,
      authKind: provider.authKind,
      apiKey: "",
      existingMaskedKey: provider.maskedKey,
      apiKeyEnv: provider.apiKeyEnv ?? "",
      defaultModelId: preferredModel,
    });
    setProviderFieldIndex(0);
    setView({ kind: "provider-form", editing: true, returnTo });
  }, [props.currentModelId, props.currentProviderId]);

  const openAddModelView = useCallback((providerId: string, returnTo: "models" | "providers") => {
    setErrorText(undefined);
    setAddModelForm({ providerId, modelId: "", label: "" });
    setAddModelFieldIndex(1);
    setView({ kind: "add-model", returnTo });
  }, []);

  const runDiscover = useCallback(async (
    target: "provider-form" | "add-model" | "provider-list",
    options: {
      providerId?: string;
      baseURL?: string;
      adapter?: ProviderAdapterKind;
      authKind?: ProviderAuthKind;
      apiKeyEnv?: string;
      apiKey?: string;
    },
    meta: { editing?: boolean; returnTo?: "models" | "providers" } = {},
  ) => {
    if (!props.manager?.discoverProviderModels) {
      setErrorText(t("chat:providers.discoverUnavailable"));
      return;
    }
    setWorking(true);
    setErrorText(undefined);
    try {
      const models = await props.manager.discoverProviderModels(options);
      setWorking(false);
      if (models.length === 0) {
        setErrorText(t("chat:providers.discoverEmpty"));
        return;
      }
      setDiscoveredModels(models);
      setDiscoverQuery("");
      setDiscoverSelected(0);
      setView({
        kind: "discover",
        target,
        providerId: options.providerId,
        editing: meta.editing,
        returnTo: meta.returnTo,
      });
    } catch {
      setWorking(false);
      setErrorText(t("chat:providers.discoverFailed"));
    }
  }, [props.manager, t]);

  const submitProviderForm = useCallback(async (form: ProviderFormState, editing: boolean, returnTo: "models" | "providers") => {
    if (!props.manager?.saveCustomProvider) return;
    const id = form.id.trim();
    if (!id || !/^[A-Za-z0-9._-]+$/.test(id) || id === "default") {
      setErrorText(t("chat:providers.invalidId"));
      return;
    }
    const baseURL = form.baseURL.trim();
    try {
      const parsed = new URL(baseURL);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new Error("protocol");
    } catch {
      setErrorText(t("chat:providers.invalidUrl"));
      return;
    }
    if (form.adapter === "anthropic-messages" && form.authKind === "none") {
      setErrorText(t("chat:providers.anthropicNeedsAuth"));
      return;
    }
    if (form.authKind === "stored" && !form.apiKey.trim() && !form.existingMaskedKey) {
      setErrorText(t("chat:providers.apiKeyRequired"));
      return;
    }
    if (form.authKind === "env" && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(form.apiKeyEnv.trim())) {
      setErrorText(t("chat:providers.invalidEnv"));
      return;
    }

    setWorking(true);
    setErrorText(undefined);
    const defaultModel = form.defaultModelId.trim();
    const existing = providers.find(item => item.id === id);
    const nextModels = existing ? [...existing.models] : [];
    if (defaultModel && !nextModels.some(item => item.id === defaultModel)) {
      nextModels.unshift({ id: defaultModel });
    }
    try {
      const nextCatalog = await props.manager.saveCustomProvider({
        id,
        name: form.name.trim() || id,
        adapter: form.adapter,
        baseURL,
        authKind: form.authKind,
        ...(form.authKind === "env" ? { apiKeyEnv: form.apiKeyEnv.trim() } : {}),
        ...(form.authKind === "stored" && form.apiKey.trim() ? { apiKey: form.apiKey.trim() } : {}),
        models: nextModels,
        ...(defaultModel && !editing ? { setDefaultModelId: defaultModel } : {}),
      });
      setCatalog(nextCatalog);
      setWorking(false);
      props.onNotify?.(t("chat:providers.saved", { name: form.name.trim() || id }), "success");
      if (!editing && defaultModel && !props.busy) {
        props.onSelect(defaultModel, id, undefined, true);
      } else if (editing && props.currentProviderId === id && !props.busy) {
        // Hot-reload credentials/baseURL for the active provider without hijacking the active model.
        props.onSelect(defaultModel || props.currentModelId, id, undefined, true);
      } else {
        setView({ kind: returnTo });
      }
    } catch {
      setWorking(false);
      setErrorText(t("chat:providers.saveFailed"));
    }
  }, [props, providers, t]);

  const submitAddModelForm = useCallback(async (form: AddModelFormState, returnTo: "models" | "providers") => {
    if (!props.manager?.addProviderModel) return;
    const modelId = form.modelId.trim();
    if (!modelId) {
      setErrorText(t("chat:providers.modelIdRequired"));
      return;
    }
    setWorking(true);
    setErrorText(undefined);
    try {
      const nextCatalog = await props.manager.addProviderModel(form.providerId, {
        id: modelId,
        ...(form.label.trim() ? { label: form.label.trim() } : {}),
      });
      setCatalog(nextCatalog);
      setWorking(false);
      props.onNotify?.(t("chat:providers.modelAdded", { modelId }), "success");
      setView({ kind: returnTo });
    } catch {
      setWorking(false);
      setErrorText(t("chat:providers.saveFailed"));
    }
  }, [props, t]);

  // Keep latest mutable state accessible inside OpenTUI's single keyboard handler.
  const stateRef = useRef({
    view,
    modelRows,
    providerRows,
    filteredDiscovered,
    clampedModelIdx,
    clampedProviderIdx,
    clampedTemplateIdx,
    clampedDiscoverIdx,
    currentEffort,
    providerForm,
    providerFieldIndex,
    addModelForm,
    addModelFieldIndex,
    providers,
    confirmDeleteId,
    working,
  });
  stateRef.current = {
    view,
    modelRows,
    providerRows,
    filteredDiscovered,
    clampedModelIdx,
    clampedProviderIdx,
    clampedTemplateIdx,
    clampedDiscoverIdx,
    currentEffort,
    providerForm,
    providerFieldIndex,
    addModelForm,
    addModelFieldIndex,
    providers,
    confirmDeleteId,
    working,
  };

  useKeyboard(key => {
    if (key.defaultPrevented) return;
    const cur = stateRef.current;
    if (props.saving || cur.working) {
      key.preventDefault();
      return;
    }

    // Paste support via Ctrl+V inside form views and search inputs
    if (key.ctrl && key.name === "v" && props.onReadClipboardText) {
      key.preventDefault();
      void props.onReadClipboardText().then(raw => {
        const clean = raw ? sanitizePrintable(raw).trim() : "";
        if (!clean) return;
        const latest = stateRef.current;
        if (latest.view.kind === "models") {
          setQuery(prev => prev + clean);
          setModelSelected(0);
        } else if (latest.view.kind === "discover") {
          setDiscoverQuery(prev => prev + clean);
          setDiscoverSelected(0);
        } else if (latest.view.kind === "provider-form") {
          const fields = providerFieldsFor(latest.providerForm, latest.view.editing);
          const field = fields[Math.min(latest.providerFieldIndex, fields.length - 1)];
          if (field === "id" || field === "name" || field === "baseURL" || field === "apiKey" || field === "apiKeyEnv" || field === "defaultModelId") {
            setProviderForm(prev => ({ ...prev, [field]: prev[field] + clean }));
          }
        } else if (latest.view.kind === "add-model") {
          const fields: readonly AddModelFieldKey[] = ["providerId", "modelId", "label"];
          const field = fields[Math.min(latest.addModelFieldIndex, fields.length - 1)];
          if (field === "modelId" || field === "label") {
            setAddModelForm(prev => ({ ...prev, [field]: prev[field] + clean }));
          }
        }
      });
      return;
    }

    // 1. MODELS VIEW
    if (cur.view.kind === "models") {
      if (key.ctrl && !key.meta && !key.super) {
        if (key.name === "u") {
          key.preventDefault();
          setQuery("");
          setModelSelected(0);
          return;
        }
        if (key.name === "p" && canManageProviders) {
          key.preventDefault();
          setErrorText(undefined);
          setConfirmDeleteId(undefined);
          setView({ kind: "providers" });
          return;
        }
        if (key.name === "a" && canManageProviders) {
          key.preventDefault();
          if (cur.providers.length > 0 && cur.providers[0]) {
            openAddModelView(cur.providers[0].id, "models");
          } else {
            setTemplateSelected(0);
            setView({ kind: "templates", returnTo: "models" });
          }
          return;
        }
        if (key.name === "d" && props.manager?.setDefaultModel) {
          key.preventDefault();
          const chosen = cur.modelRows[cur.clampedModelIdx];
          if (chosen?.kind === "model") {
            setWorking(true);
            void props.manager.setDefaultModel(chosen.id, chosen.providerId).then(
              nextCatalog => {
                setCatalog(nextCatalog);
                setWorking(false);
                props.onNotify?.(t("chat:providers.defaultSet", {
                  modelId: chosen.providerId ? `${chosen.providerId}/${chosen.id}` : chosen.id,
                }), "success");
              },
              () => {
                setWorking(false);
                setErrorText(t("chat:providers.saveFailed"));
              },
            );
          }
          return;
        }
        if (key.name === "x" && props.manager?.removeProviderModel) {
          key.preventDefault();
          const chosen = cur.modelRows[cur.clampedModelIdx];
          if (chosen?.kind === "model" && chosen.removable) {
            setWorking(true);
            void props.manager.removeProviderModel(chosen.providerId ?? "default", chosen.id).then(
              nextCatalog => {
                setCatalog(nextCatalog);
                setWorking(false);
                props.onNotify?.(t("chat:providers.modelRemoved", { modelId: chosen.id }), "muted");
              },
              () => {
                setWorking(false);
                setErrorText(t("chat:providers.saveFailed"));
              },
            );
          }
          return;
        }
        return;
      }
      if (key.meta || key.super) return;
      if (key.name === "escape") {
        key.preventDefault();
        props.onClose();
        return;
      }
      if ((key.name === "tab" || key.name === "left" || key.name === "right") && props.onEffortChange) {
        key.preventDefault();
        if (props.busy) return;
        const idx = REASONING_EFFORTS.indexOf(cur.currentEffort);
        const step = key.name === "left" || (key.name === "tab" && key.shift) ? -1 : 1;
        const next = REASONING_EFFORTS[(idx + step + REASONING_EFFORTS.length) % REASONING_EFFORTS.length] ?? "off";
        props.onEffortChange(next);
        return;
      }
      if (key.name === "up" || key.name === "down") {
        key.preventDefault();
        const count = cur.modelRows.length;
        if (count > 0) setModelSelected((cur.clampedModelIdx + (key.name === "up" ? -1 : 1) + count) % count);
        return;
      }
      if (key.name === "return") {
        key.preventDefault();
        const chosen = cur.modelRows[cur.clampedModelIdx];
        if (!chosen) return;
        if (chosen.kind === "action") {
          if (chosen.action === "connect-provider") {
            setTemplateSelected(0);
            setView({ kind: "templates", returnTo: "models" });
          } else {
            openAddModelView(cur.providers[0]?.id ?? "default", "models");
          }
          return;
        }
        if (props.busy) return;
        if (chosen.custom) {
          const slashIdx = chosen.id.indexOf("/");
          if (slashIdx > 0) {
            const maybeProvider = chosen.id.slice(0, slashIdx);
            const restModel = chosen.id.slice(slashIdx + 1).trim();
            if (restModel && cur.providers.some(item => item.id === maybeProvider)) {
              props.onSelect(restModel, maybeProvider);
              return;
            }
          }
          props.onSelect(chosen.id, props.currentProviderId);
          return;
        }
        props.onSelect(chosen.id, chosen.providerId ?? "", chosen.reasoningEffort);
        return;
      }
      if (key.name === "backspace") {
        key.preventDefault();
        setQuery(dropLastChar);
        setModelSelected(0);
        return;
      }
      if (key.sequence && !key.sequence.startsWith("\u001b")) {
        const printable = sanitizePrintable(key.sequence);
        if (printable) {
          key.preventDefault();
          setQuery(prev => prev + printable);
          setModelSelected(0);
        }
      }
      return;
    }

    // 2. PROVIDERS VIEW
    if (cur.view.kind === "providers") {
      if (key.ctrl && key.name === "p") {
        key.preventDefault();
        setErrorText(undefined);
        setConfirmDeleteId(undefined);
        setView({ kind: "models" });
        return;
      }
      if (key.ctrl && key.name === "a") {
        key.preventDefault();
        const chosen = cur.providerRows[cur.clampedProviderIdx];
        if (chosen?.kind === "provider") openAddModelView(chosen.provider.id, "providers");
        else { setTemplateSelected(0); setView({ kind: "templates", returnTo: "providers" }); }
        return;
      }
      if (key.ctrl && key.name === "f") {
        key.preventDefault();
        const chosen = cur.providerRows[cur.clampedProviderIdx];
        if (chosen?.kind === "provider") {
          void runDiscover("provider-list", { providerId: chosen.provider.id });
        }
        return;
      }
      if (key.ctrl || key.meta || key.super) return;
      if (key.name === "escape") {
        key.preventDefault();
        setConfirmDeleteId(undefined);
        props.onClose();
        return;
      }
      if (key.name === "tab") {
        key.preventDefault();
        setErrorText(undefined);
        setConfirmDeleteId(undefined);
        setView({ kind: "models" });
        return;
      }
      if (key.name === "up" || key.name === "down") {
        key.preventDefault();
        setConfirmDeleteId(undefined);
        const count = cur.providerRows.length;
        if (count > 0) setProviderSelected((cur.clampedProviderIdx + (key.name === "up" ? -1 : 1) + count) % count);
        return;
      }
      if (key.name === "return") {
        key.preventDefault();
        setConfirmDeleteId(undefined);
        const chosen = cur.providerRows[cur.clampedProviderIdx];
        if (!chosen) return;
        if (chosen.kind === "action") {
          setTemplateSelected(0);
          setView({ kind: "templates", returnTo: "providers" });
        } else {
          openEditProviderForm(chosen.provider, "providers");
        }
        return;
      }
      const lowerKey = key.sequence?.toLowerCase();
      if (lowerKey === "a") {
        key.preventDefault();
        setConfirmDeleteId(undefined);
        const chosen = cur.providerRows[cur.clampedProviderIdx];
        if (chosen?.kind === "provider") openAddModelView(chosen.provider.id, "providers");
        else { setTemplateSelected(0); setView({ kind: "templates", returnTo: "providers" }); }
        return;
      }
      if (lowerKey === "f") {
        key.preventDefault();
        setConfirmDeleteId(undefined);
        const chosen = cur.providerRows[cur.clampedProviderIdx];
        if (chosen?.kind === "provider") {
          void runDiscover("provider-list", { providerId: chosen.provider.id });
        }
        return;
      }
      if (lowerKey === "x" || key.name === "delete" || key.name === "backspace") {
        key.preventDefault();
        const chosen = cur.providerRows[cur.clampedProviderIdx];
        if (chosen?.kind !== "provider" || !props.manager?.deleteCustomProvider) return;
        if (cur.confirmDeleteId !== chosen.provider.id) {
          setConfirmDeleteId(chosen.provider.id);
          return;
        }
        setConfirmDeleteId(undefined);
        setWorking(true);
        void props.manager.deleteCustomProvider(chosen.provider.id).then(
          nextCatalog => {
            setCatalog(nextCatalog);
            setWorking(false);
            props.onNotify?.(t("chat:providers.deleted", { name: chosen.provider.name }), "muted");
          },
          () => {
            setWorking(false);
            setErrorText(t("chat:providers.deleteFailed"));
          },
        );
        return;
      }
      return;
    }

    // 3. TEMPLATES VIEW
    if (cur.view.kind === "templates") {
      if (key.ctrl || key.meta || key.super) return;
      if (key.name === "escape") {
        key.preventDefault();
        setView({ kind: cur.view.returnTo });
        return;
      }
      if (key.name === "up" || key.name === "down") {
        key.preventDefault();
        const count = PROVIDER_TEMPLATES.length;
        setTemplateSelected((cur.clampedTemplateIdx + (key.name === "up" ? -1 : 1) + count) % count);
        return;
      }
      if (key.name === "return") {
        key.preventDefault();
        const template = PROVIDER_TEMPLATES[cur.clampedTemplateIdx];
        if (template) openTemplateForm(template, cur.view.returnTo);
        return;
      }
      return;
    }

    // 4. PROVIDER FORM VIEW
    if (cur.view.kind === "provider-form") {
      const fields = providerFieldsFor(cur.providerForm, cur.view.editing);
      const clampedIdx = Math.min(cur.providerFieldIndex, fields.length - 1);
      const activeField = fields[clampedIdx] ?? "defaultModelId";

      if (key.ctrl && !key.meta && !key.super) {
        if (key.name === "s") {
          key.preventDefault();
          void submitProviderForm(cur.providerForm, cur.view.editing, cur.view.returnTo);
          return;
        }
        if (key.name === "f") {
          key.preventDefault();
          void runDiscover("provider-form", {
            providerId: cur.view.editing ? cur.providerForm.id : undefined,
            baseURL: cur.providerForm.baseURL,
            adapter: cur.providerForm.adapter,
            authKind: cur.providerForm.authKind,
            apiKeyEnv: cur.providerForm.apiKeyEnv,
            apiKey: cur.providerForm.apiKey,
          }, { editing: cur.view.editing, returnTo: cur.view.returnTo });
          return;
        }
        if (key.name === "u") {
          key.preventDefault();
          if (activeField !== "adapter" && activeField !== "authKind") {
            setProviderForm(prev => ({ ...prev, [activeField]: "" }));
          }
          return;
        }
        return;
      }
      if (key.meta || key.super) return;
      if (key.name === "escape") {
        key.preventDefault();
        setErrorText(undefined);
        setView(cur.view.editing ? { kind: cur.view.returnTo } : { kind: "templates", returnTo: cur.view.returnTo });
        return;
      }
      if (key.name === "up" || (key.name === "tab" && key.shift)) {
        key.preventDefault();
        setProviderFieldIndex((clampedIdx - 1 + fields.length) % fields.length);
        return;
      }
      if (key.name === "down" || key.name === "tab") {
        key.preventDefault();
        setProviderFieldIndex((clampedIdx + 1) % fields.length);
        return;
      }
      if (key.name === "left" || key.name === "right") {
        if (activeField === "adapter") {
          key.preventDefault();
          const idx = ADAPTERS.indexOf(cur.providerForm.adapter);
          const step = key.name === "left" ? -1 : 1;
          const nextAdapter = ADAPTERS[(idx + step + ADAPTERS.length) % ADAPTERS.length] ?? "openai-completions";
          setProviderForm(prev => ({
            ...prev,
            adapter: nextAdapter,
            authKind: nextAdapter === "anthropic-messages" && prev.authKind === "none" ? "stored" : prev.authKind,
          }));
          setErrorText(undefined);
          return;
        }
        if (activeField === "authKind") {
          key.preventDefault();
          const allowed: readonly ProviderAuthKind[] = cur.providerForm.adapter === "anthropic-messages"
            ? ["stored", "env"]
            : AUTH_KINDS;
          const idx = Math.max(0, allowed.indexOf(cur.providerForm.authKind));
          const step = key.name === "left" ? -1 : 1;
          const nextAuth = allowed[(idx + step + allowed.length) % allowed.length] ?? "stored";
          setProviderForm(prev => ({ ...prev, authKind: nextAuth }));
          setErrorText(undefined);
          return;
        }
        return;
      }
      if (key.name === "return") {
        key.preventDefault();
        if (clampedIdx < fields.length - 1) {
          setProviderFieldIndex(clampedIdx + 1);
        } else {
          void submitProviderForm(cur.providerForm, cur.view.editing, cur.view.returnTo);
        }
        return;
      }
      if (key.name === "backspace") {
        key.preventDefault();
        if (activeField !== "adapter" && activeField !== "authKind") {
          setProviderForm(prev => ({ ...prev, [activeField]: dropLastChar(prev[activeField]) }));
          setErrorText(undefined);
        }
        return;
      }
      if (key.sequence && !key.sequence.startsWith("\u001b")) {
        const printable = sanitizePrintable(key.sequence);
        if (printable && activeField !== "adapter" && activeField !== "authKind") {
          key.preventDefault();
          setProviderForm(prev => ({ ...prev, [activeField]: prev[activeField] + printable }));
          setErrorText(undefined);
        }
      }
      return;
    }

    // 5. ADD MODEL VIEW
    if (cur.view.kind === "add-model") {
      const fields: readonly AddModelFieldKey[] = ["providerId", "modelId", "label"];
      const clampedIdx = Math.min(cur.addModelFieldIndex, fields.length - 1);
      const activeField = fields[clampedIdx] ?? "modelId";
      const providerTargets = [...cur.providers.map(item => item.id), "default"];

      if (key.ctrl && !key.meta && !key.super) {
        if (key.name === "s") {
          key.preventDefault();
          void submitAddModelForm(cur.addModelForm, cur.view.returnTo);
          return;
        }
        if (key.name === "f") {
          key.preventDefault();
          const targetProvider = cur.providers.find(item => item.id === cur.addModelForm.providerId);
          if (targetProvider) {
            void runDiscover("add-model", { providerId: targetProvider.id }, { returnTo: cur.view.returnTo });
          } else {
            setErrorText(t("chat:providers.discoverNeedsCustomProvider"));
          }
          return;
        }
        if (key.name === "u" && activeField !== "providerId") {
          key.preventDefault();
          setAddModelForm(prev => ({ ...prev, [activeField]: "" }));
          return;
        }
        return;
      }
      if (key.meta || key.super) return;
      if (key.name === "escape") {
        key.preventDefault();
        setErrorText(undefined);
        setView({ kind: cur.view.returnTo });
        return;
      }
      if (key.name === "up" || (key.name === "tab" && key.shift)) {
        key.preventDefault();
        setAddModelFieldIndex((clampedIdx - 1 + fields.length) % fields.length);
        return;
      }
      if (key.name === "down" || key.name === "tab") {
        key.preventDefault();
        setAddModelFieldIndex((clampedIdx + 1) % fields.length);
        return;
      }
      if ((key.name === "left" || key.name === "right") && activeField === "providerId" && providerTargets.length > 0) {
        key.preventDefault();
        const idx = Math.max(0, providerTargets.indexOf(cur.addModelForm.providerId));
        const step = key.name === "left" ? -1 : 1;
        const nextProvider = providerTargets[(idx + step + providerTargets.length) % providerTargets.length] ?? "default";
        setAddModelForm(prev => ({ ...prev, providerId: nextProvider }));
        setErrorText(undefined);
        return;
      }
      if (key.name === "return") {
        key.preventDefault();
        if (clampedIdx < fields.length - 1) {
          setAddModelFieldIndex(clampedIdx + 1);
        } else {
          void submitAddModelForm(cur.addModelForm, cur.view.returnTo);
        }
        return;
      }
      if (key.name === "backspace" && activeField !== "providerId") {
        key.preventDefault();
        setAddModelForm(prev => ({ ...prev, [activeField]: dropLastChar(prev[activeField]) }));
        setErrorText(undefined);
        return;
      }
      if (key.sequence && !key.sequence.startsWith("\u001b") && activeField !== "providerId") {
        const printable = sanitizePrintable(key.sequence);
        if (printable) {
          key.preventDefault();
          setAddModelForm(prev => ({ ...prev, [activeField]: prev[activeField] + printable }));
          setErrorText(undefined);
        }
      }
      return;
    }

    // 6. DISCOVER PICKER VIEW
    if (cur.view.kind === "discover") {
      if (key.ctrl && key.name === "u") {
        key.preventDefault();
        setDiscoverQuery("");
        setDiscoverSelected(0);
        return;
      }
      if (key.ctrl || key.meta || key.super) return;
      if (key.name === "escape") {
        key.preventDefault();
        if (cur.view.target === "provider-form") {
          setView({ kind: "provider-form", editing: Boolean(cur.view.editing), returnTo: cur.view.returnTo ?? "providers" });
        } else if (cur.view.target === "add-model") {
          setView({ kind: "add-model", returnTo: cur.view.returnTo ?? "models" });
        } else {
          setView({ kind: "providers" });
        }
        return;
      }
      if (key.name === "up" || key.name === "down") {
        key.preventDefault();
        const count = cur.filteredDiscovered.length;
        if (count > 0) setDiscoverSelected((cur.clampedDiscoverIdx + (key.name === "up" ? -1 : 1) + count) % count);
        return;
      }
      if (key.name === "return") {
        key.preventDefault();
        const chosenId = cur.filteredDiscovered[cur.clampedDiscoverIdx];
        if (!chosenId) return;
        if (cur.view.target === "provider-form") {
          setProviderForm(prev => ({ ...prev, defaultModelId: chosenId }));
          setView({ kind: "provider-form", editing: Boolean(cur.view.editing), returnTo: cur.view.returnTo ?? "providers" });
        } else if (cur.view.target === "add-model") {
          setAddModelForm(prev => ({ ...prev, modelId: chosenId }));
          setView({ kind: "add-model", returnTo: cur.view.returnTo ?? "models" });
        } else if (cur.view.providerId && props.manager?.addProviderModel) {
          const providerId = cur.view.providerId;
          setWorking(true);
          void props.manager.addProviderModel(providerId, { id: chosenId }).then(
            nextCatalog => {
              setCatalog(nextCatalog);
              setWorking(false);
              if (!props.busy) {
                props.onSelect(chosenId, providerId);
              } else {
                props.onNotify?.(t("chat:providers.modelAdded", { modelId: chosenId }), "success");
                setView({ kind: "providers" });
              }
            },
            () => {
              setWorking(false);
              setErrorText(t("chat:providers.saveFailed"));
            },
          );
        }
        return;
      }
      if (key.name === "backspace") {
        key.preventDefault();
        setDiscoverQuery(dropLastChar);
        setDiscoverSelected(0);
        return;
      }
      if (key.sequence && !key.sequence.startsWith("\u001b")) {
        const printable = sanitizePrintable(key.sequence);
        if (printable) {
          key.preventDefault();
          setDiscoverQuery(prev => prev + printable);
          setDiscoverSelected(0);
        }
      }
    }
  });

  const maxVisible = Math.min(8, Math.max(4, dimensions.height - 15));

  // Render header bar
  const renderTabsHeader = (activeTab: "models" | "providers", hintText: string) => (
    <box flexDirection="row" justifyContent="space-between" height={1} gap={1}>
      {canManageProviders ? (
        <box flexDirection="row" gap={1} flexShrink={0} height={1}>
          <text fg={activeTab === "models" ? colors.accent : colors.muted} flexShrink={0} height={1}>
            {activeTab === "models" ? `[${t("chat:providers.tabModels")}]` : t("chat:providers.tabModels")}
          </text>
          <text fg={activeTab === "providers" ? colors.accent : colors.muted} flexShrink={0} height={1}>
            {activeTab === "providers" ? `[${t("chat:providers.tabProviders")}]` : t("chat:providers.tabProviders")}
          </text>
        </box>
      ) : (
        <text fg={colors.accent} flexShrink={0} height={1}>{t("chat:model.panelTitle")}</text>
      )}
      <text fg={colors.muted} flexShrink={1} minWidth={0} height={1} truncate wrapMode="none">
        {props.saving || working ? t("chat:model.saving") : props.busy ? t("chat:model.busy") : hintText}
      </text>
    </box>
  );

  // 1. MODELS VIEW RENDER
  if (view.kind === "models") {
    const start = Math.max(0, Math.min(clampedModelIdx - Math.floor(maxVisible / 2), Math.max(0, modelRows.length - maxVisible)));
    const visible = modelRows.slice(start, start + maxVisible);
    const hint = canManageProviders ? t("chat:providers.modelsHint") : t("chat:model.panelHint");

    return (
      <box id="model-panel" border borderStyle="rounded" borderColor={colors.accent}
        flexDirection="column" flexShrink={0} paddingX={1} marginBottom={1} backgroundColor={colors.background}>
        {renderTabsHeader("models", hint)}
        {props.onEffortChange && (
          <box flexDirection="row" height={1} gap={1}>
            <text fg={colors.muted} flexShrink={0}>{t("chat:model.effortLabel")}</text>
            {REASONING_EFFORTS.map(level => {
              const active = level === currentEffort;
              return (
                <text key={level} fg={active ? colors.accent : colors.muted} flexShrink={0} height={1} wrapMode="none">
                  {active ? `[${level}]` : level}
                </text>
              );
            })}
          </box>
        )}
        <box flexDirection="row" height={1} gap={1}>
          <text fg={colors.muted} flexShrink={0}>{t("chat:model.inputLabel")}</text>
          <text fg={query ? colors.foreground : colors.muted} flexGrow={1} minWidth={0} height={1} truncate wrapMode="none">
            {query ? `${query}▏` : t("chat:model.inputPlaceholder")}
          </text>
        </box>
        {errorText && (
          <text fg={colors.error} height={1} truncate wrapMode="none">! {errorText}</text>
        )}
        {visible.map((row, offset) => {
          const index = start + offset;
          const active = index === clampedModelIdx;
          if (row.kind === "action") {
            const label = row.action === "connect-provider"
              ? t("chat:providers.actionConnect")
              : t("chat:providers.actionAddModel");
            return (
              <box key={row.key} flexDirection="row" height={1} gap={1}
                backgroundColor={active ? colors.selection : colors.background}>
                <text width={2} flexShrink={0} fg={colors.accent}>{active ? "›" : " "}</text>
                <text fg={colors.accent} flexGrow={1} minWidth={0} height={1} truncate wrapMode="none">{label}</text>
              </box>
            );
          }
          const isCurrent = row.id === props.currentModelId && (row.providerId ?? "") === (props.currentProviderId ?? "");
          const isDefault = catalog?.defaultModelId === row.id
            && (catalog.defaultProviderId ?? "") === (row.providerId ?? "");
          const suffix = [
            row.providerName,
            row.label,
            row.reasoningEffort && row.reasoningEffort !== "off" ? `effort:${row.reasoningEffort}` : undefined,
          ].filter(Boolean).join(" · ");
          const badges = `${isCurrent ? " ✓" : ""}${isDefault ? " ★" : ""}`;
          return (
            <box key={row.key} flexDirection="row" height={1} gap={1}
              backgroundColor={active ? colors.selection : colors.background}>
              <text width={2} flexShrink={0} fg={colors.accent}>{active ? "›" : " "}</text>
              <text fg={isCurrent ? colors.success : colors.foreground} flexGrow={1} minWidth={0} height={1} truncate wrapMode="none">
                {row.custom ? t("chat:model.useCustom", { modelId: row.id }) : `${row.id}${badges}`}
              </text>
              {suffix && dimensions.width >= 68 && (
                <text fg={colors.muted} flexShrink={0} height={1} wrapMode="none">{suffix}</text>
              )}
            </box>
          );
        })}
      </box>
    );
  }

  // 2. PROVIDERS VIEW RENDER
  if (view.kind === "providers") {
    const start = Math.max(0, Math.min(clampedProviderIdx - Math.floor(maxVisible / 2), Math.max(0, providerRows.length - maxVisible)));
    const visible = providerRows.slice(start, start + maxVisible);

    return (
      <box id="model-panel" border borderStyle="rounded" borderColor={colors.accent}
        flexDirection="column" flexShrink={0} paddingX={1} marginBottom={1} backgroundColor={colors.background}>
        {renderTabsHeader("providers", t("chat:providers.providersHint"))}
        {errorText && (
          <text fg={colors.error} height={1} truncate wrapMode="none">! {errorText}</text>
        )}
        {confirmDeleteId && (
          <text fg={colors.warning} height={1} truncate wrapMode="none">
            {t("chat:providers.confirmDelete", { id: confirmDeleteId })}
          </text>
        )}
        {providers.length === 0 && (
          <text fg={colors.muted} height={1} truncate wrapMode="none">{t("chat:providers.empty")}</text>
        )}
        {visible.map((row, offset) => {
          const index = start + offset;
          const active = index === clampedProviderIdx;
          if (row.kind === "action") {
            return (
              <box key="action::connect" flexDirection="row" height={1} gap={1}
                backgroundColor={active ? colors.selection : colors.background}>
                <text width={2} flexShrink={0} fg={colors.accent}>{active ? "›" : " "}</text>
                <text fg={colors.accent} flexGrow={1} minWidth={0} height={1} truncate wrapMode="none">
                  {t("chat:providers.actionConnect")}
                </text>
              </box>
            );
          }
          const badge = authBadge(row.provider, t);
          const isCurrentProvider = props.currentProviderId === row.provider.id;
          const countText = t("chat:providers.modelCount", { count: row.provider.models.length });
          return (
            <box key={row.provider.id} flexDirection="row" height={1} gap={1}
              backgroundColor={active ? colors.selection : colors.background}>
              <text width={2} flexShrink={0} fg={colors.accent}>{active ? "›" : " "}</text>
              <text fg={isCurrentProvider ? colors.success : colors.foreground} flexGrow={1} minWidth={0} height={1} truncate wrapMode="none">
                {`${row.provider.name} (${row.provider.id})${isCurrentProvider ? " ✓" : ""}`}
              </text>
              {dimensions.width >= 76 && (
                <text fg={colors.muted} flexShrink={1} minWidth={0} height={1} truncate wrapMode="none">
                  {`${row.provider.baseURL} · ${countText} ·`}
                </text>
              )}
              <text fg={badge.color} flexShrink={0} height={1} wrapMode="none">{badge.text}</text>
            </box>
          );
        })}
      </box>
    );
  }

  // 3. TEMPLATES VIEW RENDER
  if (view.kind === "templates") {
    return (
      <box id="model-panel" border borderStyle="rounded" borderColor={colors.accent}
        flexDirection="column" flexShrink={0} paddingX={1} marginBottom={1} backgroundColor={colors.background}>
        <box flexDirection="row" justifyContent="space-between" height={1} gap={1}>
          <text fg={colors.accent} flexShrink={0} height={1}>{t("chat:providers.connectTitle")}</text>
          <text fg={colors.muted} flexShrink={1} minWidth={0} height={1} truncate wrapMode="none">
            {t("chat:providers.templatesHint")}
          </text>
        </box>
        {PROVIDER_TEMPLATES.map((template, index) => {
          const active = index === clampedTemplateIdx;
          return (
            <box key={template.id} flexDirection="row" height={1} gap={1}
              backgroundColor={active ? colors.selection : colors.background}>
              <text width={2} flexShrink={0} fg={colors.accent}>{active ? "›" : " "}</text>
              <text fg={colors.foreground} flexGrow={1} minWidth={0} height={1} truncate wrapMode="none">
                {t(template.titleKey)}
              </text>
              {dimensions.width >= 64 && (
                <text fg={colors.muted} flexShrink={0} height={1} wrapMode="none">{t(template.subtitleKey)}</text>
              )}
            </box>
          );
        })}
      </box>
    );
  }

  // 4. PROVIDER FORM RENDER
  if (view.kind === "provider-form") {
    const fields = providerFieldsFor(providerForm, view.editing);
    const clampedIdx = Math.min(providerFieldIndex, fields.length - 1);
    const renderField = (field: ProviderFieldKey, idx: number) => {
      const active = idx === clampedIdx;
      const labelWidth = 14;
      let label = "";
      let value = "";
      let mutedPlaceholder = false;
      let extraHint: string | undefined;

      switch (field) {
        case "id":
          label = t("chat:providers.fieldId");
          value = providerForm.id;
          if (!value) { value = t("chat:providers.placeholderId"); mutedPlaceholder = true; }
          break;
        case "name":
          label = t("chat:providers.fieldName");
          value = providerForm.name;
          if (!value) { value = t("chat:providers.placeholderName"); mutedPlaceholder = true; }
          break;
        case "adapter":
          label = t("chat:providers.fieldAdapter");
          value = `‹ ${providerForm.adapter} ›`;
          break;
        case "baseURL":
          label = t("chat:providers.fieldBaseUrl");
          value = providerForm.baseURL;
          if (!value) { value = "https://api.example.com/v1"; mutedPlaceholder = true; }
          break;
        case "authKind": {
          label = t("chat:providers.fieldAuth");
          const authName = providerForm.authKind === "stored"
            ? t("chat:providers.authStored")
            : providerForm.authKind === "env"
              ? t("chat:providers.authEnv")
              : t("chat:providers.authNone");
          value = `‹ ${authName} ›`;
          break;
        }
        case "apiKey":
          label = t("chat:providers.fieldApiKey");
          if (providerForm.apiKey) {
            value = maskInput(providerForm.apiKey);
          } else if (providerForm.existingMaskedKey) {
            value = t("chat:providers.keepSavedKey", { masked: providerForm.existingMaskedKey });
            mutedPlaceholder = true;
          } else {
            value = t("chat:providers.placeholderApiKey");
            mutedPlaceholder = true;
          }
          break;
        case "apiKeyEnv":
          label = t("chat:providers.fieldApiKeyEnv");
          value = providerForm.apiKeyEnv;
          if (!value) { value = "DEEPSEEK_API_KEY"; mutedPlaceholder = true; }
          break;
        case "defaultModelId":
          label = t("chat:providers.fieldDefaultModel");
          value = providerForm.defaultModelId;
          if (!value) { value = t("chat:providers.placeholderModel"); mutedPlaceholder = true; }
          extraHint = t("chat:providers.fetchHint");
          break;
      }

      const isText = field !== "adapter" && field !== "authKind";
      const displayVal = active && isText
        ? (mutedPlaceholder ? "▏" : `${value}▏`)
        : value;
      return (
        <box key={field} flexDirection="row" height={1} gap={1}
          backgroundColor={active ? colors.selection : colors.background}>
          <text width={2} flexShrink={0} fg={colors.accent}>{active ? "›" : " "}</text>
          <text width={labelWidth} flexShrink={0} fg={active ? colors.accent : colors.muted} height={1} truncate wrapMode="none">
            {label}
          </text>
          <text fg={mutedPlaceholder && !active ? colors.muted : field === "adapter" || field === "authKind" ? colors.accent : colors.foreground}
            flexGrow={1} minWidth={0} height={1} truncate wrapMode="none">
            {displayVal}
          </text>
          {extraHint && dimensions.width >= 76 && (
            <text fg={colors.muted} flexShrink={0} height={1} wrapMode="none">{extraHint}</text>
          )}
        </box>
      );
    };

    return (
      <box id="model-panel" border borderStyle="rounded" borderColor={colors.accent}
        flexDirection="column" flexShrink={0} paddingX={1} marginBottom={1} backgroundColor={colors.background}>
        <box flexDirection="row" justifyContent="space-between" height={1} gap={1}>
          <text fg={colors.accent} flexShrink={0} height={1}>
            {view.editing
              ? t("chat:providers.editTitle", { id: providerForm.id })
              : t("chat:providers.newTitle")}
          </text>
          <text fg={colors.muted} flexShrink={1} minWidth={0} height={1} truncate wrapMode="none">
            {working ? t("chat:model.saving") : t("chat:providers.formHint")}
          </text>
        </box>
        {fields.map(renderField)}
        {errorText && (
          <text fg={colors.error} height={1} truncate wrapMode="none">! {errorText}</text>
        )}
      </box>
    );
  }

  // 5. ADD MODEL VIEW RENDER
  if (view.kind === "add-model") {
    const fields: readonly AddModelFieldKey[] = ["providerId", "modelId", "label"];
    const clampedIdx = Math.min(addModelFieldIndex, fields.length - 1);
    const providerObj = providers.find(item => item.id === addModelForm.providerId);
    const providerLabel = providerObj ? `${providerObj.name} (${providerObj.id})` : t("chat:providers.defaultBadge");

    return (
      <box id="model-panel" border borderStyle="rounded" borderColor={colors.accent}
        flexDirection="column" flexShrink={0} paddingX={1} marginBottom={1} backgroundColor={colors.background}>
        <box flexDirection="row" justifyContent="space-between" height={1} gap={1}>
          <text fg={colors.accent} flexShrink={0} height={1}>{t("chat:providers.addModelTitle")}</text>
          <text fg={colors.muted} flexShrink={1} minWidth={0} height={1} truncate wrapMode="none">
            {working ? t("chat:model.saving") : t("chat:providers.addModelHint")}
          </text>
        </box>
        {fields.map((field, idx) => {
          const active = idx === clampedIdx;
          const labelWidth = 14;
          if (field === "providerId") {
            return (
              <box key={field} flexDirection="row" height={1} gap={1}
                backgroundColor={active ? colors.selection : colors.background}>
                <text width={2} flexShrink={0} fg={colors.accent}>{active ? "›" : " "}</text>
                <text width={labelWidth} flexShrink={0} fg={active ? colors.accent : colors.muted}>{t("chat:providers.fieldProvider")}</text>
                <text fg={colors.accent} flexGrow={1} minWidth={0} height={1} truncate wrapMode="none">{`‹ ${providerLabel} ›`}</text>
              </box>
            );
          }
          const val = addModelForm[field];
          const placeholder = field === "modelId" ? t("chat:providers.placeholderModel") : t("chat:providers.placeholderLabel");
          const showPlaceholder = !val && !active;
          return (
            <box key={field} flexDirection="row" height={1} gap={1}
              backgroundColor={active ? colors.selection : colors.background}>
              <text width={2} flexShrink={0} fg={colors.accent}>{active ? "›" : " "}</text>
              <text width={labelWidth} flexShrink={0} fg={active ? colors.accent : colors.muted}>
                {field === "modelId" ? t("chat:providers.fieldModelId") : t("chat:providers.fieldLabel")}
              </text>
              <text fg={showPlaceholder ? colors.muted : colors.foreground} flexGrow={1} minWidth={0} height={1} truncate wrapMode="none">
                {active ? `${val}▏` : (val || placeholder)}
              </text>
              {field === "modelId" && dimensions.width >= 76 && (
                <text fg={colors.muted} flexShrink={0} height={1} wrapMode="none">{t("chat:providers.fetchHint")}</text>
              )}
            </box>
          );
        })}
        {errorText && (
          <text fg={colors.error} height={1} truncate wrapMode="none">! {errorText}</text>
        )}
      </box>
    );
  }

  // 6. DISCOVER PICKER RENDER
  const start = Math.max(0, Math.min(clampedDiscoverIdx - Math.floor(maxVisible / 2), Math.max(0, filteredDiscovered.length - maxVisible)));
  const visible = filteredDiscovered.slice(start, start + maxVisible);

  return (
    <box id="model-panel" border borderStyle="rounded" borderColor={colors.accent}
      flexDirection="column" flexShrink={0} paddingX={1} marginBottom={1} backgroundColor={colors.background}>
      <box flexDirection="row" justifyContent="space-between" height={1} gap={1}>
        <text fg={colors.accent} flexShrink={0} height={1}>
          {t("chat:providers.discoverTitle", { count: discoveredModels.length })}
        </text>
        <text fg={colors.muted} flexShrink={1} minWidth={0} height={1} truncate wrapMode="none">
          {t("chat:providers.discoverHint")}
        </text>
      </box>
      <box flexDirection="row" height={1} gap={1}>
        <text fg={colors.muted} flexShrink={0}>{t("chat:model.inputLabel")}</text>
        <text fg={discoverQuery ? colors.foreground : colors.muted} flexGrow={1} minWidth={0} height={1} truncate wrapMode="none">
          {discoverQuery ? `${discoverQuery}▏` : t("chat:providers.discoverPlaceholder")}
        </text>
      </box>
      {visible.length === 0 ? (
        <text fg={colors.muted} height={1}>{t("chat:providers.discoverNoMatch")}</text>
      ) : visible.map((id, offset) => {
        const index = start + offset;
        const active = index === clampedDiscoverIdx;
        return (
          <box key={id} flexDirection="row" height={1} gap={1}
            backgroundColor={active ? colors.selection : colors.background}>
            <text width={2} flexShrink={0} fg={colors.accent}>{active ? "›" : " "}</text>
            <text fg={colors.foreground} flexGrow={1} minWidth={0} height={1} truncate wrapMode="none">{id}</text>
          </box>
        );
      })}
    </box>
  );
}
