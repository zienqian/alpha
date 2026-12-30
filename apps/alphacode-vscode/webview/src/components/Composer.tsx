import { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  AlertTriangle,
  ArrowUp,
  Check,
  ChevronDown,
  FileCode2,
  Gauge,
  ListChecks,
  Minimize2,
  Plus,
  Shield,
  Sparkles,
  Square,
  X,
} from "lucide-react";
import type {
  ActiveEditorContext,
  ContextUsage,
  IdeDiagnosticsSummary,
  InteractionMode,
  PermissionMode,
  ProviderCatalog,
  ReasoningEffort,
  SnippetAttachment,
} from "../../../src/shared/protocol";
import {
  classifyContextTier,
  filterSlashCommands,
  formatCompactTokens,
  formatDiagnosticChipLabel,
  type SlashCommandDefinition,
} from "../../../src/shared/ide-helpers";

interface ComposerProps {
  readonly draft: string;
  readonly onDraftChange: (value: string) => void;
  readonly onSend: () => void;
  readonly onStop: () => void;
  readonly disabled: boolean;
  readonly busy: boolean;
  readonly canQueue: boolean;
  readonly hasActiveSession: boolean;
  readonly modelId: string;
  readonly providerId?: string;
  readonly providers?: ProviderCatalog;
  readonly permissionMode: PermissionMode;
  readonly interactionMode: InteractionMode;
  readonly reasoningEffort?: ReasoningEffort;
  readonly contextUsage?: ContextUsage;
  readonly settingsDisabled: boolean;
  readonly activeEditor?: ActiveEditorContext;
  readonly includeActiveEditor: boolean;
  readonly onToggleActiveEditor: () => void;
  readonly diagnostics?: IdeDiagnosticsSummary;
  readonly includeDiagnostics: boolean;
  readonly onToggleDiagnostics: () => void;
  readonly snippets: readonly SnippetAttachment[];
  readonly onRemoveSnippet: (id: string) => void;
  readonly onSelectModel: (modelId: string, providerId?: string) => void;
  readonly onSelectPermission: (mode: PermissionMode) => void;
  readonly onSelectReasoningEffort: (effort: ReasoningEffort) => void;
  readonly onToggleInteractionMode: () => void;
  readonly onRunSlashCommand: (command: SlashCommandDefinition) => void;
  readonly onCompactContext: () => void;
}

const PERMISSION_OPTIONS: readonly { value: PermissionMode; label: string; desc: string }[] = [
  { value: "ask", label: "Ask", desc: "Approve commands before running" },
  { value: "auto", label: "Auto", desc: "Auto-approve workspace edits" },
  { value: "full", label: "Full access", desc: "Run tools without prompts" },
];

const REASONING_OPTIONS: readonly { value: ReasoningEffort; label: string; short: string; desc: string }[] = [
  { value: "off", label: "Off", short: "Off", desc: "Disable extended reasoning" },
  { value: "minimal", label: "Minimal", short: "Min", desc: "Fastest responses" },
  { value: "low", label: "Low", short: "Low", desc: "Light reasoning" },
  { value: "medium", label: "Medium", short: "Med", desc: "Balanced depth and speed" },
  { value: "high", label: "High", short: "High", desc: "Deep multi-step reasoning" },
  { value: "xhigh", label: "Extra high", short: "Max", desc: "Maximum reasoning budget" },
];

function shortModelLabel(modelId: string): string {
  if (!modelId) return "Model";
  const parts = modelId.split("/");
  return parts[parts.length - 1] || modelId;
}

export function Composer(props: ComposerProps) {
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const composingRef = useRef(false);
  const [openMenu, setOpenMenu] = useState<"model" | "permission" | "reasoning" | "context" | null>(null);
  const [slashSelection, setSlashSelection] = useState<{ readonly draft: string; readonly index: number }>({
    draft: props.draft,
    index: 0,
  });
  const [slashDismissedDraft, setSlashDismissedDraft] = useState<string | null>(null);

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(180, Math.max(44, el.scrollHeight))}px`;
  }, [props.draft]);

  useEffect(() => {
    if (!openMenu) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setOpenMenu(null);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [openMenu]);

  const slashCommands = useMemo(
    () => filterSlashCommands(props.draft, props.hasActiveSession),
    [props.draft, props.hasActiveSession],
  );
  const slashOpen = !openMenu && slashCommands.length > 0 && slashDismissedDraft !== props.draft;
  const slashIndex = slashSelection.draft === props.draft ? slashSelection.index : 0;
  const clampedSlashIndex = slashCommands.length > 0 ? Math.min(slashIndex, slashCommands.length - 1) : 0;

  const modelGroups = useMemo(() => {
    const groups: { label: string; providerId?: string; models: { id: string; label: string }[] }[] = [];
    if (props.providers?.presetModels.length) {
      groups.push({
        label: "Presets",
        models: props.providers.presetModels.map(m => ({ id: m.id, label: m.label || shortModelLabel(m.id) })),
      });
    }
    for (const provider of props.providers?.providers ?? []) {
      if (!provider.models.length) continue;
      groups.push({
        label: provider.name || provider.id,
        providerId: provider.id,
        models: provider.models.map(m => ({ id: m.id, label: m.label || shortModelLabel(m.id) })),
      });
    }
    if (props.modelId) {
      const exists = groups.some(g => g.models.some(m => m.id === props.modelId));
      if (!exists) {
        groups.unshift({
          label: "Current",
          providerId: props.providerId,
          models: [{ id: props.modelId, label: shortModelLabel(props.modelId) }],
        });
      }
    }
    return groups;
  }, [props.providers, props.modelId, props.providerId]);

  const contextMeter = useMemo(() => classifyContextTier(props.contextUsage), [props.contextUsage]);

  const hasText = props.draft.trim().length > 0;
  const showStop = props.busy && !hasText;
  const canSubmit = hasText && !props.disabled && (!props.busy || props.canQueue);

  const activeChipLabel = props.activeEditor
    ? props.activeEditor.selectionStartLine && props.activeEditor.selectionEndLine
      ? `${props.activeEditor.fileName}:${props.activeEditor.selectionStartLine}-${props.activeEditor.selectionEndLine}`
      : props.activeEditor.fileName
    : undefined;

  const diagErrors = props.diagnostics?.totalActiveErrors ?? 0;
  const diagWarnings = props.diagnostics?.totalActiveWarnings ?? 0;
  const hasActiveDiagnostics = (props.diagnostics?.activeFile.length ?? 0) > 0;
  const diagChipLabel = hasActiveDiagnostics ? formatDiagnosticChipLabel(diagErrors, diagWarnings) : undefined;

  const activeReasoningOption = REASONING_OPTIONS.find(o => o.value === props.reasoningEffort);

  return (
    <>
      {openMenu && (
        <div className="ac-popover-backdrop" onClick={() => setOpenMenu(null)} />
      )}

      <div className="ac-composer">
        {slashOpen && (
          <div className="ac-slash-menu" role="listbox" aria-label="Slash commands">
            {slashCommands.map((cmd, idx) => {
              const isSelected = idx === clampedSlashIndex;
              return (
                <button
                  key={cmd.name}
                  id={`ac-slash-opt-${cmd.name}`}
                  type="button"
                  role="option"
                  aria-selected={isSelected}
                  className={`ac-slash-item${isSelected ? " is-selected" : ""}`}
                  onMouseEnter={() => setSlashSelection({ draft: props.draft, index: idx })}
                  onMouseDown={e => {
                    e.preventDefault();
                    props.onRunSlashCommand(cmd);
                    textareaRef.current?.focus();
                  }}
                >
                  <span className="ac-slash-item-head">
                    <span className="ac-slash-cmd">/{cmd.name}</span>
                    {cmd.usage && <span className="ac-slash-usage">{cmd.usage}</span>}
                  </span>
                  <span className="ac-slash-desc">{cmd.description}</span>
                </button>
              );
            })}
          </div>
        )}

        {openMenu === "model" && (
          <div className="ac-dropdown" role="menu" aria-label="Select model">
            {modelGroups.map(group => (
              <div key={group.label}>
                <div className="ac-dropdown-group">{group.label}</div>
                {group.models.map(model => {
                  const selected = model.id === props.modelId;
                  return (
                    <button
                      key={`${group.providerId ?? "default"}-${model.id}`}
                      type="button"
                      role="menuitemradio"
                      aria-checked={selected}
                      className={`ac-dropdown-item${selected ? " is-selected" : ""}`}
                      onClick={() => {
                        setOpenMenu(null);
                        props.onSelectModel(model.id, group.providerId);
                      }}
                    >
                      <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                        {model.label}
                      </span>
                      {selected && <Check size={12} aria-hidden="true" />}
                    </button>
                  );
                })}
              </div>
            ))}
          </div>
        )}

        {openMenu === "permission" && (
          <div className="ac-dropdown" role="menu" aria-label="Permission mode">
            {PERMISSION_OPTIONS.map(option => {
              const selected = option.value === props.permissionMode;
              return (
                <button
                  key={option.value}
                  type="button"
                  role="menuitemradio"
                  aria-checked={selected}
                  className={`ac-dropdown-item${selected ? " is-selected" : ""}`}
                  onClick={() => {
                    setOpenMenu(null);
                    props.onSelectPermission(option.value);
                  }}
                >
                  <span>
                    {option.label}
                    <span className="ac-dropdown-sub">{option.desc}</span>
                  </span>
                  {selected && <Check size={12} aria-hidden="true" />}
                </button>
              );
            })}
          </div>
        )}

        {openMenu === "reasoning" && (
          <div className="ac-dropdown" role="menu" aria-label="Reasoning effort">
            {REASONING_OPTIONS.map(option => {
              const selected = option.value === props.reasoningEffort;
              return (
                <button
                  key={option.value}
                  type="button"
                  role="menuitemradio"
                  aria-checked={selected}
                  className={`ac-dropdown-item${selected ? " is-selected" : ""}`}
                  onClick={() => {
                    setOpenMenu(null);
                    props.onSelectReasoningEffort(option.value);
                  }}
                >
                  <span>
                    {option.label}
                    <span className="ac-dropdown-sub">{option.desc}</span>
                  </span>
                  {selected && <Check size={12} aria-hidden="true" />}
                </button>
              );
            })}
          </div>
        )}

        {openMenu === "context" && props.contextUsage && (
          <div className="ac-dropdown ac-context-popover" role="dialog" aria-label="Context window usage">
            <div className="ac-context-popover-head">
              <span>Context window</span>
              <span className="ac-context-popover-stat">
                {contextMeter.usedLabel ?? "0"}
                {contextMeter.windowLabel ? ` / ${contextMeter.windowLabel}` : ""}
              </span>
            </div>

            {props.contextUsage.tokens && (
              <div className="ac-context-breakdown">
                <div className="ac-context-row">
                  <span>System</span>
                  <span>{formatCompactTokens(props.contextUsage.tokens.system)}</span>
                </div>
                <div className="ac-context-row">
                  <span>Tools</span>
                  <span>{formatCompactTokens(props.contextUsage.tokens.tools)}</span>
                </div>
                {props.contextUsage.tokens.summary !== undefined && props.contextUsage.tokens.summary > 0 && (
                  <div className="ac-context-row">
                    <span>Summary</span>
                    <span>{formatCompactTokens(props.contextUsage.tokens.summary)}</span>
                  </div>
                )}
                <div className="ac-context-row">
                  <span>Messages</span>
                  <span>{formatCompactTokens(props.contextUsage.tokens.messages)}</span>
                </div>
              </div>
            )}

            {contextMeter.compactionDelta && (
              <div className="ac-context-note">
                Last compaction: {contextMeter.compactionDelta}
              </div>
            )}
            {props.contextUsage.compaction?.status === "failed" && (
              <div className="ac-context-note ac-context-note--warn">
                Last compaction failed{props.contextUsage.compaction.reason ? `: ${props.contextUsage.compaction.reason}` : "."}
              </div>
            )}

            {props.hasActiveSession && (
              <button
                type="button"
                className="ac-context-compact-btn"
                disabled={props.settingsDisabled}
                onClick={() => {
                  setOpenMenu(null);
                  props.onCompactContext();
                }}
              >
                <Minimize2 size={12} aria-hidden="true" />
                <span>Compact context</span>
              </button>
            )}
          </div>
        )}

        {(activeChipLabel || diagChipLabel || props.snippets.length > 0) && (
          <div className="ac-chips">
            {activeChipLabel && (
              <button
                type="button"
                aria-pressed={props.includeActiveEditor}
                className={`ac-chip${props.includeActiveEditor ? "" : " ac-chip--muted"}`}
                title={
                  props.includeActiveEditor
                    ? `Included: ${props.activeEditor?.relativePath} (click to exclude)`
                    : `Attach ${props.activeEditor?.relativePath}`
                }
                onClick={props.onToggleActiveEditor}
              >
                <FileCode2 size={11.5} aria-hidden="true" />
                <span className="ac-chip-label">{activeChipLabel}</span>
                {props.includeActiveEditor ? <X size={10.5} aria-hidden="true" /> : <Plus size={10.5} aria-hidden="true" />}
              </button>
            )}

            {diagChipLabel && (
              <button
                type="button"
                aria-pressed={props.includeDiagnostics}
                className={`ac-chip ${
                  props.includeDiagnostics
                    ? (diagErrors > 0 ? "ac-chip--diag-error" : "ac-chip--diag-warning")
                    : "ac-chip--muted"
                }`}
                title={
                  props.includeDiagnostics
                    ? `Included active file diagnostics (${diagChipLabel}) — click to exclude`
                    : `Attach active file diagnostics (${diagChipLabel})`
                }
                onClick={props.onToggleDiagnostics}
              >
                {diagErrors > 0
                  ? <AlertCircle size={11.5} aria-hidden="true" />
                  : <AlertTriangle size={11.5} aria-hidden="true" />}
                <span className="ac-chip-label">{diagChipLabel}</span>
                {props.includeDiagnostics ? <X size={10.5} aria-hidden="true" /> : <Plus size={10.5} aria-hidden="true" />}
              </button>
            )}

            {props.snippets.map(snippet => (
              <span key={snippet.id} className="ac-chip" title={snippet.relativePath}>
                <FileCode2 size={11.5} aria-hidden="true" />
                <span className="ac-chip-label">
                  {snippet.startLine && snippet.endLine
                    ? `${snippet.fileName}:${snippet.startLine}-${snippet.endLine}`
                    : snippet.fileName}
                </span>
                <button
                  type="button"
                  className="ac-chip-remove"
                  aria-label={`Remove ${snippet.fileName}`}
                  onClick={() => props.onRemoveSnippet(snippet.id)}
                >
                  <X size={11} aria-hidden="true" />
                </button>
              </span>
            ))}
          </div>
        )}

        <textarea
          ref={textareaRef}
          className="ac-textarea"
          rows={1}
          aria-label="Message AlphaCode"
          aria-autocomplete={slashOpen ? "list" : undefined}
          aria-activedescendant={
            slashOpen && slashCommands[clampedSlashIndex]
              ? `ac-slash-opt-${slashCommands[clampedSlashIndex].name}`
              : undefined
          }
          placeholder={props.busy ? "Queue a follow-up…" : "Ask AlphaCode anything… (/ for commands)"}
          value={props.draft}
          disabled={props.disabled}
          onChange={e => props.onDraftChange(e.target.value)}
          onCompositionStart={() => {
            composingRef.current = true;
          }}
          onCompositionEnd={() => {
            composingRef.current = false;
          }}
          onKeyDown={e => {
            if (slashOpen) {
              if (e.key === "ArrowDown") {
                e.preventDefault();
                setSlashSelection(prev => {
                  const current = prev.draft === props.draft ? prev.index : 0;
                  return { draft: props.draft, index: (current + 1) % slashCommands.length };
                });
                return;
              }
              if (e.key === "ArrowUp") {
                e.preventDefault();
                setSlashSelection(prev => {
                  const current = prev.draft === props.draft ? prev.index : 0;
                  return { draft: props.draft, index: (current - 1 + slashCommands.length) % slashCommands.length };
                });
                return;
              }
              if (e.key === "Tab") {
                e.preventDefault();
                const picked = slashCommands[clampedSlashIndex];
                if (picked) props.onDraftChange(picked.tabFill);
                return;
              }
              if (e.key === "Escape") {
                e.preventDefault();
                setSlashDismissedDraft(props.draft);
                return;
              }
              if (e.key === "Enter" && !e.shiftKey && !composingRef.current && !e.nativeEvent.isComposing) {
                e.preventDefault();
                const picked = slashCommands[clampedSlashIndex];
                if (picked) props.onRunSlashCommand(picked);
                return;
              }
            }
            if (e.key === "Enter" && !e.shiftKey && !composingRef.current && !e.nativeEvent.isComposing) {
              e.preventDefault();
              if (canSubmit) props.onSend();
            }
          }}
        />

        <div className="ac-composer-bar">
          <div className="ac-composer-controls">
            {/* Model picker */}
            <button
              type="button"
              className="ac-pill"
              disabled={props.settingsDisabled || modelGroups.length === 0}
              aria-haspopup="menu"
              aria-expanded={openMenu === "model"}
              title={props.modelId || "Select model"}
              onClick={() => setOpenMenu(prev => (prev === "model" ? null : "model"))}
            >
              <Sparkles size={12.5} strokeWidth={1.6} aria-hidden="true" />
              <span className="ac-pill-text">{shortModelLabel(props.modelId)}</span>
              <ChevronDown size={11} strokeWidth={1.7} aria-hidden="true" />
            </button>

            {/* Reasoning effort picker */}
            <button
              type="button"
              className={`ac-pill${props.reasoningEffort && props.reasoningEffort !== "off" ? " is-active" : ""}`}
              disabled={props.settingsDisabled}
              aria-haspopup="menu"
              aria-expanded={openMenu === "reasoning"}
              title={activeReasoningOption ? `Reasoning effort: ${activeReasoningOption.label}` : "Reasoning effort"}
              onClick={() => setOpenMenu(prev => (prev === "reasoning" ? null : "reasoning"))}
            >
              <Gauge size={12.5} strokeWidth={1.6} aria-hidden="true" />
              <span className="ac-pill-text">{activeReasoningOption?.short ?? "Effort"}</span>
            </button>

            {/* Permission mode */}
            <button
              type="button"
              className="ac-pill"
              disabled={props.settingsDisabled}
              aria-haspopup="menu"
              aria-expanded={openMenu === "permission"}
              title="Permission mode"
              onClick={() => setOpenMenu(prev => (prev === "permission" ? null : "permission"))}
            >
              <Shield size={12.5} strokeWidth={1.6} aria-hidden="true" />
              <span className="ac-pill-text">
                {PERMISSION_OPTIONS.find(o => o.value === props.permissionMode)?.label ?? props.permissionMode}
              </span>
              <ChevronDown size={11} strokeWidth={1.7} aria-hidden="true" />
            </button>

            {/* Plan mode toggle */}
            <button
              type="button"
              className={`ac-pill${props.interactionMode === "plan" ? " is-active" : ""}`}
              disabled={props.settingsDisabled}
              aria-pressed={props.interactionMode === "plan"}
              title="Toggle Plan mode"
              onClick={props.onToggleInteractionMode}
            >
              <ListChecks size={12.5} strokeWidth={1.6} aria-hidden="true" />
              <span className="ac-pill-text">Plan</span>
            </button>

            {contextMeter.percent !== undefined && (
              <button
                type="button"
                className={`ac-context-btn ac-context-btn--${contextMeter.tier}`}
                aria-expanded={openMenu === "context"}
                aria-label={`Context usage ${contextMeter.percent}%${contextMeter.tier !== "normal" ? ` (${contextMeter.tier})` : ""}`}
                title={`Context usage: ${contextMeter.percent}% (${contextMeter.usedLabel ?? ""}${contextMeter.windowLabel ? ` / ${contextMeter.windowLabel}` : ""})`}
                onClick={() => setOpenMenu(prev => (prev === "context" ? null : "context"))}
              >
                {contextMeter.tier === "critical" && <AlertCircle size={11} aria-hidden="true" />}
                {contextMeter.tier === "warning" && <AlertTriangle size={11} aria-hidden="true" />}
                <span>{contextMeter.percent}%</span>
              </button>
            )}
          </div>

          {showStop ? (
            <button
              type="button"
              className="ac-send-btn ac-send-btn--stop"
              title="Stop generation"
              aria-label="Stop generation"
              onClick={props.onStop}
            >
              <Square size={11} fill="currentColor" aria-hidden="true" />
            </button>
          ) : (
            <button
              type="button"
              className="ac-send-btn"
              title={props.busy ? "Queue message" : "Send message"}
              aria-label={props.busy ? "Queue message" : "Send message"}
              disabled={!canSubmit}
              onClick={props.onSend}
            >
              <ArrowUp size={14} strokeWidth={2.2} aria-hidden="true" />
            </button>
          )}
        </div>
      </div>
    </>
  );
}
