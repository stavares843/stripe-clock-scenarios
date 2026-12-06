'use strict';

const { HOUR, DAY } = require('../time');
const { jump, setupSubscription, currentPeriodEnd } = require('./helpers');

module.exports = {
  name: 'trial-converts',
  summary: 'A trial with a working card ends, the first invoice is paid, and the subscription renews once.',
  defaults: { trialDays: 7 },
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
    ];
    // Stripe sends customer.subscription.trial_will_end three days before the
    // trial ends. For a trial of 3 days or less it fires at creation instead.
    if (options.trialDays > 3) {
      steps.push({
        name: 'trial-will-end',
        description: 'Two days before the trial ends (inside the 3 day trial_will_end window).',
        expect: ['trialing'],
        async run(ctx) {
          await jump(ctx, ctx.subscription.subscription.trial_end - 2 * DAY);
        },
      });
    }
    steps.push(
      {
        name: 'trial-ended',
        description: 'Two hours after the trial ends: the first paid invoice is finalized and charged.',
        expect: ['active'],
        async run(ctx) {
          await jump(ctx, ctx.subscription.subscription.trial_end + 2 * HOUR);
        },
      },
      {
        name: 'renewed',
        description: 'Two hours after the next period starts: the renewal invoice is paid.',
        expect: ['active'],
        async run(ctx) {
          await jump(ctx, currentPeriodEnd(ctx) + 2 * HOUR);
        },
      }
    );
    return steps;
  },
};
