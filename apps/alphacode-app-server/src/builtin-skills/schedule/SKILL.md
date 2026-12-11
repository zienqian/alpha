---
name: schedule
description: Create, list, update, pause, resume, run, or delete recurring background scheduled tasks (定时任务) via the built-in `alphacode schedule` CLI command. Use whenever the user asks to automate recurring checks, reminders, PR/CI patrols, or manage scheduled tasks from conversation.
argument-hint: "[cadence and task description]"
---

# Scheduled Tasks (`alphacode schedule`)

Use the built-in `alphacode schedule` command via `run_command` to manage recurring background tasks. It runs safely against the local AlphaCode scheduler, automatically binds the current workspace project and conversation origin, and syncs live with the **Scheduled Tasks (定时任务)** sidebar module.

## Supported Cadence Expressions (`--schedule`)

Evaluated in the server's local timezone with at least **5 minutes** between occurrences:
- Intervals: `every 30m`, `every 2h`, `hourly` (minimum `5m`, maximum `7d`)
- Daily / Weekday / Weekend: `daily 09:00`, `weekdays 09:00`, `weekends 10:00`
- Weekly: `weekly mon 09:00` (`mon`..`sun`)
- 5-field cron: `0 9 * * 1-5`, `*/15 * * * *`

## Commands

Run a single clean `alphacode schedule ...` command per `run_command` call (no shell chaining, pipes, or redirections):

- **List scheduled tasks**:
  ```bash
  alphacode schedule list
  ```
- **Create a scheduled task** (defaults to the current workspace project unless `--personal` or `--project` is passed):
  ```bash
  alphacode schedule create --name "Morning PR digest" --schedule "weekdays 09:00" --prompt "Check open PRs and summarize blockers."
  ```
  Optional flags:
  - `--project "<project-id-or-name>"`: target a specific registered project
  - `--personal`: target the personal workspace instead of the current project
  - `--no-quiet`: always report results even when nothing changed (by default, `[NOOP]` runs are archived quietly)
  - `--paused`: create in paused state
- **Update an existing schedule**:
  ```bash
  alphacode schedule update <schedule-id> [--name "..."] [--schedule "..."] [--prompt "..."] [--project "..." | --personal] [--quiet | --no-quiet]
  ```
- **Pause / Resume / Run now / Delete**:
  ```bash
  alphacode schedule pause <schedule-id>
  alphacode schedule resume <schedule-id>
  alphacode schedule run <schedule-id>
  alphacode schedule delete <schedule-id>
  ```

## Workflow Guidelines

1. If the user asks to update, pause, resume, run, or delete a task without providing an ID, run `alphacode schedule list` first to find the exact `id`.
2. When creating a task from conversation, craft a clear, self-contained `--prompt` so background runs have full context without needing prior chat history.
3. Prefer concise descriptive `--name` values (under 40 characters) and normalize natural-language cadences into the supported expressions above (for example, "每天早上9点" -> `daily 09:00`, "工作日早上9点" -> `weekdays 09:00`, "每半小时" -> `every 30m`).
4. After creating or updating a task, confirm its name, cadence, workspace scope, and next run time, and remind the user they can view or manage it anytime in the **Scheduled Tasks (定时任务)** sidebar module.
