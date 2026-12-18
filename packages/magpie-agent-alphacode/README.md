# magpie-agent-alphacode

[Magpie](https://usemagpie.ai) agent plugin for **AlphaCode**.

Adds **AlphaCode** to Magpie's **Agents** page so you can route AlphaCode through Magpie's local gateway, pooled subscriptions, routing groups, usage tracking, and Library (instructions, MCP servers, and skills).

## Install

In Magpie (**Extensions → Plugins → Discover**), install from npm or select this local directory, or run:

```bash
magpie plugin add magpie-agent-alphacode
# or from a local checkout:
magpie plugin add ./packages/magpie-agent-alphacode
```

## What It Configures

- **Config file**: `~/.alphacode/config.yaml`
  - Sets `providers.magpie` (`openai-completions`, `baseURL: <gateway>/v1`, `apiKey: { none: true }`, and synced Magpie models with context/output limits and pricing).
  - Sets `model.provider: magpie` and `model.id` to the model or routing group chosen in Magpie.
  - Disconnecting in Magpie restores your previous `config.yaml` values cleanly.
- **Library sync**:
  - Instructions: `~/.alphacode/AGENTS.md`
  - MCP servers: `~/.alphacode/mcp.json` (`mcpServers` / Claude format)
  - Skills: `~/.alphacode/skills`
- **Usage attribution**: matches AlphaCode's `User-Agent` (`AlphaCode/...`).
