/**
 * Repository-specific ESLint guardrails encoding `docs/code-standards.md` and
 * React effect hygiene as deterministic AST checks rather than prose rules.
 */

export const LEGACY_BARE_USE_EFFECT_FILES = [
  "apps/alphacode-vscode/webview/src/App.tsx",
  "apps/alphacode-vscode/webview/src/components/Composer.tsx",
  "apps/alphacode-vscode/webview/src/components/MessageList.tsx",
  "apps/alphacode-web/src/app.tsx",
  "apps/alphacode-web/src/components/ai-elements/attachment-list.tsx",
  "apps/alphacode-web/src/components/ai-elements/markdown-editor.tsx",
  "apps/alphacode-web/src/components/ai-elements/prompt-input.tsx",
  "apps/alphacode-web/src/components/boot-splash.tsx",
  "apps/alphacode-web/src/components/copy-button.tsx",
  "apps/alphacode-web/src/components/desktop-titlebar.tsx",
  "apps/alphacode-web/src/components/inline-html-preview.tsx",
  "apps/alphacode-web/src/components/theme-provider.tsx",
  "apps/alphacode-web/src/components/ui/code-block.tsx",
  "apps/alphacode-web/src/components/ui/sidebar.tsx",
  "apps/alphacode-web/src/features/channels/activity-page.tsx",
  "apps/alphacode-web/src/features/channels/channel-workspace-page.tsx",
  "apps/alphacode-web/src/features/channels/tasks-kanban-page.tsx",
  "apps/alphacode-web/src/features/channels/tasks/create-task-dialog.tsx",
  "apps/alphacode-web/src/features/channels/tasks/task-board-view.tsx",
  "apps/alphacode-web/src/features/channels/tasks/task-description-editor.tsx",
  "apps/alphacode-web/src/features/channels/tasks/task-dnd.ts",
  "apps/alphacode-web/src/features/channels/tasks/task-pickers.tsx",
  "apps/alphacode-web/src/features/cloud/cloud-auth.tsx",
  "apps/alphacode-web/src/features/cloud/cloud-settings-section.tsx",
  "apps/alphacode-web/src/features/desktop/desktop-mode-orb.tsx",
  "apps/alphacode-web/src/features/desktop/liquid-orb-canvas.tsx",
  "apps/alphacode-web/src/features/personal/alfi-overview-card.tsx",
  "apps/alphacode-web/src/features/personal/alfi-page.tsx",
  "apps/alphacode-web/src/features/personal/connectors-dialog.tsx",
  "apps/alphacode-web/src/features/personal/schedules-dialog.tsx",
  "apps/alphacode-web/src/features/personal/schedules-page.tsx",
  "apps/alphacode-web/src/features/personal/task-session-sheet.tsx",
  "apps/alphacode-web/src/features/personal/voice/alfi-call-panel.tsx",
  "apps/alphacode-web/src/features/personal/voice/voice-setup-dialog.tsx",
  "apps/alphacode-web/src/features/plugins/plugin-detail.tsx",
  "apps/alphacode-web/src/features/session-canvas/session-canvas.tsx",
  "apps/alphacode-web/src/features/sessions/context-usage.tsx",
  "apps/alphacode-web/src/features/sessions/directory-browser.tsx",
  "apps/alphacode-web/src/features/sessions/file-mention-palette.tsx",
  "apps/alphacode-web/src/features/sessions/queries.ts",
  "apps/alphacode-web/src/features/sessions/session-content.tsx",
  "apps/alphacode-web/src/features/sessions/session-export-dialog.tsx",
  "apps/alphacode-web/src/features/sessions/session-outline.tsx",
  "apps/alphacode-web/src/features/sessions/session-permissions.tsx",
  "apps/alphacode-web/src/features/sessions/session-retry.tsx",
  "apps/alphacode-web/src/features/sessions/session-search.tsx",
  "apps/alphacode-web/src/features/sessions/session-sidebar.tsx",
  "apps/alphacode-web/src/features/sessions/session-title.tsx",
  "apps/alphacode-web/src/features/sessions/sidebar-sort.ts",
  "apps/alphacode-web/src/features/sessions/slash-command-palette.tsx",
  "apps/alphacode-web/src/features/sessions/tool-message.tsx",
  "apps/alphacode-web/src/features/sessions/turn-wakeup-card.tsx",
  "apps/alphacode-web/src/features/sessions/workspace-background-tasks-sidebar.tsx",
  "apps/alphacode-web/src/features/sessions/workspace-browser-sidebar.tsx",
  "apps/alphacode-web/src/features/sessions/workspace-diff-sheet.tsx",
  "apps/alphacode-web/src/features/sessions/workspace-state.tsx",
  "apps/alphacode-web/src/features/settings/settings-page.tsx",
  "apps/alphacode-web/src/features/skills/skills-market.tsx",
  "apps/alphacode-web/src/features/teams/channel-page.tsx",
  "apps/alphacode-web/src/features/teams/employee-dm-page.tsx",
  "apps/alphacode-web/src/features/teams/new-channel-dialog.tsx",
  "apps/alphacode-web/src/features/traces/api.ts",
  "apps/alphacode-web/src/features/traces/detail-surfaces.tsx",
  "apps/alphacode-web/src/features/traces/run-timeline.tsx",
  "apps/alphacode-web/src/features/traces/trace-dialog.tsx",
  "apps/alphacode-web/src/features/updates/app-updater-context.tsx",
  "apps/alphacode/src/ui/app.tsx",
  "apps/alphacode/src/ui/components/composer-status.tsx",
  "apps/alphacode/src/ui/components/composer.tsx",
  "apps/alphacode/src/ui/components/conversation.tsx",
  "apps/alphacode/src/ui/components/model-panel.tsx",
  "apps/alphacode/src/ui/components/resume-panel.tsx",
  "apps/alphacode/src/ui/components/wakeup-strip.tsx",
];

/**
 * Audited low-level interop / serialization / FFI files that currently rely on
 * `as unknown as`. Do not expand this list—narrow types with runtime guards
 * instead.
 */
export const ALLOWED_DOUBLE_ASSERTION_FILES = [
  "packages/adk/src/core/internal/messages.ts",
  "packages/adk/src/core/internal/run-result.ts",
  "packages/plugin-host/src/manifest.ts",
  "packages/provider/src/builtins.ts",
  "packages/provider/src/protocols/anthropic.ts",
  "packages/session/src/internal/access.ts",
  "packages/session/src/internal/codec.ts",
  "packages/trace/src/sanitize.ts",
  "apps/alphacode/src/ui/terminal.tsx",
  "apps/alphacode-app/scripts/dev-api.ts",
  "apps/alphacode-app/src/backend.ts",
  "apps/alphacode-app-server/src/personal/desktop-driver.ts",
  "apps/alphacode-app-server/src/server/browser-stream.ts",
  "apps/alphacode-web/src/components/ai-elements/markdown-editor.tsx",
  "apps/alphacode-web/src/features/desktop/desktop-mode-orb.tsx",
  "apps/alphacode-web/src/features/personal/voice/audio-call-engine.ts",
  "apps/alphacode-web/src/features/personal/voice/use-alfi-call.ts",
  "apps/cloud-brain/src/run-executor.ts",
];

/**
 * Audited syntax-highlighter components rendering Shiki HTML.
 */
export const ALLOWED_DANGEROUS_HTML_FILES = [
  "apps/alphacode-web/src/features/sessions/workspace-diff-sheet.tsx",
  "apps/alphacode-web/src/features/traces/detail-surfaces.tsx",
];

const DISABLE_DIRECTIVE_RE = /^\s*eslint-disable(?:-next-line|-line)?(?:\s|$)/;

/**
 * @type {import("eslint").ESLint.Plugin}
 */
export const alphaGuardsPlugin = {
  meta: {
    name: "alpha-guards",
    version: "1.0.0",
  },
  rules: {
    "require-disable-reason": {
      meta: {
        type: "problem",
        docs: {
          description:
            "Require an explicit `-- <reason>` explanation on every eslint-disable directive.",
        },
        schema: [],
        messages: {
          missingReason:
            "Every eslint-disable directive must include `-- <reason>` explaining why the rule cannot be satisfied cleanly.",
        },
      },
      create(context) {
        return {
          Program() {
            const comments = context.sourceCode.getAllComments();
            for (const comment of comments) {
              const value = comment.value;
              if (!DISABLE_DIRECTIVE_RE.test(value)) continue;
              const separatorIndex = value.indexOf("--");
              const reason =
                separatorIndex >= 0 ? value.slice(separatorIndex + 2).trim() : "";
              if (reason.length < 6) {
                context.report({
                  loc: comment.loc,
                  messageId: "missingReason",
                });
              }
            }
          },
        };
      },
    },

    "no-silent-promise-catch": {
      meta: {
        type: "problem",
        docs: {
          description:
            "Disallow `.catch(() => {})` handlers that swallow rejections without handling or an explicit comment.",
        },
        schema: [],
        messages: {
          silentCatch:
            "Do not swallow promise rejections with an empty `.catch(() => {})`. Handle the failure explicitly or add a comment explaining why best-effort suppression is safe.",
        },
      },
      create(context) {
        return {
          CallExpression(node) {
            if (
              node.callee.type !== "MemberExpression" ||
              node.callee.computed ||
              node.callee.property.type !== "Identifier" ||
              node.callee.property.name !== "catch" ||
              node.arguments.length === 0
            ) {
              return;
            }
            const handler = node.arguments[0];
            if (
              (handler.type !== "ArrowFunctionExpression" &&
                handler.type !== "FunctionExpression") ||
              handler.body.type !== "BlockStatement" ||
              handler.body.body.length > 0
            ) {
              return;
            }
            const innerComments = context.sourceCode.getCommentsInside(handler.body);
            if (innerComments.length === 0) {
              context.report({
                node: handler,
                messageId: "silentCatch",
              });
            }
          },
        };
      },
    },

    "no-double-type-assertion": {
      meta: {
        type: "problem",
        docs: {
          description:
            "Disallow `as unknown as T` double type assertions outside audited low-level adapter files.",
        },
        schema: [],
        messages: {
          noDoubleAssertion:
            "Avoid `as unknown as T` double type assertions; narrow with a runtime guard or fix the upstream type contract instead.",
        },
      },
      create(context) {
        return {
          TSAsExpression(node) {
            if (
              node.expression.type === "TSAsExpression" &&
              node.expression.typeAnnotation.type === "TSUnknownKeyword"
            ) {
              context.report({
                node,
                messageId: "noDoubleAssertion",
              });
            }
          },
        };
      },
    },

    "no-dangerously-set-inner-html": {
      meta: {
        type: "problem",
        docs: {
          description:
            "Restrict `dangerouslySetInnerHTML` to audited syntax-highlighter components.",
        },
        schema: [],
        messages: {
          noDangerousHtml:
            "`dangerouslySetInnerHTML` is restricted to audited syntax-highlighter components to prevent XSS.",
        },
      },
      create(context) {
        return {
          JSXAttribute(node) {
            if (
              node.name.type === "JSXIdentifier" &&
              node.name.name === "dangerouslySetInnerHTML"
            ) {
              context.report({
                node,
                messageId: "noDangerousHtml",
              });
            }
          },
        };
      },
    },

    "no-bare-use-effect": {
      meta: {
        type: "suggestion",
        docs: {
          description:
            "Confine `useEffect` to dedicated `hooks/` or `use-*.ts(x)` primitives instead of product UI components.",
        },
        schema: [],
        messages: {
          noBareUseEffect:
            "Avoid bare `useEffect` inside UI components. Derive state during render, use TanStack Query / event handlers, or encapsulate external-system synchronization in a dedicated `hooks/` or `use-*.ts` hook.",
        },
      },
      create(context) {
        return {
          CallExpression(node) {
            const isDirect =
              node.callee.type === "Identifier" && node.callee.name === "useEffect";
            const isMember =
              node.callee.type === "MemberExpression" &&
              !node.callee.computed &&
              node.callee.property.type === "Identifier" &&
              node.callee.property.name === "useEffect";
            if (isDirect || isMember) {
              context.report({
                node,
                messageId: "noBareUseEffect",
              });
            }
          },
        };
      },
    },
  },
};
