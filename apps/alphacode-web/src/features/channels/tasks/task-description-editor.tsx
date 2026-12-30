import { forwardRef, useEffect, useImperativeHandle, useRef } from "react";
import { EditorContent, useEditor } from "@tiptap/react";
import StarterKit from "@tiptap/starter-kit";
import { Markdown } from "@tiptap/markdown";
import { TaskItem, TaskList } from "@tiptap/extension-list";
import Placeholder from "@tiptap/extension-placeholder";
import { useTranslation } from "@/i18n/react";
import { cn } from "@/lib/utils";

export interface TaskDescriptionEditorRef {
  focus(): void;
  setMarkdown(md: string): void;
  getMarkdown(): string;
}

/**
 * Lightweight Multica-style TipTap Markdown block editor for task descriptions
 * (supports headings, lists, task checklists, quotes, inline code, code blocks).
 */
export const TaskDescriptionEditor = forwardRef<
  TaskDescriptionEditorRef,
  {
    readonly value: string;
    readonly placeholder?: string;
    readonly ariaLabel?: string;
    readonly className?: string;
    readonly minHeightClass?: string;
    readonly onChange: (markdown: string) => void;
    readonly onBlur?: () => void;
    readonly onSubmitShortcut?: () => void;
  }
>(function TaskDescriptionEditor(
  {
    value,
    placeholder,
    ariaLabel,
    className,
    minHeightClass = "min-h-[120px]",
    onChange,
    onBlur,
    onSubmitShortcut,
  },
  ref,
) {
  const { t } = useTranslation();
  const resolvedPlaceholder = placeholder ?? t("channels:tasks.editor.placeholder");
  const resolvedAriaLabel = ariaLabel ?? t("channels:tasks.editor.ariaLabel");
  const lastEmittedRef = useRef(value);
  const onChangeRef = useRef(onChange);
  const onBlurRef = useRef(onBlur);
  const onSubmitRef = useRef(onSubmitShortcut);
  onChangeRef.current = onChange;
  onBlurRef.current = onBlur;
  onSubmitRef.current = onSubmitShortcut;

  const editor = useEditor({
    extensions: [
      StarterKit.configure({
        heading: { levels: [1, 2, 3] },
      }),
      TaskList,
      TaskItem.configure({ nested: true }),
      Markdown,
      Placeholder.configure({
        placeholder: resolvedPlaceholder,
        emptyEditorClass: cn(
          "before:pointer-events-none before:float-left before:h-0 before:text-muted-foreground/55 before:content-[attr(data-placeholder)]",
        ),
      }),
    ],
    content: value || "",
    contentType: "markdown",
    editorProps: {
      attributes: {
        role: "textbox",
        "aria-multiline": "true",
        "aria-label": resolvedAriaLabel,
        class: cn(
          "outline-none text-[13px] leading-relaxed text-foreground",
          "[&_p]:my-1 [&_p:first-child]:mt-0 [&_p:last-child]:mb-0",
          "[&_h1]:mt-3 [&_h1]:mb-1 [&_h1]:text-base [&_h1]:font-semibold",
          "[&_h2]:mt-2.5 [&_h2]:mb-1 [&_h2]:text-sm [&_h2]:font-semibold",
          "[&_h3]:mt-2 [&_h3]:mb-1 [&_h3]:text-[13px] [&_h3]:font-semibold",
          "[&_ul]:my-1.5 [&_ul]:list-disc [&_ul]:pl-5 [&_ol]:my-1.5 [&_ol]:list-decimal [&_ol]:pl-5",
          "[&_ul[data-type='taskList']]:list-none [&_ul[data-type='taskList']]:pl-0",
          "[&_li[data-type='taskItem']]:flex [&_li[data-type='taskItem']]:items-start [&_li[data-type='taskItem']]:gap-2",
          "[&_code]:rounded [&_code]:bg-muted [&_code]:px-1 [&_code]:py-0.5 [&_code]:font-mono [&_code]:text-[12px]",
          "[&_pre]:my-2 [&_pre]:overflow-x-auto [&_pre]:rounded-lg [&_pre]:border [&_pre]:border-border [&_pre]:bg-muted/60 [&_pre]:p-2.5 [&_pre]:font-mono [&_pre]:text-xs",
          "[&_blockquote]:my-1.5 [&_blockquote]:border-l-2 [&_blockquote]:border-border [&_blockquote]:pl-3 [&_blockquote]:text-muted-foreground",
          minHeightClass,
        ),
      },
      handleKeyDown: (_view, event) => {
        if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
          event.preventDefault();
          onSubmitRef.current?.();
          return true;
        }
        return false;
      },
    },
    onUpdate: ({ editor: ed }) => {
      const md = ed.getMarkdown();
      const normalized = md.trim() ? md : "";
      lastEmittedRef.current = normalized;
      onChangeRef.current(normalized);
    },
    onBlur: () => {
      onBlurRef.current?.();
    },
  });

  // Sync external value resets (e.g. switching tasks in peek panel or resetting draft after submit)
  useEffect(() => {
    if (!editor) return;
    if (value === lastEmittedRef.current) return;
    lastEmittedRef.current = value;
    editor.commands.setContent(value || "", { contentType: "markdown" });
  }, [editor, value]);

  useImperativeHandle(
    ref,
    () => ({
      focus: () => {
        editor?.commands.focus("end");
      },
      setMarkdown: (md: string) => {
        lastEmittedRef.current = md;
        editor?.commands.setContent(md || "", { contentType: "markdown" });
      },
      getMarkdown: () => editor?.getMarkdown() ?? "",
    }),
    [editor],
  );

  return (
    <div
      className={cn("w-full cursor-text", className)}
      onClick={() => editor?.commands.focus()}
    >
      <EditorContent editor={editor} />
    </div>
  );
});
