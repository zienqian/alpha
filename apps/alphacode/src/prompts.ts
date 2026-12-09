export function buildInitPrompt(): string {
  return [
    "Inspect this repository's structure, tech stack, build/lint/test commands, and key conventions.",
    "Then create (or update if it already exists) a concise, practical AGENTS.md file in the workspace root that helps future coding agents work effectively here.",
    "Include: project overview, directory layout, common commands, architecture/testing rules, and gotchas. Keep it accurate to the actual codebase and avoid fluff.",
  ].join(" ");
}

export interface ReviewPromptOptions {
  readonly base?: string;
  readonly commit?: string;
  readonly staged?: boolean;
  readonly scope?: string;
}

export function buildReviewPrompt(options: ReviewPromptOptions = {}): string {
  const scopeClause = options.scope ? ` restricted to scope "${options.scope}"` : "";
  const target = options.base
    ? `changes compared against base branch/ref "${options.base}"${scopeClause} (use git diff ${options.base}...HEAD and git status)`
    : options.commit
      ? `commit "${options.commit}"${scopeClause} (use git show --stat ${options.commit} and git show ${options.commit})`
      : options.staged
        ? `staged changes in the git index${scopeClause} (use git status and git diff --cached)`
        : options.scope
          ? `code and changes in scope "${options.scope}"`
          : "current uncommitted working-tree and staged changes (use git status and git diff)";
  return [
    `Perform a thorough code review of ${target}.`,
    "Focus on correctness bugs, regressions, edge cases, security/safety issues, and missing test coverage.",
    "Report findings ordered by severity with exact file paths and line references, and do not modify files unless explicitly asked.",
  ].join(" ");
}
