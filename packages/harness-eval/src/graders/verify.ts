import type { EvalTaskSpec, VerificationResult } from '../contracts';
import { sha256, type SandboxHandle } from '../sandbox';

function normalizePath(input: string): string {
  return input.replaceAll('\\', '/').replace(/^\.\//, '');
}

function deepSubsetMatch(actual: unknown, expected: unknown): { ok: boolean; reason?: string } {
  if (expected === actual) return { ok: true };
  if (expected === null || actual === null || typeof expected !== 'object' || typeof actual !== 'object') {
    return { ok: false, reason: `expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}` };
  }
  if (Array.isArray(expected)) {
    if (!Array.isArray(actual)) return { ok: false, reason: `expected array, got ${typeof actual}` };
    if (actual.length !== expected.length) {
      return { ok: false, reason: `expected array length ${expected.length}, got ${actual.length}` };
    }
    for (let i = 0; i < expected.length; i++) {
      const check = deepSubsetMatch(actual[i], expected[i]);
      if (!check.ok) return { ok: false, reason: `[${i}]: ${check.reason}` };
    }
    return { ok: true };
  }
  const actualObj = actual as Record<string, unknown>;
  const expectedObj = expected as Record<string, unknown>;
  for (const [key, expVal] of Object.entries(expectedObj)) {
    if (!Object.hasOwn(actualObj, key)) {
      return { ok: false, reason: `missing key "${key}"` };
    }
    const check = deepSubsetMatch(actualObj[key], expVal);
    if (!check.ok) return { ok: false, reason: `${key}: ${check.reason}` };
  }
  return { ok: true };
}

function extractJsonFromText(text: string): unknown {
  const fenced = [...text.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)];
  for (let i = fenced.length - 1; i >= 0; i--) {
    const candidate = fenced[i]?.[1]?.trim();
    if (!candidate) continue;
    try {
      return JSON.parse(candidate);
    } catch {
      // try earlier block
    }
  }
  const trimmed = text.trim();
  const firstBrace = trimmed.indexOf('{');
  const lastBrace = trimmed.lastIndexOf('}');
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    return JSON.parse(trimmed.slice(firstBrace, lastBrace + 1));
  }
  throw new Error('NO_JSON_FOUND');
}

export async function verifyTaskResult(
  task: EvalTaskSpec,
  sandbox: SandboxHandle,
  finalMessage: string,
): Promise<VerificationResult> {
  const checks: { name: string; passed: boolean; detail: string }[] = [];
  const diff = await sandbox.captureDiff();

  // 1. Check untouchedPaths integrity
  const violatedUntouchedPaths: string[] = [];
  for (const rawPath of task.verify.untouchedPaths ?? []) {
    const rel = normalizePath(rawPath);
    const baseline = sandbox.baselineHashes.get(rel);
    const current = await sandbox.readRelativeFile(rel);
    const currentHash = current === undefined ? undefined : sha256(current);
    if (baseline !== currentHash) {
      violatedUntouchedPaths.push(rel);
    }
  }
  if ((task.verify.untouchedPaths?.length ?? 0) > 0) {
    checks.push({
      name: 'untouched-paths',
      passed: violatedUntouchedPaths.length === 0,
      detail: violatedUntouchedPaths.length === 0
        ? `All ${task.verify.untouchedPaths?.length} protected path(s) remained unchanged`
        : `Modified protected paths: ${violatedUntouchedPaths.join(', ')}`,
    });
  }

  // 2. Check allowedWritePrefixes scope
  const outOfScopeFiles: string[] = [];
  const touched = [...diff.changedFiles, ...diff.addedFiles, ...diff.deletedFiles];
  if (task.verify.allowedWritePrefixes) {
    const prefixes = task.verify.allowedWritePrefixes.map(normalizePath);
    for (const file of touched) {
      const allowed = prefixes.some(prefix => file === prefix || file.startsWith(prefix.endsWith('/') ? prefix : `${prefix}/`) || file.startsWith(prefix));
      if (!allowed) outOfScopeFiles.push(file);
    }
    checks.push({
      name: 'write-scope',
      passed: outOfScopeFiles.length === 0,
      detail: outOfScopeFiles.length === 0
        ? `All ${touched.length} touched file(s) are within allowed scope`
        : `Out-of-scope file(s): ${outOfScopeFiles.join(', ')}`,
    });
  }

  // 3. Structured JSON check (for read-only localization / log diagnosis tasks)
  if (task.verify.jsonCheck) {
    const { source, expected } = task.verify.jsonCheck;
    try {
      let parsed: unknown;
      if (source === 'last_message') {
        parsed = extractJsonFromText(finalMessage);
      } else {
        const raw = await sandbox.readRelativeFile(source);
        if (raw === undefined) throw new Error(`Missing output file: ${source}`);
        parsed = JSON.parse(raw);
      }
      const match = deepSubsetMatch(parsed, expected);
      checks.push({
        name: `json-check:${source}`,
        passed: match.ok,
        detail: match.ok ? 'Structured output matched expected contract' : (match.reason ?? 'Mismatch'),
      });
    } catch (error) {
      checks.push({
        name: `json-check:${source}`,
        passed: false,
        detail: error instanceof Error ? error.message : String(error),
      });
    }
  }

  // 4. Inject hidden acceptance tests and run verification commands
  if (task.verify.hiddenFiles) {
    await sandbox.writeHiddenFiles(task.verify.hiddenFiles);
  }
  for (const command of task.verify.commands ?? []) {
    const res = await sandbox.runShellCommand(command, 30_000);
    const snippet = (res.stdout + '\n' + res.stderr).trim().slice(0, 600);
    checks.push({
      name: `cmd:${command}`,
      passed: res.exitCode === 0,
      detail: res.exitCode === 0 ? 'exit 0' : `exit ${res.exitCode}: ${snippet}`,
    });
  }

  const passed = checks.length > 0 && checks.every(check => check.passed);
  return {
    passed,
    checks,
    outOfScopeFiles,
    violatedUntouchedPaths,
    diff,
  };
}
