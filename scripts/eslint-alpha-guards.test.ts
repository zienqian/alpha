import { describe, expect, test } from "bun:test";
import { ESLint } from "eslint";
import tseslint from "typescript-eslint";
import { alphaGuardsPlugin } from "./eslint-alpha-guards";

async function lintWithRepoConfig(code: string, filePath: string) {
  const eslint = new ESLint({ cwd: process.cwd() });
  const [result] = await eslint.lintText(code, { filePath });
  return result?.messages ?? [];
}

async function lintSnippet(
  code: string,
  rules: Record<string, "error" | "warn" | "off">,
  filePath = "apps/alphacode-web/src/components/new-widget.tsx",
) {
  const eslint = new ESLint({
    overrideConfigFile: true,
    overrideConfig: [
      {
        files: ["**/*.ts", "**/*.tsx"],
        languageOptions: {
          parser: tseslint.parser,
          parserOptions: { ecmaFeatures: { jsx: true } },
        },
        plugins: { alpha: alphaGuardsPlugin },
        rules,
      },
    ],
  });
  const [result] = await eslint.lintText(code, { filePath });
  return result?.messages ?? [];
}

describe("alpha ESLint guardrails (scripts/eslint-alpha-guards.js)", () => {
  test("require-disable-reason rejects bare eslint-disable and accepts `-- <reason>`", async () => {
    const bad = await lintSnippet(
      "// eslint-disable-next-line no-control-regex\nexport const rx = /\\x1b/;\n",
      { "alpha/require-disable-reason": "error" },
    );
    expect(bad.some(m => m.ruleId === "alpha/require-disable-reason")).toBe(true);

    const shortReason = await lintSnippet(
      "// eslint-disable-next-line no-control-regex -- ok\nexport const rx = /\\x1b/;\n",
      { "alpha/require-disable-reason": "error" },
    );
    expect(shortReason.some(m => m.ruleId === "alpha/require-disable-reason")).toBe(true);

    const good = await lintSnippet(
      "// eslint-disable-next-line no-control-regex -- Strip ANSI escapes from terminal output.\nexport const rx = /\\x1b/;\n",
      { "alpha/require-disable-reason": "error" },
    );
    expect(good.filter(m => m.ruleId === "alpha/require-disable-reason")).toHaveLength(0);
  });

  test("no-silent-promise-catch flags empty `.catch(() => {})` and allows commented or handled catches", async () => {
    const bad = await lintSnippet(
      "export function run(p: Promise<void>) { return p.catch(() => {}); }\n",
      { "alpha/no-silent-promise-catch": "error" },
    );
    expect(bad.some(m => m.ruleId === "alpha/no-silent-promise-catch")).toBe(true);

    const goodCommented = await lintSnippet(
      "export function run(p: Promise<void>) { return p.catch(() => { /* Best-effort telemetry cleanup. */ }); }\n",
      { "alpha/no-silent-promise-catch": "error" },
    );
    expect(goodCommented).toHaveLength(0);

    const goodHandled = await lintSnippet(
      "export function run(p: Promise<void>) { return p.catch(err => console.error(err)); }\n",
      { "alpha/no-silent-promise-catch": "error" },
    );
    expect(goodHandled).toHaveLength(0);
  });

  test("no-double-type-assertion flags `as unknown as T` and allows single narrowing assertions", async () => {
    const bad = await lintSnippet(
      "export function coerce(x: string): number { return x as unknown as number; }\n",
      { "alpha/no-double-type-assertion": "error" },
    );
    expect(bad.some(m => m.ruleId === "alpha/no-double-type-assertion")).toBe(true);

    const good = await lintSnippet(
      "export function coerce(x: unknown): string { return typeof x === 'string' ? x : ''; }\n",
      { "alpha/no-double-type-assertion": "error" },
    );
    expect(good).toHaveLength(0);
  });

  test("no-dangerously-set-inner-html flags JSX dangerouslySetInnerHTML", async () => {
    const bad = await lintSnippet(
      "export function Card({ html }: { html: string }) { return <div dangerouslySetInnerHTML={{ __html: html }} />; }\n",
      { "alpha/no-dangerously-set-inner-html": "error" },
    );
    expect(bad.some(m => m.ruleId === "alpha/no-dangerously-set-inner-html")).toBe(true);

    const good = await lintSnippet(
      "export function Card({ text }: { text: string }) { return <div>{text}</div>; }\n",
      { "alpha/no-dangerously-set-inner-html": "error" },
    );
    expect(good).toHaveLength(0);
  });

  test("no-bare-use-effect flags direct and React.useEffect calls", async () => {
    const badDirect = await lintSnippet(
      "import { useEffect } from 'react';\nexport function Widget() { useEffect(() => {}, []); return null; }\n",
      { "alpha/no-bare-use-effect": "error" },
    );
    expect(badDirect.some(m => m.ruleId === "alpha/no-bare-use-effect")).toBe(true);

    const badMember = await lintSnippet(
      "import React from 'react';\nexport function Widget() { React.useEffect(() => {}, []); return null; }\n",
      { "alpha/no-bare-use-effect": "error" },
    );
    expect(badMember.some(m => m.ruleId === "alpha/no-bare-use-effect")).toBe(true);

    const good = await lintSnippet(
      "export function Widget({ items }: { items: string[] }) { return <span>{items.length}</span>; }\n",
      { "alpha/no-bare-use-effect": "error" },
    );
    expect(good).toHaveLength(0);
  });

  test("repo eslint.config.js blocks bare useEffect in new UI components but allows hooks/ primitives", async () => {
    const code =
      "import { useEffect } from 'react';\nexport function useSync(fn: () => void) { useEffect(() => { fn(); }, [fn]); }\n";

    const inComponent = await lintWithRepoConfig(
      code,
      "apps/alphacode-web/src/components/brand-new-widget.tsx",
    );
    expect(inComponent.some(m => m.ruleId === "alpha/no-bare-use-effect")).toBe(true);

    const inHook = await lintWithRepoConfig(
      code,
      "apps/alphacode-web/src/hooks/use-brand-new-sync.ts",
    );
    expect(inHook.filter(m => m.ruleId === "alpha/no-bare-use-effect")).toHaveLength(0);
  });

  test("repo eslint.config.js blocks set-state-in-effect, double assertions, and dangerouslySetInnerHTML on new files", async () => {
    const badEffect = await lintWithRepoConfig(
      "import { useEffect, useState } from 'react';\nexport function useBad(v: number) { const [s, setS] = useState(0); useEffect(() => { setS(v); }, [v]); return s; }\n",
      "apps/alphacode-web/src/hooks/use-bad-effect.ts",
    );
    expect(badEffect.some(m => m.ruleId === "react-hooks/set-state-in-effect")).toBe(true);

    const badCast = await lintWithRepoConfig(
      "export const n = '1' as unknown as number;\n",
      "packages/adk/src/new-helper.ts",
    );
    expect(badCast.some(m => m.ruleId === "alpha/no-double-type-assertion")).toBe(true);

    const badHtml = await lintWithRepoConfig(
      "export function Banner({ html }: { html: string }) { return <div dangerouslySetInnerHTML={{ __html: html }} />; }\n",
      "apps/alphacode-web/src/components/new-banner.tsx",
    );
    expect(badHtml.some(m => m.ruleId === "alpha/no-dangerously-set-inner-html")).toBe(true);
  });
});
