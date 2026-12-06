import { HOUR, DAY } from '../time';
import { jump, jumpPast, setupStep, succeededCharges, trialEnd } from './helpers';
import type { ScenarioContext, ScenarioOptions, StepDefinition } from '../types';

const defaults = { trialDays: 7, immediate: false };
type Options = ScenarioOptions & typeof defaults;
type Step = StepDefinition<Options, Record<string, never>>;

async function nothingCharged(ctx: ScenarioContext<Options, Record<string, never>>): Promise<string | null> {
  const charged = await succeededCharges(ctx);
  if (charged.length) return `expected no successful charges, found ${charged.map((c) => c.id).join(', ')}`;
  return null;
}

const scenario = {
  name: 'trial-canceled',
  summary: 'The customer cancels during the trial. By default the cancel takes effect when the trial ends, and nothing is charged.',
  defaults,
  steps(options: Options): Step[] {
    const steps: Step[] = [
      setupStep({ paymentMethod: 'pm_card_visa', trialDays: options.trialDays, expect: ['trialing'] }),
      {
        name: 'cancel-requested',
        description: options.immediate
          ? 'Halfway through the trial the subscription is canceled immediately. The customer has no successful charges.'
          : 'Halfway through the trial the customer cancels (cancel_at_period_end: true).',
        expect: options.immediate ? ['canceled'] : ['trialing'],
        async run(ctx) {
          const halfway = Math.max(HOUR, Math.floor((options.trialDays * DAY) / 2));
          await jump(ctx, Math.min(trialEnd(ctx) - HOUR, ctx.clock!.frozenTime + halfway));
          const id = ctx.subscription!.subscriptionId;
          const updated = options.immediate
            ? await ctx.stripe.subscriptions.cancel(id)
            : await ctx.stripe.subscriptions.update(id, { cancel_at_period_end: true });
          ctx.subscription = { ...ctx.subscription!, subscription: updated, status: updated.status };
        },
        verify: options.immediate ? nothingCharged : undefined,
      },
    ];
    if (!options.immediate) {
      steps.push({
        name: 'trial-ended',
        description: 'Two hours after the trial ends: the subscription is canceled and the customer has no successful charges.',
        expect: ['canceled'],
        async run(ctx) {
          await jumpPast(ctx, trialEnd(ctx));
        },
        verify: nothingCharged,
      });
    }
    return steps;
  },
};

export = scenario;
