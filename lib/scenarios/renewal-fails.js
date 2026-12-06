'use strict';

const { HOUR, DAY, iso } = require('../time');
const { jump, setupSubscription, currentPeriodEnd, latestInvoice } = require('./helpers');

const END_STATUSES = ['canceled', 'unpaid', 'paused', 'past_due'];

/** The subscription's latest invoice, read fresh, or null when it cannot be expanded. */
async function renewalInvoice(ctx) {
  const sub = await ctx.stripe.subscriptions.retrieve(ctx.subscription.subscriptionId, { expand: ['latest_invoice'] });
  const invoice = sub.latest_invoice;
  return invoice && typeof invoice === 'object' ? invoice : null;
}

function wholeDays(value, name) {
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`${name} must be a whole number of days, 1 or more. Got ${String(value)}.`);
  }
}

/** Checks the options and returns finalStatus as an array. */
function checkOptions(options) {
  wholeDays(options.retryDays, 'retryDays');
  wholeDays(options.dunningDays, 'dunningDays');
  if (options.retryDays > options.dunningDays) {
    throw new Error(`retryDays (${options.retryDays}) cannot be more than dunningDays (${options.dunningDays}).`);
  }
  const finalStatus = Array.isArray(options.finalStatus) ? options.finalStatus : [options.finalStatus];
  const bad = finalStatus.filter((s) => !END_STATUSES.includes(s));
  if (finalStatus.length === 0 || bad.length) {
    throw new Error(`finalStatus must be one or more of ${END_STATUSES.join(', ')}. Got ${JSON.stringify(options.finalStatus)}.`);
  }
  return finalStatus;
}

module.exports = {
  END_STATUSES,
  name: 'renewal-fails',
  summary: 'A paying customer\'s card starts failing. The renewal goes past_due, Stripe retries, and the subscription ends canceled, unpaid or paused when dunning runs out.',
  defaults: { retryDays: 5, dunningDays: 21, finalStatus: ['canceled', 'unpaid', 'paused'] },
  steps(options) {
    const finalStatus = checkOptions(options);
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
          await ctx.kit.setPaymentMethod(ctx.customer, 'pm_card_chargeCustomerFail', {
            idempotencyKey: ctx.idempotencyKey('payment-method'),
          });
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
        description: `Follows the renewal invoice's next_payment_attempt to 2 hours after Stripe's first retry (at most ${options.dunningDays} days after the renewal). The retry has been made (attempt_count above 1) and it still fails.`,
        expect: ['past_due'],
        async run(ctx) {
          const limit = ctx.data.renewalAt + options.dunningDays * DAY;
          const invoice = await renewalInvoice(ctx);
          const next = invoice ? invoice.next_payment_attempt : undefined;
          if (next === null) {
            throw new Error(
              `Stripe has no retry scheduled for the renewal invoice ${invoice.id} (next_payment_attempt is null). ` +
                'Check that retries are turned on under Billing, "Manage failed payments".'
            );
          }
          if (typeof next !== 'number') {
            // No retry schedule to read: fall back to the fixed day count.
            await jump(ctx, Math.max(ctx.data.renewalAt + options.retryDays * DAY, ctx.clock.frozenTime));
            return;
          }
          if (next > limit) {
            throw new Error(
              `Stripe plans the first retry at ${iso(next)}, later than dunningDays (${options.dunningDays}) after the renewal. ` +
                'Raise dunningDays to cover your retry schedule.'
            );
          }
          ctx.data.firstRetryAt = next;
          await jump(ctx, Math.max(next + 2 * HOUR, ctx.clock.frozenTime));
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
        expect: finalStatus,
        async run(ctx) {
          const limit = ctx.data.renewalAt + options.dunningDays * DAY;
          // Each pass jumps to Stripe's next scheduled retry. Bounded so a
          // schedule that keeps moving cannot loop forever.
          for (let pass = 0; pass < 50; pass += 1) {
            const invoice = await renewalInvoice(ctx);
            const next = invoice ? invoice.next_payment_attempt : undefined;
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
