import { useOutletContext } from "react-router";
import { useTranslation } from "@/i18n/react";
import { ErrorBoundary } from "@/components/error-boundary";
import SessionCanvas from "@/features/session-canvas/session-canvas";
import type { SessionWorkspace } from "./use-session-workspace";
import { SessionPane } from "./session-pane";

export function SessionPage() {
  const workspace = useOutletContext<SessionWorkspace>();
  const { t } = useTranslation();
  return (
    <ErrorBoundary
      scope="session-canvas"
      resetKeys={[workspace.selectedSessionId]}
      fallback={(
        <ErrorBoundary variant="page" scope="session-pane-fallback" resetKeys={[workspace.selectedSessionId]}>
          <div role="alert" className="flex items-center gap-3 px-4 py-3 text-xs">
            <span>{t("sessions:canvas.failed")}</span>
          </div>
          <SessionPane workspace={workspace} />
        </ErrorBoundary>
      )}
    >
      <SessionCanvas workspace={workspace} />
    </ErrorBoundary>
  );
}
