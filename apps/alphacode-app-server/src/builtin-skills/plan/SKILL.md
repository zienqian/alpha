---
name: plan
description: Create, update, inspect, or clear the structured task checklist for the current coding session via the built-in `alphacode plan` CLI command. Use on multi-step tasks (3+ steps) to show live progress in the UI.
user-invocable: false
---

# Session Task Plan (`alphacode plan`)

Use the built-in `alphacode plan` command via `run_command` to keep a short, verifiable progress checklist visible in the UI for non-trivial multi-step tasks (3+ steps). Skip for simple 1-2 step questions or single edits.

## Rules
- Keep at most **one** step `in_progress` at a time.
- Mark steps `completed` immediately after verification.
- Before sending your final response, always update the checklist so completed work is marked `completed` (or run `alphacode plan clear`); never leave finished steps as `in_progress`.
- Supported statuses: `pending`, `in_progress`, `completed`, `cancelled`.
- Run a single clean `alphacode plan ...` command per `run_command` call (no shell chaining, pipes, or redirections).

## Commands

- **Set or update the checklist** (repeatable `--step "<status>:<description>"` or `--json '<json-array>'`):
  ```bash
  alphacode plan set --explanation "Refactor schedule module" --step "completed:Inspect existing routes" --step "in_progress:Implement CLI handler" --step "pending:Run tests"
  ```
  Or using JSON:
  ```bash
  alphacode plan set --explanation "Refactor schedule module" --steps '[{"step":"Inspect routes","status":"completed"},{"step":"Implement CLI","status":"in_progress"}]'
  ```
- **Inspect current plan**:
  ```bash
  alphacode plan show
  ```
- **Clear the checklist** when finished or no longer needed:
  ```bash
  alphacode plan clear
  ```
