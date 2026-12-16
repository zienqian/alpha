import { useEffect, useState, type FormEvent, type ReactNode } from "react";
import { Cloud, Lock, Mail, User } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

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
  const [token, setTokenState] = useState<string | null>(() => (isCloudMode() ? getCloudToken() : "local"));
  const [mode, setMode] = useState<"login" | "register">("login");
  const [email, setEmail] = useState("dev@alpha.local");
  const [password, setPassword] = useState("alphacode123");
  const [displayName, setDisplayName] = useState("Alpha Developer");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!isCloudMode()) return;
    const onAuthChange = () => setTokenState(getCloudToken());
    window.addEventListener(AUTH_EVENT, onAuthChange);
    return () => window.removeEventListener(AUTH_EVENT, onAuthChange);
  }, []);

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
        setError(json.error?.message || `Authentication failed (${resp.status})`);
        return;
      }
      setCloudToken(json.data.access_token);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Network error");
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="flex min-h-screen items-center justify-center bg-background p-4">
      <div className="w-full max-w-sm rounded-2xl border border-border bg-card p-6 shadow-sm">
        <div className="mb-5 flex items-center gap-2.5">
          <div className="flex size-9 items-center justify-center rounded-xl bg-primary/10 text-primary">
            <Cloud className="size-5" />
          </div>
          <div>
            <h1 className="text-base font-semibold text-foreground">AlphaCode Cloud</h1>
            <p className="text-xs text-muted-foreground">PostgreSQL + Cloud Brain + Remote Hands</p>
          </div>
        </div>

        <form onSubmit={e => { void handleSubmit(e); }} className="space-y-3">
          {mode === "register" && (
            <div className="space-y-1">
              <label className="flex items-center gap-1.5 text-xs font-medium text-foreground">
                <User className="size-3.5 text-muted-foreground" />
                Display Name
              </label>
              <Input
                value={displayName}
                onChange={e => setDisplayName(e.target.value)}
                placeholder="Your Name"
                required
              />
            </div>
          )}

          <div className="space-y-1">
            <label className="flex items-center gap-1.5 text-xs font-medium text-foreground">
              <Mail className="size-3.5 text-muted-foreground" />
              Email
            </label>
            <Input
              type="email"
              value={email}
              onChange={e => setEmail(e.target.value)}
              placeholder="dev@alpha.local"
              required
            />
          </div>

          <div className="space-y-1">
            <label className="flex items-center gap-1.5 text-xs font-medium text-foreground">
              <Lock className="size-3.5 text-muted-foreground" />
              Password
            </label>
            <Input
              type="password"
              value={password}
              onChange={e => setPassword(e.target.value)}
              placeholder="At least 8 characters"
              required
            />
          </div>

          {error && (
            <div className="rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive">
              {error}
            </div>
          )}

          <Button type="submit" className="w-full" disabled={submitting}>
            {submitting ? "Connecting..." : mode === "login" ? "Sign In to Cloud" : "Create Cloud Account"}
          </Button>
        </form>

        <div className="mt-4 flex items-center justify-between text-xs text-muted-foreground">
          <button
            type="button"
            className="underline hover:text-foreground"
            onClick={() => {
              setMode(mode === "login" ? "register" : "login");
              setError(null);
            }}
          >
            {mode === "login" ? "Need an account? Register" : "Have an account? Sign In"}
          </button>
          <a href="/console" className="underline hover:text-foreground">
            Admin Console
          </a>
        </div>
      </div>
    </div>
  );
}
