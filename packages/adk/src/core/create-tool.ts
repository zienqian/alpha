import type { Awaitable, Effect, Infer, InputSchema, Tool, ToolContext } from './contracts';
import { Failure, ensure, error } from './internal/errors';
import { copyObject, record, text } from './internal/json';

/** Schema issues become field names only, so no argument value can leak. */
function describeIssues(issues: unknown): readonly string[] {
  if (!Array.isArray(issues)) return Object.freeze([]);
  const fields: string[] = [];
  for (const issue of issues.slice(0, 8)) {
    const path = record(issue) ? issue.path : undefined;
    if (!Array.isArray(path) || !path.length) continue;
    const name = path.map(step => typeof step === 'object' && step !== null
      ? (step as { key?: unknown }).key : step)
      .filter(step => typeof step === 'string' || typeof step === 'number').map(String).join('.');
    const detail = `invalid field "${name}"`;
    if (name && !fields.includes(detail)) fields.push(detail);
  }
  return Object.freeze(fields);
}

export function createTool<S extends InputSchema, C = unknown>(spec: {
  name: string;
  description: string;
  input: S;
  effect?: Effect;
  execute(input: Infer<S>, ctx: ToolContext<C>): Awaitable<string>;
}): Tool<C> {
  try {
    ensure(record(spec) && text(spec.name) && typeof spec.description === 'string' && typeof spec.execute === 'function', 'TOOL_SCHEMA_INVALID');
    const standard = spec.input?.['~standard'];
    ensure(standard?.version === 1 && typeof standard.validate === 'function' && typeof standard.jsonSchema?.input === 'function', 'TOOL_SCHEMA_INVALID');
    // Converters may attach non-enumerable Standard protocol metadata to the root.
    const schema = copyObject({ ...standard.jsonSchema.input({ target: 'draft-2020-12' }) }, 'TOOL_SCHEMA_INVALID');
    ensure(schema.type === 'object', 'TOOL_SCHEMA_INVALID');
    const effect = spec.effect ?? 'unknown';
    ensure(['read', 'write', 'unknown'].includes(effect), 'TOOL_SCHEMA_INVALID');
    const validate = standard.validate.bind(standard), execute = spec.execute;
    const info = Object.freeze({ name: spec.name, description: spec.description, inputSchema: schema, effect });
    return Object.freeze({
      info,
      async prepare(raw, signal) {
        if (signal.aborted) throw error('TOOL_INPUT_INVALID');
        try {
          const validated = await validate(copyObject(raw, 'TOOL_INPUT_INVALID'));
          // A schema-reported issue is the model's mistake and stays correctable:
          // details mark it as such for the tool gateway.
          if (record(validated) && validated.issues !== undefined) {
            throw error('TOOL_INPUT_INVALID', describeIssues(validated.issues));
          }
          ensure(record(validated) && Object.hasOwn(validated, 'value'), 'TOOL_INPUT_INVALID');
          const args = copyObject(validated.value, 'TOOL_INPUT_INVALID');
          return Object.freeze({
            arguments: args,
            execute: (ctx: ToolContext<C>) => execute(args as Infer<S>, ctx),
          });
        } catch (cause) { throw cause instanceof Failure ? cause : error('TOOL_INPUT_INVALID'); }
      },
    } satisfies Tool<C>);
  } catch { throw error('TOOL_SCHEMA_INVALID'); }
}
