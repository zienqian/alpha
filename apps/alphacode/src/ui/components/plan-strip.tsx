import type { PlanItem, SessionPlan } from "@alpha/alphacode-app-server/contracts";
import { colors } from "../theme";
import { useTranslation } from "../../i18n/react";

const MAX_VISIBLE_PLAN_ROWS = 5;

export function summarizeCliPlan(items: readonly PlanItem[]) {
  let completed = 0;
  let inProgress = 0;
  let pending = 0;
  let cancelled = 0;
  let activeItem: PlanItem | undefined;
  for (const item of items) {
    if (item.status === "completed") completed++;
    else if (item.status === "in_progress") {
      inProgress++;
      if (!activeItem) activeItem = item;
    } else if (item.status === "cancelled") cancelled++;
    else pending++;
  }
  const activeTotal = items.length - cancelled;
  const total = activeTotal > 0 ? activeTotal : items.length;
  const hasActive = inProgress > 0 || pending > 0;
  const allCompleted = items.length > 0 && !hasActive && completed > 0;
  return { completed, total, hasActive, allCompleted, activeItem };
}

function itemGlyph(status: PlanItem["status"]): string {
  switch (status) {
    case "completed": return "✓";
    case "in_progress": return "▸";
    case "cancelled": return "×";
    default: return "○";
  }
}

function itemColor(status: PlanItem["status"]): string {
  switch (status) {
    case "completed": return colors.success;
    case "in_progress": return colors.accent;
    case "cancelled": return colors.muted;
    default: return colors.muted;
  }
}

export function PlanStrip(props: { plan?: SessionPlan }) {
  const { t } = useTranslation();
  const items = props.plan?.items ?? [];
  if (items.length === 0) return null;

  const summary = summarizeCliPlan(items);
  const headerText = t("chat:taskPlan.header", { completed: summary.completed, total: summary.total });

  if (summary.allCompleted) {
    return (
      <box id="plan-strip" flexDirection="column" flexShrink={0} paddingX={1}>
        <text fg={colors.success} height={1} truncate wrapMode="none">
          ✓ {headerText} · {t("chat:taskPlan.allCompleted")}
        </text>
      </box>
    );
  }

  const visible = items.slice(0, MAX_VISIBLE_PLAN_ROWS);
  const overflow = items.length - visible.length;

  return (
    <box id="plan-strip" flexDirection="column" flexShrink={0} paddingX={1}>
      <text fg={colors.accent} height={1} truncate wrapMode="none">
        ≡ {headerText}{summary.activeItem ? ` · ${summary.activeItem.step}` : ""}
      </text>
      {visible.map(item => (
        <text key={item.id} fg={itemColor(item.status)} height={1} truncate wrapMode="none">
          {"  "}{itemGlyph(item.status)} {item.step}
        </text>
      ))}
      {overflow > 0 && (
        <text fg={colors.muted} height={1} truncate wrapMode="none">
          {"  "}{t("chat:taskPlan.more", { count: overflow })}
        </text>
      )}
    </box>
  );
}
