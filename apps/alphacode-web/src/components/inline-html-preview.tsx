import { memo, useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { AlertCircle, AlertTriangle, Code2, ExternalLink, Eye, Maximize2, RotateCw, X } from "lucide-react";
import { useTranslation } from "@/i18n/react";
import { useTheme, type ColorMode } from "@/components/theme-provider";
import { CopyButton } from "@/components/copy-button";
import { Button } from "@/components/ui/button";
import { CodeBlock, CodeBlockActions, CodeBlockContent, CodeBlockHeader, CodeBlockLine, CodeBlockTitle } from "@/components/ui/code-block";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useHighlightedCode } from "@/hooks/use-highlighted-code";
import { sessionDocumentURL, sessionHtmlPreviewURL } from "@/lib/file-links";
import { cn } from "@/lib/utils";

const MIN_FRAME_HEIGHT = 80;
const MAX_INLINE_HEIGHT = 20000;
const DEFAULT_FRAME_HEIGHT = 360;

const SYNCED_THEME_TOKENS = [
  "--background",
  "--foreground",
  "--card",
  "--card-foreground",
  "--popover",
  "--popover-foreground",
  "--surface-sunken",
  "--surface-raised",
  "--primary",
  "--primary-foreground",
  "--secondary",
  "--secondary-foreground",
  "--muted",
  "--muted-foreground",
  "--accent",
  "--accent-foreground",
  "--destructive",
  "--destructive-foreground",
  "--border",
  "--input",
  "--ring",
  "--status-danger",
  "--status-danger-bg",
  "--status-danger-border",
  "--status-warning",
  "--status-warning-bg",
  "--status-warning-border",
  "--status-success",
  "--status-success-bg",
  "--status-success-border",
  "--chart-1",
  "--chart-2",
  "--chart-3",
  "--chart-4",
  "--chart-5",
  "--radius",
  "--font-sans",
  "--font-mono",
] as const;

function readHostThemeTokens(): Record<string, string> {
  if (typeof window === "undefined" || typeof document === "undefined") return {};
  const computed = window.getComputedStyle(document.documentElement);
  const tokens: Record<string, string> = {};
  for (const name of SYNCED_THEME_TOKENS) {
    const value = computed.getPropertyValue(name).trim();
    if (value) tokens[name] = value;
  }
  // Map extra semantic aliases so generic HTML snippets work seamlessly.
  if (tokens["--accent"]) tokens["--accent-surface"] = tokens["--accent"];
  if (tokens["--status-warning"]) tokens["--warning"] = tokens["--status-warning"];
  if (tokens["--status-warning-bg"]) tokens["--warning-surface"] = tokens["--status-warning-bg"];
  if (tokens["--status-success"]) tokens["--success"] = tokens["--status-success"];
  if (tokens["--status-success-bg"]) tokens["--success-surface"] = tokens["--status-success-bg"];
  if (tokens["--status-danger-bg"]) tokens["--destructive-surface"] = tokens["--status-danger-bg"];
  if (tokens["--muted"]) tokens["--code-background"] = tokens["--muted"];
  return tokens;
}

function clampInlineHeight(value: number | undefined, fallback = DEFAULT_FRAME_HEIGHT): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(MIN_FRAME_HEIGHT, Math.min(MAX_INLINE_HEIGHT, Math.round(value)));
}

function makeFrameId(reactId: string, suffix: string): string {
  const clean = `${reactId}_${suffix}`.replace(/[^A-Za-z0-9_-]/g, "");
  return clean.slice(0, 64) || "preview";
}

function HtmlSourceViewer({ html, onClose }: { html: string; onClose?: () => void }) {
  const { t } = useTranslation();
  const lines = useHighlightedCode(html, "html");
  return (
    <CodeBlock className="my-0 rounded-lg text-[0.8125rem]">
      <CodeBlockHeader className="border-b border-border/60 px-3 py-1.5">
        <CodeBlockTitle className="font-mono text-xs font-normal text-muted-foreground">{t("tools:preview.sourceLabel")}</CodeBlockTitle>
        <CodeBlockActions className="flex items-center gap-1">
          <CopyButton value={html} label={t("common:copyCode")} />
          {onClose && (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              className="h-6 gap-1 px-1.5 text-xs text-muted-foreground hover:text-foreground"
              onClick={onClose}
            >
              <Eye className="size-3.5" aria-hidden="true" />
              <span>{t("tools:preview.showPreview")}</span>
            </Button>
          )}
        </CodeBlockActions>
      </CodeBlockHeader>
      <CodeBlockContent className="max-h-96 px-3 py-2.5 leading-[1.5]">
        {lines.map((line, index) => <CodeBlockLine key={index}>{line}</CodeBlockLine>)}
      </CodeBlockContent>
    </CodeBlock>
  );
}

interface SandboxedPreviewFrameProps {
  src: string;
  title: string;
  frameId: string;
  resolvedTheme: ColorMode;
  initialHeight: number;
  reloadKey: number;
  fillDialog?: boolean;
  onRuntimeError?: (message: string) => void;
}

function SandboxedPreviewFrame({
  src,
  title,
  frameId,
  resolvedTheme,
  initialHeight,
  reloadKey,
  fillDialog = false,
  onRuntimeError,
}: SandboxedPreviewFrameProps) {
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const frameStateKey = `${src}:${reloadKey}:${initialHeight}`;
  const defaultHeight = clampInlineHeight(initialHeight);
  const [frameState, setFrameState] = useState<{ key: string; height: number; ready: boolean }>(() => ({
    key: frameStateKey,
    height: defaultHeight,
    ready: false,
  }));
  const height = frameState.key === frameStateKey ? frameState.height : defaultHeight;
  const ready = frameState.key === frameStateKey ? frameState.ready : false;

  const postTheme = useCallback(() => {
    const target = iframeRef.current?.contentWindow;
    if (!target) return;
    target.postMessage(
      {
        type: "alphacode:preview:theme",
        frameId,
        mode: resolvedTheme,
        tokens: readHostThemeTokens(),
      },
      "*",
    );
  }, [frameId, resolvedTheme]);

  useEffect(() => {
    postTheme();
  }, [postTheme]);

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      const targetWindow = iframeRef.current?.contentWindow;
      if (!targetWindow || event.source !== targetWindow) return;
      const data = event.data as Record<string, unknown> | null;
      if (!data || typeof data !== "object") return;
      if (typeof data.frameId === "string" && data.frameId !== frameId) return;

      if (data.type === "alphacode:preview:ready" || data.type === "alphacode:preview:resize") {
        const nextHeight = typeof data.height === "number" && Number.isFinite(data.height)
          ? clampInlineHeight(data.height)
          : undefined;
        const isReadyEvent = data.type === "alphacode:preview:ready";
        if (nextHeight !== undefined || isReadyEvent) {
          setFrameState(prev => ({
            key: frameStateKey,
            height: nextHeight ?? (prev.key === frameStateKey ? prev.height : defaultHeight),
            ready: isReadyEvent ? true : (prev.key === frameStateKey ? prev.ready : false),
          }));
        }
      } else if (data.type === "alphacode:preview:error" && typeof data.message === "string") {
        onRuntimeError?.(data.message);
      } else if (data.type === "alphacode:preview:copy" && typeof data.text === "string" && typeof data.requestId === "string") {
        const text = data.text.slice(0, 262_144);
        const requestId = data.requestId;
        const reply = (ok: boolean) => {
          try {
            targetWindow.postMessage({ type: "alphacode:preview:copy-result", frameId, requestId, ok }, "*");
          } catch {
            // Frame may have unmounted.
          }
        };
        if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
          void navigator.clipboard.writeText(text).then(() => reply(true), () => reply(false));
        } else {
          reply(false);
        }
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [frameId, frameStateKey, defaultHeight, onRuntimeError]);

  const handleLoad = useCallback(() => {
    postTheme();
    iframeRef.current?.contentWindow?.postMessage({ type: "alphacode:preview:measure", frameId }, "*");
    // Fallback so a non-script static page becomes visible immediately even without bridge ready.
    window.setTimeout(() => {
      setFrameState(prev => ({
        key: frameStateKey,
        height: prev.key === frameStateKey ? prev.height : defaultHeight,
        ready: true,
      }));
    }, 140);
  }, [frameId, frameStateKey, defaultHeight, postTheme]);

  return (
    <div
      className={cn(
        "relative",
        fillDialog ? "h-full min-h-[420px] w-full" : "-mx-2 w-[calc(100%+16px)]",
      )}
    >
      <iframe
        key={`${src}:${reloadKey}`}
        ref={iframeRef}
        src={src}
        title={title}
        sandbox="allow-scripts"
        referrerPolicy="no-referrer"
        onLoad={handleLoad}
        style={fillDialog ? undefined : { height: `${height}px` }}
        className={cn(
          "block w-full border-0 bg-transparent transition-opacity duration-120",
          fillDialog ? "h-[75vh] min-h-[420px]" : "",
          ready ? "opacity-100" : "opacity-0",
        )}
      />
    </div>
  );
}

export interface InlineHtmlPreviewProps {
  /** Session-scoped immutable artifact preview (from render_html). */
  sessionId?: string;
  artifactRef?: string;
  /** Direct raw HTML (from Markdown ```html quick preview). */
  rawHtml?: string;
  title: string;
  initialHeight?: number;
  className?: string;
}

export const InlineHtmlPreview = memo(function InlineHtmlPreview({
  sessionId,
  artifactRef,
  rawHtml,
  title,
  initialHeight = DEFAULT_FRAME_HEIGHT,
  className,
}: InlineHtmlPreviewProps) {
  const { t } = useTranslation();
  const { resolvedTheme } = useTheme();
  const reactId = useId();
  const inlineFrameId = useMemo(() => makeFrameId(reactId, "inline"), [reactId]);
  const dialogFrameId = useMemo(() => makeFrameId(reactId, "dialog"), [reactId]);

  // Freeze the initial theme in the iframe URL so Light/Dark switches happen live via postMessage
  // without reloading the iframe or losing user interaction state.
  const initialThemeRef = useRef<ColorMode>(resolvedTheme);

  const ephemeralHtml = !artifactRef && rawHtml ? rawHtml : undefined;
  const [ephemeralResult, setEphemeralResult] = useState<{ html: string; url: string | null; error: string | null } | null>(null);
  const ephemeralBaseUrl = ephemeralHtml && ephemeralResult?.html === ephemeralHtml ? ephemeralResult.url : null;
  const ephemeralError = ephemeralHtml && ephemeralResult?.html === ephemeralHtml ? ephemeralResult.error : null;
  const [reloadKey, setReloadKey] = useState(0);
  const [expanded, setExpanded] = useState(false);
  const [showSource, setShowSource] = useState(false);
  const [fetchedSource, setFetchedSource] = useState<string | null>(null);
  const [loadingSource, setLoadingSource] = useState(false);
  const [runtimeError, setRuntimeError] = useState<string | null>(null);

  useEffect(() => {
    if (!ephemeralHtml) return;
    const controller = new AbortController();
    void fetch("/api/html-preview", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ html: ephemeralHtml }),
      signal: controller.signal,
    })
      .then(async response => {
        if (!response.ok) throw new Error(`HTTP_${response.status}`);
        const body = await response.json() as { url?: string };
        if (!body.url) throw new Error("INVALID_PREVIEW_RESPONSE");
        if (!controller.signal.aborted) {
          setEphemeralResult({ html: ephemeralHtml, url: body.url, error: null });
        }
      })
      .catch(error => {
        if (controller.signal.aborted) return;
        setEphemeralResult({
          html: ephemeralHtml,
          url: null,
          error: error instanceof Error ? error.message : "PREVIEW_UNAVAILABLE",
        });
      });
    return () => controller.abort();
  }, [ephemeralHtml]);

  const inlineSrc = useMemo(() => {
    if (sessionId && artifactRef) {
      return sessionHtmlPreviewURL(sessionId, artifactRef, initialThemeRef.current, inlineFrameId);
    }
    if (ephemeralBaseUrl) {
      const query = new URLSearchParams({ theme: initialThemeRef.current, frameId: inlineFrameId });
      return `${ephemeralBaseUrl}?${query}`;
    }
    return null;
  }, [sessionId, artifactRef, ephemeralBaseUrl, inlineFrameId]);

  const dialogSrc = useMemo(() => {
    if (sessionId && artifactRef) {
      return sessionHtmlPreviewURL(sessionId, artifactRef, initialThemeRef.current, dialogFrameId);
    }
    if (ephemeralBaseUrl) {
      const query = new URLSearchParams({ theme: initialThemeRef.current, frameId: dialogFrameId });
      return `${ephemeralBaseUrl}?${query}`;
    }
    return null;
  }, [sessionId, artifactRef, ephemeralBaseUrl, dialogFrameId]);

  const openExternalUrl = useMemo(
    () => (sessionId && artifactRef ? sessionDocumentURL(sessionId, artifactRef, "open") : undefined),
    [sessionId, artifactRef],
  );

  const sourceUrl = useMemo(() => {
    if (!sessionId || !artifactRef) return undefined;
    const query = new URLSearchParams({ reference: artifactRef.split("#")[0] ?? artifactRef, mode: "source" });
    return `/api/sessions/${encodeURIComponent(sessionId)}/artifacts?${query}`;
  }, [sessionId, artifactRef]);

  const toggleSource = useCallback(async () => {
    if (showSource) {
      setShowSource(false);
      return;
    }
    if (rawHtml !== undefined || fetchedSource !== null) {
      setShowSource(true);
      return;
    }
    if (!sourceUrl) return;
    setLoadingSource(true);
    try {
      const response = await fetch(sourceUrl);
      if (response.ok) {
        setFetchedSource(await response.text());
        setShowSource(true);
      }
    } finally {
      setLoadingSource(false);
    }
  }, [showSource, rawHtml, fetchedSource, sourceUrl]);

  const handleRefresh = useCallback(() => {
    setRuntimeError(null);
    setReloadKey(prev => prev + 1);
  }, []);

  const handleRuntimeError = useCallback((message: string) => {
    setRuntimeError(message);
  }, []);

  const sourceContent = rawHtml ?? fetchedSource;

  if (ephemeralError) {
    return (
      <div role="alert" className={cn("flex items-center gap-2 rounded-lg border border-border bg-surface-sunken px-3 py-2 text-[0.8125rem] leading-[1.45] text-foreground dark:bg-card", className)}>
        <AlertCircle className="size-3.5 shrink-0 text-status-danger" aria-hidden="true" />
        <span className="min-w-0 flex-1">{t("tools:preview.loadError")}</span>
      </div>
    );
  }

  return (
    <div className={cn("group/preview relative w-full", className)}>
      {showSource && sourceContent !== null ? (
        <HtmlSourceViewer html={sourceContent} onClose={() => setShowSource(false)} />
      ) : (
        <>
          <div className="pointer-events-none absolute top-1 right-1 z-10 flex items-center gap-0.5 rounded-lg border border-border/80 bg-background/90 p-0.5 opacity-0 shadow-sm backdrop-blur-sm transition-opacity duration-150 group-hover/preview:pointer-events-auto group-hover/preview:opacity-100 group-focus-within/preview:pointer-events-auto group-focus-within/preview:opacity-100">
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  className="size-6 text-muted-foreground hover:text-foreground"
                  aria-label={t("tools:preview.reload")}
                  onClick={handleRefresh}
                >
                  <RotateCw className="size-3.5" aria-hidden="true" />
                </Button>
              </TooltipTrigger>
              <TooltipContent>{t("tools:preview.reload")}</TooltipContent>
            </Tooltip>

            {(rawHtml !== undefined || sourceUrl) && (
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    className="size-6 text-muted-foreground hover:text-foreground"
                    disabled={loadingSource}
                    aria-label={t("tools:preview.viewSource")}
                    onClick={() => { void toggleSource(); }}
                  >
                    <Code2 className="size-3.5" aria-hidden="true" />
                  </Button>
                </TooltipTrigger>
                <TooltipContent>{t("tools:preview.viewSource")}</TooltipContent>
              </Tooltip>
            )}

            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  className="size-6 text-muted-foreground hover:text-foreground"
                  aria-label={t("tools:preview.expand")}
                  onClick={() => setExpanded(true)}
                >
                  <Maximize2 className="size-3.5" aria-hidden="true" />
                </Button>
              </TooltipTrigger>
              <TooltipContent>{t("tools:preview.expand")}</TooltipContent>
            </Tooltip>

            {openExternalUrl && (
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    asChild
                    variant="ghost"
                    size="icon-xs"
                    className="size-6 text-muted-foreground hover:text-foreground"
                  >
                    <a
                      href={openExternalUrl}
                      target="_blank"
                      rel="noreferrer noopener"
                      aria-label={t("tools:preview.openExternal")}
                    >
                      <ExternalLink className="size-3.5" aria-hidden="true" />
                    </a>
                  </Button>
                </TooltipTrigger>
                <TooltipContent>{t("tools:preview.openExternal")}</TooltipContent>
              </Tooltip>
            )}
          </div>

          {inlineSrc ? (
            <SandboxedPreviewFrame
              src={inlineSrc}
              title={title}
              frameId={inlineFrameId}
              resolvedTheme={resolvedTheme}
              initialHeight={initialHeight}
              reloadKey={reloadKey}
              onRuntimeError={handleRuntimeError}
            />
          ) : (
            <div
              aria-hidden="true"
              style={{ height: `${clampInlineHeight(initialHeight)}px` }}
              className="w-full rounded-xl border border-border/50 bg-muted/35 animate-pulse"
            />
          )}

          {runtimeError && (
            <div
              role="status"
              className="mt-1.5 flex items-center justify-between gap-2 rounded-lg border border-border bg-surface-sunken px-3 py-1.5 text-xs text-muted-foreground dark:bg-card"
            >
              <span className="flex min-w-0 items-center gap-1.5 truncate">
                <AlertTriangle className="size-3.5 shrink-0 text-status-warning" aria-hidden="true" />
                <span className="truncate">{t("tools:preview.scriptError", { message: runtimeError })}</span>
              </span>
              <button
                type="button"
                className="shrink-0 rounded p-0.5 text-muted-foreground transition-colors hover:text-foreground"
                aria-label={t("common:close")}
                onClick={() => setRuntimeError(null)}
              >
                <X className="size-3" aria-hidden="true" />
              </button>
            </div>
          )}
        </>
      )}

      <Dialog open={expanded} onOpenChange={setExpanded}>
        <DialogContent className="flex max-h-[90vh] flex-col gap-3 p-4 sm:max-w-5xl">
          <DialogHeader className="pe-8">
            <DialogTitle className="truncate text-sm font-medium">{title}</DialogTitle>
            <DialogDescription className="sr-only">{t("tools:preview.dialogDescription")}</DialogDescription>
          </DialogHeader>
          <div className="min-h-0 flex-1 overflow-auto rounded-xl border border-border/60 bg-background p-2">
            {expanded && dialogSrc && (
              <SandboxedPreviewFrame
                src={dialogSrc}
                title={title}
                frameId={dialogFrameId}
                resolvedTheme={resolvedTheme}
                initialHeight={initialHeight}
                reloadKey={reloadKey}
                fillDialog
              />
            )}
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
});
