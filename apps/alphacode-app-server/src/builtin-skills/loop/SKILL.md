---
name: loop
description: Schedule a recurring or self-paced in-session check/loop using `alphacode loop` via `run_command`.
---

# Session Loop (`/loop`)

Use the built-in `alphacode loop` CLI via `run_command` to run recurring or self-paced checks inside the **current session** while preserving conversation context and prompt cache. Run one clean `alphacode loop ...` command per `run_command` call (no shell chaining, pipes, or redirections).

## How to handle `/loop` arguments

1. **Fixed interval or cron** (e.g. `/loop 5m check deploy`, `/loop 15m /review`, `/loop every 2 hours run tests`):
   - Convert the requested cadence into a supported expression (`every Nm`, `every Nh`, `daily HH:MM`, `weekdays HH:MM`, or 5-field cron; minimum `every 1m`).
   - Run `alphacode loop create --expression "<expr>" --prompt "<prompt>"`.
   - Perform the first check immediately in this turn unless the user explicitly asked to wait first, then finish the turn so future runs wake you up automatically.

2. **Dynamic / self-paced loop** (no explicit interval, e.g. `/loop watch PR #128 until CI is green`):
   - Perform the first check right now.
   - If the goal is already complete, report the result and do **not** schedule a wakeup.
   - If more waiting is needed, run `alphacode loop wakeup --delay <60-3600> --prompt "<prompt>" --reason "<reason>"` (prefer `180`–`270` when actively watching to stay inside the 5-minute prompt cache window, or `600`–`3600` for slower checks).
   - Finish your turn cleanly without polling or calling shell `sleep`.

3. **Bare `/loop`** (no arguments):
   - If a `loop.md` maintenance prompt was provided in context, execute it once now and schedule the next check with `alphacode loop wakeup --delay <sec> --prompt "<prompt>" --use-loop-file` so live edits to `loop.md` take effect on the next iteration.
   - Otherwise, run a concise workspace health check (git status, failing checks, pending work) and ask or schedule a self-paced follow-up if active work is in progress.

4. **Managing existing loops**:
   - Run `alphacode loop list` to inspect active loops and `alphacode loop cancel <loopId>` (or `alphacode loop cancel --all`) to stop them.
