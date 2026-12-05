import type { Translate } from "../../i18n/instance";
import { useTranslation } from "../../i18n/react";
import { presentNote, presentLocalResult } from "../../i18n/presentation";
import { SyntaxStyle, type ScrollBoxRenderable } from "@opentui/core";
import { useRenderer } from "@opentui/react";
import { memo, useEffect, useMemo, type RefObject } from "react";
import type { ChatMessage } from "@alpha/alphacode-app-server/contracts";
import { colors, markdownStyles } from "../theme";
import type { LocalEntry } from "../local-entries";
import { Welcome } from "./welcome";
import { ToolRecordView } from "./tool-record";
import { TurnCompletion } from "./turn-completion";

const ConversationMessageRow = memo(function ConversationMessageRow(props: {
  message: ChatMessage;
  compactTools?: boolean;
  syntaxStyle?: SyntaxStyle;
  t: Translate;
}) {
  const { message, compactTools, syntaxStyle, t } = props;
  if (!message.text && !message.attachments?.length && !message.completion) return null;
  return (
    <box flexDirection="column" flexShrink={0} marginBottom={message.tool ? 0 : 1}>
      {(message.text || message.attachments?.length) && (message.tool ? <ToolRecordView tool={message.tool} compact={compactTools} /> : (
        <box id={`message-${message.id}`} flexDirection="row" flexShrink={0} paddingX={1}
          paddingY={message.role === "user" ? 1 : 0}
          backgroundColor={message.role === "user" ? colors.surface : undefined}>
          <text fg={colors.muted} width={2} flexShrink={0}>
            {message.role === "user" ? "›" : message.role === "tool" ? "↳" : "•"}
          </text>
          <box flexDirection="column" flexGrow={1} minWidth={0}>
            {message.attachments?.length ? (
              <text fg={colors.muted}>
                {message.attachments.map(item => `[${item.name}]`).join(" ")}
              </text>
            ) : null}
            {message.text ? (message.role === "assistant" ? syntaxStyle && (
              <markdown content={message.localResult ? presentLocalResult(t, message.localResult) : message.text} syntaxStyle={syntaxStyle} streaming={message.streaming ?? false} />
            ) : (
              <text fg={message.role === "tool" ? colors.muted : colors.foreground}>
                {message.text}{message.role === "tool" && message.note ? ` · ${presentNote(t, message)}` : ""}
              </text>
            )) : null}
            {message.note && message.role !== "tool" && <text fg={colors.muted} marginTop={1}>{presentNote(t, message)}</text>}
          </box>
        </box>
      ))}
      {message.completion && <TurnCompletion id={message.id} completion={message.completion} />}
    </box>
  );
});

function toneColor(tone?: "default" | "muted" | "accent" | "success" | "warning" | "error"): string {
  switch (tone) {
    case "muted": return colors.muted;
    case "accent": return colors.accent;
    case "success": return colors.success;
    case "warning": return colors.warning;
    case "error": return colors.error;
    default: return colors.foreground;
  }
}

export function Conversation(props: {
  messages: readonly ChatMessage[];
  localEntries?: readonly LocalEntry[];
  compactTools?: boolean;
  scrollRef?: RefObject<ScrollBoxRenderable | null>;
}) {
  const { t } = useTranslation();
  const renderer = useRenderer();
  const syntaxStyle = useMemo(
    () => SyntaxStyle.fromStyles(markdownStyles, renderer.nativeScene),
    [renderer],
  );
  useEffect(() => () => { syntaxStyle.destroy(); }, [syntaxStyle]);
  const localEntries = props.localEntries ?? [];
  return (
    <scrollbox id="conversation" ref={props.scrollRef} width="100%" flexGrow={1} flexBasis={0} minHeight={0}
      stickyScroll stickyStart="bottom" scrollX={false} contentOptions={{ gap: 1, paddingRight: 1 }}
      scrollbarOptions={{ showArrows: false, trackOptions: { backgroundColor: colors.background, foregroundColor: colors.border } }}>
      <Welcome empty={props.messages.length === 0 && localEntries.length === 0} />
      {props.messages.map(message => (
        <ConversationMessageRow key={message.id} message={message} compactTools={props.compactTools} syntaxStyle={syntaxStyle} t={t} />
      ))}
      {localEntries.map(entry => {
        if (entry.kind !== "card") {
          return (
            <box key={entry.id} id={`local-${entry.id}`} flexDirection="row" flexShrink={0} paddingX={1} marginBottom={1}>
              <text fg={toneColor(entry.tone ?? "muted")} width={2} flexShrink={0}>•</text>
              <text fg={toneColor(entry.tone ?? "muted")} flexGrow={1} minWidth={0}>{entry.text}</text>
            </box>
          );
        }
        const labelWidth = entry.rows?.length
          ? Math.min(26, Math.max(12, ...entry.rows.map(row => Bun.stringWidth(row.label) + 1)))
          : 16;
        return (
          <box key={entry.id} id={`local-${entry.id}`} border borderStyle="rounded" borderColor={colors.border}
            flexDirection="column" flexShrink={0} paddingX={1} marginBottom={1}>
            {entry.title && <text fg={colors.accent} flexShrink={0}>{entry.title}</text>}
            {entry.rows?.map((row, idx) => (
              <box key={`${entry.id}-row-${idx}`} flexDirection="row" gap={1} flexShrink={0}>
                <text fg={colors.muted} width={labelWidth} flexShrink={0} truncate wrapMode="none">{row.label}</text>
                <text fg={toneColor(row.tone)} flexGrow={1} minWidth={0}>{row.value}</text>
              </box>
            ))}
            {entry.lines?.map((line, idx) => (
              <text key={`${entry.id}-line-${idx}`} fg={toneColor(line.tone)} flexShrink={0}>{line.text}</text>
            ))}
            {entry.text && <text fg={toneColor(entry.tone)}>{entry.text}</text>}
            {entry.footer && <text fg={colors.muted} marginTop={1}>{entry.footer}</text>}
          </box>
        );
      })}
    </scrollbox>
  );
}
