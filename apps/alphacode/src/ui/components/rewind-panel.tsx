import { useMemo, useRef, useState } from "react";
import { useKeyboard, useTerminalDimensions } from "@opentui/react";
import type { ChatMessage } from "@alpha/alphacode-app-server/contracts";
import { useTranslation } from "../../i18n/react";
import { colors } from "../theme";

export interface RewindTurnItem {
  readonly turnIndex: number;
  readonly messageId: string;
  readonly sourceId?: string;
  readonly preview: string;
}

export function extractRewindTurns(messages: readonly ChatMessage[]): readonly RewindTurnItem[] {
  const items: RewindTurnItem[] = [];
  let turnIndex = 0;
  for (const message of messages) {
    if (message.role !== "user") continue;
    const preview = message.text.replace(/\s+/g, " ").trim() || (message.attachments?.length ? `[${message.attachments.map(a => a.name).join(", ")}]` : "");
    items.push({
      turnIndex,
      messageId: message.id,
      sourceId: message.sourceId,
      preview,
    });
    turnIndex++;
  }
  return items.reverse();
}

export function RewindPanel(props: {
  messages: readonly ChatMessage[];
  busy: boolean;
  working: boolean;
  onRewind: (turn: RewindTurnItem) => void;
  onFork?: (turn: RewindTurnItem) => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const dimensions = useTerminalDimensions();
  const turns = useMemo(() => extractRewindTurns(props.messages), [props.messages]);
  const [selected, setSelected] = useState(0);
  const clamped = turns.length ? Math.min(selected, turns.length - 1) : 0;
  const turnsRef = useRef(turns);
  turnsRef.current = turns;
  const selectedRef = useRef(clamped);
  selectedRef.current = clamped;

  useKeyboard(key => {
    if (key.defaultPrevented) return;
    if (key.ctrl || key.meta || key.super) return;
    if (props.working) { key.preventDefault(); return; }
    if (key.name === "escape") {
      key.preventDefault();
      props.onClose();
      return;
    }
    if (key.name === "up" || key.name === "down") {
      key.preventDefault();
      const count = turnsRef.current.length;
      if (count > 0) setSelected((selectedRef.current + (key.name === "up" ? -1 : 1) + count) % count);
      return;
    }
    if (key.name === "return") {
      key.preventDefault();
      if (props.busy) return;
      const item = turnsRef.current[selectedRef.current];
      if (item) props.onRewind(item);
      return;
    }
    if ((key.name === "f" || key.name === "tab") && props.onFork) {
      key.preventDefault();
      if (props.busy) return;
      const item = turnsRef.current[selectedRef.current];
      if (item) props.onFork(item);
    }
  });

  const maxVisible = Math.min(7, Math.max(3, dimensions.height - 14));
  const start = Math.max(0, Math.min(clamped - Math.floor(maxVisible / 2), Math.max(0, turns.length - maxVisible)));
  const visible = turns.slice(start, start + maxVisible);

  return (
    <box id="rewind-panel" border borderStyle="rounded" borderColor={colors.accent}
      flexDirection="column" flexShrink={0} paddingX={1} marginBottom={1} backgroundColor={colors.background}>
      <box flexDirection="row" justifyContent="space-between" height={1} gap={1}>
        <text fg={colors.accent} flexShrink={0} height={1}>{t("chat:rewind.panelTitle")}</text>
        <text fg={colors.muted} flexShrink={1} minWidth={0} height={1} truncate wrapMode="none">
          {props.working ? t("chat:rewind.working") : props.busy ? t("chat:rewind.busy") : t("chat:rewind.panelHint")}
        </text>
      </box>
      {turns.length === 0 ? (
        <text fg={colors.muted} height={1} truncate wrapMode="none">{t("chat:rewind.empty")}</text>
      ) : (
        visible.map((turn, offset) => {
          const index = start + offset;
          const active = index === clamped;
          return (
            <box key={`${turn.messageId}:${turn.turnIndex}`} flexDirection="row" height={1} gap={1}
              backgroundColor={active ? colors.selection : colors.background}>
              <text width={2} flexShrink={0} fg={colors.accent}>{active ? "›" : " "}</text>
              <text width={4} flexShrink={0} fg={colors.muted}>#{turn.turnIndex + 1}</text>
              <text fg={colors.foreground} flexGrow={1} minWidth={0} height={1} truncate wrapMode="none">
                {turn.preview}
              </text>
            </box>
          );
        })
      )}
    </box>
  );
}
