import { DAY, iso } from '../time';
import { onTimeout } from '../kit';
import { END_STATUSES, isOneOf } from '../constants';
import { jump, jumpPast, setupStep, currentPeriodEnd, cycleInvoice, failedChargesOnInvoice } from './helpers';
import type { Invoice, ScenarioContext, StepDefinition } from '../types';

/** Read by id: with a short interval, latest_invoice moves on while the renewal is still retried. */
function renewalInvoice(ctx: ScenarioContext): Promise<Invoice> {
  return ctx.stripe.invoices.retrieve(ctx.data.renewalInvoiceId);
}

function wholeDays(value: unknown, name: string): void {
  if (!Number.isInteger(value) || (value as number) < 1) {
    throw new Error(`${name} must be a whole number of days, 1 or more. Got ${String(value)}.`);
  }
}

function statusList(value: unknown, name: string): string[] {
  const list = Array.isArray(value) ? value : [value];
  if (list.length === 0 || list.some((s) => typeof s !== 'string' || s.length === 0)) {
    throw new Error(`${name} must be one or more subscription statuses. Got ${JSON.stringify(value)}.`);
  }
  return list as string[];
}

/** Checks the options and returns finalStatus and retryingStatus as arrays. */
function checkOptions(options: Record<string, any>): { finalStatus: string[]; retryingStatus: string[] } {
  wholeDays(options.retryDays, 'retryDays');
  wholeDays(options.dunningDays, 'dunningDays');
  if (options.retryDays > options.dunningDays) {
    throw new Error(`retryDays (${options.retryDays}) cannot be more than dunningDays (${options.dunningDays}).`);
  }
  const finalStatus: unknown[] = Array.isArray(options.finalStatus) ? options.finalStatus : [options.finalStatus];
  if (finalStatus.length === 0 || !finalStatus.every((s) => isOneOf(END_STATUSES, s))) {
    throw new Error(`finalStatus must be one or more of ${END_STATUSES.join(', ')}. Got ${JSON.stringify(options.finalStatus)}.`);
  }
  const retryingStatus = statusList(options.retryingStatus, 'retryingStatus');
  return { finalStatus: finalStatus as string[], retryingStatus };
}

/**
 * The renewal invoice once next_payment_attempt is past the clock. Stripe can still report the retry
 * it just ran, so that is polled; a value that never moves would leave the dunning loop in place.
 */
async function renewalInvoiceAhead(ctx: ScenarioContext): Promise<Invoice> {
  const ahead = (invoice: Invoice) => typeof invoice.next_payment_attempt !== 'number' || invoice.next_payment_attempt > ctx.clock!.frozenTime;
  let invoice = await renewalInvoice(ctx);
  if (ahead(invoice)) return invoice;
  const polled = ctx.kit.pollUntil(
    async () => {
      invoice = await renewalInvoice(ctx);
      return ahead(invoice) ? invoice : null;
    },
    {
      timeoutMs: ctx.timeouts.statusMs,
      intervalMs: ctx.kit.settings.pollIntervalMs,
      signal: ctx.signal,
      describe: () => `invoice ${invoice.id} to schedule a retry after the clock`,
    }
  );
  return onTimeout(polled, () => new Error(
    `The renewal invoice ${invoice.id} still has next_payment_attempt ${iso(invoice.next_payment_attempt as number)}, ` +
      `not after the clock's ${iso(ctx.clock!.frozenTime)}, and it did not move on within ${ctx.timeouts.statusMs}ms. ` +
      'Jumping to it would not move the clock, so the step stops here.'
  ));
}

/** The latest a retry may be scheduled: dunningDays after the renewal. */
function dunningLimit(ctx: ScenarioContext): number {
  return ctx.data.renewalAt + (ctx.options.dunningDays as number) * DAY;
}

type NextRetry =
  | { kind: 'exhausted'; invoice: Invoice }
  | { kind: 'unscheduled'; invoice: Invoice }
  | { kind: 'at'; at: number; invoice: Invoice };

/** Reads the renewal invoice's next retry: none left, none to read, or a time within dunningDays. */
async function nextRetry(ctx: ScenarioContext, { first }: { first: boolean }): Promise<NextRetry> {
  const invoice = await renewalInvoiceAhead(ctx);
  const next = invoice.next_payment_attempt;
  if (next === null) return { kind: 'exhausted', invoice };
  if (typeof next !== 'number') return { kind: 'unscheduled', invoice };
  if (next > dunningLimit(ctx)) {
    throw new Error(
      `Stripe plans ${first ? 'the first retry' : 'another retry'} at ${iso(next)}, later than dunningDays (${ctx.options.dunningDays}) after the renewal. ` +
        'Raise dunningDays to cover your retry schedule.'
    );
  }
  return { kind: 'at', at: next, invoice };
}

/** Jumps past up to `passes` scheduled retries, and returns the last read; bounded so a moving schedule cannot loop forever. */
async function followRetries(ctx: ScenarioContext, { passes, first }: { passes: number; first: boolean }): Promise<NextRetry> {
  let last = await nextRetry(ctx, { first });
  for (let pass = 1; last.kind === 'at'; pass += 1) {
    // renewalInvoiceAhead made sure the retry is after the clock, so every pass moves it.
    await jumpPast(ctx, last.at);
    if (pass === passes) break;
    last = await nextRetry(ctx, { first: false });
  }
  return last;
}

const scenario = {
  name: 'renewal-fails',
  summary: 'A paying customer\'s card starts failing. The renewal goes past_due, Stripe retries, and the subscription ends canceled, unpaid or paused when dunning runs out.',
  defaults: { retryDays: 5, dunningDays: 21, retryingStatus: ['past_due'], finalStatus: ['canceled', 'unpaid', 'paused'] },
  steps(options: Record<string, any>): StepDefinition[] {
    const { finalStatus, retryingStatus } = checkOptions(options);
    return [
      setupStep({ paymentMethod: 'pm_card_visa', expect: ['active'], outcome: 'The first invoice is paid.' }),
      {
        name: 'card-starts-failing',
        description: 'The default payment method is swapped to pm_card_chargeCustomerFail. No time passes.',
        expect: ['active'],
        async run(ctx) {
          await ctx.kit.setPaymentMethod(ctx.customer!, 'pm_card_chargeCustomerFail', {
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
          await jumpPast(ctx, ctx.data.renewalAt);
        },
        verify(ctx, subscription) {
          const { invoice, problem } = cycleInvoice(subscription, 'the subscription_cycle renewal');
          if (problem !== undefined) return problem;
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
          const result = await followRetries(ctx, { passes: 1, first: true });
          if (result.kind === 'exhausted') {
            throw new Error(
              `Stripe has no retry scheduled for the renewal invoice ${result.invoice.id} (next_payment_attempt is null). ` +
                'Check that retries are turned on under Billing, "Manage failed payments".'
            );
          }
          if (result.kind === 'unscheduled') {
            // No retry schedule to read: fall back to the fixed day count.
            await jump(ctx, Math.max(ctx.data.renewalAt + options.retryDays * DAY, ctx.clock!.frozenTime));
          } else {
            ctx.data.firstRetryAt = result.at;
          }
        },
        async verify(ctx) {
          const invoice = await renewalInvoice(ctx);
          if (!((invoice.attempt_count ?? 0) > 1)) {
            return `the renewal invoice ${invoice.id} has attempt_count ${invoice.attempt_count}, so Stripe has not retried it yet`;
          }
          // attempt_count also counts retries scheduled but not charged; a real retry is a second failed charge.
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
          const result = await followRetries(ctx, { passes: 50, first: false });
          if (result.kind === 'exhausted') {
            ctx.data.retriesEndedAt = ctx.clock!.frozenTime;
          } else if (result.kind === 'unscheduled') {
            // No retry schedule to read: fall back to the fixed day count.
            const limit = dunningLimit(ctx);
            if (limit > ctx.clock!.frozenTime) await jump(ctx, limit);
          } else {
            throw new Error('The renewal invoice still has a next_payment_attempt after 50 retries.');
          }
        },
      },
    ];
  },
};

export = scenario;
