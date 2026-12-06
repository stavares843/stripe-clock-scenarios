'use strict';

const { HOUR, DAY, iso } = require('../time');
const { TimeoutError } = require('../kit');
const { jump, setupSubscription, currentPeriodEnd, latestInvoice, failedChargesOnInvoice } = require('./helpers');

// How far past a scheduled retry the clock lands, so Stripe has run it.
const RETRY_MARGIN = 2 * HOUR;

const END_STATUSES = ['canceled', 'unpaid', 'paused', 'past_due'];

/**
 * The renewal invoice saved by the renewal-failed step, read fresh by id.
 * With a short billing interval latest_invoice moves on to the next cycle
 * while the renewal is still being retried, so it is not read here.
 */
function renewalInvoice(ctx) {
  return ctx.stripe.invoices.retrieve(ctx.data.renewalInvoiceId);
}

function wholeDays(value, name) {
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`${name} must be a whole number of days, 1 or more. Got ${String(value)}.`);
  }
}

function statusList(value, name) {
  const list = Array.isArray(value) ? value : [value];
  if (list.length === 0 || list.some((s) => typeof s !== 'string' || s.length === 0)) {
    throw new Error(`${name} must be one or more subscription statuses. Got ${JSON.stringify(value)}.`);
  }
  return list;
}

/** Checks the options and returns finalStatus and retryingStatus as arrays. */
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
  const retryingStatus = statusList(options.retryingStatus, 'retryingStatus');
  return { finalStatus, retryingStatus };
}

/**
 * The renewal invoice, once its next_payment_attempt is after the clock (or
 * not a time at all). Right after a jump Stripe can still report the retry it
 * has just run, so a stale value is polled for up to the status timeout. If it
 * does not move on, this throws: jumping to it would not move the clock, and
 * the dunning loop would spin in place.
 */
async function renewalInvoiceAhead(ctx) {
  const ahead = (invoice) => typeof invoice.next_payment_attempt !== 'number' || invoice.next_payment_attempt > ctx.clock.frozenTime;
  let invoice = await renewalInvoice(ctx);
  if (ahead(invoice)) return invoice;
  const timeoutMs = ctx.options.statusTimeoutMs != null ? ctx.options.statusTimeoutMs : ctx.kit.settings.statusTimeoutMs;
  try {
    return await ctx.kit.pollUntil(
      async () => {
        invoice = await renewalInvoice(ctx);
        return ahead(invoice) ? invoice : null;
      },
      {
        timeoutMs,
        intervalMs: ctx.kit.settings.pollIntervalMs,
        signal: ctx.signal,
        describe: () => `invoice ${invoice.id} to schedule a retry after the clock`,
      }
    );
  } catch (err) {
    if (!(err instanceof TimeoutError)) throw err;
    throw new Error(
      `The renewal invoice ${invoice.id} still has next_payment_attempt ${iso(invoice.next_payment_attempt)}, ` +
        `not after the clock's ${iso(ctx.clock.frozenTime)}, and it did not move on within ${timeoutMs}ms. ` +
        'Jumping to it would not move the clock, so the step stops here.'
    );
  }
}

module.exports = {
  END_STATUSES,
  name: 'renewal-fails',
  summary: 'A paying customer\'s card starts failing. The renewal goes past_due, Stripe retries, and the subscription ends canceled, unpaid or paused when dunning runs out.',
  defaults: { retryDays: 5, dunningDays: 21, retryingStatus: ['past_due'], finalStatus: ['canceled', 'unpaid', 'paused'] },
  steps(options) {
    const { finalStatus, retryingStatus } = checkOptions(options);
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
        expect: retryingStatus,
        async run(ctx) {
          ctx.data.renewalAt = currentPeriodEnd(ctx);
          await jump(ctx, ctx.data.renewalAt + RETRY_MARGIN);
        },
        verify(ctx, subscription) {
          const { invoice, problem } = latestInvoice(subscription);
          if (problem) return problem;
          if (invoice.billing_reason !== 'subscription_cycle') {
            return `the latest invoice ${invoice.id} has billing_reason ${invoice.billing_reason}, expected the subscription_cycle renewal`;
          }
          if (invoice.status === 'paid') return `the renewal invoice ${invoice.id} is paid, expected it to have failed`;
          // Later steps read this invoice by id.
          ctx.data.renewalInvoiceId = invoice.id;
          return null;
        },
      },
      {
        name: 'retrying',
        description: `Follows the renewal invoice's next_payment_attempt to 2 hours after Stripe's first retry (at most ${options.dunningDays} days after the renewal). The retry has been charged (attempt_count above 1 and at least two failed charges) and it still fails.`,
        expect: retryingStatus,
        async run(ctx) {
          const limit = ctx.data.renewalAt + options.dunningDays * DAY;
          const invoice = await renewalInvoiceAhead(ctx);
          const next = invoice.next_payment_attempt;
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
          await jump(ctx, next + RETRY_MARGIN);
        },
        async verify(ctx) {
          const invoice = await renewalInvoice(ctx);
          if (!(invoice.attempt_count > 1)) {
            return `the renewal invoice ${invoice.id} has attempt_count ${invoice.attempt_count}, so Stripe has not retried it yet`;
          }
          // attempt_count also counts retries Stripe scheduled but did not
          // charge, so a real retry is a second failed charge on the invoice.
          const failed = await failedChargesOnInvoice(ctx, invoice);
          if (failed.length < 2) {
            return `the renewal invoice ${invoice.id} has attempt_count ${invoice.attempt_count} but ${failed.length} failed charge(s), so no retry was charged`;
          }
          ctx.data.failedCharges = failed.length;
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
            const invoice = await renewalInvoiceAhead(ctx);
            const next = invoice.next_payment_attempt;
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
            // renewalInvoiceAhead made sure next is after the clock, so every
            // pass moves it forward.
            await jump(ctx, next + RETRY_MARGIN);
          }
          throw new Error('The renewal invoice still has a next_payment_attempt after 50 retries.');
        },
      },
    ];
  },
};
