import { useEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { AlertCircle, LoaderCircle } from "lucide-react";
import type { DesktopBackendStatus } from "@/components/desktop-titlebar";
import { Button } from "@/components/ui/button";
import { useTranslation } from "@/i18n/react";

const SPLASH_ID = "app-boot-splash";
const CAPTION_ID = "app-boot-caption";
const SLOW_START_MS = 1800;
const READY_TIMEOUT_MS = 3000;
const EXIT_DURATION_MS = 240;

export function dismissBootSplash() {
  if (typeof document === "undefined") return;
  const splash = document.getElementById(SPLASH_ID);
  if (!splash || splash.dataset.state === "hidden") return;
  splash.dataset.state = "hidden";
  let removed = false;
  const remove = () => {
    if (removed) return;
    removed = true;
    splash.remove();
  };
  splash.addEventListener("transitionend", remove, { once: true });
  window.setTimeout(remove, EXIT_DURATION_MS);
}

export function BootSplashGate({ ready }: { ready: boolean }) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const desktop = typeof window !== "undefined" ? window.alphacodeDesktop : undefined;
  const hasDesktopBridge = Boolean(desktop?.getBackendStatus);
  const [backendStatus, setBackendStatus] = useState<DesktopBackendStatus>(
    () => (hasDesktopBridge ? { state: "starting" } : { state: "ready" }),
  );
  const [retrying, setRetrying] = useState(false);
  const [timedOut, setTimedOut] = useState(false);
  const dismissedRef = useRef(false);
  const previousBackendState = useRef<DesktopBackendStatus["state"]>(backendStatus.state);

  useEffect(() => {
    if (!desktop?.getBackendStatus) return;
    let active = true;
    let receivedPush = false;
    const applyStatus = (next: DesktopBackendStatus) => {
      if (!active) return;
      const previous = previousBackendState.current;
      previousBackendState.current = next.state;
      setBackendStatus(next);
      if (next.state === "ready" && previous === "error") {
        void queryClient.invalidateQueries();
      }
    };
    const unsubscribe = desktop.onBackendStatus?.(next => {
      receivedPush = true;
      applyStatus(next);
    });
    void desktop.getBackendStatus().then(next => {
      if (!receivedPush) applyStatus(next);
    }).catch(() => undefined);
    return () => {
      active = false;
      unsubscribe?.();
    };
  }, [desktop, queryClient]);

  useEffect(() => {
    if (dismissedRef.current || backendStatus.state === "error") return;
    const splash = document.getElementById(SPLASH_ID);
    if (!splash) return;
    const timer = window.setTimeout(() => {
      if (dismissedRef.current) return;
      const caption = document.getElementById(CAPTION_ID);
      if (caption) caption.textContent = t("workspace:bootPreparing");
      splash.dataset.phase = "slow";
    }, SLOW_START_MS);
    return () => window.clearTimeout(timer);
  }, [backendStatus.state, t]);

  useEffect(() => {
    if (dismissedRef.current || backendStatus.state !== "ready") return;
    const timer = window.setTimeout(() => setTimedOut(true), READY_TIMEOUT_MS);
    return () => window.clearTimeout(timer);
  }, [backendStatus.state]);

  useEffect(() => {
    if (dismissedRef.current) return;
    if (backendStatus.state === "ready" && (ready || timedOut)) {
      dismissedRef.current = true;
      dismissBootSplash();
    }
  }, [backendStatus.state, ready, timedOut]);

  if (backendStatus.state !== "error") return null;

  const handleRetry = async () => {
    if (!desktop?.retryBackend || retrying) return;
    setRetrying(true);
    try {
      const next = await desktop.retryBackend();
      previousBackendState.current = next.state;
      setBackendStatus(next);
      if (next.state === "ready") {
        void queryClient.invalidateQueries();
      }
    } finally {
      setRetrying(false);
    }
  };

  return (
    <div
      role="alert"
      aria-live="assertive"
      className="fixed inset-0 z-[10000] flex flex-col items-center justify-center bg-[#f5f5f5] px-6 text-center text-foreground select-none dark:bg-[#141414]"
    >
      <div className="absolute inset-x-0 top-0 h-11 [-webkit-app-region:drag]" />
      <div className="flex max-w-xs flex-col items-center gap-2.5">
        <AlertCircle className="size-7 text-muted-foreground/80" strokeWidth={1.6} aria-hidden="true" />
        <h1 className="text-sm font-semibold tracking-[-0.01em] text-foreground">
          {t("workspace:bootFailedTitle")}
        </h1>
        <p className="text-xs leading-relaxed text-muted-foreground">
          {t("workspace:bootFailedDescription")}
        </p>
        <div className="mt-2 flex items-center gap-2">
          <Button
            type="button"
            size="sm"
            className="h-8 rounded-full px-4 text-xs"
            disabled={retrying}
            onClick={() => { void handleRetry(); }}
          >
            {retrying ? <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" /> : null}
            {retrying ? t("workspace:bootRetrying") : t("workspace:bootRetry")}
          </Button>
          {desktop?.quit ? (
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="h-8 rounded-full px-4 text-xs"
              onClick={() => desktop.quit?.()}
            >
              {t("workspace:bootQuit")}
            </Button>
          ) : null}
        </div>
      </div>
    </div>
  );
}
