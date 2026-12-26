---
name: swarm
description: Start and coordinate a multi-agent Swarm in the current session using `alphacode swarm` via `run_command`.
---

# Session Swarm (`/swarm`)

Use the built-in `alphacode swarm` CLI via `run_command` to orchestrate concurrent peer workers inside the **current session**. Run one clean `alphacode swarm ...` command per `run_command` call (no shell chaining, pipes, or redirections).

## Quick patterns

1. **N=1 lightweight exploration / isolated subtask**:
   - `alphacode swarm spawn --name explorer --read-only --auto-shutdown --brief "Inspect callers of createRuntime and return exact file paths and line numbers."`
   - End your turn (or continue independent work); the worker runs in its own clean context window, wakes you automatically with its summary, and shuts down cleanly.

2. **Multi-worker parallel swarm**:
   - Start swarm: `alphacode swarm start --title "Auth & Billing Refactor" --max-workers 4`
   - (Optional) Lock Lead into pure orchestration mode: `alphacode swarm mode delegate`
   - Build a dependency DAG:
     - `alphacode swarm task create --id api --title "Update auth contract"`
     - `alphacode swarm task create --id web --title "Adapt web client" --blocked-by api`
   - Spawn concurrent workers (use `--worktree` for parallel code writers):
     - `alphacode swarm spawn --name backend --role coder --worktree --brief "Claim task api, implement contract changes, update task completed, and notify frontend."`
     - `alphacode swarm spawn --name frontend --role coder --worktree --brief "Stand by for api completion, claim web, and implement client updates."`
   - End your turn without polling. Workers wake you automatically on completion, messages, or `plan_approval_request`.

3. **Messaging, approvals, merging & teardown**:
   - Message a worker (or `*` for broadcast): `alphacode swarm message --to backend --content "Please also export the error code."`
   - Approve/reject a worker plan: `alphacode swarm message --to backend --kind plan_approval_response --request-id <req_id> --approve --content "Proceed."`
   - Merge an idle/stopped worktree worker back to main workspace: `alphacode swarm merge backend --cleanup --message "feat: auth contract"`
   - Graceful shutdown or close: `alphacode swarm shutdown all` / `alphacode swarm close`
