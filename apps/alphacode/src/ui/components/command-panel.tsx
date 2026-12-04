import { useTranslation } from "../../i18n/react";
import { useTerminalDimensions } from "@opentui/react";
import type { ChatSkill, PermissionMode } from "@alpha/alphacode-app-server/contracts";
import { matchingCommands, permissionOptions } from "../commands";
import { colors } from "../theme";

export function CommandPanel(props: {
  skills?: readonly ChatSkill[];
  query: string;
  permission: boolean;
  selected: number;
  currentMode: PermissionMode;
  busy: boolean;
  settingsSaving: boolean;
}) {
  const { t } = useTranslation();
  const dimensions = useTerminalDimensions();
  const compact = dimensions.width < 76;
  const options = props.permission
    ? permissionOptions.map(option => ({ ...option, name: t(option.name), description: t(option.description) }))
    : matchingCommands(props.query, props.skills, t);
  const maxVisible = Math.min(8, Math.max(3, dimensions.height - 10));
  const clamped = options.length ? Math.min(props.selected, options.length - 1) : 0;
  const start = options.length > maxVisible
    ? Math.max(0, Math.min(clamped - Math.floor(maxVisible / 2), options.length - maxVisible))
    : 0;
  const visible = options.slice(start, start + maxVisible);
  return (
    <box id="command-panel" border borderStyle="rounded" borderColor={props.permission ? colors.accent : colors.border}
      flexDirection="column" flexShrink={0} paddingX={1} backgroundColor={colors.background}>
      {props.permission && (
        <text fg={colors.muted} height={1} truncate wrapMode="none">
          {props.settingsSaving ? t("permissions:saving") : props.busy ? t("permissions:busy") : t("permissions:hint")}
        </text>
      )}
      {!props.permission && options.length > maxVisible && (
        <text fg={colors.muted} height={1} truncate wrapMode="none">
          {t("chat:commands.scrollHint", { current: clamped + 1, total: options.length })}
        </text>
      )}
      {visible.map((option, offset) => {
        const index = start + offset;
        return (
          <box key={option.name} flexDirection="row" height={1} gap={1}
            backgroundColor={index === clamped ? colors.selection : colors.background}>
            <text width={2} flexShrink={0} fg={colors.accent}>{index === clamped ? "›" : " "}</text>
            <text fg={colors.foreground} width={props.permission ? 24 : 16} minWidth={0} truncate wrapMode="none">
              {option.name}{"value" in option && option.value === props.currentMode ? " ✓" : ""}
            </text>
            {!compact && (
              <text fg={colors.muted} flexGrow={1} minWidth={0} truncate wrapMode="none">{option.description}</text>
            )}
          </box>
        );
      })}
      {options.length === 0 && (
        <text fg={colors.muted} height={1} truncate wrapMode="none">{t("chat:commands.empty")}</text>
      )}
      {props.permission && compact && (
        <text fg={colors.muted} maxHeight={2}>
          {options[clamped]?.description}
        </text>
      )}
    </box>
  );
}
