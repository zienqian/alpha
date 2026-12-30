import { createContext, useContext, useEffect, useMemo, useRef, useState, type MutableRefObject } from "react";
import { Marked, type marked } from "marked";
import { Extension, Node, mergeAttributes } from "@tiptap/core";
import { EditorContent, NodeViewWrapper, ReactNodeViewRenderer, useEditor, type Editor, type NodeViewProps } from "@tiptap/react";
import StarterKit from "@tiptap/starter-kit";
import { Markdown } from "@tiptap/markdown";
import { TaskItem, TaskList } from "@tiptap/extension-list";
import { TableKit } from "@tiptap/extension-table";
import Image from "@tiptap/extension-image";
import Placeholder from "@tiptap/extension-placeholder";
import type { Node as PMNode } from "@tiptap/pm/model";
import { closeHistory } from "@tiptap/pm/history";
import { EditorState, TextSelection } from "@tiptap/pm/state";
import { Image as ImageIcon, LoaderCircle, X } from "lucide-react";
import { useTranslation } from "@/i18n/react";
import { formatAttachmentSize, isRasterImage, useObjectPreviewUrl } from "@/components/ai-elements/attachment-list";
import type { DraftAttachment } from "@/features/sessions/use-session-workspace";
import {
  formatAttachmentRef,
  hasAttachmentRefs,
  parseAttachmentRefUrl,
  sanitizeAttachmentAlt,
} from "@/lib/attachment-refs";
import { parseRichClipboardHtml, type ParsedRichClipboard } from "@/lib/message-clipboard";
import { resolveExternalLinkIcon } from "@/lib/file-links";
import { cn } from "@/lib/utils";

export interface MarkdownEditorCursorContext {
  readonly textBeforeCursor: string;
  readonly inCode: boolean;
}

export interface MarkdownEditorApi {
  replaceTextBeforeCursor(charsBack: number, replacement: string): boolean;
  insertMentionTrigger(): boolean;
  insertAttachmentImages(items: readonly { readonly id: string; readonly name: string }[]): boolean;
  insertMarkdownContent(markdown: string): boolean;
  removeAttachmentRefs(attachmentId: string): boolean;
}

interface EditorAttachmentContextValue {
  readonly attachmentsById: ReadonlyMap<string, DraftAttachment>;
  readonly imageOrderById?: ReadonlyMap<string, number>;
  readonly hoveredAttachmentId: string | null;
  readonly disabled: boolean;
  readonly onHover?: (id: string | null) => void;
  readonly onPreview?: (attachment: DraftAttachment) => void;
}

const emptyEditorAttachmentContext: EditorAttachmentContextValue = {
  attachmentsById: new Map(),
  hoveredAttachmentId: null,
  disabled: false,
};

const EditorAttachmentContext = createContext<EditorAttachmentContextValue>(emptyEditorAttachmentContext);

function AttachmentImageNodeView({ editor, node, selected, deleteNode }: NodeViewProps) {
  const { t } = useTranslation();
  const ctx = useContext(EditorAttachmentContext);
  const attachmentId = typeof node.attrs.attachmentId === "string" ? node.attrs.attachmentId : "";
  const fallbackName = typeof node.attrs.name === "string" && node.attrs.name.trim() ? node.attrs.name : "image";
  const attachment = attachmentId ? ctx.attachmentsById.get(attachmentId) : undefined;
  const orderIndex = attachmentId ? ctx.imageOrderById?.get(attachmentId) : undefined;
  const displayName = attachment?.file.name ?? fallbackName;
  const isImage = Boolean(attachment && isRasterImage(attachment.file.type, attachment.file.name));
  const previewUrl = useObjectPreviewUrl(attachment?.file, isImage);
  const state = attachment?.status ?? "idle";
  const sizeLabel = attachment ? formatAttachmentSize(t, attachment.file.size) : undefined;
  const isHovered = Boolean(
    ctx.hoveredAttachmentId
    && (ctx.hoveredAttachmentId === attachmentId || ctx.hoveredAttachmentId === attachment?.id),
  );

  return (
    <NodeViewWrapper
      as="span"
      contentEditable={false}
      data-attachment-ref={attachmentId}
      data-attachment-order={orderIndex}
      className="mx-0.5 inline align-baseline select-none"
    >
      <span
        data-slot="inline-attachment-chip"
        data-hovered={isHovered ? "true" : undefined}
        className={cn(
          "inline-flex max-w-56 cursor-grab items-center gap-1.5 rounded-md border border-border/75 bg-muted/65 px-1.5 py-0.5 text-xs leading-[1.35] text-foreground align-[-0.18em] transition-colors hover:border-border hover:bg-muted active:cursor-grabbing",
          (selected || isHovered) && "border-ring/70 bg-accent ring-1 ring-ring/40",
          state === "error" && "border-destructive/40 bg-destructive/10 text-destructive",
        )}
        title={displayName}
        onMouseEnter={() => ctx.onHover?.(attachment?.id ?? attachmentId)}
        onMouseLeave={() => ctx.onHover?.(null)}
        onClick={event => {
          if (!attachment || !ctx.onPreview) return;
          event.stopPropagation();
          ctx.onPreview(attachment);
        }}
      >
        {orderIndex !== undefined && (
          <span
            data-slot="attachment-order-badge"
            className="inline-flex h-4 min-w-4 shrink-0 items-center justify-center rounded-full bg-foreground/10 px-1 font-mono text-[10px] font-semibold leading-none tabular-nums text-foreground/80"
          >
            {orderIndex}
          </span>
        )}
        <span className="flex size-4 shrink-0 items-center justify-center overflow-hidden rounded-[4px] bg-muted/60 text-muted-foreground outline-1 -outline-offset-1 outline-black/10 dark:outline-white/10">
          {state === "uploading" ? (
            <LoaderCircle className="size-3 motion-safe:animate-spin" aria-hidden="true" />
          ) : previewUrl ? (
            <img
              src={previewUrl}
              alt=""
              draggable={false}
              data-inline-thumb="true"
              className="size-full object-contain"
            />
          ) : (
            <ImageIcon className="size-3" aria-hidden="true" />
          )}
        </span>
        <span className="min-w-0 max-w-36 truncate font-medium leading-[1.35]">{displayName}</span>
        {sizeLabel && (
          <span className="shrink-0 text-[11px] leading-[1.35] tabular-nums text-muted-foreground">
            {sizeLabel}
          </span>
        )}
        {!ctx.disabled && (
          <button
            type="button"
            tabIndex={-1}
            aria-label={t("sessions:removeAttachment", { name: displayName })}
            className="inline-flex size-3.5 shrink-0 items-center justify-center rounded-[3px] text-muted-foreground transition-colors hover:bg-foreground/10 hover:text-foreground"
            onMouseDown={event => {
              event.preventDefault();
              event.stopPropagation();
            }}
            onClick={event => {
              event.preventDefault();
              event.stopPropagation();
              ctx.onHover?.(null);
              const view = getMountedView(editor);
              if (view) view.dispatch(closeHistory(view.state.tr));
              deleteNode();
            }}
          >
            <X className="size-2.5" aria-hidden="true" />
          </button>
        )}
      </span>
    </NodeViewWrapper>
  );
}

const AttachmentImage = Node.create({
  name: "attachmentImage",
  priority: 200,
  group: "inline",
  inline: true,
  atom: true,
  selectable: true,
  draggable: true,
  markdownTokenName: "image",
  addAttributes() {
    return {
      attachmentId: {
        default: null,
        parseHTML: element => element.getAttribute("data-attachment-ref"),
        renderHTML: attributes => (attributes.attachmentId ? { "data-attachment-ref": String(attributes.attachmentId) } : {}),
      },
      name: {
        default: "image",
        parseHTML: element => element.getAttribute("data-attachment-name") || "image",
        renderHTML: attributes => (attributes.name ? { "data-attachment-name": String(attributes.name) } : {}),
      },
    };
  },
  parseHTML() {
    return [{ tag: "span[data-attachment-ref]" }];
  },
  renderHTML({ HTMLAttributes }) {
    return ["span", mergeAttributes(HTMLAttributes)];
  },
  parseMarkdown: (token, helpers) => {
    const href = typeof token.href === "string" ? token.href : undefined;
    const attachmentId = parseAttachmentRefUrl(href);
    if (!attachmentId) return [];
    const name = typeof token.text === "string" && token.text.trim() ? token.text : "image";
    return helpers.createNode("attachmentImage", { attachmentId, name });
  },
  renderMarkdown: node => {
    const attachmentId = typeof node.attrs?.attachmentId === "string" ? node.attrs.attachmentId : "";
    const name = typeof node.attrs?.name === "string" && node.attrs.name.trim() ? node.attrs.name : "image";
    if (!attachmentId) return "";
    return formatAttachmentRef(attachmentId, name);
  },
  addNodeView() {
    return ReactNodeViewRenderer(AttachmentImageNodeView, {
      as: "span",
      className: "inline align-baseline",
    });
  },
});

const LinkIconAttribute = Extension.create({
  name: "linkIconAttribute",
  addGlobalAttributes() {
    return [
      {
        types: ["link"],
        attributes: {
          linkIcon: {
            default: null,
            parseHTML: () => null,
            renderHTML(attributes) {
              const href = typeof attributes.href === "string" ? attributes.href : "";
              const icon = resolveExternalLinkIcon(href);
              return icon ? { "data-link-icon": icon } : {};
            },
          },
        },
      },
    ];
  },
});

interface MarkdownEditorProps {
  value: string;
  onChange: (value: string) => void;
  onSend: () => void;
  onKeyDown?: (event: KeyboardEvent) => boolean;
  onCursorContextChange?: (context: MarkdownEditorCursorContext) => void;
  editorApiRef?: MutableRefObject<MarkdownEditorApi | null>;
  onTogglePlanMode?: () => void;
  onPasteFiles?: (files: File[]) => void;
  onPasteRichContent?: (payload: ParsedRichClipboard, plainText: string) => void;
  attachments?: readonly DraftAttachment[];
  imageOrderById?: ReadonlyMap<string, number>;
  hoveredAttachmentId?: string | null;
  onHoverAttachment?: (id: string | null) => void;
  attachmentsDisabled?: boolean;
  onPreviewAttachment?: (attachment: DraftAttachment) => void;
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

function getMountedView(editor: Editor | null): Editor["view"] | null {
  if (!editor || editor.isDestroyed) return null;
  try {
    const view = editor.view;
    return view && !view.isDestroyed ? view : null;
  } catch {
    return null;
  }
}

function insertParsedMarkdown(active: Editor, view: Editor["view"], text: string): boolean {
  if (!text) return false;
  if (!text.trim() || (view.state.selection.$from.parent.type.spec.code && !hasAttachmentRefs(text))) {
    view.dispatch(view.state.tr.insertText(text).scrollIntoView());
    return true;
  }
  // Unwrap single-paragraph Markdown pastes so pasting text after an inline image
  // or mid-sentence stays on the same line instead of inserting a paragraph break.
  const parsed = active.markdown?.parse(text);
  const blocks = parsed?.type === "doc" && Array.isArray(parsed.content) ? parsed.content : undefined;
  if (blocks && blocks.length === 1 && blocks[0]?.type === "paragraph") {
    const inlineContent = blocks[0].content ?? [];
    if (inlineContent.length > 0) {
      active.commands.insertContent(inlineContent);
    }
  } else if (
    blocks
    && blocks.length > 1
    && blocks[0]?.type === "paragraph"
    && view.state.selection.$from.parent.content.size > 0
  ) {
    const firstInline = blocks[0].content ?? [];
    if (firstInline.length > 0) {
      active.commands.insertContent(firstInline);
    }
    active.commands.insertContent(blocks.slice(1));
  } else {
    active.commands.insertContent(text, { contentType: "markdown" });
  }
  return true;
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
      LinkIconAttribute,
      TaskList,
      TaskItem.configure({ nested: true }),
      TableKit.configure({ table: { resizable: false, renderWrapper: true } }),
      AttachmentImage,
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
        const html = clipboard?.getData("text/html") ?? "";
        const text = clipboard?.getData("text/plain") ?? "";

        // Prefer structured AlphaCode rich clipboard HTML so copied messages restore
        // both text, inline image positions, original filenames, and file attachments.
        if (html && current.current.onPasteRichContent) {
          const richPayload = parseRichClipboardHtml(html);
          if (richPayload && richPayload.kind === "alphacode-message") {
            event.preventDefault();
            current.current.onPasteRichContent(richPayload, text);
            return true;
          }
        }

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

        if (html && current.current.onPasteRichContent) {
          const externalRich = parseRichClipboardHtml(html);
          if (externalRich && externalRich.kind === "external-html-images") {
            event.preventDefault();
            current.current.onPasteRichContent(externalRich, text);
            return true;
          }
        }

        const active = editorRef.current;
        if (!text || !active) return false;
        if (!text.trim() || view.state.selection.$from.parent.type.spec.code) {
          view.dispatch(view.state.tr.insertText(text).scrollIntoView());
        } else if (html.includes("data-pm-slice")) {
          // Preserve formatted selections copied from this editor using ProseMirror's slice.
          return false;
        } else {
          insertParsedMarkdown(active, view, text);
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
        const view = getMountedView(editor);
        if (!view) return false;
        const { state } = editor;
        const { from, to } = state.selection;
        const start = Math.max(state.selection.$from.start(), from - Math.max(0, charsBack));
        const tr = state.tr.insertText(replacement, start, to).scrollIntoView();
        view.dispatch(tr);
        view.focus();
        return true;
      },
      insertMentionTrigger() {
        const view = getMountedView(editor);
        if (!view) return false;
        const { state } = editor;
        const { from, to } = state.selection;
        const before = state.selection.$from.parent.textBetween(0, state.selection.$from.parentOffset, "\n", "\0");
        const needsSpace = before.length > 0 && !/[\s([{"']$/.test(before);
        const text = needsSpace ? " @" : "@";
        const tr = state.tr.insertText(text, from, to).scrollIntoView();
        view.dispatch(tr);
        view.focus();
        return true;
      },
      insertAttachmentImages(items) {
        if (items.length === 0) return false;
        const view = getMountedView(editor);
        if (!view) return false;
        const { state } = editor;
        const { selection, schema } = state;
        const nodeType = schema.nodes.attachmentImage;
        if (!nodeType) return false;

        if (selection.$from.parent.type.spec.code) {
          const insertPos = selection.$to.after();
          const children: PMNode[] = [];
          items.forEach((item, index) => {
            if (index > 0) children.push(schema.text(" "));
            children.push(nodeType.create({ attachmentId: item.id, name: sanitizeAttachmentAlt(item.name) }));
          });
          children.push(schema.text(" "));
          const paragraph = schema.nodes.paragraph?.create(null, children);
          if (!paragraph) return false;
          const tr = state.tr.insert(insertPos, paragraph);
          tr.setSelection(TextSelection.create(tr.doc, insertPos + paragraph.nodeSize - 1));
          view.dispatch(tr.scrollIntoView());
          view.focus();
          return true;
        }

        const { from, to, $from, $to } = selection;
        const beforeChar = $from.parentOffset > 0
          ? $from.parent.textBetween($from.parentOffset - 1, $from.parentOffset, "\n", "\0")
          : "";
        const afterChar = $to.parentOffset < $to.parent.content.size
          ? $to.parent.textBetween($to.parentOffset, $to.parentOffset + 1, "\n", "\0")
          : "";
        const needsLeadingSpace = beforeChar.length > 0 && !/\s/.test(beforeChar);
        const needsTrailingSpace = !afterChar || !/\s/.test(afterChar);

        const nodes: PMNode[] = [];
        if (needsLeadingSpace) nodes.push(schema.text(" "));
        items.forEach((item, index) => {
          if (index > 0) nodes.push(schema.text(" "));
          nodes.push(nodeType.create({ attachmentId: item.id, name: sanitizeAttachmentAlt(item.name) }));
        });
        if (needsTrailingSpace) nodes.push(schema.text(" "));

        const tr = closeHistory(state.tr.replaceWith(from, to, nodes).scrollIntoView());
        view.dispatch(tr);
        view.focus();
        return true;
      },
      insertMarkdownContent(markdown: string) {
        const view = getMountedView(editor);
        if (!view || !markdown) return false;
        const ok = insertParsedMarkdown(editor, view, markdown);
        if (ok) view.focus();
        return ok;
      },
      removeAttachmentRefs(attachmentId: string) {
        if (!attachmentId) return false;
        const view = getMountedView(editor);
        if (!view) return false;
        const { state } = editor;
        const ranges: Array<{ from: number; to: number }> = [];
        state.doc.descendants((node, pos) => {
          if (node.type.name === "attachmentImage" && node.attrs.attachmentId === attachmentId) {
            ranges.push({ from: pos, to: pos + node.nodeSize });
          }
        });
        if (ranges.length === 0) return false;
        const tr = state.tr;
        for (let i = ranges.length - 1; i >= 0; i--) {
          const range = ranges[i];
          if (!range) continue;
          let from = range.from;
          let to = range.to;
          const $from = tr.doc.resolve(from);
          const $to = tr.doc.resolve(to);
          const prevChar = $from.parentOffset > 0
            ? $from.parent.textBetween($from.parentOffset - 1, $from.parentOffset, "\n", "\0")
            : "";
          const nextChar = $to.parentOffset < $to.parent.content.size
            ? $to.parent.textBetween($to.parentOffset, $to.parentOffset + 1, "\n", "\0")
            : "";
          if (nextChar === " " && (prevChar === "" || prevChar === " ")) {
            to += 1;
          } else if (prevChar === " " && nextChar === "") {
            from -= 1;
          }
          tr.delete(from, to);
        }
        view.dispatch(tr);
        return true;
      },
    };
    return () => {
      apiRef.current = null;
    };
  }, [editor, props.editorApiRef]);

  useEffect(() => {
    if (!editor || editor.isDestroyed || props.value === lastValue.current) return;
    lastValue.current = props.value;
    if (props.value.endsWith(" ") && !props.value.includes("\n") && !hasAttachmentRefs(props.value)) {
      editor.commands.setContent({
        type: "doc",
        content: [{ type: "paragraph", content: [{ type: "text", text: props.value }] }],
      }, { emitUpdate: false });
    } else {
      editor.commands.setContent(props.value, { contentType: "markdown", emitUpdate: false });
    }
    // Accepted sends and externally restored drafts start a fresh undo history.
    const view = getMountedView(editor);
    if (view) {
      const doc = editor.state.doc;
      view.updateState(EditorState.create({
        schema: editor.schema,
        doc,
        selection: TextSelection.atEnd(doc),
        plugins: editor.state.plugins,
      }));
    }
    current.current.onCursorContextChange?.(readCursorContext(editor));
  }, [editor, props.value]);

  useEffect(() => {
    if (!editor || editor.isDestroyed) return;
    editor.setOptions({ editorProps: {
      ...editor.options.editorProps,
      attributes: { ...editor.options.editorProps.attributes, "aria-label": props.label },
    } });
    // Refresh placeholder decorations after language or queue-state changes.
    const view = getMountedView(editor);
    if (view) view.dispatch(editor.state.tr);
  }, [editor, props.label, props.placeholder]);

  useEffect(() => {
    if (props.focusRequest <= 0) return;
    getMountedView(editor)?.focus();
  }, [editor, props.focusRequest]);

  const attachmentContextValue = useMemo<EditorAttachmentContextValue>(() => {
    const attachmentsById = new Map<string, DraftAttachment>();
    for (const item of props.attachments ?? []) {
      attachmentsById.set(item.id, item);
      if (item.uploaded?.id) attachmentsById.set(item.uploaded.id, item);
    }
    return {
      attachmentsById,
      imageOrderById: props.imageOrderById,
      hoveredAttachmentId: props.hoveredAttachmentId ?? null,
      disabled: Boolean(props.attachmentsDisabled),
      onHover: props.onHoverAttachment,
      onPreview: props.onPreviewAttachment,
    };
  }, [props.attachments, props.imageOrderById, props.hoveredAttachmentId, props.attachmentsDisabled, props.onHoverAttachment, props.onPreviewAttachment]);

  return (
    <EditorAttachmentContext value={attachmentContextValue}>
      <EditorContent editor={editor} className="w-full min-w-0" />
    </EditorAttachmentContext>
  );
}
