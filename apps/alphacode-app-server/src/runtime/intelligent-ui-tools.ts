import type { JsonObject, Tool } from "@alpha/adk/core";
import type { CodingContext } from "@alpha/coding-agent";
import { checkMarkup, repairMessage } from "@open-intelligent-ui/core/check";
import { describeComponent } from "@open-intelligent-ui/core/prompt";

export const INTELLIGENT_UI_TOOL_NAMES = new Set<string>([
  "ui_check",
  "ui_component_docs",
]);

export const INTELLIGENT_UI_INSTRUCTIONS = `Intelligent UI (\`\`\`iui\`\`\`, \`ui_component_docs\`, \`ui_check\`) and HTML preview fallback:
- When a reply benefits from an interactive chart, KPI summary, calculator/simulator, filterable table, visual comparison, or decision picker, call \`readSkill("intelligent-ui")\` once to load the IUI specification, then embed one or more fenced \`\`\`iui\`\`\` blocks directly inline inside your Markdown reply.
- Use \`ui_component_docs\` to look up any UI SDK control's parts/props on demand, and \`ui_check\` to statically verify complex IUI blocks in milliseconds before replying.
- Keep prose concise and avoid restating numbers or options already shown in the inline UI.
- Reserve \`html_preview\` + \`html_render\` for previewing workspace \`.html\` files or custom raw \`<canvas>\`/WebGL/JS prototypes that IUI markup cannot express. Never start a dev server just to show a visual.`;

const MAX_IUI_CHECK_BYTES = 256 * 1024;

function unwrapIuiFence(raw: string): string {
  const trimmed = raw.trim();
  const open = /^```(?:iui|ui|mdx)?\s*\r?\n/i.exec(trimmed);
  if (!open) return trimmed;
  return trimmed.slice(open[0].length).replace(/\r?\n```\s*$/, "");
}

export function createIntelligentUiTools(): readonly Tool<CodingContext<undefined>>[] {
  const uiComponentDocsTool: Tool<CodingContext<undefined>> = {
    info: {
      name: "ui_component_docs",
      description:
        "Look up documentation, sub-part nesting, example markup, and optional props for a UI SDK component usable inside ```iui blocks (e.g. Tabs, Slider, Select, Dialog, Accordion, Switch, Checkbox, SegmentedControl, NumberInput, Popover, Menu, Tooltip).",
      effect: "read",
      inputSchema: {
        type: "object",
        properties: {
          name: {
            type: "string",
            minLength: 1,
            maxLength: 80,
            description: "UI SDK component or slug name (e.g. 'Tabs', 'tabs', 'Slider', 'Select', 'NumberInput').",
          },
          includeProps: {
            type: "boolean",
            description: "Include the full props list for every sub-part (defaults to false for conciseness).",
          },
        },
        required: ["name"],
        additionalProperties: false,
      },
    },
    prepare(raw) {
      const args = (raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}) as JsonObject;
      return {
        arguments: args,
        async execute() {
          const name = typeof args.name === "string" ? args.name.trim() : "";
          if (!name) {
            return JSON.stringify({
              ok: false,
              code: "COMPONENT_NAME_REQUIRED",
              detail: { reason: "Provide a UI SDK component name such as 'Tabs', 'Slider', or 'Select'." },
            });
          }
          const includeProps = args.includeProps === true;
          const docs = describeComponent(name, { props: includeProps });
          if (!docs) {
            return JSON.stringify({
              ok: false,
              code: "COMPONENT_NOT_FOUND",
              detail: {
                reason: `No UI SDK component matched "${name}". Read the intelligent-ui SKILL.md via read_file for built-in primitives (card, row, grid, Chart, Stat, Number, DataTable) or try a PascalCase/kebab-case UI SDK name (Tabs, Slider, Select, Dialog, Accordion, Switch, Checkbox, SegmentedControl, NumberInput).`,
              },
            });
          }
          return JSON.stringify({
            ok: true,
            data: {
              name,
              includeProps,
              docs,
            },
          });
        },
      };
    },
  };

  const uiCheckTool: Tool<CodingContext<undefined>> = {
    info: {
      name: "ui_check",
      description:
        "Statically validate IUI markup for ```iui blocks in milliseconds (checks syntax, component nesting, prop types, state/derive scopes, and expression safety) and returns exact line-level repair hints when issues are found.",
      effect: "read",
      inputSchema: {
        type: "object",
        properties: {
          markup: {
            type: "string",
            minLength: 1,
            maxLength: MAX_IUI_CHECK_BYTES,
            description: "Raw IUI markup (or a fenced ```iui block) to validate.",
          },
        },
        required: ["markup"],
        additionalProperties: false,
      },
    },
    prepare(raw) {
      const args = (raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}) as JsonObject;
      return {
        arguments: args,
        async execute() {
          const rawMarkup = typeof args.markup === "string" ? args.markup : "";
          if (!rawMarkup.trim()) {
            return JSON.stringify({
              ok: false,
              code: "MARKUP_EMPTY",
              detail: { reason: "Provide non-empty IUI markup to check." },
            });
          }
          const bytes = Buffer.byteLength(rawMarkup, "utf8");
          if (bytes > MAX_IUI_CHECK_BYTES) {
            return JSON.stringify({
              ok: false,
              code: "MARKUP_TOO_LARGE",
              detail: { reason: `IUI markup (${Math.round(bytes / 1024)} KB) exceeds the ${Math.round(MAX_IUI_CHECK_BYTES / 1024)} KB limit.` },
            });
          }

          const markup = unwrapIuiFence(rawMarkup);
          const result = checkMarkup(markup);
          return JSON.stringify({
            ok: true,
            data: {
              valid: result.ok,
              errors: result.errors,
              warnings: result.warnings,
              issues: result.issues,
              ...(!result.ok ? { repairHint: repairMessage(result) } : {}),
            },
          });
        },
      };
    },
  };

  return [uiComponentDocsTool, uiCheckTool];
}
