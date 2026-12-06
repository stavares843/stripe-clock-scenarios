'use strict';

const { HOUR, DAY } = require('../time');
const { jump, setupSubscription, currentPeriodEnd, latestInvoice } = require('./helpers');

module.exports = {
  name: 'renewal-fails',
  summary: 'A paying customer\'s card starts failing. The renewal goes past_due, Stripe retries, and the subscription ends canceled or unpaid when dunning runs out.',
  defaults: { retryDays: 5, dunningDays: 21, finalStatus: ['canceled', 'unpaid'] },
  steps(options) {
    return [
      {
        name: 'setup',
        description: 'Customer with pm_card_visa subscribes with no trial. The first invoice is paid.',
        expect: ['active'],
        async run(ctx) {
          await setupSubscription(ctx, { paymentMethod: 'pm_card_visa' });
        },
      },
      {
        name: 'card-starts-failing',
        description: 'The default payment method is swapped to pm_card_chargeCustomerFail. No time passes.',
        expect: ['active'],
        async run(ctx) {
          await ctx.kit.setPaymentMethod(ctx.customer, 'pm_card_chargeCustomerFail');
        },
      },
      {
        name: 'renewal-failed',
        description: 'Two hours after the renewal date: the renewal invoice is charged and fails.',
        expect: ['past_due'],
        async run(ctx) {
          ctx.data.renewalAt = currentPeriodEnd(ctx);
          await jump(ctx, ctx.data.renewalAt + 2 * HOUR);
        },
      },
      {
        name: 'retrying',
        description: `${options.retryDays} days after the renewal: Stripe has retried the charge (attempt_count above 1) and it still fails.`,
        expect: ['past_due'],
        async run(ctx) {
          await jump(ctx, ctx.data.renewalAt + options.retryDays * DAY);
        },
        verify(ctx, subscription) {
          const { invoice, problem } = latestInvoice(subscription);
          if (problem) return problem;
          if (!(invoice.attempt_count > 1)) {
            return `the renewal invoice ${invoice.id} has attempt_count ${invoice.attempt_count}, so Stripe has not retried it yet`;
          }
          return null;
        },
      },
      {
        name: 'dunning-ended',
        description: `${options.dunningDays} days after the renewal: retries are exhausted and the subscription ends.`,
        expect: options.finalStatus,
        async run(ctx) {
          await jump(ctx, ctx.data.renewalAt + options.dunningDays * DAY);
        },
      },
    ];
  },
};
