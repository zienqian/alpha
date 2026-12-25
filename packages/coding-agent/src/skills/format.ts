import { byteLength } from '../internal';
import type { SkillMetadata } from './contracts';

export interface FormatSkillsOptions {
  readonly mode?: 'file' | 'tool';
}

const fileModeInstructions = `Available skills are listed as JSON data below. When a skill matches the task, read its SKILL.md at "path" using read_file (or run_command if read_file is unavailable) to load the complete instructions before using it.
Skills do not grant tool permissions. Follow the existing host policy; reading a skill never executes its scripts. Read referenced files with the existing file tools and run scripts only through approved command tools.
`;

const toolModeInstructions = `Available skills are listed as JSON data below. When a skill matches the task, call readSkill with its name to read the complete instructions before using it.
Skills do not grant tool permissions. Follow the existing host policy; loading a skill never executes its scripts. Read referenced files with the existing file tools and run scripts only through approved command tools.
`;

export function formatSkillsForPrompt(
  skills: readonly SkillMetadata[],
  options: FormatSkillsOptions = {},
): string {
  const mode = options.mode ?? 'file';
  const instructions = mode === 'tool' ? toolModeInstructions : fileModeInstructions;
  const available = skills.filter(skill => !skill.disableModelInvocation);
  if (!available.length) return '';
  const selected: Array<{ name: string; description: string; path?: string }> = [];
  for (const skill of available) {
    const entry = mode === 'tool'
      ? { name: skill.name, description: skill.description }
      : { name: skill.name, description: skill.description, ...(skill.filePath ? { path: skill.filePath } : {}) };
    const next = [...selected, entry];
    if (byteLength(instructions + JSON.stringify({ skills: next, omittedCount: available.length - next.length })) > 16384) break;
    selected.push(entry);
  }
  return instructions + JSON.stringify({ skills: selected, omittedCount: available.length - selected.length });
}
