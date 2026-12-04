import { useMemo, useRef, useState } from "react";
import { useKeyboard, useTerminalDimensions } from "@opentui/react";
import { useTranslation } from "../../i18n/react";
import { colors } from "../theme";

export function ModelPanel(props: {
  currentModelId: string;
  recentModels: readonly string[];
  busy: boolean;
  saving: boolean;
  onSelect: (modelId: string) => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const dimensions = useTerminalDimensions();
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState(0);

  const candidates = useMemo(() => {
    const unique = [...new Set([props.currentModelId, ...props.recentModels].filter(Boolean))];
    const trimmed = query.trim();
    const lower = trimmed.toLowerCase();
    const filtered = trimmed ? unique.filter(id => id.toLowerCase().includes(lower)) : unique;
    const exactMatch = trimmed ? unique.some(id => id === trimmed) : true;
    const list: Array<{ readonly id: string; readonly custom: boolean }> = filtered.map(id => ({ id, custom: false }));
    if (trimmed && !exactMatch) {
      list.unshift({ id: trimmed, custom: true });
    }
    return list;
  }, [props.currentModelId, props.recentModels, query]);

  const clamped = candidates.length ? Math.min(selected, candidates.length - 1) : 0;
  const candidatesRef = useRef(candidates);
  candidatesRef.current = candidates;
  const selectedRef = useRef(clamped);
  selectedRef.current = clamped;

  useKeyboard(key => {
    if (key.defaultPrevented) return;
    if (key.ctrl || key.meta || key.super) {
      if (key.ctrl && key.name === "u") {
        key.preventDefault();
        setQuery("");
        setSelected(0);
      }
      return;
    }
    if (props.saving) { key.preventDefault(); return; }
    if (key.name === "escape") {
      key.preventDefault();
      props.onClose();
      return;
    }
    if (key.name === "up" || key.name === "down") {
      key.preventDefault();
      const count = candidatesRef.current.length;
      if (count > 0) setSelected((selectedRef.current + (key.name === "up" ? -1 : 1) + count) % count);
      return;
    }
    if (key.name === "return") {
      key.preventDefault();
      if (props.busy) return;
      const chosen = candidatesRef.current[selectedRef.current];
      if (chosen) props.onSelect(chosen.id);
      return;
    }
    if (key.name === "backspace") {
      key.preventDefault();
      setQuery(prev => Array.from(prev).slice(0, -1).join(""));
      setSelected(0);
      return;
    }
    if (key.sequence && !key.sequence.startsWith("\u001b")) {
      const printable = Array.from(key.sequence.replace(/[\r\n]+/g, ""))
        .filter(char => {
          const code = char.codePointAt(0) ?? 0;
          return code >= 32 && code !== 127;
        })
        .join("");
      if (printable) {
        key.preventDefault();
        setQuery(prev => prev + printable);
        setSelected(0);
      }
    }
  });

  const maxVisible = Math.min(6, Math.max(3, dimensions.height - 14));
  const start = Math.max(0, Math.min(clamped - Math.floor(maxVisible / 2), Math.max(0, candidates.length - maxVisible)));
  const visible = candidates.slice(start, start + maxVisible);

  return (
    <box id="model-panel" border borderStyle="rounded" borderColor={colors.accent}
      flexDirection="column" flexShrink={0} paddingX={1} marginBottom={1} backgroundColor={colors.background}>
      <box flexDirection="row" justifyContent="space-between" height={1} gap={1}>
        <text fg={colors.accent} flexShrink={0} height={1}>{t("chat:model.panelTitle")}</text>
        <text fg={colors.muted} flexShrink={1} minWidth={0} height={1} truncate wrapMode="none">
          {props.saving ? t("chat:model.saving") : props.busy ? t("chat:model.busy") : t("chat:model.panelHint")}
        </text>
      </box>
      <box flexDirection="row" height={1} gap={1}>
        <text fg={colors.muted} flexShrink={0}>{t("chat:model.inputLabel")}</text>
        <text fg={query ? colors.foreground : colors.muted} flexGrow={1} minWidth={0} height={1} truncate wrapMode="none">
          {query ? `${query}▏` : t("chat:model.inputPlaceholder")}
        </text>
      </box>
      {visible.map((item, offset) => {
        const index = start + offset;
        const active = index === clamped;
        const isCurrent = item.id === props.currentModelId;
        return (
          <box key={`${item.custom ? "custom" : "preset"}:${item.id}`} flexDirection="row" height={1} gap={1}
            backgroundColor={active ? colors.selection : colors.background}>
            <text width={2} flexShrink={0} fg={colors.accent}>{active ? "›" : " "}</text>
            <text fg={isCurrent ? colors.success : colors.foreground} flexGrow={1} minWidth={0} height={1} truncate wrapMode="none">
              {item.custom ? t("chat:model.useCustom", { modelId: item.id }) : `${item.id}${isCurrent ? " ✓" : ""}`}
            </text>
          </box>
        );
      })}
    </box>
  );
}
