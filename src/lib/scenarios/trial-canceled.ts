import { HOUR, DAY } from '../time';
import { jump, setupSubscription, succeededCharges } from './helpers';
import type { ScenarioContext, StepDefinition } from '../types';

async function nothingCharged(ctx: ScenarioContext): Promise<string | null> {
  const charged = await succeededCharges(ctx);
  if (charged.length) return `expected no successful charges, found ${charged.map((c) => c.id).join(', ')}`;
  return null;
}

const scenario = {
  name: 'trial-canceled',
  summary: 'The customer cancels during the trial. By default the cancel takes effect when the trial ends, and nothing is charged.',
  defaults: { trialDays: 7, immediate: false },
  steps(options: Record<string, any>): StepDefinition[] {
    const steps: StepDefinition[] = [
      {
        name: 'setup',
        description: `Customer with pm_card_visa subscribes with a ${options.trialDays} day trial.`,
        expect: ['trialing'],
        async run(ctx) {
          await setupSubscription(ctx, { paymentMethod: 'pm_card_visa', trialDays: options.trialDays });
        },
      },
      {
        name: 'cancel-requested',
        description: options.immediate
          ? 'Halfway through the trial the subscription is canceled immediately. The customer has no successful charges.'
          : 'Halfway through the trial the customer cancels (cancel_at_period_end: true).',
        expect: options.immediate ? ['canceled'] : ['trialing'],
        async run(ctx) {
          const sub = ctx.subscription!.subscription;
          const halfway = Math.max(HOUR, Math.floor((options.trialDays * DAY) / 2));
          await jump(ctx, Math.min(sub.trial_end! - HOUR, ctx.clock!.frozenTime + halfway));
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
          await jump(ctx, ctx.subscription!.subscription.trial_end! + 2 * HOUR);
        },
        verify: nothingCharged,
      });
    }
    return steps;
  },
};

export = scenario;
