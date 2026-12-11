---
name: memory
description: Read, search, save, propose, or delete persistent cross-session memory files (topics, rollouts, and archived session history) via the built-in `alphacode memory` CLI command. Use whenever you need to inspect detailed memory topics, search past sessions, or persist durable user preferences, feedback, project decisions, or external references.
user-invocable: false
---

# Persistent Memory (`alphacode memory`)

Use the built-in `alphacode memory` command via `run_command` to inspect or update cross-session persistent memory. Run a single clean `alphacode memory ...` command per `run_command` call (no shell chaining, pipes, or redirections).

## Memory Categories (`--type`)

- `user`: durable user role, preferences, and collaboration style
- `feedback`: behavioral corrections ("why" + "how to apply")
- `project`: non-derivable project decisions, deadlines, or architecture context
- `reference`: pointers to external trackers, dashboards, or documentation

**Never store** secrets/tokens or code facts derivable directly from files or git history. Always verify remembered file paths or behavior against the current codebase before acting on them.

## Commands

- **List saved memory topics**:
  ```bash
  alphacode memory list [--scope user|project]
  ```
- **Read a specific memory file** (`MEMORY.md`, `topics/<slug>.md`, or `rollouts/<slug>.md`):
  ```bash
  alphacode memory read topics/<slug>.md [--scope user|project]
  ```
- **Search across memory topics and rollout summaries**:
  ```bash
  alphacode memory search "<keywords>" [--scope user|project] [--type user|feedback|project|reference] [--kind topic|rollout] [--limit 8]
  ```
- **Search archived past conversation sessions** (when available):
  ```bash
  alphacode memory history "<keywords>" [--limit 8]
  ```
- **Save or update a durable topic memory** (direct write mode):
  ```bash
  alphacode memory write --slug "<kebab-slug>" --name "<Short title>" --description "<One-line pointer summary>" --type feedback --body "<Concise Markdown content>" [--scope project|user]
  ```
- **Delete an obsolete topic memory** (direct write mode; user-locked topics cannot be deleted):
  ```bash
  alphacode memory delete "<kebab-slug>" [--scope project|user]
  ```
- **Propose a memory for review** (when running in read-only `propose_only` mode):
  ```bash
  alphacode memory propose --slug "<kebab-slug>" --name "<Short title>" --description "<One-line pointer summary>" --type project --body "<Rationale and evidence>"
  ```
