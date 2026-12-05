import { useMemo, useRef, useState } from "react";
import { useKeyboard, useTerminalDimensions } from "@opentui/react";
import type { ReasoningEffort } from "@alpha/alphacode-app-server/contracts";
import { useTranslation } from "../../i18n/react";
import { colors } from "../theme";

export interface ModelOption {
  readonly id: string;
  readonly label?: string;
  readonly reasoningEffort?: ReasoningEffort;
}

export const REASONING_EFFORTS: readonly ReasoningEffort[] = ["off", "minimal", "low", "medium", "high", "xhigh"];

export function ModelPanel(props: {
  currentModelId: string;
  recentModels: readonly string[];
  presetModels?: readonly ModelOption[];
  reasoningEffort?: ReasoningEffort;
  busy: boolean;
  saving: boolean;
  onSelect: (modelId: string, presetEffort?: ReasoningEffort) => void;
  onEffortChange?: (effort: ReasoningEffort) => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const dimensions = useTerminalDimensions();
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState(0);
  const currentEffort: ReasoningEffort = props.reasoningEffort ?? "off";

  const candidates = useMemo(() => {
    const byId = new Map<string, ModelOption>();
    for (const preset of props.presetModels ?? []) {
      if (preset.id && !byId.has(preset.id)) byId.set(preset.id, preset);
    }
    for (const id of [props.currentModelId, ...props.recentModels]) {
      if (id && !byId.has(id)) byId.set(id, { id });
    }
    // Keep current model visible at the top if not already first.
    const ordered: ModelOption[] = [];
    const current = byId.get(props.currentModelId);
    if (current) ordered.push(current);
    for (const option of byId.values()) {
      if (option.id !== props.currentModelId) ordered.push(option);
    }

    const trimmed = query.trim();
    const lower = trimmed.toLowerCase();
    const filtered = trimmed
      ? ordered.filter(item => item.id.toLowerCase().includes(lower) || (item.label?.toLowerCase().includes(lower) ?? false))
      : ordered;
    const exactMatch = trimmed ? ordered.some(item => item.id === trimmed) : true;
    const list: Array<{ readonly id: string; readonly label?: string; readonly reasoningEffort?: ReasoningEffort; readonly custom: boolean }> =
      filtered.map(item => ({ ...item, custom: false }));
    if (trimmed && !exactMatch) {
      list.unshift({ id: trimmed, custom: true });
    }
    return list;
  }, [props.currentModelId, props.recentModels, props.presetModels, query]);

  const clamped = candidates.length ? Math.min(selected, candidates.length - 1) : 0;
  const candidatesRef = useRef(candidates);
  candidatesRef.current = candidates;
  const selectedRef = useRef(clamped);
  selectedRef.current = clamped;
  const effortRef = useRef(currentEffort);
  effortRef.current = currentEffort;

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
    if ((key.name === "tab" || key.name === "left" || key.name === "right") && props.onEffortChange) {
      key.preventDefault();
      if (props.busy) return;
      const idx = REASONING_EFFORTS.indexOf(effortRef.current);
      const step = key.name === "left" || (key.name === "tab" && key.shift) ? -1 : 1;
      const next = REASONING_EFFORTS[(idx + step + REASONING_EFFORTS.length) % REASONING_EFFORTS.length] ?? "off";
      props.onEffortChange(next);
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
      if (chosen) props.onSelect(chosen.id, chosen.reasoningEffort);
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

  const maxVisible = Math.min(6, Math.max(3, dimensions.height - 15));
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
      {props.onEffortChange && (
        <box flexDirection="row" height={1} gap={1}>
          <text fg={colors.muted} flexShrink={0}>{t("chat:model.effortLabel")}</text>
          {REASONING_EFFORTS.map(level => {
            const active = level === currentEffort;
            return (
              <text key={level} fg={active ? colors.accent : colors.muted} flexShrink={0} height={1} wrapMode="none">
                {active ? `[${level}]` : level}
              </text>
            );
          })}
        </box>
      )}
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
        const suffix = [
          item.label,
          item.reasoningEffort && item.reasoningEffort !== "off" ? `effort:${item.reasoningEffort}` : undefined,
        ].filter(Boolean).join(" · ");
        return (
          <box key={`${item.custom ? "custom" : "preset"}:${item.id}`} flexDirection="row" height={1} gap={1}
            backgroundColor={active ? colors.selection : colors.background}>
            <text width={2} flexShrink={0} fg={colors.accent}>{active ? "›" : " "}</text>
            <text fg={isCurrent ? colors.success : colors.foreground} flexGrow={1} minWidth={0} height={1} truncate wrapMode="none">
              {item.custom ? t("chat:model.useCustom", { modelId: item.id }) : `${item.id}${isCurrent ? " ✓" : ""}`}
            </text>
            {suffix && dimensions.width >= 68 && (
              <text fg={colors.muted} flexShrink={0} height={1} wrapMode="none">{suffix}</text>
            )}
          </box>
        );
      })}
    </box>
  );
}
