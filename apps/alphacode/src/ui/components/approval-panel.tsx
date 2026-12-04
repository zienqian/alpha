import { useEffect, useRef, useState } from "react";
import { useKeyboard } from "@opentui/react";
import type { ApprovalRequest } from "@alpha/alphacode-app-server/contracts";
import { colors } from "../theme";
import { formatWorkspacePath } from "../workspace-path";
import { useTranslation } from "../../i18n/react";

export type ApprovalDecision = "allow" | "allow-auto" | "deny";

const choices: readonly { readonly decision: ApprovalDecision; readonly key: string; readonly labelKey: "permissions:choiceAllow" | "permissions:choiceAuto" | "permissions:choiceDeny" }[] = [
  { decision: "allow", key: "y", labelKey: "permissions:choiceAllow" },
  { decision: "allow-auto", key: "a", labelKey: "permissions:choiceAuto" },
  { decision: "deny", key: "n", labelKey: "permissions:choiceDeny" },
];

export function ApprovalPanel(props: {
  request: ApprovalRequest;
  maxHeight: number;
  onDecide?: (decision: ApprovalDecision) => void;
}) {
  const { t } = useTranslation();
  const [selected, setSelected] = useState(0);
  const selectedRef = useRef(0);
  selectedRef.current = selected;

  useEffect(() => {
    setSelected(0);
  }, [props.request]);

  useKeyboard(key => {
    if (key.defaultPrevented || key.ctrl || key.meta || key.super) return;
    if (key.name === "y") {
      key.preventDefault();
      props.onDecide?.("allow");
    } else if (key.name === "a") {
      key.preventDefault();
      props.onDecide?.("allow-auto");
    } else if (key.name === "n") {
      key.preventDefault();
      props.onDecide?.("deny");
    } else if (key.name === "up" || key.name === "down") {
      key.preventDefault();
      setSelected(prev => (prev + (key.name === "up" ? -1 : 1) + choices.length) % choices.length);
    } else if (key.name === "return") {
      key.preventDefault();
      const choice = choices[selectedRef.current];
      if (choice) props.onDecide?.(choice.decision);
    }
  });

  const preview = props.request.preview;
  const commandText = preview.type === "command" ? preview.command.trim() : props.request.name;
  const commandLines = Math.max(1, commandText.split(/\r?\n/).length);
  const compact = props.maxHeight < 8;
  const reservedRows = compact ? 4 : 6;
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
          {t("permissions:compactHint")}
        </text>
      ) : (
        <box flexDirection="column" flexShrink={0}>
          {choices.map((choice, index) => (
            <box key={choice.decision} flexDirection="row" height={1} gap={1}
              backgroundColor={index === selected ? colors.selection : colors.background}>
              <text width={2} flexShrink={0} fg={colors.accent}>{index === selected ? "›" : " "}</text>
              <text fg={choice.decision === "deny" ? colors.error : colors.foreground} flexGrow={1} minWidth={0} truncate wrapMode="none">
                [{choice.key}] {t(choice.labelKey)}
              </text>
            </box>
          ))}
        </box>
      )}
    </box>
  );
}
