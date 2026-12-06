'use strict';

const { HOUR, DAY, iso } = require('../time');
const { jump, setupSubscription, currentPeriodEnd, latestInvoice } = require('./helpers');

module.exports = {
  name: 'renewal-fails',
  summary: 'A paying customer\'s card starts failing. The renewal goes past_due, Stripe retries, and the subscription ends canceled, unpaid or paused when dunning runs out.',
  defaults: { retryDays: 5, dunningDays: 21, finalStatus: ['canceled', 'unpaid', 'paused'] },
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
        description: `Follows the renewal invoice's next_payment_attempt until it is null (retries exhausted), at most ${options.dunningDays} days after the renewal, and the subscription ends.`,
        expect: options.finalStatus,
        async run(ctx) {
          const limit = ctx.data.renewalAt + options.dunningDays * DAY;
          const id = ctx.subscription.subscriptionId;
          // Each pass jumps to Stripe's next scheduled retry. Bounded so a
          // schedule that keeps moving cannot loop forever.
          for (let pass = 0; pass < 50; pass += 1) {
            const sub = await ctx.stripe.subscriptions.retrieve(id, { expand: ['latest_invoice'] });
            const invoice = sub.latest_invoice;
            const next = invoice && typeof invoice === 'object' ? invoice.next_payment_attempt : undefined;
            if (next === null) {
              ctx.data.retriesEndedAt = ctx.clock.frozenTime;
              return;
            }
            if (typeof next !== 'number') {
              // No retry schedule to read: fall back to the fixed day count.
              if (limit > ctx.clock.frozenTime) await jump(ctx, limit);
              return;
            }
            if (next > limit) {
              throw new Error(
                `Stripe plans another retry at ${iso(next)}, later than dunningDays (${options.dunningDays}) after the renewal. ` +
                  'Raise dunningDays to cover your retry schedule.'
              );
            }
            await jump(ctx, Math.max(next + 2 * HOUR, ctx.clock.frozenTime));
          }
          throw new Error('The renewal invoice still has a next_payment_attempt after 50 retries.');
        },
      },
    ];
  },
};
