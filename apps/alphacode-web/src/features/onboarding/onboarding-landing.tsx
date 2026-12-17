import { useState, type FormEvent } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { ArrowRight, KeyRound, LoaderCircle, Monitor, Moon, Sun } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useTheme, type ThemeMode } from "@/components/theme-provider";
import { useLanguage } from "@/i18n/provider";
import { useTranslation } from "@/i18n/react";
import { cn } from "@/lib/utils";
import { dismissOnboarding } from "@/features/settings/magpie-api";
import { MagpiePanel } from "@/features/settings/magpie-panel";
import {
  providerCatalogQueryKey,
  saveCustomProvider,
  type ProviderAdapterKind,
  type ProviderAuthKind,
  type ProviderCatalog,
} from "@/features/settings/providers-api";

const QUICK_TEMPLATES = [
  {
    id: "deepseek",
    labelKey: "settings:providers.templates.deepseek" as const,
    name: "DeepSeek",
    adapter: "openai-completions" as ProviderAdapterKind,
    baseURL: "https://api.deepseek.com/v1",
    authKind: "stored" as ProviderAuthKind,
    defaultModelId: "deepseek-chat",
  },
  {
    id: "openrouter",
    labelKey: "settings:providers.templates.openrouter" as const,
    name: "OpenRouter",
    adapter: "openai-completions" as ProviderAdapterKind,
    baseURL: "https://openrouter.ai/api/v1",
    authKind: "stored" as ProviderAuthKind,
    defaultModelId: "anthropic/claude-sonnet-4",
  },
  {
    id: "openai",
    labelKey: "settings:providers.templates.openai" as const,
    name: "OpenAI",
    adapter: "openai-responses" as ProviderAdapterKind,
    baseURL: "https://api.openai.com/v1",
    authKind: "stored" as ProviderAuthKind,
    defaultModelId: "gpt-5.4",
  },
  {
    id: "anthropic",
    labelKey: "settings:providers.templates.anthropic" as const,
    name: "Anthropic",
    adapter: "anthropic-messages" as ProviderAdapterKind,
    baseURL: "https://api.anthropic.com/v1",
    authKind: "stored" as ProviderAuthKind,
    defaultModelId: "claude-sonnet-4-20250514",
  },
  {
    id: "ollama",
    labelKey: "settings:providers.templates.ollama" as const,
    name: "Ollama",
    adapter: "openai-completions" as ProviderAdapterKind,
    baseURL: "http://127.0.0.1:11434/v1",
    authKind: "none" as ProviderAuthKind,
    defaultModelId: "qwen2.5-coder:14b",
  },
  {
    id: "custom",
    labelKey: "settings:providers.templates.custom" as const,
    name: "Custom",
    adapter: "openai-completions" as ProviderAdapterKind,
    baseURL: "https://api.example.com/v1",
    authKind: "stored" as ProviderAuthKind,
    defaultModelId: "",
  },
] as const;

const NEXT_THEME: Record<ThemeMode, ThemeMode> = {
  system: "light",
  light: "dark",
  dark: "system",
};

export function OnboardingLanding({ onFinished }: { onFinished?: (catalog: ProviderCatalog) => void }) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const { theme, setTheme } = useTheme();
  const { preference, setPreference } = useLanguage();

  const [selectedTemplateId, setSelectedTemplateId] = useState<string>(QUICK_TEMPLATES[0].id);
  const [providerId, setProviderId] = useState<string>(QUICK_TEMPLATES[0].id);
  const [providerName, setProviderName] = useState<string>(QUICK_TEMPLATES[0].name);
  const [adapter, setAdapter] = useState<ProviderAdapterKind>(QUICK_TEMPLATES[0].adapter);
  const [authKind, setAuthKind] = useState<ProviderAuthKind>(QUICK_TEMPLATES[0].authKind);
  const [baseURL, setBaseURL] = useState<string>(QUICK_TEMPLATES[0].baseURL);
  const [apiKey, setApiKey] = useState("");
  const [modelId, setModelId] = useState<string>(QUICK_TEMPLATES[0].defaultModelId);
  const [saving, setSaving] = useState(false);
  const [skipping, setSkipping] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  function selectTemplate(template: (typeof QUICK_TEMPLATES)[number]) {
    setSelectedTemplateId(template.id);
    setProviderId(template.id === "custom" ? "custom-api" : template.id);
    setProviderName(template.name);
    setAdapter(template.adapter);
    setAuthKind(template.authKind);
    setBaseURL(template.baseURL);
    setModelId(template.defaultModelId);
    setFormError(null);
  }

  async function handleSaveOwnKey(event: FormEvent) {
    event.preventDefault();
    const trimmedId = providerId.trim();
    if (!trimmedId || !/^[A-Za-z0-9._-]+$/.test(trimmedId) || trimmedId === "default") {
      setFormError(t("settings:providers.invalidId"));
      return;
    }
    const trimmedUrl = baseURL.trim();
    try {
      const parsed = new URL(trimmedUrl);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new Error("protocol");
    } catch {
      setFormError(t("settings:providers.invalidUrl"));
      return;
    }
    if (adapter === "anthropic-messages" && authKind === "none") {
      setFormError(t("settings:providers.anthropicNeedsAuth"));
      return;
    }
    if (authKind === "stored" && !apiKey.trim()) {
      setFormError(t("settings:providers.apiKeyRequired"));
      return;
    }
    const trimmedModel = modelId.trim();
    if (!trimmedModel) {
      setFormError(t("settings:onboarding.modelRequired"));
      return;
    }

    setSaving(true);
    setFormError(null);
    try {
      const updated = await saveCustomProvider({
        id: trimmedId,
        name: providerName.trim() || trimmedId,
        adapter,
        baseURL: trimmedUrl,
        authKind,
        ...(authKind === "stored" ? { apiKey: apiKey.trim() } : {}),
        models: [{ id: trimmedModel }],
        setDefaultModelId: trimmedModel,
      });
      queryClient.setQueryData(providerCatalogQueryKey, updated);
      onFinished?.(updated);
    } catch {
      setFormError(t("settings:providers.saveFailed"));
    } finally {
      setSaving(false);
    }
  }

  async function handleSkip() {
    setSkipping(true);
    try {
      const updated = await dismissOnboarding();
      queryClient.setQueryData(providerCatalogQueryKey, updated);
      onFinished?.(updated);
    } catch {
      queryClient.setQueryData<ProviderCatalog | undefined>(providerCatalogQueryKey, prev =>
        prev ? { ...prev, onboardingDismissed: true, needsOnboarding: false } : prev,
      );
    } finally {
      setSkipping(false);
    }
  }

  const ThemeIcon = theme === "light" ? Sun : theme === "dark" ? Moon : Monitor;

  return (
    <main className="relative flex min-h-dvh flex-col items-center justify-center overflow-y-auto bg-background px-4 py-10 sm:px-6">
      <div className="absolute end-4 top-4 flex items-center gap-1.5">
        <Button
          type="button"
          size="sm"
          variant="ghost"
          className="h-8 px-2.5 text-xs text-muted-foreground"
          onClick={() => setPreference(preference === "zh-CN" ? "en" : "zh-CN")}
        >
          {preference === "zh-CN" ? t("settings:english") : t("settings:chinese")}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          aria-label={t("settings:theme")}
          className="size-8 p-0 text-muted-foreground"
          onClick={() => setTheme(NEXT_THEME[theme])}
        >
          <ThemeIcon className="size-4" aria-hidden="true" />
        </Button>
      </div>

      <div className="w-full max-w-4xl space-y-6">
        <header className="space-y-2 text-center">
          <img
            src="/icons/alphacode-180.png"
            alt=""
            aria-hidden="true"
            className="mx-auto size-12 rounded-2xl outline-1 -outline-offset-1 outline-black/10 dark:outline-white/10"
          />
          <h1 className="text-[1.375rem] leading-[1.28] font-semibold tracking-[-0.022em] text-balance text-foreground">
            {t("settings:onboarding.title")}
          </h1>
          <p className="mx-auto max-w-xl text-[0.8125rem] leading-[1.55] text-muted-foreground">
            {t("settings:onboarding.subtitle")}
          </p>
        </header>

        <div className="grid gap-4 lg:grid-cols-2">
          <MagpiePanel mode="onboarding" onConnected={onFinished} />

          <section className="flex h-full flex-col divide-y divide-separator overflow-hidden rounded-2xl border border-border bg-card">
            <div className="flex items-start gap-3 p-4 sm:p-5">
              <span
                aria-hidden="true"
                className="flex size-8 shrink-0 items-center justify-center rounded-xl border border-border/80 bg-background text-muted-foreground shadow-[0_1px_2px_oklch(0_0_0/0.03)] dark:bg-card"
              >
                <KeyRound className="size-4" />
              </span>
              <div className="min-w-0 space-y-1">
                <h2 className="text-[0.8125rem] leading-[1.4] font-medium text-foreground">
                  {t("settings:onboarding.ownKeyTitle")}
                </h2>
                <p className="text-xs leading-[1.5] text-muted-foreground">
                  {t("settings:onboarding.ownKeyDescription")}
                </p>
              </div>
            </div>

            <form onSubmit={handleSaveOwnKey} className="flex flex-1 flex-col space-y-3.5 p-4 sm:p-5">
              <div className="flex flex-wrap gap-1.5">
                {QUICK_TEMPLATES.map(template => {
                  const active = selectedTemplateId === template.id;
                  return (
                    <button
                      key={template.id}
                      type="button"
                      aria-pressed={active}
                      onClick={() => selectTemplate(template)}
                      className={cn(
                        "rounded-full border px-2.5 py-1 text-xs transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring",
                        active
                          ? "border-foreground bg-background font-medium text-foreground shadow-xs dark:bg-accent"
                          : "border-border bg-background/60 text-muted-foreground hover:border-input hover:text-foreground",
                      )}
                    >
                      {t(template.labelKey)}
                    </button>
                  );
                })}
              </div>

              <div className="space-y-1.5">
                <label htmlFor="onboarding-base-url" className="block text-xs font-medium text-foreground">
                  {t("settings:providers.fieldBaseUrl")}
                </label>
                <Input
                  id="onboarding-base-url"
                  value={baseURL}
                  onChange={event => setBaseURL(event.target.value)}
                  className="h-9 rounded-lg font-mono text-xs"
                />
              </div>

              <div className="grid gap-3 sm:grid-cols-2">
                <div className="space-y-1.5">
                  <label htmlFor="onboarding-adapter" className="block text-xs font-medium text-foreground">
                    {t("settings:providers.fieldAdapter")}
                  </label>
                  <Select value={adapter} onValueChange={value => setAdapter(value as ProviderAdapterKind)}>
                    <SelectTrigger id="onboarding-adapter" className="h-9 w-full rounded-lg text-xs">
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
                  <label htmlFor="onboarding-model" className="block text-xs font-medium text-foreground">
                    {t("settings:providers.fieldDefaultModel")}
                  </label>
                  <Input
                    id="onboarding-model"
                    value={modelId}
                    onChange={event => setModelId(event.target.value)}
                    placeholder={t("settings:providers.modelIdPlaceholder")}
                    className="h-9 rounded-lg font-mono text-xs"
                  />
                </div>
              </div>

              {authKind === "stored" && (
                <div className="space-y-1.5">
                  <label htmlFor="onboarding-api-key" className="block text-xs font-medium text-foreground">
                    {t("settings:providers.fieldApiKey")}
                  </label>
                  <Input
                    id="onboarding-api-key"
                    type="password"
                    autoComplete="off"
                    value={apiKey}
                    onChange={event => setApiKey(event.target.value)}
                    placeholder={t("settings:providers.apiKeyPlaceholder")}
                    className="h-9 rounded-lg font-mono text-xs"
                  />
                </div>
              )}

              {formError && (
                <p role="alert" className="text-xs text-status-danger">
                  {formError}
                </p>
              )}

              <div className="mt-auto flex items-center justify-end pt-2">
                <Button type="submit" size="sm" variant="outline" disabled={saving} className="h-8 gap-1.5 rounded-full px-3.5 text-xs">
                  {saving && <LoaderCircle className="size-3.5 motion-safe:animate-spin" aria-hidden="true" />}
                  {t("settings:onboarding.saveAndContinue")}
                  {!saving && <ArrowRight className="size-3.5" aria-hidden="true" />}
                </Button>
              </div>
            </form>
          </section>
        </div>

        <footer className="flex justify-center">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={skipping}
            onClick={() => void handleSkip()}
            className="text-xs text-muted-foreground hover:text-foreground"
          >
            {skipping && <LoaderCircle className="size-3.5 motion-safe:animate-spin" aria-hidden="true" />}
            {t("settings:onboarding.skipForNow")}
          </Button>
        </footer>
      </div>
    </main>
  );
}
