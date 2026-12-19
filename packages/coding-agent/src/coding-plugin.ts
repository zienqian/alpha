import type { Message, Plugin } from '@alpha/adk/core';
import type { BackgroundCommandNotification, CodingAction, CodingContext, SessionPlan } from './contracts';
import { callKey } from './context';
import { checkSignal, digest, failure } from './internal';
import { prepareCodingCall } from './tools/index';

function hasVisiblePlanCall(messages: readonly Message[]): boolean {
  for (const message of messages) {
    if (message.role === 'assistant' && message.toolCalls?.some(call => call.name === 'update_plan')) {
      return true;
    }
  }
  return false;
}

function formatActivePlanReminder(plan: SessionPlan): string {
  const lines = plan.items.map((item, index) => `${index + 1}. [${item.status}] ${item.step}`);
  return [
    '[Active Task Plan]',
    ...(plan.explanation ? [plan.explanation] : []),
    ...lines,
    'Keep this checklist current with update_plan as you progress or finish.',
  ].join('\n');
}

function formatBackgroundNotifications(notifications: readonly BackgroundCommandNotification[]): string {
  const entries = notifications.map(item => [
    `- ${item.taskId} (${item.status}${item.exitCode !== undefined && item.exitCode !== null ? `, exitCode=${item.exitCode}` : ''}, ${Math.round(item.elapsedMs / 1000)}s): ${item.command}`,
    ...(item.outputPath ? [`  log: ${item.outputPath}`] : []),
    `  output: ${item.tail}`,
  ].join('\n'));
  return [
    '[Background Command Notifications]',
    ...entries,
    'Use task_output with fromStart: true or read_file on the log path if you need full output.',
  ].join('\n');
}

/** Internal permission hook. Tools are registered explicitly by createCodingAgent. */
export function createCodingPlugin<C>(
  context: CodingContext<C>,
  hasReadSkillTool = false,
  hasReadContextTool = false,
  hasUpdatePlanTool = false,
  hasDelegateTaskTool = false,
  hasBackgroundTaskTools = false,
): Plugin<CodingContext<C>> {
  const { cwd, shell, controls, state } = context;
  return {
    id: 'coding/runtime', apiVersion: 1,
    setup(api) {
      if (state.used) throw failure('CODING_CONTEXT_ALREADY_USED');
      state.used = true;
      api.hook('beforeModel', (messages, ctx) => {
        if (ctx.app !== context) throw failure('CODING_CONTEXT_MISMATCH');
        let next = messages;
        if (
          hasUpdatePlanTool
          && state.plan
          && state.plan.items.some(item => item.status === 'pending' || item.status === 'in_progress')
          && !hasVisiblePlanCall(next)
        ) {
          next = [
            ...next,
            {
              id: `coding-plan:${globalThis.crypto.randomUUID()}`,
              role: 'user',
              content: formatActivePlanReminder(state.plan),
            },
          ];
        }
        const bgNotifications = context.backgroundCommands?.consumeNotifications();
        if (bgNotifications && bgNotifications.length > 0) {
          next = [
            ...next,
            {
              id: `coding-bg:${globalThis.crypto.randomUUID()}`,
              role: 'user',
              content: formatBackgroundNotifications(bgNotifications),
            },
          ];
        }
        return next;
      });
      api.hook('authorizeTool', async (call, ctx) => {
        if (ctx.app !== context) throw failure('CODING_CONTEXT_MISMATCH');
        const plan = await prepareCodingCall(
          ctx.app,
          call,
          ctx.signal,
          hasReadSkillTool,
          hasReadContextTool,
          hasUpdatePlanTool,
          hasDelegateTaskTool,
          hasBackgroundTaskTools,
        );
        const invocation = Object.freeze({ ...ctx, assistantId: call.assistantId, callId: call.callId });
        checkSignal(ctx.signal);
        const key = callKey(invocation);
        const retain = () => {
          if (['create', 'edit', 'command'].includes(plan.kind)) state.plans.set(key, plan);
        };
        if (plan.rejected) { retain(); return { action: 'allow' }; }
        const action: CodingAction = Object.freeze({ kind: plan.kind, cwd, call, preview: plan.preview,
          digest: await digest(JSON.stringify([cwd, shell, plan.args, plan.write ?? null, plan.preview])) });
        let decision = controls.policy ? await controls.policy.decide(action, invocation)
          : plan.kind === 'command' ? 'ask' : plan.kind === 'custom' ? 'deny' : 'allow';
        checkSignal(ctx.signal);
        if (decision === 'ask') decision = await controls.approve?.(action, invocation) ?? 'deny';
        checkSignal(ctx.signal);
        if (decision === 'allow') retain();
        return decision === 'allow' ? { action: 'allow' } : { action: 'deny', reason: 'Coding policy denied the action.' };
      });
      api.observe(event => { if (event.type === 'run.end') {
        state.plans.clear(); state.skillReads.clear();
        // Failed delivery/result processing must not leave a read capability for the next run.
        if (event.status !== 'completed') state.observations.clear();
      } });
    },
    async dispose() {
      state.plans.clear(); state.observations.clear(); state.skillReads.clear();
      (context.subagentRunner as { dispose?: () => void } | undefined)?.dispose?.();
      await context.backgroundCommands?.dispose();
    },
  };
}
