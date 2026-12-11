---
name: team
description: Collaborate with teammates in Agent Teams channels (private colleague alignment, inviting specialists, proposing new channels) or manage Agent Teams channels, PRs, HR requests, and autonomy patrols via the built-in `alphacode team` CLI command.
user-invocable: false
---

# Agent Teams (`alphacode team`)

Use the built-in `alphacode team` command to coordinate across Agent Teams. Run a single clean `alphacode team ...` command per call (no shell chaining, pipes, or redirections).

## Channel & DM Employee Collaboration

- **Ask a colleague privately** (in a team channel; up to 2 side-chats per turn, keeps main channel uncluttered):
  ```bash
  alphacode team ask <employeeId> "<specific question>"
  ```
- **Invite a specialist into the current channel** (in a team channel):
  ```bash
  alphacode team invite <employeeId>
  ```
- **Propose and launch a new project channel** (in an employee DM when taking ownership of a new initiative; up to 1 per turn):
  ```bash
  alphacode team propose --title "<Short title>" --goal "<Concrete goal, evidence, scope, acceptance criteria>" [--project <projectId>] [--members "pm,coder,qa"] [--mode standard|race]
  ```

## Alfi Team Orchestration (Router Mode)

- **Launch a multi-role requirement channel**:
  ```bash
  alphacode team launch --title "<Short title>" --goal "<Goal and acceptance criteria>" [--project <projectId>] [--members "pm,coder,qa"] [--mode standard|race]
  ```
- **List existing channels**:
  ```bash
  alphacode team list [--status active|awaiting_merge|settled|failed|closed]
  ```
- **Read a channel's progress, members, and recent messages**:
  ```bash
  alphacode team read <roomId> [--limit 20]
  ```
- **Send an instruction into an existing channel** (or wake/resume a channel):
  ```bash
  alphacode team message <roomId> --text "<Instruction>" [--target <employeeId>]
  ```
- **Merge / close a channel PR or settle local branch**:
  ```bash
  alphacode team pr <roomId> --action merge|close|settle
  ```
- **Inspect / configure / trigger team autonomy patrol**:
  ```bash
  alphacode team autonomy --action status|configure|patrol [--enabled true|false] [--interval-min 30] [--max-channels 2] [--prefer-idea]
  ```
- **Ask HR to hire, recall, equip skills, train, or archive employees**:
  ```bash
  alphacode team hr --request "<HR request>" [--project <projectId>]
  ```
