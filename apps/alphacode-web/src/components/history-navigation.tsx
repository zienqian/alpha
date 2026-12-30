import { useState } from "react";
import { useLocation, useNavigate, useNavigationType, type NavigationType } from "react-router";
import { ArrowLeft, ArrowRight } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useTranslation } from "@/i18n/react";

interface VisitedHistory {
  readonly keys: readonly string[];
  readonly index: number;
}

function advanceVisitedHistory(previous: VisitedHistory, key: string, action: NavigationType): VisitedHistory {
  if (previous.keys[previous.index] === key) return previous;
  const index = previous.keys.indexOf(key);
  if (action === "POP") return index < 0 ? { keys: [key], index: 0 } : { ...previous, index };
  if (action === "REPLACE") return { ...previous, keys: previous.keys.map((value, i) => (i === previous.index ? key : value)) };
  return { keys: [...previous.keys.slice(0, previous.index + 1), key], index: previous.index + 1 };
}

export function HistoryNavigation() {
  const { t } = useTranslation();
  const { key } = useLocation();
  const action = useNavigationType();
  const navigate = useNavigate();
  // Only button availability needs a fallback on browsers without Navigation API.
  // React Router owns every navigation and all browser history writes.
  const [visitedState, setVisitedState] = useState<VisitedHistory>(() => ({ keys: [key], index: 0 }));
  const visited = advanceVisitedHistory(visitedState, key, action);
  if (visited !== visitedState) {
    setVisitedState(visited);
  }
  const canGoBack = window.navigation?.canGoBack ?? visited.index > 0;
  const canGoForward = window.navigation?.canGoForward ?? visited.index < visited.keys.length - 1;

  return <nav aria-label={t("common:historyNavigation")} className="flex shrink-0 items-center gap-0.5">
    <Button variant="ghost" size="icon-sm" className="text-(--sidebar-muted) hover:bg-(--sidebar-hover) hover:text-sidebar-accent-foreground" aria-label={t("common:goBack")} title={t("common:goBack")} disabled={!canGoBack} onClick={() => void navigate(-1)}><ArrowLeft className="rtl:-scale-x-100" aria-hidden="true" /></Button>
    <Button variant="ghost" size="icon-sm" className="text-(--sidebar-muted) hover:bg-(--sidebar-hover) hover:text-sidebar-accent-foreground" aria-label={t("common:goForward")} title={t("common:goForward")} disabled={!canGoForward} onClick={() => void navigate(1)}><ArrowRight className="rtl:-scale-x-100" aria-hidden="true" /></Button>
  </nav>;
}
