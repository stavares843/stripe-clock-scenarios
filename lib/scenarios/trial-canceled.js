'use strict';

const { HOUR, DAY } = require('../time');
const { jump, setupSubscription } = require('./helpers');

module.exports = {
  name: 'trial-canceled',
  summary: 'The customer cancels during the trial. By default the cancel takes effect when the trial ends, and nothing is charged.',
  defaults: { trialDays: 7, immediate: false },
  steps(options) {
    const steps = [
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
          ? 'Halfway through the trial the subscription is canceled immediately.'
          : 'Halfway through the trial the customer cancels (cancel_at_period_end: true).',
        expect: options.immediate ? ['canceled'] : ['trialing'],
        async run(ctx) {
          const sub = ctx.subscription.subscription;
          const halfway = Math.max(HOUR, Math.floor((options.trialDays * DAY) / 2));
          await jump(ctx, Math.min(sub.trial_end - HOUR, ctx.clock.frozenTime + halfway));
          const id = ctx.subscription.subscriptionId;
          const updated = options.immediate
            ? await ctx.stripe.subscriptions.cancel(id)
            : await ctx.stripe.subscriptions.update(id, { cancel_at_period_end: true });
          ctx.subscription = { ...ctx.subscription, subscription: updated, status: updated.status };
        },
      },
    ];
    if (!options.immediate) {
      steps.push({
        name: 'trial-ended',
        description: 'Two hours after the trial ends: the subscription is canceled and no charge was made.',
        expect: ['canceled'],
        async run(ctx) {
          await jump(ctx, ctx.subscription.subscription.trial_end + 2 * HOUR);
        },
      });
    }
    return steps;
  },
};
