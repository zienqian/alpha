import { useTranslation } from "../../i18n/react";
import type { PasteEvent, TextareaRenderable } from "@opentui/core";
import { useKeyboard, useTerminalDimensions } from "@opentui/react";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ChatSkill, InteractionMode, PermissionMode } from "@alpha/alphacode-app-server/contracts";
import { isImmediateLocalCommand, matchingCommands, permissionOptions } from "../commands";
import { createPasteStore, normalizePastedText, shouldFoldPaste } from "../paste-folding";
import {
  extractMentionQuery,
  formatMentionToken,
  listWorkspaceFiles,
  listWorkspaceGitStatuses,
  rankWorkspaceFiles,
  type WorkspaceGitFileStatus,
} from "../workspace-files";
import { CommandPanel } from "./command-panel";
import { MentionPanel } from "./mention-panel";
import { colors } from "../theme";

export type ClipboardPasteResult =
  | { readonly kind: "image" }
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "none" };

export function Composer(props: {
  skills?: readonly ChatSkill[];
  workspaceRoot?: string;
  history?: readonly string[];
  externalDraft?: { readonly text: string; readonly nonce: number; readonly replace?: boolean };
  hasAttachments?: boolean;
  busy: boolean;
  canSend: boolean;
  canQueue?: boolean;
  canSteer?: boolean;
  focused: boolean;
  permissionMode: PermissionMode;
  interactionMode?: InteractionMode;
  settingsSaving: boolean;
  onPermissionChange: (mode: PermissionMode) => Promise<boolean>;
  onTogglePlanMode?: () => void;
  onPasteClipboard?: () => Promise<ClipboardPasteResult>;
  onDraftEmptyChange?: (empty: boolean) => void;
  onCommandOpenChange: (open: boolean) => void;
  onSubmit: (text: string) => void;
  onSteer?: (text: string) => void;
  onOpenEditor?: (currentDraft: string) => void;
}) {
  const { t } = useTranslation();
  const input = useRef<TextareaRenderable>(null);
  const dimensions = useTerminalDimensions();
  const [draft, setDraft] = useState("");
  const draftRef = useRef("");
  const [cursorOffset, setCursorOffset] = useState(0);
  const cursorOffsetRef = useRef(0);
  const [menu, setMenu] = useState({ permission: false, dismissed: false, selected: 0 });
  const menuRef = useRef(menu);
  const [mentionState, setMentionState] = useState({ dismissed: false, selected: 0 });
  const mentionStateRef = useRef(mentionState);
  const [workspaceIndex, setWorkspaceIndex] = useState<{
    readonly root: string;
    readonly files?: readonly string[];
    readonly gitStatuses?: ReadonlyMap<string, WorkspaceGitFileStatus>;
  } | undefined>(undefined);
  const historyIndexRef = useRef(-1);
  const savedDraftRef = useRef("");
  const applyingHistoryRef = useRef(false);
  const pasteStoreRef = useRef(createPasteStore());

  const workspaceFiles = props.workspaceRoot && workspaceIndex?.root === props.workspaceRoot
    ? workspaceIndex.files
    : undefined;
  const workspaceGitStatuses = props.workspaceRoot && workspaceIndex?.root === props.workspaceRoot
    ? workspaceIndex.gitStatuses
    : undefined;

  const slashMatch = /^\/[^\s/]*$/.test(draft.trimStart());
  const mentionMatch = !menu.permission && !slashMatch ? extractMentionQuery(draft, cursorOffset) : undefined;
  const hasMention = Boolean(mentionMatch);
  const filesLoading = Boolean(hasMention && props.workspaceRoot && workspaceIndex?.root !== props.workspaceRoot);
  const rankedFiles = useMemo(
    () => (mentionMatch && workspaceFiles ? rankWorkspaceFiles(workspaceFiles, mentionMatch.query, 30, workspaceGitStatuses) : []),
    [mentionMatch, workspaceFiles, workspaceGitStatuses],
  );
  const rankedFilesRef = useRef(rankedFiles);
  rankedFilesRef.current = rankedFiles;

  const commandPanelOpen = props.focused && !menu.dismissed && (menu.permission || slashMatch);
  const mentionPanelOpen = props.focused && !commandPanelOpen && hasMention && !mentionState.dismissed;
  const anyPanelOpen = commandPanelOpen || mentionPanelOpen;

  const updateMenu = (patch: Partial<typeof menu>) => {
    menuRef.current = { ...menuRef.current, ...patch };
    setMenu(menuRef.current);
    const isSlash = /^\/[^\s/]*$/.test(draftRef.current.trimStart());
    const activeMention = !menuRef.current.permission && !isSlash && Boolean(extractMentionQuery(draftRef.current, cursorOffsetRef.current));
    const open = props.focused && (
      (!menuRef.current.dismissed && (menuRef.current.permission || isSlash))
      || (!mentionStateRef.current.dismissed && activeMention)
    );
    props.onCommandOpenChange(open);
  };

  const updateMentionState = (patch: Partial<typeof mentionState>) => {
    mentionStateRef.current = { ...mentionStateRef.current, ...patch };
    setMentionState(mentionStateRef.current);
    const isSlash = /^\/[^\s/]*$/.test(draftRef.current.trimStart());
    const activeMention = !menuRef.current.permission && !isSlash && Boolean(extractMentionQuery(draftRef.current, cursorOffsetRef.current));
    const open = props.focused && (
      (!menuRef.current.dismissed && (menuRef.current.permission || isSlash))
      || (!mentionStateRef.current.dismissed && activeMention)
    );
    props.onCommandOpenChange(open);
  };

  useEffect(() => {
    if (!hasMention || !props.workspaceRoot) return;
    if (workspaceIndex?.root === props.workspaceRoot) return;
    let active = true;
    const targetRoot = props.workspaceRoot;
    void Promise.all([
      listWorkspaceFiles(targetRoot),
      listWorkspaceGitStatuses(targetRoot),
    ]).then(([files, gitStatuses]) => {
      if (!active) return;
      setWorkspaceIndex({ root: targetRoot, files, gitStatuses });
    }).catch(() => {
      if (active) setWorkspaceIndex({ root: targetRoot });
    });
    return () => { active = false; };
  }, [hasMention, props.workspaceRoot, workspaceIndex?.root]);

  const contentChanged = () => {
    const text = input.current?.plainText ?? "";
    const offset = input.current ? input.current.cursorOffset : text.length;
    const textChanged = text !== draftRef.current;
    const offsetChanged = offset !== cursorOffsetRef.current;
    if (!textChanged && !offsetChanged) return;
    draftRef.current = text;
    cursorOffsetRef.current = offset;
    setDraft(text);
    setCursorOffset(offset);
    if (textChanged && !applyingHistoryRef.current) {
      historyIndexRef.current = -1;
    }
    if (textChanged) {
      props.onDraftEmptyChange?.(text.length === 0);
      if (text.length === 0) pasteStoreRef.current.clear();
      updateMenu({ dismissed: false, selected: 0 });
      updateMentionState({ dismissed: false, selected: 0 });
    }
  };

  const insertPastedText = (raw: string) => {
    if (!input.current || input.current.isDestroyed) return;
    const normalized = normalizePastedText(raw);
    if (!normalized) return;
    const piece = shouldFoldPaste(normalized)
      ? pasteStoreRef.current.fold(normalized, ({ id, lines, chars }) =>
        lines > 1
          ? t("chat:composer.pastedLines", { id, count: lines })
          : t("chat:composer.pastedChars", { id, count: chars }))
      : normalized;
    const currentText = input.current.plainText;
    const offset = Math.max(0, Math.min(input.current.cursorOffset, currentText.length));
    const nextText = `${currentText.slice(0, offset)}${piece}${currentText.slice(offset)}`;
    input.current.setText(nextText);
    input.current.cursorOffset = offset + piece.length;
    contentChanged();
  };

  const handleTextareaPaste = (event: PasteEvent) => {
    if (!props.focused) return;
    const decoded = new TextDecoder("utf-8").decode(event.bytes);
    if (!shouldFoldPaste(decoded)) return;
    event.preventDefault();
    insertPastedText(decoded);
  };

  const externalDraft = props.externalDraft;
  const contentChangedRef = useRef(contentChanged);
  contentChangedRef.current = contentChanged;
  const appliedExternalDraftNonceRef = useRef<number | undefined>(undefined);

  useEffect(() => {
    if (!externalDraft || externalDraft.nonce === appliedExternalDraftNonceRef.current) return;
    if (!input.current || input.current.isDestroyed) return;
    appliedExternalDraftNonceRef.current = externalDraft.nonce;
    if (!externalDraft.replace && draftRef.current.trim()) return;
    input.current.setText(externalDraft.text);
    input.current.gotoBufferEnd();
    contentChangedRef.current();
  }, [externalDraft]);

  const { onCommandOpenChange } = props;
  useLayoutEffect(() => onCommandOpenChange(anyPanelOpen), [onCommandOpenChange, anyPanelOpen]);
  useLayoutEffect(() => () => onCommandOpenChange(false), [onCommandOpenChange]);

  const openPermission = () => {
    updateMenu({
      permission: true,
      dismissed: false,
      selected: Math.max(0, permissionOptions.findIndex(option => option.value === props.permissionMode)),
    });
  };

  const choosePermission = async (mode: PermissionMode) => {
    if (await props.onPermissionChange(mode)) {
      if (!input.current || input.current.isDestroyed) return;
      updateMenu({ permission: false });
      input.current.setText("");
      contentChanged();
    }
  };

  const applyMention = (file: string, matchStart: number, matchEnd: number) => {
    if (!input.current || input.current.isDestroyed) return;
    const prefix = draftRef.current.slice(0, matchStart);
    const suffix = draftRef.current.slice(matchEnd);
    const spacer = suffix.startsWith(" ") ? "" : " ";
    const inserted = `${formatMentionToken(file)}${spacer}`;
    const nextText = `${prefix}${inserted}${suffix}`;
    input.current.setText(nextText);
    input.current.cursorOffset = prefix.length + inserted.length;
    contentChanged();
    updateMentionState({ dismissed: true, selected: 0 });
  };

  useKeyboard(key => {
    contentChanged();
    if (!props.focused || key.defaultPrevented) return;
    const current = menuRef.current;
    const slash = /^\/[^\s/]*$/.test(draftRef.current.trimStart());
    const cmdOpen = !current.dismissed && (current.permission || slash);

    // 1. Slash command / permission picker handling.
    if (cmdOpen) {
      if (key.ctrl || key.meta || key.super) return;
      if (props.settingsSaving) { key.preventDefault(); return; }
      const matches = matchingCommands(draftRef.current, props.skills);
      if (key.name === "escape") {
        key.preventDefault();
        updateMenu({ permission: false, dismissed: true });
      } else if (key.name === "up" || key.name === "down") {
        key.preventDefault();
        const count = current.permission ? permissionOptions.length : matches.length;
        if (count) updateMenu({ selected: (current.selected + (key.name === "up" ? -1 : 1) + count) % count });
      } else if ((key.name === "return" && !key.shift) || key.name === "tab") {
        key.preventDefault();
        if (current.permission) {
          const option = permissionOptions[current.selected];
          if (key.name === "return" && option) void choosePermission(option.value);
        } else if (matches[current.selected]) {
          const command = matches[current.selected];
          if (!command) return;
          if (key.name === "tab") {
            const completed = command.requiresArgument || command.hasArguments ? `${command.name} ` : command.name;
            input.current?.setText(completed);
            input.current?.gotoBufferEnd();
            contentChanged();
          } else if (command.name === "/permission") openPermission();
          else if (command.requiresArgument) {
            input.current?.setText(`${command.name} `);
            input.current?.gotoBufferEnd();
            contentChanged();
          } else if (command.allowWhileBusy || props.canQueue || (props.canSend && !props.busy)) {
            input.current?.setText("");
            contentChanged();
            props.onSubmit(command.name);
          }
        } else if (key.name === "return") {
          submit();
        }
      } else if (current.permission) {
        // Keep the draft intact while the picker owns text input.
        key.preventDefault();
      }
      return;
    }

    // 2. @file mention picker handling.
    const activeMention = !slash ? extractMentionQuery(draftRef.current, cursorOffsetRef.current) : undefined;
    const isMentionOpen = Boolean(activeMention) && !mentionStateRef.current.dismissed;
    if (isMentionOpen && activeMention) {
      if (key.ctrl || key.meta || key.super) return;
      const files = rankedFilesRef.current;
      if (key.name === "escape") {
        key.preventDefault();
        updateMentionState({ dismissed: true });
        return;
      }
      if (key.name === "up" || key.name === "down") {
        key.preventDefault();
        if (files.length > 0) {
          const next = (mentionStateRef.current.selected + (key.name === "up" ? -1 : 1) + files.length) % files.length;
          updateMentionState({ selected: next });
        }
        return;
      }
      if (key.name === "tab" || (key.name === "return" && !key.shift && files.length > 0)) {
        const chosen = files[Math.min(mentionStateRef.current.selected, Math.max(0, files.length - 1))];
        if (chosen) {
          key.preventDefault();
          applyMention(chosen, activeMention.start, activeMention.end);
          return;
        }
      }
      return;
    }

    // 2.5. External $EDITOR via Ctrl+G.
    if (key.ctrl && key.name === "g" && !key.meta && !key.super && props.onOpenEditor) {
      key.preventDefault();
      props.onOpenEditor(pasteStoreRef.current.expand(draftRef.current));
      return;
    }

    // 2.55. Ctrl+U clears the current composer draft (matches terminal & modal pickers).
    if (key.ctrl && key.name === "u" && !key.meta && !key.super && draftRef.current.length > 0) {
      key.preventDefault();
      historyIndexRef.current = -1;
      savedDraftRef.current = "";
      pasteStoreRef.current.clear();
      input.current?.setText("");
      contentChanged();
      return;
    }

    // 2.58. Keep cursorOffset synced immediately on horizontal navigation so @ mentions never lag by a keystroke.
    if (!key.ctrl && !key.meta && !key.super && (key.name === "left" || key.name === "right" || key.name === "home" || key.name === "end")) {
      queueMicrotask(contentChanged);
    }

    // 2.6. Shift+Tab toggles Plan (read-only) / Build mode when idle.
    if (key.name === "tab" && key.shift && !key.ctrl && !key.meta && !key.super && props.onTogglePlanMode) {
      key.preventDefault();
      props.onTogglePlanMode();
      return;
    }

    // 2.7. Ctrl+V / Alt+V pastes clipboard image (or folds large clipboard text).
    if ((key.ctrl || key.meta) && !key.shift && !key.super && key.name === "v" && props.onPasteClipboard) {
      key.preventDefault();
      void props.onPasteClipboard().then(result => {
        if (result.kind === "text" && result.text) insertPastedText(result.text);
      });
      return;
    }

    // 3. Mid-turn steer via Tab when busy with non-empty draft.
    if (
      key.name === "tab" && !key.shift && !key.ctrl && !key.meta && !key.super
      && props.busy && props.canSteer && props.onSteer
      && draftRef.current.trim() && !isImmediateLocalCommand(draftRef.current)
    ) {
      key.preventDefault();
      const text = pasteStoreRef.current.expand(draftRef.current);
      pasteStoreRef.current.clear();
      input.current?.setText("");
      contentChanged();
      props.onSteer(text);
      return;
    }

    // 4. Prompt history navigation with Up / Down at the top / bottom line boundary.
    const history = props.history ?? [];
    if (
      history.length > 0
      && !key.ctrl && !key.meta && !key.super && !key.shift
      && (key.name === "up" || key.name === "down")
    ) {
      const row = input.current?.logicalCursor.row ?? 0;
      const lastRow = Math.max(0, (input.current?.lineCount ?? 1) - 1);
      if (key.name === "up" && row === 0) {
        key.preventDefault();
        if (historyIndexRef.current === -1) {
          savedDraftRef.current = draftRef.current;
          historyIndexRef.current = history.length - 1;
        } else if (historyIndexRef.current > 0) {
          historyIndexRef.current -= 1;
        }
        const entry = history[historyIndexRef.current];
        if (entry !== undefined && input.current && !input.current.isDestroyed) {
          applyingHistoryRef.current = true;
          input.current.setText(entry);
          input.current.gotoBufferEnd();
          contentChanged();
          applyingHistoryRef.current = false;
        }
      } else if (key.name === "down" && historyIndexRef.current >= 0 && row >= lastRow) {
        key.preventDefault();
        if (historyIndexRef.current < history.length - 1) {
          historyIndexRef.current += 1;
          const entry = history[historyIndexRef.current] ?? "";
          if (input.current && !input.current.isDestroyed) {
            applyingHistoryRef.current = true;
            input.current.setText(entry);
            input.current.gotoBufferEnd();
            contentChanged();
            applyingHistoryRef.current = false;
          }
        } else {
          historyIndexRef.current = -1;
          if (input.current && !input.current.isDestroyed) {
            applyingHistoryRef.current = true;
            input.current.setText(savedDraftRef.current);
            input.current.gotoBufferEnd();
            contentChanged();
            applyingHistoryRef.current = false;
          }
        }
      }
    }
  });

  const maxInputHeight = Math.max(1, Math.min(6, Math.floor(dimensions.height / 4)));
  const submit = () => {
    const rawText = input.current?.plainText ?? "";
    const text = pasteStoreRef.current.expand(rawText);
    if (text.trim() === "/permission") { openPermission(); return; }
    if ((!text.trim() && !props.hasAttachments) || (!isImmediateLocalCommand(text) && !props.canQueue && (!props.canSend || props.busy))) return;
    historyIndexRef.current = -1;
    savedDraftRef.current = "";
    pasteStoreRef.current.clear();
    input.current?.setText("");
    contentChanged();
    props.onSubmit(text);
  };

  const isPlan = props.interactionMode === "plan";
  const showPlanPrompt = isPlan && dimensions.width >= 52;
  const planPrompt = t("chat:plan.prompt");
  const promptWidth = showPlanPrompt ? Bun.stringWidth(planPrompt) + 1 : 2;
  const placeholder = props.busy
    ? (props.canSteer ? t("chat:composer.busySteer") : t("chat:composer.busy"))
    : isPlan
      ? (dimensions.width >= 64 ? t("chat:composer.placeholderPlan") : t("chat:composer.placeholder"))
      : (dimensions.width >= 64 ? t("chat:composer.placeholderWide") : t("chat:composer.placeholder"));

  return (
    <box flexDirection="column" flexShrink={0}>
      {commandPanelOpen && (
        <CommandPanel query={draft} permission={menu.permission} selected={menu.selected}
          skills={props.skills}
          currentMode={props.permissionMode} busy={props.busy} settingsSaving={props.settingsSaving} />
      )}
      {mentionPanelOpen && mentionMatch && (
        <MentionPanel query={mentionMatch.query} files={rankedFiles} gitStatuses={workspaceGitStatuses} loading={filesLoading} selected={mentionState.selected} />
      )}
      <box id="composer" flexDirection="row" backgroundColor={colors.surface}
        flexShrink={0} padding={1}>
        <text fg={props.focused ? colors.accent : colors.muted} width={promptWidth} flexShrink={0}>
          {showPlanPrompt ? planPrompt : "›"}
        </text>
        <textarea
          id="prompt" ref={input} flexGrow={1} minWidth={0}
          height="auto" minHeight={1} maxHeight={maxInputHeight} wrapMode="word"
          focused={props.focused && !menu.permission}
          placeholder={placeholder}
          placeholderColor={colors.muted}
          cursorStyle={{ style: "line", blinking: true }} selectionOccupancy="boundary"
          cursorColor={colors.foreground} selectionBg="#cddcff" selectionFg={colors.foreground}
          backgroundColor={colors.surface} focusedBackgroundColor={colors.surface}
          textColor={colors.foreground} focusedTextColor={colors.foreground}
          keyBindings={[
            { name: "return", action: "submit" },
            { name: "return", shift: true, action: "newline" },
            { name: "j", ctrl: true, action: "newline" },
          ]}
          onSubmit={submit}
          onPaste={handleTextareaPaste}
          onContentChange={contentChanged}
        />
      </box>
    </box>
  );
}
