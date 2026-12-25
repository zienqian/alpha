import { memo, useCallback, useMemo, useRef, useState } from "react";
import { AlertTriangle, Code2, Eye, Maximize2, RotateCcw, Sparkles, X } from "lucide-react";
import { parseDesign, type Diagnostic, type StorageLike, type SurfaceAction } from "@open-intelligent-ui/core";
import { IntelligentUI, type IntelligentUIHandle } from "@open-intelligent-ui/react";
import { preloadUiSdk } from "@open-intelligent-ui/react/ui-sdk";
import "@open-intelligent-ui/react/styles.css";
import { useTranslation } from "@/i18n/react";
import { useTheme } from "@/components/theme-provider";
import { CopyButton } from "@/components/copy-button";
import { Button } from "@/components/ui/button";
import { CodeBlock, CodeBlockActions, CodeBlockContent, CodeBlockHeader, CodeBlockLine, CodeBlockTitle } from "@/components/ui/code-block";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useHighlightedCode } from "@/hooks/use-highlighted-code";
import { isArtifactLink, isLocalFileLink, sessionDocumentURL } from "@/lib/file-links";
import { cn } from "@/lib/utils";
import ALPHACODE_DESIGN_MD from "./alphacode.design.md?raw";
import { useIntelligentUiHost } from "./intelligent-ui-context";

const PARSED_ALPHACODE_DESIGN = parseDesign(ALPHACODE_DESIGN_MD);
const SEND_COOLDOWN_MS = 1200;

// Warm up the most common UI SDK interactive controls as soon as the lazy chunk loads.
void preloadUiSdk("button", "slider", "tabs", "segmented-control");

function getSafeStorage(): StorageLike | undefined {
  try {
    if (typeof window === "undefined" || !window.localStorage) return undefined;
    const probe = "__alphacode_iui_probe__";
    window.localStorage.setItem(probe, "1");
    window.localStorage.removeItem(probe);
    return window.localStorage;
  } catch {
    return undefined;
  }
}

export function isAllowedIuiUrl(url: string, kind: "link" | "media"): boolean {
  const trimmed = url.trim();
  if (!trimmed) return false;
  if (/^(?:javascript|vbscript):/i.test(trimmed)) return false;
  if (kind === "media") {
    if (/^data:image\/(?:png|jpeg|jpg|gif|webp|avif|svg\+xml);/i.test(trimmed)) return true;
    if (/^blob:/i.test(trimmed)) return true;
    return /^https?:\/\//i.test(trimmed);
  }
  if (/^(?:https?:\/\/|mailto:|tel:)/i.test(trimmed)) return true;
  if (isLocalFileLink(trimmed) || isArtifactLink(trimmed)) return true;
  return false;
}

function IuiSourceViewer({ markup, onClose }: { markup: string; onClose: () => void }) {
  const { t } = useTranslation();
  const lines = useHighlightedCode(markup, "tsx");
  return (
    <CodeBlock className="my-0 rounded-lg text-[0.8125rem]">
      <CodeBlockHeader className="border-b border-border/60 px-3 py-1.5">
        <CodeBlockTitle className="font-mono text-xs font-normal text-muted-foreground">
          {t("tools:iui.sourceLabel")}
        </CodeBlockTitle>
        <CodeBlockActions className="flex items-center gap-1">
          <CopyButton value={markup} label={t("common:copyCode")} />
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
        </CodeBlockActions>
      </CodeBlockHeader>
      <CodeBlockContent className="max-h-96 px-3 py-2.5 leading-[1.5]">
        {lines.map((line, index) => <CodeBlockLine key={index}>{line}</CodeBlockLine>)}
      </CodeBlockContent>
    </CodeBlock>
  );
}

export interface IntelligentUiRendererProps {
  readonly content: string;
  readonly streaming?: boolean;
  readonly blockIndex: number;
  readonly className?: string;
}

export const IntelligentUiRenderer = memo(function IntelligentUiRenderer({
  content,
  streaming = false,
  blockIndex,
  className,
}: IntelligentUiRendererProps) {
  const { t, i18n } = useTranslation();
  const { resolvedTheme } = useTheme();
  const host = useIntelligentUiHost();
  const inlineHandleRef = useRef<IntelligentUIHandle>(null);
  const dialogHandleRef = useRef<IntelligentUIHandle>(null);
  const lastSendAtRef = useRef(0);

  const [showSource, setShowSource] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [warnings, setWarnings] = useState<string[]>([]);
  const [diagnostics, setDiagnostics] = useState<Diagnostic[]>([]);
  const [dismissedError, setDismissedError] = useState(false);

  const storage = useMemo(() => getSafeStorage(), []);
  const storageKey = useMemo(() => {
    if (!host.sessionId) return undefined;
    const msgPart = host.messageId ?? "msg";
    return `alphacode:iui:${host.sessionId}:${msgPart}:${blockIndex}`;
  }, [host.sessionId, host.messageId, blockIndex]);

  const handleWarning = useCallback((message: string) => {
    if (!message.trim()) return;
    setWarnings(prev => (prev.includes(message) ? prev : [...prev.slice(-4), message]));
  }, []);

  const handleDiagnostics = useCallback((next: Diagnostic[]) => {
    setDiagnostics(prev => {
      if (prev.length === next.length && prev.every((item, idx) => item.message === next[idx]?.message && item.pos === next[idx]?.pos)) {
        return prev;
      }
      return next;
    });
  }, []);

  const handleAction = useCallback((action: SurfaceAction): boolean | undefined => {
    if (action.type === "send") {
      const text = action.text.trim();
      if (!text) return true;
      const now = Date.now();
      if (now - lastSendAtRef.current < SEND_COOLDOWN_MS) return true;
      lastSendAtRef.current = now;
      if (host.busy) {
        host.onPrefillMessage?.(text);
      } else if (host.onSendMessage) {
        void host.onSendMessage(text);
      } else {
        host.onPrefillMessage?.(text);
      }
      return true;
    }

    if (action.type === "open") {
      const target = action.url.trim();
      if (!target || !isAllowedIuiUrl(target, "link")) return true;
      if ((isLocalFileLink(target) || isArtifactLink(target)) && host.sessionId) {
        const resolved = sessionDocumentURL(host.sessionId, target, "open", host.messageId);
        window.open(resolved, "_blank", "noopener,noreferrer");
        return true;
      }
      if (/^https?:\/\//i.test(target)) {
        window.open(target, "_blank", "noopener,noreferrer");
        return true;
      }
      return true;
    }

    return undefined;
  }, [host]);

  const handleReset = useCallback(() => {
    inlineHandleRef.current?.reset();
    dialogHandleRef.current?.reset();
  }, []);

  const visibleIssues = useMemo(() => {
    if (streaming || dismissedError) return [];
    const diagMessages = diagnostics
      .filter(d => d.severity === "error")
      .map(d => d.message);
    const combined = [...diagMessages, ...warnings];
    return Array.from(new Set(combined)).slice(0, 3);
  }, [streaming, dismissedError, diagnostics, warnings]);

  const handleAskFix = useCallback(() => {
    if (visibleIssues.length === 0) return;
    const summary = visibleIssues.join("; ");
    const prompt = t("tools:iui.fixPrompt", { issues: summary });
    if (host.busy) {
      host.onPrefillMessage?.(prompt);
    } else if (host.onSendMessage) {
      void host.onSendMessage(prompt);
    } else {
      host.onPrefillMessage?.(prompt);
    }
  }, [visibleIssues, t, host]);

  const renderSurface = (ref: React.RefObject<IntelligentUIHandle | null>, inDialog: boolean) => (
    <IntelligentUI
      ref={ref}
      source={content}
      streaming={streaming && !inDialog}
      design={PARSED_ALPHACODE_DESIGN}
      scheme={resolvedTheme}
      locale={i18n.language}
      storage={storage}
      storageKey={storageKey}
      allowUrl={isAllowedIuiUrl}
      onAction={handleAction}
      onWarning={inDialog ? undefined : handleWarning}
      onDiagnostics={inDialog ? undefined : handleDiagnostics}
      className="min-w-0 w-full"
    />
  );

  return (
    <div
      data-slot="intelligent-ui-block"
      data-streaming={streaming ? "true" : "false"}
      className={cn("group/iui relative my-2.5 w-full min-w-0", className)}
    >
      {showSource ? (
        <IuiSourceViewer markup={content} onClose={() => setShowSource(false)} />
      ) : (
        <>
          {!streaming && (
            <div className="pointer-events-none absolute top-1.5 right-1.5 z-10 flex items-center gap-0.5 rounded-lg border border-border/80 bg-background/90 p-0.5 opacity-0 shadow-sm backdrop-blur-sm transition-opacity duration-150 group-hover/iui:pointer-events-auto group-hover/iui:opacity-100 group-focus-within/iui:pointer-events-auto group-focus-within/iui:opacity-100">
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    className="size-6 text-muted-foreground hover:text-foreground"
                    aria-label={t("tools:iui.resetState")}
                    onClick={handleReset}
                  >
                    <RotateCcw className="size-3.5" aria-hidden="true" />
                  </Button>
                </TooltipTrigger>
                <TooltipContent>{t("tools:iui.resetState")}</TooltipContent>
              </Tooltip>

              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    className="size-6 text-muted-foreground hover:text-foreground"
                    aria-label={t("tools:iui.viewSource")}
                    onClick={() => setShowSource(true)}
                  >
                    <Code2 className="size-3.5" aria-hidden="true" />
                  </Button>
                </TooltipTrigger>
                <TooltipContent>{t("tools:iui.viewSource")}</TooltipContent>
              </Tooltip>

              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    className="size-6 text-muted-foreground hover:text-foreground"
                    aria-label={t("tools:iui.expand")}
                    onClick={() => setExpanded(true)}
                  >
                    <Maximize2 className="size-3.5" aria-hidden="true" />
                  </Button>
                </TooltipTrigger>
                <TooltipContent>{t("tools:iui.expand")}</TooltipContent>
              </Tooltip>
            </div>
          )}

          {renderSurface(inlineHandleRef, false)}

          {visibleIssues.length > 0 && (
            <div
              role="status"
              className="mt-1.5 flex items-center justify-between gap-2 rounded-lg border border-status-warning-border bg-status-warning-bg px-2.5 py-1.5 text-xs text-status-warning"
            >
              <span className="flex min-w-0 items-center gap-1.5 truncate">
                <AlertTriangle className="size-3.5 shrink-0" aria-hidden="true" />
                <span className="truncate">{visibleIssues[0]}</span>
              </span>
              <div className="flex shrink-0 items-center gap-1">
                {(host.onSendMessage || host.onPrefillMessage) && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    className="h-5 gap-1 px-1.5 text-[11px] text-status-warning hover:bg-status-warning/10 hover:text-status-warning"
                    onClick={handleAskFix}
                  >
                    <Sparkles className="size-3" aria-hidden="true" />
                    <span>{t("tools:iui.askFix")}</span>
                  </Button>
                )}
                <button
                  type="button"
                  className="shrink-0 rounded p-0.5 text-status-warning/80 hover:text-status-warning"
                  aria-label={t("common:close")}
                  onClick={() => setDismissedError(true)}
                >
                  <X className="size-3" aria-hidden="true" />
                </button>
              </div>
            </div>
          )}
        </>
      )}

      <Dialog open={expanded} onOpenChange={setExpanded}>
        <DialogContent className="flex max-h-[90vh] flex-col gap-3 p-4 sm:max-w-5xl">
          <DialogHeader className="pe-8">
            <DialogTitle className="truncate text-sm font-medium">{t("tools:iui.dialogTitle")}</DialogTitle>
            <DialogDescription className="sr-only">{t("tools:iui.dialogDescription")}</DialogDescription>
          </DialogHeader>
          <div className="min-h-0 flex-1 overflow-auto rounded-xl border border-border/60 bg-background p-4">
            {expanded ? renderSurface(dialogHandleRef, true) : null}
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
});

export default IntelligentUiRenderer;
