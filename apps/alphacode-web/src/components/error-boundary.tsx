import { Component, useState, type ErrorInfo, type ReactNode } from "react";
import { AlertTriangle, Check, Copy, Home, RefreshCw, RotateCcw } from "lucide-react";
import { Button } from "@/components/ui/button";
import enErrors from "@/i18n/locales/en/errors.json";
import zhErrors from "@/i18n/locales/zh-CN/errors.json";
import { cn } from "@/lib/utils";

export type ErrorBoundaryVariant = "app" | "page" | "panel";

export interface ErrorBoundaryFallbackProps {
  error: Error;
  componentStack?: string;
  reset: () => void;
}

export interface ErrorBoundaryProps {
  children: ReactNode;
  variant?: ErrorBoundaryVariant;
  scope?: string;
  resetKeys?: readonly unknown[];
  onError?: (error: Error, info: ErrorInfo) => void;
  onReset?: () => void;
  onGoHome?: () => void;
  fallback?: ReactNode | ((props: ErrorBoundaryFallbackProps) => ReactNode);
  className?: string;
}

interface ErrorBoundaryState {
  error: Error | null;
  componentStack?: string;
}

export function isChunkLoadError(error: unknown): boolean {
  if (!error) return false;
  const name = error instanceof Error ? error.name : "";
  const message = error instanceof Error ? error.message : String(error);
  return (
    name === "ChunkLoadError"
    || /Failed to fetch dynamically imported module/i.test(message)
    || /Importing a module script failed/i.test(message)
    || /error loading dynamically imported module/i.test(message)
    || /Loading chunk [\w-]+ failed/i.test(message)
  );
}

function areResetKeysEqual(prev?: readonly unknown[], next?: readonly unknown[]): boolean {
  if (prev === next) return true;
  if (!prev || !next || prev.length !== next.length) return false;
  for (let index = 0; index < prev.length; index++) {
    if (!Object.is(prev[index], next[index])) return false;
  }
  return true;
}

function getBoundaryCopy() {
  const docLang = typeof document !== "undefined" ? document.documentElement.lang : "";
  const navLang = typeof navigator !== "undefined" ? navigator.language : "";
  const active = (docLang || navLang || "en").toLowerCase();
  return active.startsWith("zh") ? zhErrors.boundary : enErrors.boundary;
}

function formatErrorReport(error: Error, componentStack?: string, scope?: string): string {
  const lines: string[] = [];
  if (scope) lines.push(`scope=${scope}`);
  if (typeof window !== "undefined") lines.push(`location=${window.location.pathname}${window.location.search}`);
  lines.push(`time=${new Date().toISOString()}`);
  lines.push(`error=${error.name}: ${error.message}`);
  if (error.stack) {
    lines.push("", error.stack);
  }
  if (componentStack?.trim()) {
    lines.push("", componentStack.trim());
  }
  return lines.join("\n");
}

function DefaultFallback({
  variant,
  scope,
  error,
  componentStack,
  onReset,
  onGoHome,
  className,
}: {
  variant: ErrorBoundaryVariant;
  scope?: string;
  error: Error;
  componentStack?: string;
  onReset: () => void;
  onGoHome?: () => void;
  className?: string;
}) {
  const copy = getBoundaryCopy();
  const [copied, setCopied] = useState(false);
  const chunkError = isChunkLoadError(error);

  const title = chunkError
    ? copy.chunkTitle
    : variant === "app"
      ? copy.appTitle
      : variant === "panel"
        ? copy.panelTitle
        : copy.pageTitle;

  const description = chunkError
    ? copy.chunkDescription
    : variant === "app"
      ? copy.appDescription
      : variant === "panel"
        ? copy.panelDescription
        : copy.pageDescription;

  const details = formatErrorReport(error, componentStack, scope);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(details);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      // Clipboard may be unavailable in restricted contexts.
    }
  };

  const handleReload = () => {
    try {
      window.location.reload();
    } catch {
      onReset();
    }
  };

  if (variant === "panel") {
    return (
      <div
        role="alert"
        className={cn(
          "flex flex-col gap-2 rounded-lg border border-border bg-surface-sunken px-3 py-2.5 text-[0.8125rem] leading-[1.45] text-foreground dark:bg-card",
          className,
        )}
      >
        <div className="flex items-start gap-2">
          <AlertTriangle aria-hidden="true" className="mt-[0.1875rem] size-3.5 shrink-0 text-status-danger" />
          <div className="min-w-0 flex-1 space-y-0.5">
            <p className="font-medium text-foreground">{title}</p>
            <p className="text-muted-foreground">{description}</p>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-1.5 ps-5.5">
          <Button type="button" size="sm" variant="outline" onClick={onReset}>
            <RotateCcw aria-hidden="true" className="size-3" />
            {copy.retry}
          </Button>
          {chunkError && (
            <Button type="button" size="sm" variant="default" onClick={handleReload}>
              <RefreshCw aria-hidden="true" className="size-3" />
              {copy.reload}
            </Button>
          )}
          <Button type="button" size="sm" variant="ghost" className="text-muted-foreground hover:text-foreground" onClick={() => { void handleCopy(); }}>
            {copied ? <Check aria-hidden="true" className="size-3 text-status-success" /> : <Copy aria-hidden="true" className="size-3" />}
            {copied ? copy.copied : copy.copy}
          </Button>
        </div>
      </div>
    );
  }

  return (
    <div
      role="alert"
      className={cn(
        "flex w-full items-center justify-center bg-background p-6 text-foreground",
        variant === "app" ? "min-h-dvh" : "min-h-0 flex-1 overflow-y-auto",
        className,
      )}
    >
      <div className="w-full max-w-md rounded-2xl border border-border bg-card p-6 shadow-(--shadow-border)">
        <div className="flex items-start gap-3">
          <span
            aria-hidden="true"
            className="flex size-9 shrink-0 items-center justify-center rounded-xl border border-status-danger-border bg-status-danger-bg text-status-danger"
          >
            <AlertTriangle className="size-4" />
          </span>
          <div className="min-w-0 space-y-1">
            <h2 className="text-[0.9375rem] leading-6 font-semibold tracking-[-0.01em] text-foreground">
              {title}
            </h2>
            <p className="text-xs leading-[1.55] text-muted-foreground">{description}</p>
          </div>
        </div>

        <div className="mt-5 flex flex-wrap items-center gap-2">
          {chunkError ? (
            <Button type="button" size="sm" onClick={handleReload}>
              <RefreshCw aria-hidden="true" className="size-3.5" />
              {copy.reload}
            </Button>
          ) : (
            <Button type="button" size="sm" onClick={onReset}>
              <RotateCcw aria-hidden="true" className="size-3.5" />
              {copy.retry}
            </Button>
          )}
          {variant === "page" && onGoHome && (
            <Button type="button" size="sm" variant="outline" onClick={() => { onReset(); onGoHome(); }}>
              <Home aria-hidden="true" className="size-3.5" />
              {copy.goHome}
            </Button>
          )}
          {!chunkError && (
            <Button type="button" size="sm" variant="outline" onClick={handleReload}>
              <RefreshCw aria-hidden="true" className="size-3.5" />
              {copy.reload}
            </Button>
          )}
        </div>

        <details className="mt-4 rounded-xl border border-border/80 bg-background/70 px-3 py-2 text-xs">
          <summary className="cursor-pointer select-none font-medium text-muted-foreground hover:text-foreground">
            {copy.details}
          </summary>
          <div className="mt-2 space-y-2">
            <pre className="max-h-44 overflow-auto rounded-lg bg-muted/50 p-2.5 font-mono text-[0.6875rem] leading-4 whitespace-pre-wrap break-words text-muted-foreground">
              {details}
            </pre>
            <Button type="button" size="xs" variant="ghost" onClick={() => { void handleCopy(); }}>
              {copied ? <Check aria-hidden="true" className="size-3 text-status-success" /> : <Copy aria-hidden="true" className="size-3" />}
              {copied ? copy.copied : copy.copy}
            </Button>
          </div>
        </details>
      </div>
    </div>
  );
}

export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  override state: ErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: unknown): ErrorBoundaryState {
    const normalized = error instanceof Error ? error : new Error(String(error));
    return { error: normalized };
  }

  override componentDidCatch(error: Error, info: ErrorInfo) {
    this.setState({ componentStack: info.componentStack ?? undefined });
    console.error(`[ErrorBoundary:${this.props.scope ?? this.props.variant ?? "page"}]`, error, info.componentStack);
    this.props.onError?.(error, info);
  }

  override componentDidUpdate(prevProps: ErrorBoundaryProps) {
    if (this.state.error && !areResetKeysEqual(prevProps.resetKeys, this.props.resetKeys)) {
      this.setState({ error: null, componentStack: undefined });
    }
  }

  private reset = () => {
    this.setState({ error: null, componentStack: undefined });
    this.props.onReset?.();
  };

  override render(): ReactNode {
    const { error, componentStack } = this.state;
    if (!error) return this.props.children;

    const { fallback, variant = "page", scope, onGoHome, className } = this.props;
    if (typeof fallback === "function") {
      return fallback({ error, componentStack, reset: this.reset });
    }
    if (fallback !== undefined) {
      return fallback;
    }

    return (
      <DefaultFallback
        variant={variant}
        scope={scope}
        error={error}
        componentStack={componentStack}
        onReset={this.reset}
        onGoHome={onGoHome}
        className={className}
      />
    );
  }
}
