import { estimateUsageCost, formatUsd } from '@alpha/provider';
import type { BrainEvent, BrainRunRequest, BrainSkillSpec } from './contracts';

export interface SlashCommandHandled {
  readonly handled: true;
  readonly text: string;
  readonly expandedPrompt?: string;
}

export interface SlashCommandNotHandled {
  readonly handled: false;
}

export type SlashCommandOutcome = SlashCommandHandled | SlashCommandNotHandled;

/**
 * Handles local-parity slash commands in cloud-brain:
 * /skills, /hooks, /mcp, /instructions, /permissions, /cost, /remember, /memory, /<skill-name>
 * Note: /compact is handled inside RunExecutor because it runs context compaction on the Agent.
 */
export function handleSlashCommand(
  req: BrainRunRequest,
  emit: (event: BrainEvent) => void,
): SlashCommandOutcome {
  const trimmed = req.input.trim();
  if (!trimmed.startsWith('/')) {
    return { handled: false };
  }

  const spaceIdx = trimmed.indexOf(' ');
  const cmd = (spaceIdx === -1 ? trimmed.slice(1) : trimmed.slice(1, spaceIdx)).toLowerCase();
  const args = spaceIdx === -1 ? '' : trimmed.slice(spaceIdx + 1).trim();

  if (cmd === 'skills') {
    const skills = req.skills ?? [];
    const lines = skills.length
      ? skills.map(s => `- **/${s.name}**: ${s.description || '(no description)'}`)
      : ['No skills currently enabled. Install or enable skills in the Skills Market.'];
    const text = `### Available Skills (${skills.length})\n${lines.join('\n')}`;
    emit({
      type: 'local.result',
      run_id: req.runId,
      kind: 'skills',
      text,
      data: {
        skills: skills.map(s => ({
          name: s.name,
          description: s.description,
          argumentHint: s.argumentHint ?? '',
          userInvocable: s.userInvocable !== false,
          disableModelInvocation: Boolean(s.disableModelInvocation),
        })),
      },
    });
    return { handled: true, text };
  }

  if (cmd === 'hooks') {
    const hooks = req.hooks ?? [];
    const lines = hooks.length
      ? hooks.map(h => `- \`${h.event}\` matcher=\`${h.matcher ?? '*'}\` -> \`${h.command}\``)
      : ['No lifecycle hooks configured. Add hooks in Settings -> Hooks.'];
    const text = `### Lifecycle Hooks (${hooks.length})\n${lines.join('\n')}`;
    emit({ type: 'local.result', run_id: req.runId, kind: 'hooks', text });
    return { handled: true, text };
  }

  if (cmd === 'mcp') {
    const servers = req.mcpServers ?? [];
    const lines = servers.length
      ? servers.map(s => `- **${s.name}** (${s.transport}): ${s.url || 'stdio'}`)
      : ['No MCP servers configured. Add MCP servers in Settings -> MCP.'];
    const text = `### MCP Servers (${servers.length})\n${lines.join('\n')}`;
    emit({ type: 'local.result', run_id: req.runId, kind: 'mcp', text });
    return { handled: true, text };
  }

  if (cmd === 'instructions') {
    const globalBytes = Buffer.byteLength(req.globalInstructions ?? '', 'utf8');
    const text = `### Active Instructions\n- Global instructions (PostgreSQL): **${globalBytes} bytes**\n- Workspace: ${req.workspace ? req.workspace.alias : 'Pure cloud session'}`;
    emit({ type: 'local.result', run_id: req.runId, kind: 'instructions', text });
    return { handled: true, text };
  }

  if (cmd === 'permissions' || cmd === 'permission') {
    const allow = req.permissionRules?.allow ?? [];
    const ask = req.permissionRules?.ask ?? [];
    const deny = req.permissionRules?.deny ?? [];
    const text = [
      `### Permission Policy`,
      `- Mode: **${req.permissionMode ?? req.workspace?.permissionMode ?? 'ask'}**`,
      `- Interaction Mode: **${req.interactionMode ?? 'default'}**`,
      `- Allow rules (${allow.length}): ${allow.join(', ') || 'none'}`,
      `- Ask rules (${ask.length}): ${ask.join(', ') || 'none'}`,
      `- Deny rules (${deny.length}): ${deny.join(', ') || 'none'}`,
    ].join('\n');
    emit({ type: 'local.result', run_id: req.runId, kind: 'permission', text });
    return { handled: true, text };
  }

  if (cmd === 'cost') {
    const prev = req.previousUsage ?? { inputTokens: 0, outputTokens: 0, turns: 0 };
    const est = estimateUsageCost(req.model, {
      inputTokens: prev.inputTokens,
      outputTokens: prev.outputTokens,
      cacheReadTokens: prev.cacheReadTokens,
      cacheWriteTokens: prev.cacheWriteTokens,
    });
    const totalTokens = prev.inputTokens + prev.outputTokens;
    const text = [
      `### Session Cost & Usage`,
      `- Model: \`${req.model}\``,
      `- Turns: **${prev.turns}**`,
      `- Tokens: **${totalTokens.toLocaleString()}** (in: ${prev.inputTokens.toLocaleString()}, out: ${prev.outputTokens.toLocaleString()})`,
      ...(est ? [`- Estimated Cost: **${formatUsd(est.totalUsd)}**`] : []),
    ].join('\n');
    emit({
      type: 'local.result',
      run_id: req.runId,
      kind: 'cost',
      text,
      data: {
        modelId: req.model,
        inputTokens: prev.inputTokens,
        outputTokens: prev.outputTokens,
        totalTokens,
        turns: prev.turns,
        ...(est ? { totalUsd: est.totalUsd, cacheSavingsUsd: est.cacheSavingsUsd } : {}),
      },
    });
    return { handled: true, text };
  }

  if (cmd === 'remember') {
    if (!args) {
      const text = 'Usage: `/remember [global:] <fact or preference to remember>`';
      emit({ type: 'local.result', run_id: req.runId, kind: 'memory', text });
      return { handled: true, text };
    }
    const isGlobal = args.toLowerCase().startsWith('global:');
    const content = isGlobal ? args.slice(7).trim() : args;
    const scopeType = isGlobal || !req.workspace ? 'user' : 'project';
    emit({
      type: 'memory.action',
      run_id: req.runId,
      action: 'remember',
      scope_type: scopeType,
      content,
    });
    const text = `Remembered in **${scopeType}** cloud memory (PostgreSQL): ${content}`;
    emit({ type: 'local.result', run_id: req.runId, kind: 'memory', text });
    return { handled: true, text };
  }

  if (cmd === 'memory') {
    const parts = args.split(/\s+/).filter(Boolean);
    const sub = (parts[0] ?? 'list').toLowerCase();
    if (sub === 'approve' && parts[1]) {
      emit({ type: 'memory.action', run_id: req.runId, action: 'approve', slug: parts[1] });
      const text = `Approved memory proposal \`${parts[1]}\`.`;
      emit({ type: 'local.result', run_id: req.runId, kind: 'memory', text });
      return { handled: true, text };
    }
    if (sub === 'reject' && parts[1]) {
      emit({ type: 'memory.action', run_id: req.runId, action: 'reject', slug: parts[1] });
      const text = `Rejected memory proposal \`${parts[1]}\`.`;
      emit({ type: 'local.result', run_id: req.runId, kind: 'memory', text });
      return { handled: true, text };
    }
    const entries = req.memoryEntries ?? [];
    const filtered = sub === 'search' && parts[1]
      ? entries.filter(e => (e.name + e.description + e.body).toLowerCase().includes(parts.slice(1).join(' ').toLowerCase()))
      : entries;
    const lines = filtered.length
      ? filtered.map(e => `- [${e.scopeType}] **${e.slug}**: ${e.description || e.body.slice(0, 120)}`)
      : ['No memory entries found. Use `/remember <note>` to save persistent memory.'];
    const text = `### Cloud Memory (${filtered.length})\n${lines.join('\n')}`;
    emit({ type: 'local.result', run_id: req.runId, kind: 'memory', text });
    return { handled: true, text };
  }

  // Check if /<skill-name> matches an invocable skill.
  const matchedSkill: BrainSkillSpec | undefined = (req.skills ?? []).find(
    s => s.name.toLowerCase() === cmd && s.userInvocable !== false,
  );
  if (matchedSkill) {
    const expandedPrompt = [
      `<skill name="${matchedSkill.name}">`,
      matchedSkill.content,
      `</skill>`,
      args ? `\nUser arguments: ${args}` : '\nApply the skill instructions above.',
    ].join('\n');
    return { handled: true, text: '', expandedPrompt };
  }

  return { handled: false };
}
