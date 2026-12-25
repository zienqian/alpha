# Lessons from merged work

This file records real mistakes, leaks, and regressions caught in this
repository—the rule, why it matters, and the evidence. Read it before making
changes.

**Graduation rule:** when a failure class is seen on **3 or more separate
occasions** (or causes high-blast-radius repo pollution), promote it into
[docs/code-standards.md](docs/code-standards.md) **and** encode it as an
automated guard in `scripts/check-repo.ts`, `scripts/formal/`,
`eslint.config.js`, or CI so future sessions cannot repeat it.

---

## Repository hygiene

**A `.gitignore` entry with an internal slash anchors to the repo root only—use `**/` for nested tool directories.**
- Root `.gitignore` had `.impeccable/review/`, which ignored only `/.impeccable/review/` and left `apps/alphacode-web/.impeccable/review/` completely unignored.
- As a result, 26 temporary visual-review screenshots (`.png`) and 1 test JSON dump were tracked into `apps/alphacode-web/.impeccable/review/` and shipped in git history.
- Fixed by switching to `**/.impeccable/review/`, untracking the leaked files, and enforcing `**/.impeccable/review/**` as a hard failure in `scripts/check-repo.ts` + `.githooks/pre-commit`.
- Seen 1× (2026-12-25) — promoted immediately to [docs/code-standards.md](docs/code-standards.md) and automated guard.

**Never write AI QA notes or temporary browser captures into the repo root or package folders.**
- Visual verification passes left `design-qa.md` (root), `apps/alphacode-web/design-qa.md` (containing hardcoded local paths like `C:/Users/ziyang/AppData/Local/Temp/...`), and 8 untracked `tmp-*.png` screenshots directly in the repository root.
- Any subsequent `git add -A` would commit all untracked screenshots straight into the repo.
- Fixed by ignoring `.tmp/`, `tmp-*`, `**/design-qa*.md`, untracking both `design-qa.md` files, and adding a strict root allowlist + local-path scanner in `scripts/check-repo.ts`.
- Seen 1× (2026-12-25) — promoted immediately to [docs/code-standards.md](docs/code-standards.md) and automated guard.

## CI and verification

**Prose rules without a mechanical gate get ignored.**
- The repository had architecture rules in `eslint.config.js` and `docs/development.md`, but no `AGENTS.md`/`CLAUDE.md`, no git pre-commit hook, and `.github/workflows/ci.yml` only ran release packaging without running repo-hygiene checks.
- Fixed by establishing `AGENTS.md` + `CLAUDE.md` + `docs/code-standards.md` + `LESSONS.md`, adding `.githooks/pre-commit` (`bun run check:repo -- --staged`), and wiring `bun run check:repo` into CI.
- Seen 1× (2026-12-25).
