---
name: connector
description: List or invoke connected external services (GitHub, Notion, Linear, Webhook, MCP servers) via the built-in `alphacode connector` CLI command.
user-invocable: false
---

# External Connectors (`alphacode connector`)

Use the built-in `alphacode connector` command via `run_cli` to inspect or call configured external connectors. External write operations (e.g., sending a webhook message) stage a pending confirmation first; confirm naturally with the user, then execute via `alphacode task confirm`.

## Commands

- **List configured connectors and connection status**:
  ```bash
  alphacode connector list
  ```
- **Call a connector operation** (`--params` takes a JSON object string):
  ```bash
  alphacode connector call <connectorId-or-type> <operation> [--params '{"key":"value"}']
  ```
  Examples:
  - `alphacode connector call github list_notifications`
  - `alphacode connector call github list_prs`
  - `alphacode connector call notion search --params '{"query":"roadmap"}'`
  - `alphacode connector call linear my_issues`
  - `alphacode connector call webhook send_message --params '{"text":"Release v1.2 is live"}'`
