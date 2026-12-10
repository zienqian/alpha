import { useEffect, useRef, useState, type MutableRefObject } from "react";
import { Marked, type marked } from "marked";
import { EditorContent, useEditor, type Editor } from "@tiptap/react";
import StarterKit from "@tiptap/starter-kit";
import { Markdown } from "@tiptap/markdown";
import { TaskItem, TaskList } from "@tiptap/extension-list";
import { TableKit } from "@tiptap/extension-table";
import Image from "@tiptap/extension-image";
import Placeholder from "@tiptap/extension-placeholder";
import { EditorState, TextSelection } from "@tiptap/pm/state";

export interface MarkdownEditorCursorContext {
  readonly textBeforeCursor: string;
  readonly inCode: boolean;
}

export interface MarkdownEditorApi {
  replaceTextBeforeCursor(charsBack: number, replacement: string): boolean;
  insertMentionTrigger(): boolean;
}

interface MarkdownEditorProps {
  value: string;
  onChange: (value: string) => void;
  onSend: () => void;
  onKeyDown?: (event: KeyboardEvent) => boolean;
  onCursorContextChange?: (context: MarkdownEditorCursorContext) => void;
  editorApiRef?: MutableRefObject<MarkdownEditorApi | null>;
  onTogglePlanMode?: () => void;
  onPasteFiles?: (files: File[]) => void;
  canSend: boolean;
  label: string;
  placeholder: string;
  focusRequest: number;
}

function readCursorContext(editor: Editor): MarkdownEditorCursorContext {
  const { $from } = editor.state.selection;
  const textBeforeCursor = $from.parent.textBetween(0, $from.parentOffset, "\n", "\0");
  const inCode = Boolean($from.parent.type.spec.code) || editor.isActive("code") || editor.isActive("codeBlock");
  return { textBeforeCursor, inCode };
}

export function MarkdownEditor(props: MarkdownEditorProps) {
  const current = useRef(props);
  current.current = props;
  const lastValue = useRef(props.value);
  const editorRef = useRef<Editor | null>(null);
  // Keep parser extensions isolated per editor and HTML source literal in coding prompts.
  const [parser] = useState(() => new Marked({
    gfm: true, breaks: true,
    tokenizer: { html: () => undefined, tag: () => undefined },
  }));
  const editor = useEditor({
    extensions: [
      StarterKit.configure({
        underline: false,
        trailingNode: false,
        link: { openOnClick: false, autolink: false, linkOnPaste: false },
      }),
      TaskList,
      TaskItem.configure({ nested: true }),
      TableKit.configure({ table: { resizable: false, renderWrapper: true } }),
      Image.configure({ inline: true, allowBase64: false }),
      // Tiptap types this option as the global callable, but uses the shared Marked instance API.
      Markdown.configure({ marked: parser as unknown as typeof marked }),
      Placeholder.configure({ placeholder: () => current.current.placeholder }),
    ],
    content: props.value,
    contentType: "markdown",
    shouldRerenderOnTransaction: false,
    editorProps: {
      attributes: {
        role: "textbox",
        "aria-label": props.label,
        "aria-multiline": "true",
        "aria-describedby": "composer-status",
        "data-slot": "input-group-control",
        class: "markdown composer-editor min-h-14 max-h-48 w-full overflow-y-auto px-4 pt-3 pb-2 text-base leading-6 outline-none md:text-sm md:leading-6",
      },
      handleDOMEvents: {
        keydown(view, event) {
          if (current.current.onKeyDown) {
            if (!(view.composing || event.isComposing || event.keyCode === 229) && current.current.onKeyDown(event)) {
              return true;
            }
          }
          if (event.key === "Tab" && event.shiftKey && current.current.onTogglePlanMode) {
            if (view.composing || event.isComposing || event.keyCode === 229) return false;
            event.preventDefault();
            current.current.onTogglePlanMode();
            return true;
          }
          if (event.key !== "Enter") return false;
          // Let the IME confirm text without running ProseMirror's Enter commands or sending.
          if (view.composing || event.isComposing || event.keyCode === 229) return true;
          event.preventDefault();
          if (event.shiftKey) {
            // Use the editor's normal Enter behavior for paragraphs, lists and fenced code.
            editorRef.current?.commands.keyboardShortcut("Enter");
          } else if (current.current.canSend) {
            current.current.onSend();
          }
          return true;
        },
      },
      handlePaste(view, event) {
        const clipboard = event.clipboardData;
        const pastedFiles = clipboard?.files?.length
          ? Array.from(clipboard.files)
          : Array.from(clipboard?.items ?? [])
              .filter(item => item.kind === "file")
              .map(item => item.getAsFile())
              .filter((file): file is File => Boolean(file));
        if (pastedFiles.length > 0 && current.current.onPasteFiles) {
          event.preventDefault();
          current.current.onPasteFiles(pastedFiles);
          return true;
        }
        const text = clipboard?.getData("text/plain");
        const active = editorRef.current;
        if (!text || !active) return false;
        if (!text.trim() || view.state.selection.$from.parent.type.spec.code) {
          view.dispatch(view.state.tr.insertText(text).scrollIntoView());
        } else if (clipboard?.getData("text/html").includes("data-pm-slice")) {
          // Preserve formatted selections copied from this editor using ProseMirror's slice.
          return false;
        } else {
          active.commands.insertContent(text, { contentType: "markdown" });
        }
        return true;
      },
    },
    onUpdate({ editor: updated }) {
      const value = updated.isEmpty ? "" : updated.getMarkdown();
      lastValue.current = value;
      current.current.onChange(value);
      current.current.onCursorContextChange?.(readCursorContext(updated));
    },
    onSelectionUpdate({ editor: updated }) {
      current.current.onCursorContextChange?.(readCursorContext(updated));
    },
  });
  editorRef.current = editor;

  useEffect(() => {
    const apiRef = props.editorApiRef;
    if (!apiRef) return;
    if (!editor) {
      apiRef.current = null;
      return;
    }
    apiRef.current = {
      replaceTextBeforeCursor(charsBack: number, replacement: string) {
        const { state, view } = editor;
        const { from, to } = state.selection;
        const start = Math.max(state.selection.$from.start(), from - Math.max(0, charsBack));
        const tr = state.tr.insertText(replacement, start, to).scrollIntoView();
        view.dispatch(tr);
        view.focus();
        return true;
      },
      insertMentionTrigger() {
        const { state, view } = editor;
        const { from, to } = state.selection;
        const before = state.selection.$from.parent.textBetween(0, state.selection.$from.parentOffset, "\n", "\0");
        const needsSpace = before.length > 0 && !/[\s([{"']$/.test(before);
        const text = needsSpace ? " @" : "@";
        const tr = state.tr.insertText(text, from, to).scrollIntoView();
        view.dispatch(tr);
        view.focus();
        return true;
      },
    };
    return () => {
      apiRef.current = null;
    };
  }, [editor, props.editorApiRef]);

  useEffect(() => {
    if (!editor || props.value === lastValue.current) return;
    lastValue.current = props.value;
    if (props.value.endsWith(" ") && !props.value.includes("\n")) {
      editor.commands.setContent({
        type: "doc",
        content: [{ type: "paragraph", content: [{ type: "text", text: props.value }] }],
      }, { emitUpdate: false });
    } else {
      editor.commands.setContent(props.value, { contentType: "markdown", emitUpdate: false });
    }
    // Accepted sends and externally restored drafts start a fresh undo history.
    const doc = editor.state.doc;
    editor.view.updateState(EditorState.create({
      schema: editor.schema,
      doc,
      selection: TextSelection.atEnd(doc),
      plugins: editor.state.plugins,
    }));
    current.current.onCursorContextChange?.(readCursorContext(editor));
  }, [editor, props.value]);

  useEffect(() => {
    if (!editor) return;
    editor.setOptions({ editorProps: {
      ...editor.options.editorProps,
      attributes: { ...editor.options.editorProps.attributes, "aria-label": props.label },
    } });
    // Refresh placeholder decorations after language or queue-state changes.
    editor.view.dispatch(editor.state.tr);
  }, [editor, props.label, props.placeholder]);

  useEffect(() => {
    if (editor && props.focusRequest > 0) editor.view.focus();
  }, [editor, props.focusRequest]);

  return <EditorContent editor={editor} className="w-full min-w-0" />;
}
