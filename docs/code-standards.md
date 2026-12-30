# Code standards

These rules establish the engineering bar for both human contributors and coding
agents. A change or PR that breaks a rule gets fixed before merge—never waived
silently. How to describe and review a subsystem change is in
[docs/subsystems/README.md](subsystems/README.md).

## What a change contains

| Rule | What a reviewer looks at |
| --- | --- |
| A change does only what its goal needs. | Every behavior change has a reason. Unrelated refactors, speculative features, and policy changes go in a separate commit/PR. |
| A fix covers exactly the cases it means to. | State which cases change and which neighboring cases stay unchanged. Do not collapse distinct failure modes into one branch. |
| A change holds on the whole path. | Trace from user input (CLI / Web / Electron / HTTP / SSE) through server, runtime, storage, and UI state back to rendered output. One passing helper does not prove the end-to-end flow. |
| A fix reaches every sibling of the bug. | Grep for the same pattern across packages, providers, endpoints, CLI and Web clients, and error handlers; fix every sibling in the same change. |
| A change re-derives everything built on what it changes. | When altering a contract, payload shape, schema, or layout rule, update every caller, fixture, and test that assumed the old shape. |
| Respect module boundaries. | Never bypass `@nx/enforce-module-boundaries` or `no-restricted-imports` in `eslint.config.js`. Use public package entrypoints (e.g. `@alpha/adk/core`) and omit code file extensions on relative imports/exports. |
| Enforce code-standards & React guardrails mechanically. | `eslint.config.js` + `scripts/eslint-alpha-guards.js` enforce `reportUnusedDisableDirectives`, `alpha/require-disable-reason` (`-- <reason>`), `alpha/no-silent-promise-catch`, `alpha/no-double-type-assertion` (`as unknown as`), `alpha/no-dangerously-set-inner-html`, zero-exemption `eslint-plugin-react-hooks` (`rules-of-hooks`, `purity`, `set-state-in-render`, `static-components`, `no-deriving-state-in-effects`, `set-state-in-effect`, `exhaustive-deps`), and `alpha/no-bare-use-effect` outside dedicated `hooks/` or `use-*.ts(x)` primitives. Never expand legacy allowlists. |
| A failed read or parse means "unknown". | Never silently turn a corrupted/unreadable config, session, or permission file into "empty" or "allow". Fail closed on security/permission checks and preserve broken files before overwriting. |
| Defaults never override a value the user set. | Before writing or syncing `~/.alphacode/config.yaml` or project settings, check every place the setting is read and test with an explicit user-set value present. |
| Work on a hot path is costed at that rate. | Do not add uncached disk scans, full-file reparses, or unbounded scans to per-request, SSE, polling, or list-rendering paths. |

## Repository hygiene and scratch isolation

| Rule | What a reviewer and `scripts/check-repo.ts` check |
| --- | --- |
| No scratch artifacts in tracked paths. | Browser screenshots (`tmp-*.png`), visual QA logs (`design-qa*.md`, `.impeccable/review/`), eval dumps (`.eval-results/`), and ad-hoc debug scripts go only in `.tmp/` (gitignored) or the OS temp dir, never in the repo root or package folders. |
| Ignore rules match recursively when needed. | In `.gitignore`, patterns with an internal slash (like `.impeccable/review/`) anchor to the repo root only. Always write `**/.impeccable/review/` when subdirectories can generate the same folder. |
| Root directory stays allowlisted. | Only documented top-level project files live at the repository root. `scripts/check-repo.ts` fails on unknown root files. |
| No local machine paths in tracked files. | Never commit user-specific absolute paths (`C:/Users/...`, `C:\Users\...`, `/Users/<name>/...`, `/home/<name>/...`) into docs, QA notes, or source files. |
| Binary assets live only in asset folders. | Images, GIFs, videos, and archives belong only under `docs/assets/`, `docs/brand/`, `site/public/`, `apps/*/public/`, `apps/*/assets/`, `apps/*/resources/`, or explicit test fixtures—never scattered across workspace roots or review folders. |
| Explicit staging only. | Never run `git add -A` or `git add .` blindly. Review `git status --short` and `git diff --cached --stat` before committing. |

## Tests

| Rule | What a reviewer looks at |
| --- | --- |
| A fix comes with a test that fails without it. | Revert the fix and verify the new test fails on the target behavior (not a compile error or skip), then restore and confirm green. |
| Default tests stay offline. | Unit and integration tests run with offline fixtures and never hit live model APIs or external registries. Live probes stay under explicit `integration/` scripts. |
| Tests stay out of the real machine. | Use isolated temporary directories for `~/.alphacode`, SQLite databases, and git worktrees; never read or mutate the developer's live config or sessions. |
| Whatever a test starts ends when the test does. | Close HTTP/SSE servers, SQLite handles, timers, and child processes in teardown so tests never leak handles or break neighboring tests on Windows/Linux/macOS. |
| A test that fails on `main` is a bug now. | Do not wave away failures as "same on main" or "flaky". Fix the root cause or track it explicitly before building on top of it. |
| Cross-platform path discipline. | Handle Windows (`win32`) and POSIX path separators, CRLF/LF line endings, and shell quoting consistently; avoid Unix-only assumptions in shared packages. |

## Acceptance criteria

Before marking work ready or merging, run the applicable checks and report
exactly what ran (and list anything not run):

1. **Repository hygiene:** `bun run check:repo` (also enforced automatically on
   staged files by `.githooks/pre-commit`).
2. **Formal invariants:** `bun run verify:formal` (required whenever touching
   permissions, approvals, ADK run/history lifecycle, context pruning, or new
   state machines; see [docs/formal-verification.md](formal-verification.md)).
3. **Typecheck & lint:** `bun run typecheck` and `bun run lint`.
4. **Tests:** `bun run test` (and `bun run test:app` when Electron/packaging or
   bundled runtime behavior changes).
5. **Translations:** `bun run i18n:check` whenever user-facing copy in
   `apps/alphacode` or `apps/alphacode-web` changes.
6. **Diff audit:** inspect `git status --short` and `git diff --stat` to confirm
   only intended files are touched and zero scratch artifacts remain tracked.

## Commits and worktrees

- **One commit, one goal.** Keep unrelated cleanups or separate bug fixes in
  separate commits so each can be reviewed or reverted independently.
- **Describe observable behavior and verification.** Commit subjects use
  conventional scope (`feat(server): ...`, `fix(web): ...`, `chore(repo): ...`);
  non-trivial commit bodies record what changed, which test fails without the
  change, and which checks were run.
- **A checkout or worktree belongs to one session.** Do not commit from or clean
  another agent session's worktree. After committing, run `git show --stat HEAD`
  and verify every listed file belongs to that commit.
