import { useTerminalDimensions } from "@opentui/react";
import { useTranslation } from "../../i18n/react";
import { colors } from "../theme";
import type { WorkspaceGitFileStatus } from "../workspace-files";

function statusTag(status: WorkspaceGitFileStatus | undefined): { label: string; color: string } | undefined {
  switch (status) {
    case "modified": return { label: "[M]", color: colors.warning };
    case "added": return { label: "[A]", color: colors.success };
    case "renamed": return { label: "[R]", color: colors.accent };
    case "untracked": return { label: "[U]", color: colors.success };
    default: return undefined;
  }
}

export function MentionPanel(props: {
  query: string;
  files: readonly string[];
  gitStatuses?: ReadonlyMap<string, WorkspaceGitFileStatus>;
  loading: boolean;
  selected: number;
}) {
  const { t } = useTranslation();
  const dimensions = useTerminalDimensions();
  const maxVisible = Math.min(8, Math.max(3, dimensions.height - 10));
  const clamped = props.files.length ? Math.min(props.selected, props.files.length - 1) : 0;
  const start = props.files.length > maxVisible
    ? Math.max(0, Math.min(clamped - Math.floor(maxVisible / 2), props.files.length - maxVisible))
    : 0;
  const visible = props.files.slice(start, start + maxVisible);

  return (
    <box id="mention-panel" border borderStyle="rounded" borderColor={colors.border}
      flexDirection="column" flexShrink={0} paddingX={1} backgroundColor={colors.background}>
      <text fg={colors.muted} height={1} truncate wrapMode="none">
        {props.files.length > 0
          ? t("chat:mention.header", { current: clamped + 1, total: props.files.length })
          : t("chat:mention.headerEmpty")}
      </text>
      {props.loading && props.files.length === 0 && (
        <text fg={colors.muted} height={1}>{t("chat:mention.loading")}</text>
      )}
      {!props.loading && props.files.length === 0 && (
        <text fg={colors.muted} height={1} truncate wrapMode="none">
          {t("chat:mention.empty", { query: props.query })}
        </text>
      )}
      {visible.map((file, offset) => {
        const index = start + offset;
        const active = index === clamped;
        const tag = statusTag(props.gitStatuses?.get(file));
        return (
          <box key={file} flexDirection="row" height={1} gap={1}
            backgroundColor={active ? colors.selection : colors.background}>
            <text width={2} flexShrink={0} fg={colors.accent}>{active ? "›" : " "}</text>
            <text fg={colors.foreground} flexGrow={1} minWidth={0} height={1} truncate wrapMode="none">
              @{file}
            </text>
            {tag && <text flexShrink={0} fg={tag.color}>{tag.label}</text>}
          </box>
        );
      })}
    </box>
  );
}
