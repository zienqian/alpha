import type { Hooks, JsonObject, PreparedTool, Tool, ToolExecution, ToolInfo, ToolResultMessage } from '../contracts';
import type { Run } from './run-controller';
import { Stop } from './run-controller';
import { Failure, ensure, error, safeError } from './errors';
import { freezeArguments, record, textBytes } from './json';
import { callKey, createToolResult } from './messages';
import { placeholder } from './history';

interface ToolSteering {
  hasSteering(): boolean;
  prepare<T>(operation: (signal: AbortSignal, release: () => void) => Promise<T>): Promise<T>;
}

/** Consecutive rejected inputs the model may correct before the run fails. */
const maxInvalidInputRetries = 3, maxNamedFields = 16;

function schemaNames(info: ToolInfo, key: 'properties' | 'required'): string[] {
  const value = info.inputSchema[key];
  const names: unknown[] = key === 'properties'
    ? (record(value) ? Object.keys(value) : [])
    : (Array.isArray(value) ? value : []);
  return names.filter((name): name is string => typeof name === 'string' && name.length <= 64).slice(0, maxNamedFields);
}

/** Static JSON Schema constraint summary for one field; never inspects argument values. */
function describeFieldConstraint(info: ToolInfo, field: string): string | undefined {
  const properties = record(info.inputSchema.properties) ? info.inputSchema.properties : undefined;
  const schema = properties && record(properties[field]) ? properties[field] : undefined;
  if (!schema) return undefined;
  const parts: string[] = [];
  if (typeof schema.type === 'string' && schema.type.length <= 32) parts.push(`expected ${schema.type}`);
  if (typeof schema.minimum === 'number' && typeof schema.maximum === 'number') parts.push(`${schema.minimum}..${schema.maximum}`);
  else if (typeof schema.minimum === 'number') parts.push(`>= ${schema.minimum}`);
  else if (typeof schema.maximum === 'number') parts.push(`<= ${schema.maximum}`);
  if (typeof schema.minLength === 'number' && typeof schema.maxLength === 'number') parts.push(`length ${schema.minLength}..${schema.maxLength}`);
  else if (typeof schema.minLength === 'number') parts.push(`minLength ${schema.minLength}`);
  else if (typeof schema.maxLength === 'number') parts.push(`maxLength ${schema.maxLength}`);
  if (Array.isArray(schema.enum) && schema.enum.length > 0 && schema.enum.length <= 8) {
    const values = schema.enum.filter(v => typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean');
    if (values.length === schema.enum.length) parts.push(`one of ${values.map(v => JSON.stringify(v)).join(', ')}`);
  }
  return parts.length ? parts.join(', ') : undefined;
}

/** Field names only: a rejected call never echoes argument values back. */
function describeInputRejection(info: ToolInfo, args: JsonObject, issues: readonly string[])
  : { details: readonly string[]; advice: string } {
  const allowed = schemaNames(info, 'properties'), required = schemaNames(info, 'required');
  const unknown = allowed.length ? Object.keys(args).filter(key => !allowed.includes(key)).slice(0, 8) : [];
  const missing = required.filter(name => !Object.hasOwn(args, name));
  const listed = (names: readonly string[]) => names.map(name => `"${name}"`).join(', ');
  const details: string[] = [];
  if (unknown.length) details.push(`unknown argument${unknown.length > 1 ? 's' : ''} ${listed(unknown)}`);
  if (missing.length) details.push(`missing required argument${missing.length > 1 ? 's' : ''} ${listed(missing)}`);
  for (const issue of issues) {
    const fieldMatch = /^invalid field "([^"]+)"$/.exec(issue);
    const constraint = fieldMatch?.[1] ? describeFieldConstraint(info, fieldMatch[1]) : undefined;
    const formatted = constraint ? `${issue} (${constraint})` : issue;
    if (!details.includes(formatted)) details.push(formatted);
  }
  return {
    details: details.length ? Object.freeze(details.slice(0, 8)) : Object.freeze(['input does not match the tool schema']),
    advice: allowed.length ? ` Allowed arguments: ${allowed.join(', ')}.` : '',
  };
}

function rejectedInputContent(name: string, details: readonly string[], advice: string): string {
  const text = `[Tool input rejected for ${name}: ${details.join('; ')}.${advice} Call the tool again with corrected arguments.]`;
  return text.length > 900 ? `${text.slice(0, 897)}...` : text;
}

/** One tracked operation owns the whole batch, including all work draining after a stop. */
export function callTools<C>(run: Run<C>, tools: ReadonlyMap<string, Tool<C>>, hooks: Hooks<C>, assistantId: string, steering: ToolSteering): Promise<void> {
  return run.operate(async () => {
    const calls = run.history.pending.filter(pending => pending.assistantId === assistantId);
    const active = new Set<Promise<void>>();
    try {
      for (const { call } of calls) {
        const read = tools.get(call.name)?.info.effect === 'read';
        // Writes, unknown effects and missing tools are barriers. Never move a
        // later read ahead of them, even when a concurrency slot is available.
        if (!read) await Promise.all(active);
        else if (active.size >= run.limits.maxConcurrentTools) await Promise.race(active);
        run.check();
        if (steering.hasSteering()) break;
        let ready!: () => void;
        const prepared = new Promise<void>(resolve => { ready = resolve; });
        const work = steering.prepare((signal, release) => executeTool(run, tools, hooks, assistantId, call.id, signal, () => {
          release(); ready();
        }));
        const settled = work.then(() => undefined, cause => { run.fail(cause); }).finally(() => {
          ready(); active.delete(settled);
        });
        active.add(settled);
        // Preparation and authorization stay ordered, with at most one approval
        // pending. Only execution/result processing can overlap for read tools.
        await prepared;
        if (!read) await settled;
      }
    } finally {
      // Promise.all is safe here: every tracked promise handles its rejection.
      await Promise.all(active);
    }
    run.check();
  });
}

export function callTool<C>(run: Run<C>, tools: ReadonlyMap<string, Tool<C>>, hooks: Hooks<C>, assistantId: string, callId: string, steeringSignal: AbortSignal, finishPreparation: () => void): Promise<ToolResultMessage> {
  return run.operate(() => executeTool(run, tools, hooks, assistantId, callId, steeringSignal, finishPreparation));
}

async function executeTool<C>(run: Run<C>, tools: ReadonlyMap<string, Tool<C>>, hooks: Hooks<C>, assistantId: string, callId: string, steeringSignal: AbortSignal, finishPreparation: () => void): Promise<ToolResultMessage> {
  run.check();
  const key = callKey(assistantId, callId), completed = run.completed.get(key);
  if (completed) return Promise.resolve(completed);
  ensure(run.assistants.has(assistantId), 'CALL_NOT_PENDING');
  const pending = run.history.getPending(assistantId, callId);
  ensure(pending, 'CALL_NOT_PENDING');
  let execution: ToolExecution = 'not_executed', content: string, resultCommitted = false, started = false;
  const preparationContext = Object.freeze({ ...run.context, signal: AbortSignal.any([run.context.signal, steeringSignal]) });
  const checkPreparation = () => { run.check(); preparationContext.signal.throwIfAborted(); };
  const tool = tools.get(pending.call.name);
  try {
    checkPreparation();
    if (!tool) {
      const requested = pending.call.name.slice(0, 64);
      const available = [...tools.keys()].slice(0, maxNamedFields);
      const details = Object.freeze([`unknown tool "${requested}"`]);
      const advice = available.length ? ` Available tools: ${available.join(', ')}.` : '';
      if (run.noteInvalidInput(assistantId) > maxInvalidInputRetries) throw error('TOOL_NOT_FOUND', details);
      return run.toolResult(assistantId, callId,
        `[Tool "${requested}" is not registered.${advice} Call one of the available tools instead.]`, 'failed');
    }
    let prepared: PreparedTool<C>;
    try { prepared = await tool.prepare(pending.call.arguments, preparationContext.signal); }
    catch (cause) {
      // Only schema-reported field issues are the model's mistake to fix. A tool
      // that fails without them stays a defect and ends the run as before.
      const issues = cause instanceof Failure && cause.code === 'TOOL_INPUT_INVALID' ? cause.details : undefined;
      if (!issues) throw error('TOOL_INPUT_INVALID');
      checkPreparation();
      const rejection = describeInputRejection(tool.info, pending.call.arguments, issues);
      if (run.noteInvalidInput(assistantId) > maxInvalidInputRetries) throw error('TOOL_INPUT_INVALID', rejection.details);
      return run.toolResult(assistantId, callId,
        rejectedInputContent(pending.call.name, rejection.details, rejection.advice), 'failed');
    }
    checkPreparation();
    ensure(record(prepared) && typeof prepared.execute === 'function', 'TOOL_INPUT_INVALID');
    const args = freezeArguments(prepared.arguments);
    Object.freeze(prepared);
    const call = Object.freeze({ assistantId, callId, name: pending.call.name, arguments: args, effect: tool.info.effect });
    let denied = false;
    for (const hook of hooks.authorizeTool ?? []) {
      let decision;
      try { decision = await hook(call, preparationContext); } catch { throw error('HOOK_FAILED'); }
      checkPreparation();
      ensure(record(decision) && (decision.action === 'allow' || decision.action === 'deny'), 'HOOK_FAILED');
      if (decision.action === 'deny') {
        ensure(typeof decision.reason === 'string', 'HOOK_FAILED');
        denied = true; break;
      }
    }
    if (denied) { execution = 'denied'; content = '[Tool execution denied.]'; }
    else {
      // From this point the tool may have effects. Steering can skip later
      // calls, but only an explicit run cancellation may abort this one.
      finishPreparation();
      run.reserveTool();
      run.emit({ type: 'tool.start', assistantId, callId, name: pending.call.name }, { effect: tool.info.effect });
      run.check();
      started = true;
      pending.fallback = tool.info.effect === 'read' ? 'failed' : 'outcome_unknown';
      execution = pending.fallback;
      let output: string;
      try { output = await prepared.execute(Object.freeze({ ...run.context, assistantId, callId })); }
      catch { throw error(tool.info.effect === 'read' ? 'TOOL_FAILED' : 'TOOL_OUTCOME_UNKNOWN'); }
      execution = 'succeeded'; pending.fallback = execution;
      ensure(typeof output === 'string' && textBytes(output) <= run.limits.maxToolResultBytes, 'TOOL_RESULT_INVALID');
      content = output;
    }
    // Once an effect is known, cancellation must never erase that fact.
    if (!run.intent) {
      for (const hook of hooks.mapToolResult ?? []) {
        let output: string;
        const result = createToolResult(pending.resultId, assistantId, callId, content, execution);
        try { output = await hook(result, run.context); } catch { throw error('TOOL_RESULT_PROCESSING'); }
        ensure(typeof output === 'string' && textBytes(output) <= run.limits.maxToolResultBytes, 'TOOL_RESULT_INVALID');
        content = output;
        if (run.intent) break;
      }
    }
    const result = run.toolResult(assistantId, callId, content, execution);
    resultCommitted = true;
    run.check();
    return result;
  } catch (cause) {
    if (!started && !resultCommitted && !run.intent && steeringSignal.aborted) {
      const result = run.toolResult(assistantId, callId, '[Skipped for steering.]', 'not_executed');
      run.check();
      return result;
    }
    run.fail(cause instanceof Stop ? cause : safeError(cause, 'TOOL_FAILED'));
    if (!resultCommitted) run.toolResult(assistantId, callId, placeholder, execution);
    throw new Stop();
  }
}
