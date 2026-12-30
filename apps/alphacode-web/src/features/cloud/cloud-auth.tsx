import { useEffect, useState, type FormEvent, type ReactNode } from "react";
import { Cloud, Lock, Mail, User } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { dismissBootSplash } from "@/components/boot-splash";
import { useTranslation } from "@/i18n/react";

const TOKEN_STORAGE_KEY = "alpha_cloud_token";
const AUTH_EVENT = "alpha-cloud-auth-change";

export function isCloudMode(): boolean {
  return import.meta.env.VITE_CLOUD_MODE === "true";
}

export function getCloudToken(): string | null {
  try {
    return window.localStorage.getItem(TOKEN_STORAGE_KEY);
  } catch {
    return null;
  }
}

export function setCloudToken(token: string | null): void {
  try {
    if (token) {
      window.localStorage.setItem(TOKEN_STORAGE_KEY, token);
      document.cookie = `alpha_cloud_token=${encodeURIComponent(token)}; path=/; SameSite=Lax`;
    } else {
      window.localStorage.removeItem(TOKEN_STORAGE_KEY);
      document.cookie = "alpha_cloud_token=; path=/; Max-Age=0";
    }
    window.dispatchEvent(new Event(AUTH_EVENT));
  } catch {
    // Ignore storage errors.
  }
}

let interceptorInstalled = false;

/**
 * Installs a single global fetch wrapper in Cloud Mode so every existing `/api/*`
 * feature module automatically sends `Authorization: Bearer <jwt>` to cloud-agent-server.
 */
export function installCloudFetchInterceptor(): void {
  if (!isCloudMode() || interceptorInstalled || typeof window === "undefined") return;
  interceptorInstalled = true;
  const nativeFetch = window.fetch.bind(window);

  window.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const urlStr = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const isApiCall = urlStr.startsWith("/api/") || urlStr.startsWith(`${window.location.origin}/api/`);
    if (!isApiCall) {
      return nativeFetch(input, init);
    }

    const token = getCloudToken();
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    if (token && !headers.has("Authorization")) {
      headers.set("Authorization", `Bearer ${token}`);
    }

    const resp = await nativeFetch(input, {
      ...init,
      headers,
      credentials: "same-origin",
    });

    if (resp.status === 401 && !urlStr.includes("/api/v1/auth/")) {
      setCloudToken(null);
    }
    return resp;
  };
}

export function CloudAuthGate({ children }: { children: ReactNode }) {
  const { t } = useTranslation();
  const [token, setTokenState] = useState<string | null>(() => (isCloudMode() ? getCloudToken() : "local"));
  const [mode, setMode] = useState<"login" | "register">("login");
  const [email, setEmail] = useState("dev@alpha.local");
  const [password, setPassword] = useState("alphacode123");
  const [displayName, setDisplayName] = useState<string>(() => t("settings:cloud.auth.defaultDisplayName"));
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!isCloudMode()) return;
    const onAuthChange = () => setTokenState(getCloudToken());
    window.addEventListener(AUTH_EVENT, onAuthChange);
    return () => window.removeEventListener(AUTH_EVENT, onAuthChange);
  }, []);

  useEffect(() => {
    if (isCloudMode() && !token) dismissBootSplash();
  }, [token]);

  if (!isCloudMode() || token) {
    return <>{children}</>;
  }

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setSubmitting(true);
    setError(null);
    try {
      const endpoint = mode === "login" ? "/api/v1/auth/login" : "/api/v1/auth/register";
      const body = mode === "login" ? { email, password } : { email, password, display_name: displayName };
      const resp = await fetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const json = (await resp.json().catch(() => ({}))) as {
        data?: { access_token?: string };
        error?: { message?: string };
      };
      if (!resp.ok || !json.data?.access_token) {
        setError(json.error?.message || t("settings:cloud.auth.authFailed", { status: resp.status }));
        return;
      }
      setCloudToken(json.data.access_token);
    } catch (err) {
      setError(err instanceof Error ? err.message : t("settings:cloud.auth.networkError"));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <main className="flex min-h-dvh items-center justify-center bg-background p-4">
      <div className="w-full max-w-sm rounded-2xl border border-border bg-card p-6 shadow-(--shadow-border)">
        <div className="mb-5 flex items-center gap-3">
          <span
            aria-hidden="true"
            className="flex size-9 shrink-0 items-center justify-center rounded-xl border border-border/80 bg-background text-muted-foreground shadow-[0_1px_2px_oklch(0_0_0/0.03)] dark:bg-card"
          >
            <Cloud className="size-4" />
          </span>
          <div>
            <h1 className="text-[1rem] leading-[1.35] font-semibold tracking-[-0.015em] text-foreground">
              {t("settings:cloud.auth.title")}
            </h1>
            <p className="text-xs text-muted-foreground">{t("settings:cloud.auth.subtitle")}</p>
          </div>
        </div>

        <form onSubmit={e => { void handleSubmit(e); }} className="space-y-3.5">
          {mode === "register" && (
            <div className="space-y-1.5">
              <label htmlFor="cloud-display-name" className="flex items-center gap-1.5 text-xs font-medium text-foreground">
                <User className="size-3.5 text-muted-foreground" aria-hidden="true" />
                {t("settings:cloud.auth.displayNameLabel")}
              </label>
              <Input
                id="cloud-display-name"
                value={displayName}
                onChange={e => setDisplayName(e.target.value)}
                placeholder={t("settings:cloud.auth.displayNamePlaceholder")}
                className="h-9 rounded-lg text-xs"
                required
              />
            </div>
          )}

          <div className="space-y-1.5">
            <label htmlFor="cloud-email" className="flex items-center gap-1.5 text-xs font-medium text-foreground">
              <Mail className="size-3.5 text-muted-foreground" aria-hidden="true" />
              {t("settings:cloud.auth.emailLabel")}
            </label>
            <Input
              id="cloud-email"
              type="email"
              autoComplete="email"
              value={email}
              onChange={e => setEmail(e.target.value)}
              placeholder={t("settings:cloud.auth.emailPlaceholder")}
              className="h-9 rounded-lg text-xs"
              required
            />
          </div>

          <div className="space-y-1.5">
            <label htmlFor="cloud-password" className="flex items-center gap-1.5 text-xs font-medium text-foreground">
              <Lock className="size-3.5 text-muted-foreground" aria-hidden="true" />
              {t("settings:cloud.auth.passwordLabel")}
            </label>
            <Input
              id="cloud-password"
              type="password"
              autoComplete={mode === "login" ? "current-password" : "new-password"}
              value={password}
              onChange={e => setPassword(e.target.value)}
              placeholder={t("settings:cloud.auth.passwordPlaceholder")}
              className="h-9 rounded-lg text-xs"
              required
            />
          </div>

          {error && (
            <div
              role="alert"
              className="rounded-xl border border-status-danger-border bg-status-danger-bg px-3 py-2 text-xs text-status-danger"
            >
              {error}
            </div>
          )}

          <Button type="submit" className="h-9 w-full rounded-full text-xs" disabled={submitting}>
            {submitting
              ? t("settings:cloud.auth.connecting")
              : mode === "login"
                ? t("settings:cloud.auth.signInSubmit")
                : t("settings:cloud.auth.registerSubmit")}
          </Button>
        </form>

        <div className="mt-4 flex items-center justify-between text-xs text-muted-foreground">
          <button
            type="button"
            className="underline decoration-foreground/35 underline-offset-3 transition-colors hover:text-foreground hover:decoration-foreground"
            onClick={() => {
              setMode(mode === "login" ? "register" : "login");
              setError(null);
            }}
          >
            {mode === "login" ? t("settings:cloud.auth.switchToRegister") : t("settings:cloud.auth.switchToLogin")}
          </button>
          <a
            href="/console"
            className="underline decoration-foreground/35 underline-offset-3 transition-colors hover:text-foreground hover:decoration-foreground"
          >
            {t("settings:cloud.auth.adminConsole")}
          </a>
        </div>
      </div>
    </main>
  );
}
