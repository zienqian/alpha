export type MarkdownOrUiSegment =
  | { readonly type: "markdown"; readonly content: string }
  | { readonly type: "iui"; readonly content: string; readonly closed: boolean; readonly blockIndex: number };

const QUICK_IUI_FENCE_PATTERN = /(?:^|\n)[ \t]{0,3}(?:`{3,}|~{3,})[ \t]*iui(?:\s|$)/i;

/**
 * Splits a Markdown message into regular Markdown segments and fenced ```iui blocks.
 * Supports streaming by recognizing an unclosed trailing ```iui fence so the IntelligentUI
 * renderer can render progressively while tokens arrive.
 */
export function splitMarkdownAndUiBlocks(source: string): readonly MarkdownOrUiSegment[] {
  if (!source) return [];
  if (!QUICK_IUI_FENCE_PATTERN.test(source)) {
    return [{ type: "markdown", content: source }];
  }

  const lines = source.split(/\r?\n/);
  const segments: MarkdownOrUiSegment[] = [];
  let markdownLines: string[] = [];
  let iuiLines: string[] = [];
  let blockIndex = 0;

  let activeFenceChar: "`" | "~" | null = null;
  let activeFenceLength = 0;
  let activeFenceKind: "iui" | "other" | null = null;

  const flushMarkdown = () => {
    if (markdownLines.length === 0) return;
    const text = markdownLines.join("\n");
    if (text.trim().length > 0) {
      segments.push({ type: "markdown", content: text });
    }
    markdownLines = [];
  };

  for (const line of lines) {
    if (activeFenceKind === null) {
      const openMatch = /^[ \t]{0,3}(`{3,}|~{3,})[ \t]*([^\s`~]*).*$/.exec(line);
      if (openMatch?.[1]) {
        const fence = openMatch[1];
        const info = (openMatch[2] ?? "").toLowerCase();
        // CommonMark: backtick fence info strings must not contain backticks.
        if (fence[0] === "`" && line.slice(line.indexOf(fence) + fence.length).includes("`")) {
          markdownLines.push(line);
          continue;
        }
        activeFenceChar = fence[0] as "`" | "~";
        activeFenceLength = fence.length;
        if (info === "iui") {
          flushMarkdown();
          activeFenceKind = "iui";
          iuiLines = [];
        } else {
          activeFenceKind = "other";
          markdownLines.push(line);
        }
        continue;
      }
      markdownLines.push(line);
      continue;
    }

    // Check whether this line closes the currently open fence.
    const closePattern = activeFenceChar === "`"
      ? new RegExp(`^[ \\t]{0,3}\`{${activeFenceLength},}[ \\t]*$`)
      : new RegExp(`^[ \\t]{0,3}~{${activeFenceLength},}[ \\t]*$`);

    if (closePattern.test(line)) {
      if (activeFenceKind === "iui") {
        segments.push({
          type: "iui",
          content: iuiLines.join("\n"),
          closed: true,
          blockIndex: blockIndex++,
        });
        iuiLines = [];
      } else {
        markdownLines.push(line);
      }
      activeFenceChar = null;
      activeFenceLength = 0;
      activeFenceKind = null;
      continue;
    }

    if (activeFenceKind === "iui") {
      iuiLines.push(line);
    } else {
      markdownLines.push(line);
    }
  }

  if (activeFenceKind === "iui") {
    segments.push({
      type: "iui",
      content: iuiLines.join("\n"),
      closed: false,
      blockIndex,
    });
  } else {
    flushMarkdown();
  }

  return segments;
}
