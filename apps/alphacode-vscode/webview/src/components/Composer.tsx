import { useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowUp,
  Check,
  ChevronDown,
  FileCode2,
  ListChecks,
  Plus,
  Shield,
  Sparkles,
  Square,
  X,
} from "lucide-react";
import type {
  ActiveEditorContext,
  ContextUsage,
  InteractionMode,
  PermissionMode,
  ProviderCatalog,
  SnippetAttachment,
} from "../../../src/shared/protocol";

interface ComposerProps {
  readonly draft: string;
  readonly onDraftChange: (value: string) => void;
  readonly onSend: () => void;
  readonly onStop: () => void;
  readonly disabled: boolean;
  readonly busy: boolean;
  readonly canQueue: boolean;
  readonly modelId: string;
  readonly providerId?: string;
  readonly providers?: ProviderCatalog;
  readonly permissionMode: PermissionMode;
  readonly interactionMode: InteractionMode;
  readonly contextUsage?: ContextUsage;
  readonly settingsDisabled: boolean;
  readonly activeEditor?: ActiveEditorContext;
  readonly includeActiveEditor: boolean;
  readonly onToggleActiveEditor: () => void;
  readonly snippets: readonly SnippetAttachment[];
  readonly onRemoveSnippet: (id: string) => void;
  readonly onSelectModel: (modelId: string, providerId?: string) => void;
  readonly onSelectPermission: (mode: PermissionMode) => void;
  readonly onToggleInteractionMode: () => void;
}

const PERMISSION_OPTIONS: readonly { value: PermissionMode; label: string; desc: string }[] = [
  { value: "ask", label: "Ask", desc: "Approve commands before running" },
  { value: "auto", label: "Auto", desc: "Auto-approve workspace edits" },
  { value: "full", label: "Full access", desc: "Run tools without prompts" },
];

function shortModelLabel(modelId: string): string {
  if (!modelId) return "Model";
  const parts = modelId.split("/");
  return parts[parts.length - 1] || modelId;
}

export function Composer(props: ComposerProps) {
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const composingRef = useRef(false);
  const [openMenu, setOpenMenu] = useState<"model" | "permission" | null>(null);

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(180, Math.max(44, el.scrollHeight))}px`;
  }, [props.draft]);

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

  const contextPercent = useMemo(() => {
    const total = props.contextUsage?.tokens?.total;
    const windowSize = props.contextUsage?.contextWindow;
    if (!total || !windowSize || windowSize <= 0) return undefined;
    return Math.min(100, Math.round((total / windowSize) * 100));
  }, [props.contextUsage]);

  const hasText = props.draft.trim().length > 0;
  const showStop = props.busy && !hasText;
  const canSubmit = hasText && !props.disabled && (!props.busy || props.canQueue);

  const activeChipLabel = props.activeEditor
    ? props.activeEditor.selectionStartLine && props.activeEditor.selectionEndLine
      ? `${props.activeEditor.fileName}:${props.activeEditor.selectionStartLine}-${props.activeEditor.selectionEndLine}`
      : props.activeEditor.fileName
    : undefined;

  return (
    <>
      {openMenu && (
        <div className="ac-popover-backdrop" onClick={() => setOpenMenu(null)} />
      )}

      <div className="ac-composer">
        {openMenu === "model" && (
          <div className="ac-dropdown" role="menu">
            {modelGroups.map(group => (
              <div key={group.label}>
                <div className="ac-dropdown-group">{group.label}</div>
                {group.models.map(model => {
                  const selected = model.id === props.modelId;
                  return (
                    <button
                      key={`${group.providerId ?? "default"}-${model.id}`}
                      type="button"
                      className={`ac-dropdown-item${selected ? " is-selected" : ""}`}
                      onClick={() => {
                        setOpenMenu(null);
                        props.onSelectModel(model.id, group.providerId);
                      }}
                    >
                      <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                        {model.label}
                      </span>
                      {selected && <Check size={12} />}
                    </button>
                  );
                })}
              </div>
            ))}
          </div>
        )}

        {openMenu === "permission" && (
          <div className="ac-dropdown" role="menu">
            {PERMISSION_OPTIONS.map(option => {
              const selected = option.value === props.permissionMode;
              return (
                <button
                  key={option.value}
                  type="button"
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
                  {selected && <Check size={12} />}
                </button>
              );
            })}
          </div>
        )}
        {(activeChipLabel || props.snippets.length > 0) && (
          <div className="ac-chips">
            {activeChipLabel && (
              <button
                type="button"
                className={`ac-chip${props.includeActiveEditor ? "" : " ac-chip--muted"}`}
                title={
                  props.includeActiveEditor
                    ? `Included: ${props.activeEditor?.relativePath} (click to exclude)`
                    : `Click to attach ${props.activeEditor?.relativePath}`
                }
                onClick={props.onToggleActiveEditor}
              >
                <FileCode2 size={11.5} />
                <span className="ac-chip-label">{activeChipLabel}</span>
                {props.includeActiveEditor ? <X size={10.5} /> : <Plus size={10.5} />}
              </button>
            )}

            {props.snippets.map(snippet => (
              <span key={snippet.id} className="ac-chip" title={snippet.relativePath}>
                <FileCode2 size={11.5} />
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
                  <X size={11} />
                </button>
              </span>
            ))}
          </div>
        )}

        <textarea
          ref={textareaRef}
          className="ac-textarea"
          rows={1}
          placeholder={props.busy ? "Queue a follow-up…" : "Ask AlphaCode anything…"}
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
              title={props.modelId || "Select model"}
              onClick={() => setOpenMenu(prev => (prev === "model" ? null : "model"))}
            >
              <Sparkles size={12.5} strokeWidth={1.6} />
              <span className="ac-pill-text">{shortModelLabel(props.modelId)}</span>
              <ChevronDown size={11} strokeWidth={1.7} />
            </button>

            {/* Permission mode */}
            <button
              type="button"
              className="ac-pill"
              disabled={props.settingsDisabled}
              title="Permission mode"
              onClick={() => setOpenMenu(prev => (prev === "permission" ? null : "permission"))}
            >
              <Shield size={12.5} strokeWidth={1.6} />
              <span className="ac-pill-text">
                {PERMISSION_OPTIONS.find(o => o.value === props.permissionMode)?.label ?? props.permissionMode}
              </span>
              <ChevronDown size={11} strokeWidth={1.7} />
            </button>

            {/* Plan mode toggle */}
            <button
              type="button"
              className={`ac-pill${props.interactionMode === "plan" ? " is-active" : ""}`}
              disabled={props.settingsDisabled}
              title="Toggle Plan mode"
              onClick={props.onToggleInteractionMode}
            >
              <ListChecks size={12.5} strokeWidth={1.6} />
              <span className="ac-pill-text">Plan</span>
            </button>

            {contextPercent !== undefined && (
              <span className="ac-context-pct" title="Estimated context window usage">
                {contextPercent}%
              </span>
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
              <Square size={11} fill="currentColor" />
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
              <ArrowUp size={14} strokeWidth={2.2} />
            </button>
          )}
        </div>
      </div>
    </>
  );
}
