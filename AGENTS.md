# Notes for coding agents

## Subsystem design and review

Before changing a subsystem, read its entry in [docs/subsystems/README.md](docs/subsystems/README.md)
and verify the linked source. When preparing or reviewing a PR, follow that
page's documentation update, semantic change description, and review rules.

## Code standards

Write and review every change against [docs/code-standards.md](docs/code-standards.md).

## Formal verification

Before changing a state machine, permission/approval policy, run lifecycle,
history budget, or context pruning rule, read
[docs/formal-verification.md](docs/formal-verification.md) and run
`bun run verify:formal`.

## Lessons

Before changing code, read [LESSONS.md](LESSONS.md): what recent work got wrong
and the rule that would have caught it.

## Translations

Before adding or changing any user-facing string in `apps/alphacode` or
`apps/alphacode-web`, read [docs/i18n-glossary.md](docs/i18n-glossary.md) and
run `bun run i18n:check`.

## Repository hygiene (hard rules)

1. **No scratch files in tracked directories.** Put temporary screenshots,
   browser captures, QA notes, debug scripts, and ad-hoc dumps only inside
   `.tmp/` (gitignored) or the OS temp directory—never at the repo root or
   inside `apps/` / `packages/`.
2. **Never commit AI/tool working artifacts.** `.impeccable/review/`,
   `design-qa*.md`, `tmp-*`, `.claude/`, `.codex/`, `.cursor/`, `.agents/`,
   `.eval-results/`, `*.local.md`, and local machine paths (`C:/Users/...`,
   `/Users/...`) must never be tracked.
3. **Never stage blindly.** Do not run `git add -A` or `git add .` without
   checking `git status --short` first. Inspect `git diff --cached --stat`
   before committing and `git show --stat HEAD` afterwards.
4. **Keep the root directory clean.** Do not create new root-level files unless
   they belong to the project's top-level allowlist in
   `scripts/check-repo.ts`.

## Required verification

Runtime is Bun 1.4.4 (`.bun-version`). See [docs/development.md](docs/development.md)
for workspace commands and architecture boundaries (`eslint.config.js`).

```sh
bun run check:repo    # repo hygiene, root allowlist, forbidden artifacts, local paths
bun run verify:formal # exhaustive BFS model checks + real-code invariant verification
bun run typecheck     # workspace tsrs typecheck
bun run lint          # Nx module boundaries + ESLint rules
bun run test          # full offline test suite
bun run i18n:check    # required whenever CLI/Web UI strings change
```

Enable the repository pre-commit hook once per clone:

```sh
bun run hooks:install
```
