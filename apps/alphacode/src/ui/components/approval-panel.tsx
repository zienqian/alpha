import { useMemo, useRef, useState } from "react";
import { useKeyboard } from "@opentui/react";
import type { ApprovalRequest } from "@alpha/alphacode-app-server/contracts";
import { colors } from "../theme";
import { formatWorkspacePath } from "../workspace-path";
import { useTranslation } from "../../i18n/react";

export type ApprovalDecision = "allow" | "allow-session" | "allow-auto" | "deny";

function extractRulePattern(rule: string): string {
  const open = rule.indexOf("(");
  if (open !== -1 && rule.endsWith(")")) {
    const inner = rule.slice(open + 1, -1).trim();
    if (inner) return inner;
  }
  return rule;
}

export function ApprovalPanel(props: {
  request: ApprovalRequest;
  maxHeight: number;
  onDecide?: (decision: ApprovalDecision) => void;
}) {
  const { t } = useTranslation();
  const suggestedRule = props.request.suggestedRule?.trim() || undefined;
  const suggestedPattern = suggestedRule ? extractRulePattern(suggestedRule) : undefined;

  const choices = useMemo(() => {
    const list: { readonly decision: ApprovalDecision; readonly key: string; readonly label: string }[] = [
      { decision: "allow", key: "y", label: t("permissions:choiceAllow") },
    ];
    if (suggestedPattern) {
      list.push({
        decision: "allow-session",
        key: "s",
        label: t("permissions:choiceAllowSession", { pattern: suggestedPattern }),
      });
    }
    list.push(
      { decision: "allow-auto", key: "a", label: t("permissions:choiceAuto") },
      { decision: "deny", key: "n", label: t("permissions:choiceDeny") },
    );
    return list;
  }, [suggestedPattern, t]);

  const [selection, setSelection] = useState<{ readonly request: ApprovalRequest; readonly index: number }>(() => ({
    request: props.request,
    index: 0,
  }));
  const selected = selection.request === props.request ? selection.index : 0;
  const selectedRef = useRef(selected);
  selectedRef.current = selected;

  useKeyboard(key => {
    if (key.defaultPrevented || key.ctrl || key.meta || key.super) return;
    if (key.name === "y") {
      key.preventDefault();
      props.onDecide?.("allow");
    } else if (key.name === "s" && suggestedPattern) {
      key.preventDefault();
      props.onDecide?.("allow-session");
    } else if (key.name === "a") {
      key.preventDefault();
      props.onDecide?.("allow-auto");
    } else if (key.name === "n") {
      key.preventDefault();
      props.onDecide?.("deny");
    } else if (key.name === "up" || key.name === "down") {
      key.preventDefault();
      setSelection(prev => {
        const current = prev.request === props.request ? prev.index : 0;
        return {
          request: props.request,
          index: (current + (key.name === "up" ? -1 : 1) + choices.length) % choices.length,
        };
      });
    } else if (key.name === "return") {
      key.preventDefault();
      const choice = choices[selectedRef.current];
      if (choice) props.onDecide?.(choice.decision);
    }
  });

  const preview = props.request.preview;
  const commandText = preview.type === "command" ? preview.command.trim() : props.request.name;
  const commandLines = Math.max(1, commandText.split(/\r?\n/).length);
  const compact = props.maxHeight < (choices.length + 5);
  const reservedRows = compact ? 4 : choices.length + 3;
  const scrollHeight = Math.max(1, Math.min(commandLines, props.maxHeight - reservedRows));

  return (
    <box id="approval-panel" border borderStyle="rounded" borderColor={colors.warning} flexDirection="column"
      paddingX={1} flexShrink={0} maxHeight={props.maxHeight} marginBottom={1} backgroundColor={colors.background}>
      <box flexDirection="row" justifyContent="space-between" height={1} gap={1}>
        <text fg={colors.warning} flexShrink={0} height={1}>
          {t(preview.type === "command" ? "permissions:approveCommand" : "permissions:approveTool")}
        </text>
        {preview.type === "command" && (
          <text fg={colors.muted} flexShrink={1} minWidth={0} height={1} truncate wrapMode="none">
            {preview.shell} · {formatWorkspacePath(preview.cwd)}
          </text>
        )}
      </box>
      <scrollbox height={scrollHeight} minHeight={1} maxHeight={Math.max(1, props.maxHeight - reservedRows)}>
        <text fg={colors.foreground}>{commandText}</text>
      </scrollbox>
      {compact ? (
        <text fg={colors.muted} flexShrink={0} height={1} truncate wrapMode="none">
          {t(suggestedPattern ? "permissions:compactHintWithSession" : "permissions:compactHint")}
        </text>
      ) : (
        <box flexDirection="column" flexShrink={0}>
          {choices.map((choice, index) => (
            <box key={choice.decision} flexDirection="row" height={1} gap={1}
              backgroundColor={index === selected ? colors.selection : colors.background}>
              <text width={2} flexShrink={0} fg={colors.accent}>{index === selected ? "›" : " "}</text>
              <text fg={choice.decision === "deny" ? colors.error : colors.foreground} flexGrow={1} minWidth={0} truncate wrapMode="none">
                [{choice.key}] {choice.label}
              </text>
            </box>
          ))}
        </box>
      )}
    </box>
  );
}
