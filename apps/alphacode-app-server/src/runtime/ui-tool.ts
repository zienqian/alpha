import type { JsonObject, Tool } from "@alpha/adk/core";
import type { CodingContext } from "@alpha/coding-agent";
import {
  HTML_PREVIEW_MAX_BYTES,
  HTML_PREVIEW_MAX_HEIGHT,
  HTML_PREVIEW_MIN_HEIGHT,
} from "../server/html-preview";
import {
  createHtmlPreviewTools,
  HTML_PREVIEW_TOOL_NAMES,
  type HtmlPreviewToolsOptions,
} from "./html-preview-tools";
import {
  createIntelligentUiTools,
  INTELLIGENT_UI_TOOL_NAMES,
} from "./intelligent-ui-tools";

export const UI_TOOL_NAMES = new Set<string>([
  "ui",
  ...HTML_PREVIEW_TOOL_NAMES,
  ...INTELLIGENT_UI_TOOL_NAMES,
]);

export const UNIFIED_UI_INSTRUCTIONS = `Interactive visuals and UI (\`\`\`\`iui\`\`\`\` + \`ui\` tool):
- For charts, KPI summaries, calculators/simulators, filterable tables, visual comparisons, or option pickers, read the \`intelligent-ui\` skill's \`SKILL.md\` via \`read_file\` once, then embed fenced \`\`\`\`iui\`\`\`\` blocks directly in your Markdown reply.
- Use the single \`ui\` tool with \`action\`:
  - \`action: "docs"\` (+ \`name\`, optional \`includeProps\`) to look up UI SDK control parts/props for \`\`\`\`iui\`\`\`\` blocks.
  - \`action: "check"\` (+ \`markup\`, optional \`repair\`) to statically validate complex \`\`\`\`iui\`\`\`\` blocks in milliseconds.
  - \`action: "preview"\` (+ \`html\` or \`path\`, optional \`title\`, \`height\`, \`appearance\`) to render and inspect workspace \`.html\` files or raw \`<canvas>\`/WebGL/JS prototypes before displaying.
  - \`action: "render"\` (+ \`html\` or \`path\`, optional \`title\`, \`height\`, \`appearance\`) to show a verified sandboxed HTML widget inline in the conversation.
- Never start a dev server just to show a visual; keep accompanying prose concise.`;

export interface UnifiedUiToolOptions {
  readonly htmlPreview?: HtmlPreviewToolsOptions;
}

type UiAction = "preview" | "render" | "check" | "docs";

export function createUnifiedUiTool(
  options: UnifiedUiToolOptions,
): Tool<CodingContext<undefined>> {
  const htmlTools = options.htmlPreview ? createHtmlPreviewTools(options.htmlPreview) : undefined;
  const htmlPreviewImpl = htmlTools?.find(t => t.info.name === "html_preview");
  const htmlRenderImpl = htmlTools?.find(t => t.info.name === "html_render");
  const iuiTools = createIntelligentUiTools();
  const uiDocsImpl = iuiTools.find(t => t.info.name === "ui_component_docs");
  const uiCheckImpl = iuiTools.find(t => t.info.name === "ui_check");

  return {
    info: {
      name: "ui",
      description:
        "Unified interactive UI tool. Choose `action`: 'docs' (look up UI SDK component parts/props for ```iui blocks), 'check' (statically validate ```iui markup), 'preview' (headless render HTML/file to PNG + contentHeight before showing), or 'render' (display verified sandboxed HTML inline).",
      effect: "read",
      inputSchema: {
        type: "object",
        properties: {
          action: {
            type: "string",
            enum: ["preview", "render", "check", "docs"],
            description: "Operation to perform: 'docs' | 'check' | 'preview' | 'render'.",
          },
          name: {
            type: "string",
            minLength: 1,
            maxLength: 80,
            description: "For action='docs': UI SDK component name (e.g. 'Tabs', 'Slider', 'Select').",
          },
          includeProps: {
            type: "boolean",
            description: "For action='docs': include full props list for every sub-part.",
          },
          markup: {
            type: "string",
            minLength: 1,
            maxLength: 256 * 1024,
            description: "For action='check': IUI markup (raw or fenced ```iui block) to validate.",
          },
          repair: {
            type: "boolean",
            description: "For action='check': return auto-repaired markup when deterministic fixes exist.",
          },
          html: {
            type: "string",
            maxLength: HTML_PREVIEW_MAX_BYTES,
            description: "For action='preview'|'render': self-contained inline HTML (omit when passing path).",
          },
          path: {
            type: "string",
            maxLength: 1024,
            description: "For action='preview'|'render': workspace-relative or absolute path to a .html file.",
          },
          title: {
            type: "string",
            maxLength: 200,
            description: "For action='preview'|'render': optional short title shown in the inline card header.",
          },
          height: {
            type: "number",
            minimum: HTML_PREVIEW_MIN_HEIGHT,
            maximum: HTML_PREVIEW_MAX_HEIGHT,
            description: "For action='preview'|'render': frame height in CSS pixels (80–2000).",
          },
          appearance: {
            type: "string",
            enum: ["light", "dark"],
            description: "For action='preview'|'render': optional theme hint ('light' or 'dark').",
          },
        },
        required: ["action"],
        additionalProperties: false,
      },
    },
    async prepare(raw, signal) {
      const args = (raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}) as JsonObject;
      const action = typeof args.action === "string" ? (args.action.trim() as UiAction) : undefined;

      const forwardArgs = Object.fromEntries(
        Object.entries(args).filter(([key]) => key !== "action"),
      ) as JsonObject;

      const delegateTo = async (
        target: Tool<CodingContext<undefined>> | undefined,
        unavailableCode: string,
        unavailableReason: string,
      ) => {
        if (!target) {
          return {
            arguments: args,
            execute() {
              return JSON.stringify({ ok: false, code: unavailableCode, detail: { reason: unavailableReason } });
            },
          };
        }
        const prepared = await target.prepare(forwardArgs, signal);
        return {
          arguments: args,
          execute: (ctx: Parameters<typeof prepared.execute>[0]) => prepared.execute(ctx),
        };
      };

      if (action === "docs") {
        return delegateTo(uiDocsImpl, "UI_DOCS_UNAVAILABLE", "UI component docs tool is unavailable.");
      }
      if (action === "check") {
        return delegateTo(uiCheckImpl, "UI_CHECK_UNAVAILABLE", "UI markup check tool is unavailable.");
      }
      if (action === "preview") {
        return delegateTo(
          htmlPreviewImpl,
          "HTML_PREVIEW_UNAVAILABLE",
          "HTML preview is unavailable (artifact store disabled).",
        );
      }
      if (action === "render") {
        return delegateTo(
          htmlRenderImpl,
          "HTML_PREVIEW_UNAVAILABLE",
          "HTML render is unavailable (artifact store disabled).",
        );
      }
      return {
        arguments: args,
        execute() {
          return JSON.stringify({
            ok: false,
            code: "INVALID_UI_ACTION",
            detail: { reason: "action must be one of: 'preview', 'render', 'check', 'docs'." },
          });
        },
      };
    },
  };
}
