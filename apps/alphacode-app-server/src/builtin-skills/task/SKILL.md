---
name: task
description: List registered projects, dispatch background isolated workers, inspect/steer/cancel tasks, recall results, and resolve pending user confirmations via the built-in `alphacode task` CLI command.
user-invocable: false
---

# Background Tasks & Confirmations (`alphacode task`)

Use the built-in `alphacode task` command via `run_cli` to inspect registered projects, orchestrate background workers, and resolve confirmed actions. Run one clean `alphacode task ...` command per call.

## Commands

- **List registered local projects & personal workspace**:
  ```bash
  alphacode task projects
  ```
- **Dispatch an async background worker** (`--priority urgent|normal|background`; pass `--task <taskId>` to route into an existing task's worker session; duplicate active tasks with the same project/title auto-batch into the active worker unless `--force-new` is passed; git repos automatically isolate in a git worktree and auto-clean if unchanged):
  ```bash
  alphacode task dispatch --title "<Short title>" --goal "<Full goal and constraints>" [--priority urgent|normal|background] [--project <projectId-or-name>] [--task <existingTaskId>] [--force-new]
  ```
- **Route a follow-up into an existing task's worker session** (batches automatically if queued or running; resumes the same session & branch if finished):
  ```bash
  alphacode task send <taskId> --goal "<Follow-up requirement or update>"
  ```
- **List recent and running background tasks**:
  ```bash
  alphacode task list
  ```
- **Recall a task's summary, worker session transcript, or output file (bounded Chain-of-Recall pagination)**:
  ```bash
  alphacode task recall <taskId> [--section summary|messages|output] [--offset <bytes>] [--limit <bytes>]
  ```
- **Steer a running task with updated instructions**:
  ```bash
  alphacode task steer <taskId> --instruction "<Updated guidance>"
  ```
- **Cancel a running task**:
  ```bash
  alphacode task cancel <taskId>
  ```
- **List pending user confirmation actions** (branch merges, red-line commands, external webhooks):
  ```bash
  alphacode task confirm-list
  ```
- **Execute a user's explicit confirmation or rejection** (`choice`: `merge` / `keep` / `allow` / `deny` / `send` / `cancel`):
  ```bash
  alphacode task confirm <taskId> --choice <choice> [--confirm-id <confirmId>]
  ```
