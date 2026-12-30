import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import type { DesktopAppUpdateState, DesktopUpdaterBridge } from "@/components/desktop-titlebar";

export interface AppUpdaterContextValue {
  readonly supported: boolean;
  readonly state: DesktopAppUpdateState | null;
  readonly dialogOpen: boolean;
  readonly setDialogOpen: (open: boolean) => void;
  readonly hasAvailableUpdate: boolean;
  readonly showPromptBanner: boolean;
  readonly checkForUpdates: () => Promise<void>;
  readonly downloadUpdate: () => Promise<void>;
  readonly cancelDownload: () => Promise<void>;
  readonly openReleasePage: () => Promise<void>;
  readonly revealDownload: () => Promise<void>;
  readonly dismiss: () => Promise<void>;
  readonly skipVersion: () => Promise<void>;
  readonly setAutoCheck: (enabled: boolean) => Promise<void>;
}

const noop = async () => undefined;

const fallbackValue: AppUpdaterContextValue = {
  supported: false,
  state: null,
  dialogOpen: false,
  setDialogOpen: () => undefined,
  hasAvailableUpdate: false,
  showPromptBanner: false,
  checkForUpdates: noop,
  downloadUpdate: noop,
  cancelDownload: noop,
  openReleasePage: noop,
  revealDownload: noop,
  dismiss: noop,
  skipVersion: noop,
  setAutoCheck: noop,
};

const AppUpdaterContext = createContext<AppUpdaterContextValue>(fallbackValue);

function getBridge(): DesktopUpdaterBridge | undefined {
  return typeof window !== "undefined" ? window.alphacodeDesktop?.updater : undefined;
}

export function AppUpdaterProvider({ children }: { children: ReactNode }) {
  const bridge = getBridge();
  const supported = Boolean(bridge);
  const [state, setState] = useState<DesktopAppUpdateState | null>(null);
  const [dialogOpen, setDialogOpen] = useState(false);

  useEffect(() => {
    const updater = getBridge();
    if (!updater) return;
    let active = true;
    let receivedPush = false;
    const unsubscribe = updater.onStateChange(next => {
      receivedPush = true;
      if (active) setState(next);
    });
    void updater.getState().then(initial => {
      if (active && initial && !receivedPush) setState(initial);
    }).catch(() => undefined);
    return () => {
      active = false;
      unsubscribe();
    };
  }, [supported]);

  const checkForUpdates = useCallback(async () => {
    const updater = getBridge();
    if (!updater) return;
    try {
      const next = await updater.checkForUpdates();
      if (next) setState(next);
    } catch { /* Errors are surfaced via updater state. */ }
  }, []);

  const downloadUpdate = useCallback(async () => {
    const updater = getBridge();
    if (!updater) return;
    try {
      const next = await updater.downloadUpdate();
      if (next) setState(next);
    } catch { /* Errors are surfaced via updater state. */ }
  }, []);

  const cancelDownload = useCallback(async () => {
    const updater = getBridge();
    if (!updater) return;
    try {
      const next = await updater.cancelDownload();
      if (next) setState(next);
    } catch { /* Ignore cancellation failures. */ }
  }, []);

  const openReleasePage = useCallback(async () => {
    const updater = getBridge();
    if (!updater) return;
    try {
      await updater.openReleasePage();
    } catch { /* Opening external links is best-effort. */ }
  }, []);

  const revealDownload = useCallback(async () => {
    const updater = getBridge();
    if (!updater) return;
    try {
      await updater.revealDownload();
    } catch { /* Showing in folder is best-effort. */ }
  }, []);

  const dismiss = useCallback(async () => {
    const updater = getBridge();
    if (!updater) return;
    try {
      const next = await updater.dismiss();
      if (next) setState(next);
    } catch { /* Ignore dismiss errors. */ }
  }, []);

  const skipVersion = useCallback(async () => {
    const updater = getBridge();
    if (!updater) return;
    try {
      const next = await updater.skipVersion();
      if (next) setState(next);
      setDialogOpen(false);
    } catch { /* Ignore skip errors. */ }
  }, []);

  const setAutoCheck = useCallback(async (enabled: boolean) => {
    const updater = getBridge();
    if (!updater) return;
    try {
      const next = await updater.setAutoCheck(enabled);
      if (next) setState(next);
    } catch { /* Ignore preference toggle errors. */ }
  }, []);

  const hasAvailableUpdate = Boolean(
    state && (state.status === "available" || state.status === "downloading" || state.status === "downloaded"),
  );
  const showPromptBanner = Boolean(hasAvailableUpdate && state && !state.dismissed && !dialogOpen);

  const value = useMemo<AppUpdaterContextValue>(() => ({
    supported,
    state,
    dialogOpen,
    setDialogOpen,
    hasAvailableUpdate,
    showPromptBanner,
    checkForUpdates,
    downloadUpdate,
    cancelDownload,
    openReleasePage,
    revealDownload,
    dismiss,
    skipVersion,
    setAutoCheck,
  }), [
    supported,
    state,
    dialogOpen,
    hasAvailableUpdate,
    showPromptBanner,
    checkForUpdates,
    downloadUpdate,
    cancelDownload,
    openReleasePage,
    revealDownload,
    dismiss,
    skipVersion,
    setAutoCheck,
  ]);

  return <AppUpdaterContext.Provider value={value}>{children}</AppUpdaterContext.Provider>;
}

export function useAppUpdater(): AppUpdaterContextValue {
  return useContext(AppUpdaterContext);
}
