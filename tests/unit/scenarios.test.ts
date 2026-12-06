import test = require('node:test');
import assert = require('node:assert/strict');
import { runScenario, listScenarios } from '../../dist/lib/runner';
import { makeKit, DAY } from '../helpers/fake-stripe';
import { scenarios } from '../../dist/lib/scenarios';
import type { ScenarioName } from '../../dist/lib/types';

const T0 = Date.UTC(2026, 0, 1) / 1000;
const HOUR = 3600;

async function run(name: any, options = {}, config = {}) {
  const { kit, stripe } = makeKit(config);
  const seen: any[] = [];
  const result = await runScenario(name, {
    kit,
    startTime: T0,
    ...options,
    onStep: async (args) => {
      seen.push(args);
    },
  });
  return { result, seen, stripe };
}

const names = (seen: any) => seen.map((s: any) => s.step.name);
const statuses = (seen: any) => seen.map((s: any) => s.subscription && s.subscription.status);

test('lists the four scenarios', () => {
  assert.deepEqual(
    listScenarios().map((s) => s.name),
    ['trial-converts', 'trial-canceled', 'renewal-fails', 'dispute']
  );
});

test('trial-converts runs its steps in order with the expected statuses and times', async () => {
  const { result, seen } = await run('trial-converts');
  assert.deepEqual(names(seen), ['setup', 'trial-will-end', 'trial-ended', 'renewed']);
  assert.deepEqual(statuses(seen), ['trialing', 'trialing', 'active', 'active']);
  assert.deepEqual(
    seen.map((s) => s.step.frozenTime),
    [T0, T0 + 5 * DAY, T0 + 7 * DAY + 2 * HOUR, T0 + 37 * DAY + 2 * HOUR]
  );
  assert.deepEqual(result.timeline.map((t) => t.name), names(seen));
  assert.equal(result.cleanedUp, true);
});

test('trial-converts skips trial-will-end for a trial of 3 days or less', async () => {
  const { seen } = await run('trial-converts', { trialDays: 3 });
  assert.deepEqual(names(seen), ['setup', 'trial-ended', 'renewed']);
});

test('an explicit trialDays: undefined keeps the scenario default', async () => {
  const { seen } = await run('trial-converts', { trialDays: undefined });
  assert.deepEqual(names(seen), ['setup', 'trial-will-end', 'trial-ended', 'renewed']);
  assert.equal(seen[1].step.frozenTime, T0 + 5 * DAY);
});

test('an explicit retryDays: undefined keeps the scenario default', async () => {
  const { seen } = await run('renewal-fails', { retryDays: undefined });
  assert.deepEqual(names(seen), ['setup', 'card-starts-failing', 'renewal-failed', 'retrying', 'dunning-ended']);
});

test('trial-canceled cancels at trial end by default', async () => {
  const { seen, stripe } = await run('trial-canceled');
  assert.deepEqual(names(seen), ['setup', 'cancel-requested', 'trial-ended']);
  assert.deepEqual(statuses(seen), ['trialing', 'trialing', 'canceled']);
  const update = stripe.calls.find((c: any) => c.name === 'subscriptions.update');
  assert.equal(update.args.cancel_at_period_end, true);
  assert.equal(seen[1].step.frozenTime, T0 + 3.5 * DAY);
});

test('trial-canceled with immediate: true cancels on the spot', async () => {
  const { seen, stripe } = await run('trial-canceled', { immediate: true });
  assert.deepEqual(names(seen), ['setup', 'cancel-requested']);
  assert.deepEqual(statuses(seen), ['trialing', 'canceled']);
  assert.ok(stripe.calls.some((c: any) => c.name === 'subscriptions.cancel'));
});

test('renewal-fails goes active, past_due, past_due, canceled', async () => {
  const { seen, stripe } = await run('renewal-fails');
  assert.deepEqual(names(seen), ['setup', 'card-starts-failing', 'renewal-failed', 'retrying', 'dunning-ended']);
  assert.deepEqual(statuses(seen), ['active', 'active', 'past_due', 'past_due', 'canceled']);
  const attached = stripe.calls.filter((c: any) => c.name === 'paymentMethods.attach').map((c: any) => c.args.token);
  assert.deepEqual(attached, ['pm_card_visa', 'pm_card_chargeCustomerFail']);
  // the card swap happens without moving the clock
  assert.equal(seen[1].step.frozenTime, T0);
  assert.equal(seen[2].step.frozenTime, T0 + 30 * DAY + 2 * HOUR);
  // the fake retries every 2 days for 14 days; the step stops 2 hours after the last one
  assert.equal(seen[4].step.frozenTime, T0 + 44 * DAY + 2 * HOUR);
  assert.equal(seen[4].subscription.latest_invoice.next_payment_attempt, null);
  assert.equal(seen[4].data.retriesEndedAt, T0 + 44 * DAY + 2 * HOUR);
});

test('renewal-fails follows next_payment_attempt one retry at a time', async () => {
  const { stripe, seen } = await run('renewal-fails');
  const targets = stripe.calls.filter((c: any) => c.name === 'testClocks.advance').map((c: any) => c.args.frozen_time);
  const renewal = T0 + 30 * DAY;
  assert.deepEqual(targets, [
    renewal + 2 * HOUR,
    // retrying lands 2 hours after the first retry, then dunning follows the
    // rest the fake schedules at 4, 6, 8, 10, 12 and 14 days
    ...[2, 4, 6, 8, 10, 12, 14].map((d) => renewal + d * DAY + 2 * HOUR),
  ]);
  assert.equal(seen[3].data.firstRetryAt, renewal + 2 * DAY);
});

test('renewal-fails: a first retry later than retryDays is followed, not failed', async () => {
  // Smart Retries can put the first retry after day 5. The fake retries every 7 days here.
  const { seen } = await run('renewal-fails', {}, { retryEvery: 7 * DAY });
  const renewal = T0 + 30 * DAY;
  assert.deepEqual(statuses(seen), ['active', 'active', 'past_due', 'past_due', 'canceled']);
  assert.equal(seen[3].step.frozenTime, renewal + 7 * DAY + 2 * HOUR);
  assert.equal(seen[3].subscription.latest_invoice.attempt_count, 2);
});

test('renewal-fails: no retry scheduled fails the retrying step with a clear message', async () => {
  const { kit, stripe } = makeKit({ retryEvery: 30 * DAY });
  await assert.rejects(runScenario('renewal-fails', { kit, startTime: T0 }), (err) => {
    assert.equal(err.step.name, 'retrying');
    assert.match(err.message, /no retry scheduled .*next_payment_attempt is null/);
    return true;
  });
  assert.ok(stripe.calls.some((c: any) => c.name === 'testClocks.del'));
});

test('renewal-fails: a first retry later than dunningDays fails the retrying step', async () => {
  const { kit } = makeKit({ retryEvery: 7 * DAY });
  await assert.rejects(runScenario('renewal-fails', { kit, startTime: T0, retryDays: 5, dunningDays: 6 }), (err) => {
    assert.equal(err.step.name, 'retrying');
    assert.match(err.message, /first retry at .* later than dunningDays \(6\)/);
    return true;
  });
});

test('renewal-fails ends past_due when the account leaves it past due', async () => {
  const { seen } = await run('renewal-fails', { finalStatus: ['past_due'] }, { dunningEndStatus: 'past_due' });
  assert.equal(statuses(seen).at(-1), 'past_due');
  assert.equal(seen[4].subscription.latest_invoice.next_payment_attempt, null);
});

test('renewal-fails accepts finalStatus as a single string', async () => {
  const { seen } = await run('renewal-fails', { finalStatus: 'past_due' }, { dunningEndStatus: 'past_due' });
  assert.equal(statuses(seen).at(-1), 'past_due');
});

for (const [options, pattern] of <[Record<string, unknown>, RegExp][]>[
  [{ finalStatus: ['deleted'] }, /finalStatus must be one or more of canceled, unpaid, paused, past_due/],
  [{ finalStatus: [] }, /finalStatus must be one or more/],
  [{ retryDays: 0 }, /retryDays must be a whole number of days/],
  [{ dunningDays: 2.5 }, /dunningDays must be a whole number of days/],
  [{ retryingStatus: [] }, /retryingStatus must be one or more subscription statuses/],
  [{ retryDays: 10, dunningDays: 7 }, /retryDays \(10\) cannot be more than dunningDays \(7\)/],
]) {
  test(`renewal-fails rejects ${JSON.stringify(options)} before calling Stripe`, async () => {
    const { kit, stripe } = makeKit();
    await assert.rejects(runScenario('renewal-fails', { kit, startTime: T0, ...options }), pattern);
    assert.equal(stripe.calls.length, 0);
  });
}

test('renewal-fails falls back to dunningDays when there is no next_payment_attempt to read', async () => {
  const { seen } = await run('renewal-fails', {}, { hideNextPaymentAttempt: true });
  assert.equal(seen[4].step.frozenTime, T0 + 51 * DAY);
  assert.equal(seen[4].subscription.status, 'canceled');
});

test('renewal-fails stops with a clear error when retries run past dunningDays', async () => {
  const { kit, stripe } = makeKit();
  await assert.rejects(runScenario('renewal-fails', { kit, startTime: T0, dunningDays: 10 }), (err) => {
    assert.equal(err.step.name, 'dunning-ended');
    assert.match(err.message, /later than dunningDays \(10\)/);
    return true;
  });
  assert.ok(stripe.calls.some((c: any) => c.name === 'testClocks.del'));
});

test('renewal-fails accepts paused as the end of dunning', async () => {
  const { seen } = await run('renewal-fails', {}, { dunningEndStatus: 'paused' });
  assert.equal(statuses(seen).at(-1), 'paused');
});

test('renewal-fails accepts unpaid as the end of dunning', async () => {
  const { seen } = await run('renewal-fails', {}, { dunningEndStatus: 'unpaid' });
  assert.equal(statuses(seen).at(-1), 'unpaid');
});

test('dispute finds the dispute and passes it to onStep', async () => {
  const { seen, stripe } = await run('dispute');
  assert.deepEqual(names(seen), ['setup', 'dispute-opened']);
  assert.equal(seen[1].data.dispute.status, 'needs_response');
  assert.ok(seen[1].data.chargeId);
  const attached = stripe.calls.filter((c: any) => c.name === 'paymentMethods.attach').map((c: any) => c.args.token);
  assert.deepEqual(attached, ['pm_card_createDispute']);
});

test('dispute with evidence closes the dispute', async () => {
  const won = await run('dispute', { evidence: 'winning_evidence' });
  assert.deepEqual(names(won.seen), ['setup', 'dispute-opened', 'dispute-closed']);
  assert.equal(won.seen[2].data.dispute.status, 'won');
  const lost = await run('dispute', { evidence: 'losing_evidence' });
  assert.equal(lost.seen[2].data.dispute.status, 'lost');
});

test('dispute rejects unknown evidence values before calling Stripe', async () => {
  const { kit, stripe } = makeKit();
  // @ts-expect-error not an evidence value
  await assert.rejects(runScenario('dispute', { kit, evidence: 'please_win' }), /evidence must be one of/);
  assert.equal(stripe.calls.length, 0);
});

test('onStep gets clock, customer, subscription, stripe and ids after every step', async () => {
  const { seen, stripe, result } = await run('trial-converts');
  for (const args of seen) {
    assert.equal(args.stripe, stripe);
    assert.equal(args.clock.id, result.ids.clockId);
    assert.equal(args.customer.id, result.ids.customerId);
    assert.equal(args.subscription.id, result.ids.subscriptionId);
    assert.equal(args.ids.priceId, result.ids.priceId);
    assert.equal(args.clock.frozen_time, args.step.frozenTime);
  }
});

test('onStep is awaited before the next time jump', async () => {
  const { kit, stripe } = makeKit();
  const order: any[] = [];
  await runScenario('trial-converts', {
    kit,
    startTime: T0,
    onStep: async ({ step }) => {
      const advancesSoFar = stripe.calls.filter((c: any) => c.name === 'testClocks.advance').length;
      await new Promise((r) => setImmediate(r));
      order.push([step.name, advancesSoFar]);
    },
  });
  assert.deepEqual(order, [
    ['setup', 0],
    ['trial-will-end', 1],
    ['trial-ended', 2],
    ['renewed', 3],
  ]);
});

test('the Stripe calls happen in scenario order and end with cleanup', async () => {
  const { stripe } = await run('trial-converts');
  const writes = stripe.calls
    .map((c: any) => c.name)
    .filter((n: any) => !n.endsWith('.retrieve'));
  assert.deepEqual(writes, [
    'testClocks.list',
    'testClocks.create',
    'prices.create',
    'customers.create',
    'paymentMethods.attach',
    'paymentMethods.update',
    'customers.update',
    'subscriptions.create',
    'testClocks.advance',
    'testClocks.advance',
    'testClocks.advance',
    'testClocks.del',
    'prices.update',
    'products.update',
  ]);
});

test('your own price is used as is and never archived', async () => {
  const myPrice = { id: 'price_pro_monthly', object: 'price', livemode: false, product: 'prod_pro', recurring: { interval: 'month' } };
  const { stripe, result } = await run('trial-converts', { price: 'price_pro_monthly' }, { prices: { price_pro_monthly: myPrice } });
  const names = stripe.calls.map((c: any) => c.name);
  assert.ok(!names.includes('prices.create'));
  assert.ok(!names.includes('prices.update'));
  assert.ok(!names.includes('products.update'));
  assert.equal(result.ids.priceId, 'price_pro_monthly');
  assert.equal(stripe.calls.find((c: any) => c.name === 'subscriptions.create').args.items[0].price, 'price_pro_monthly');
});

test('a one-time price is refused', async () => {
  const oneTime = { id: 'price_once', object: 'price', livemode: false, product: 'prod_x', recurring: null };
  const { kit } = makeKit({ prices: { price_once: oneTime } });
  await assert.rejects(runScenario('trial-converts', { kit, price: 'price_once' }), /not a recurring price/);
});

test('jumps are split to stay within two billing intervals of the price', async () => {
  const weekly = { id: 'price_weekly', object: 'price', livemode: false, product: 'prod_w', recurring: { interval: 'week', interval_count: 1 } };
  const { stripe } = await run('renewal-fails', { price: 'price_weekly' }, { prices: { price_weekly: weekly }, maxAdvanceSeconds: 14 * DAY });
  const advances = stripe.calls.filter((c: any) => c.name === 'testClocks.advance');
  let prev = T0;
  for (const a of advances) {
    assert.ok(a.args.frozen_time - prev <= 14 * DAY, 'each jump is at most two weeks');
    prev = a.args.frozen_time;
  }
});

test('unknown scenario names are rejected with the list of valid ones', async () => {
  const { kit } = makeKit();
  // @ts-expect-error not a scenario
  await assert.rejects(runScenario('trial-explodes', { kit }), /Available: trial-converts, trial-canceled, renewal-fails, dispute/);
});


test('trial-converts: renewed sees a new, paid subscription_cycle invoice', async () => {
  const { seen } = await run('trial-converts');
  const byName = Object.fromEntries(seen.map((s) => [s.step.name, s.subscription.latest_invoice]));
  assert.equal(byName['trial-ended'].status, 'paid');
  assert.equal(byName['trial-ended'].amount_due, 1500);
  assert.notEqual(byName.renewed.id, byName['trial-ended'].id);
  assert.equal(byName.renewed.billing_reason, 'subscription_cycle');
  assert.equal(byName.renewed.status, 'paid');
});

/** Runs trial-converts against a fake with `config` and expects step `stepName` to fail its check with `pattern`. */
async function expectCheckFailure(config: any, stepName: any, pattern: any) {
  const { kit, stripe } = makeKit(config);
  await assert.rejects(runScenario('trial-converts', { kit, startTime: T0, statusTimeoutMs: 3000 }), (err) => {
    assert.equal(err.step.name, stepName);
    assert.match(err.message, pattern);
    return true;
  });
  assert.ok(stripe.calls.some((c: any) => c.name === 'testClocks.del'));
}

const TRIAL_END = T0 + 7 * DAY;
/** latestInvoiceView hook: changes the expanded latest_invoice only once the clock is past `after`. */
const latestAfter = (after: any, patch: any) => (view: any, t: any) => (t > after ? { ...view, ...patch } : view);

test('trial-converts: trial-ended refuses the $0 invoice from the start of the trial', async () => {
  // Stripe has not made the trial-end invoice yet, so latest_invoice is still
  // the paid $0 subscription_create one.
  await expectCheckFailure({ skipTrialEndInvoice: true }, 'trial-ended', /billing_reason subscription_create, expected the subscription_cycle invoice/);
});

test('trial-converts: trial-ended refuses a trial-end invoice with nothing paid', async () => {
  await expectCheckFailure({ latestInvoiceView: latestAfter(TRIAL_END, { amount_paid: 0 }) }, 'trial-ended', /amount_paid 0, expected a charge above 0/);
});

test('trial-converts: trial-ended refuses a paid invoice that is not the subscription_cycle one', async () => {
  await expectCheckFailure(
    { latestInvoiceView: latestAfter(TRIAL_END, { billing_reason: 'subscription_update' }) },
    'trial-ended',
    /billing_reason subscription_update, expected the subscription_cycle invoice/
  );
});

test('trial-converts: renewed refuses a new invoice that is not a subscription_cycle renewal', async () => {
  await expectCheckFailure(
    { latestInvoiceView: latestAfter(TRIAL_END + 30 * DAY, { billing_reason: 'manual' }) },
    'renewed',
    /billing_reason manual, expected subscription_cycle/
  );
});

test('trial-converts: renewed refuses a renewal invoice that is not paid', async () => {
  // The subscription itself stays active; only the invoice is wrong.
  await expectCheckFailure(
    { latestInvoiceView: latestAfter(TRIAL_END + 30 * DAY, { status: 'open' }) },
    'renewed',
    /the renewal invoice in_\S+ is open, expected paid/
  );
});

test('renewal-fails: retrying sees more than one attempt on the renewal invoice', async () => {
  const { seen } = await run('renewal-fails');
  const retrying = seen.find((s) => s.step.name === 'retrying').subscription.latest_invoice;
  assert.ok(retrying.attempt_count > 1);
  assert.equal(retrying.status, 'open');
});

test('renewal-fails: the retrying check fails when no retry has happened yet', async () => {
  // Without a retry schedule to read, the step jumps retryDays. The fake
  // retries every 2 days; one day after the renewal there is one attempt.
  const { kit, stripe } = makeKit({ hideNextPaymentAttempt: true });
  await assert.rejects(runScenario('renewal-fails', { kit, startTime: T0, retryDays: 1, statusTimeoutMs: 3000 }), (err) => {
    assert.equal(err.step.name, 'retrying');
    assert.match(err.message, /check failed: .*attempt_count 1/);
    return true;
  });
  assert.ok(stripe.calls.some((c: any) => c.name === 'testClocks.del'));
});

test('renewal-fails: retrying jumps to the renewal invoice\'s next_payment_attempt, not a fixed retryDays', async () => {
  // A retry 3 days in: a fixed 2 day retryDays would land before it.
  const renewal = T0 + 30 * DAY;
  const { seen } = await run(
    'renewal-fails',
    { retryDays: 2 },
    { nextPaymentAttempt: (computed: any, { invoice, t }: any) => (invoice.created === renewal && t < renewal + 3 * DAY ? renewal + 3 * DAY : computed) }
  );
  const retrying = seen.find((s) => s.step.name === 'retrying');
  assert.equal(retrying.step.frozenTime, renewal + 3 * DAY + 2 * HOUR);
  assert.equal(retrying.data.failedCharges, 2);
});

test('renewal-fails: retrying falls back to retryDays only when next_payment_attempt is missing', async () => {
  const { seen } = await run('renewal-fails', {}, { hideNextPaymentAttempt: true });
  assert.equal(seen.find((s) => s.step.name === 'retrying').step.frozenTime, T0 + 35 * DAY);
});

test('renewal-fails: renewal-failed saves the renewal invoice, and later steps read it by id', async () => {
  const { seen, stripe } = await run('renewal-fails');
  const failed = seen.find((s) => s.step.name === 'renewal-failed');
  assert.equal(failed.data.renewalInvoiceId, failed.subscription.latest_invoice.id);
  const reads = stripe.calls.filter((c: any) => c.name === 'invoices.retrieve').map((c: any) => c.args);
  assert.ok(reads.length > 0);
  assert.deepEqual([...new Set(reads)], [failed.data.renewalInvoiceId]);
});

test('renewal-fails: with a short billing interval dunning still follows the renewal invoice', async () => {
  // 2 day periods: latest_invoice moves on while the renewal is retried, and later invoices
  // report retries past dunningDays, so following latest_invoice would fail the run.
  const renewal = T0 + 2 * DAY;
  const config = {
    periodDays: 2,
    nextPaymentAttempt: (computed: any, { invoice }: any) => (invoice.created !== renewal && computed != null ? computed + 100 * DAY : computed),
  };
  const { seen } = await run('renewal-fails', {}, config);
  const byName = Object.fromEntries(seen.map((s) => [s.step.name, s]));
  const renewalInvoiceId = byName['renewal-failed'].data.renewalInvoiceId;
  assert.equal(renewalInvoiceId, byName['renewal-failed'].subscription.latest_invoice.id);
  assert.notEqual(byName.retrying.subscription.latest_invoice.id, renewalInvoiceId);
  assert.equal(byName.retrying.step.frozenTime, renewal + 2 * DAY + 2 * HOUR);
  assert.equal(byName.retrying.data.failedCharges, 2);
  assert.equal(byName['dunning-ended'].data.retriesEndedAt, renewal + 14 * DAY + 2 * HOUR);
  assert.equal(byName['dunning-ended'].subscription.status, 'canceled');
});

test('renewal-fails: renewal-failed refuses a latest invoice that is not a failed renewal', async () => {
  // The renewal jump is skipped and the status forced, so latest_invoice is
  // still the paid first invoice.
  let forced = false;
  const original = scenarios['renewal-fails'];
  const scenario = {
    ...original,
    steps: (options: any) =>
      original.steps(options).map((def) =>
        def.name === 'renewal-failed'
          ? {
              ...def,
              async run() {
                forced = true;
              },
            }
          : def
      ),
  };
  const { kit, stripe } = makeKit({ subscriptionStatus: () => (forced ? 'past_due' : 'active') });
  await assert.rejects(runScenario(scenario, { kit, startTime: T0, statusTimeoutMs: 3000 }), (err) => {
    assert.equal(err.step.name, 'renewal-failed');
    assert.match(err.message, /billing_reason subscription_create, expected the subscription_cycle renewal/);
    return true;
  });
  assert.ok(stripe.calls.some((c: any) => c.name === 'testClocks.del'));
});

test('renewal-fails: renewal-failed refuses a renewal invoice that is paid', async () => {
  // The subscription is past_due but latest_invoice reads as paid.
  const renewal = T0 + 30 * DAY;
  const { kit, stripe } = makeKit({ latestInvoiceView: (view: any, t: any) => (t > renewal && t < renewal + DAY ? { ...view, status: 'paid' } : view) });
  await assert.rejects(runScenario('renewal-fails', { kit, startTime: T0, statusTimeoutMs: 3000 }), (err) => {
    assert.equal(err.step.name, 'renewal-failed');
    assert.match(err.message, /the renewal invoice in_\S+ is paid, expected it to have failed/);
    return true;
  });
  assert.ok(stripe.calls.some((c: any) => c.name === 'testClocks.del'));
});

test('renewal-fails: retrying fails when attempt_count rises but no retry was charged', async () => {
  const { kit, stripe } = makeKit({ retriesNotCharged: true });
  await assert.rejects(runScenario('renewal-fails', { kit, startTime: T0, statusTimeoutMs: 3000 }), (err) => {
    assert.equal(err.step.name, 'retrying');
    assert.match(err.message, /attempt_count 2 but 1 failed charge\(s\)/);
    return true;
  });
  assert.ok(stripe.calls.some((c: any) => c.name === 'testClocks.del'));
});

test('renewal-fails: failed charges are found through the invoice\'s payment_intent on older API versions', async () => {
  const { seen, stripe } = await run('renewal-fails', {}, { legacyInvoiceApi: true });
  assert.equal(stripe.invoicePayments, undefined);
  assert.equal(seen.find((s) => s.step.name === 'retrying').data.failedCharges, 2);
  assert.equal(statuses(seen).at(-1), 'canceled');
});

test('renewal-fails: retryingStatus sets what renewal-failed and retrying expect', async () => {
  const config = { failedStatus: 'paused', dunningEndStatus: 'paused' };
  const { seen } = await run('renewal-fails', { retryingStatus: ['paused'] }, config);
  assert.deepEqual(statuses(seen), ['active', 'active', 'paused', 'paused', 'paused']);
  const { kit } = makeKit(config);
  await assert.rejects(runScenario('renewal-fails', { kit, startTime: T0, statusTimeoutMs: 3000 }), (err) => {
    assert.equal(err.step.name, 'renewal-failed');
    assert.match(err.message, /expected the subscription to be past_due/);
    return true;
  });
});

test('renewal-fails: a next_payment_attempt that stays at or before the clock stops dunning with a clear error', { timeout: 10000 }, async () => {
  // After the jump to the 4 day retry, Stripe keeps reporting that retry.
  const renewal = T0 + 30 * DAY;
  const stuck = (computed: any, { invoice, t }: any) => (invoice.created === renewal && t >= renewal + 4 * DAY ? renewal + 4 * DAY : computed);
  const { kit, stripe } = makeKit({ nextPaymentAttempt: stuck });
  await assert.rejects(runScenario('renewal-fails', { kit, startTime: T0, statusTimeoutMs: 5000 }), (err) => {
    assert.equal(err.step.name, 'dunning-ended');
    assert.match(err.message, /still has next_payment_attempt 2026-02-04T00:00:00\.000Z, not after the clock's 2026-02-04T02:00:00\.000Z/);
    assert.match(err.message, /would not move the clock/);
    return true;
  });
  const advances = stripe.calls.filter((c: any) => c.name === 'testClocks.advance').map((c: any) => c.args.frozen_time);
  assert.deepEqual(advances, [renewal + 2 * HOUR, renewal + 2 * DAY + 2 * HOUR, renewal + 4 * DAY + 2 * HOUR]);
  // it polled for a while rather than giving up on the first read
  assert.ok(stripe.calls.filter((c: any) => c.name === 'invoices.retrieve').length > 3);
  assert.ok(stripe.calls.some((c: any) => c.name === 'testClocks.del'));
});

test('renewal-fails: a stale next_payment_attempt that catches up is waited for', async () => {
  const renewal = T0 + 30 * DAY;
  let staleReads = 3;
  const lagging = (computed: any, { invoice, t }: any) => {
    if (invoice.created === renewal && t === renewal + 4 * DAY + 2 * HOUR && staleReads > 0) {
      staleReads -= 1;
      return renewal + 4 * DAY;
    }
    return computed;
  };
  const { seen, stripe } = await run('renewal-fails', {}, { nextPaymentAttempt: lagging });
  assert.equal(staleReads, 0);
  assert.equal(seen.at(-1).data.retriesEndedAt, renewal + 14 * DAY + 2 * HOUR);
  const advances = stripe.calls.filter((c: any) => c.name === 'testClocks.advance').map((c: any) => c.args.frozen_time);
  assert.deepEqual(advances, [renewal + 2 * HOUR, ...[2, 4, 6, 8, 10, 12, 14].map((d) => renewal + d * DAY + 2 * HOUR)]);
});

test('renewal-fails: retrying also stops when next_payment_attempt is not after the clock', async () => {
  const renewal = T0 + 30 * DAY;
  const { kit } = makeKit({ nextPaymentAttempt: (computed: any, { invoice }: any) => (invoice.created === renewal ? renewal : computed) });
  await assert.rejects(runScenario('renewal-fails', { kit, startTime: T0, statusTimeoutMs: 3000 }), (err) => {
    assert.equal(err.step.name, 'retrying');
    assert.match(err.message, /would not move the clock/);
    return true;
  });
});

test('the fake yields to the event loop, so a timer can fire during a loop of calls', async () => {
  const { kit, stripe } = makeKit();
  const clock = await kit.createClock(T0);
  let fired = false;
  setTimeout(() => {
    fired = true;
  }, 1);
  for (let i = 0; i < 100000 && !fired; i += 1) await stripe.testHelpers.testClocks.retrieve(clock.clockId);
  assert.equal(fired, true);
});

test('trial-canceled: the check fails when the customer was charged', async () => {
  for (const immediate of [false, true]) {
    const { kit } = makeKit({ trialInvoiceAmount: 900 });
    await assert.rejects(runScenario('trial-canceled', { kit, startTime: T0, immediate, statusTimeoutMs: 3000 }), (err) => {
      assert.equal(err.step.name, immediate ? 'cancel-requested' : 'trial-ended');
      assert.match(err.message, /expected no successful charges, found ch_/);
      return true;
    });
  }
});

test('trial-canceled: the customer has no successful charges at the end', async () => {
  const { seen, stripe } = await run('trial-canceled');
  const last = seen.at(-1);
  const charges = await stripe.charges.list({ customer: last.ids.customerId });
  assert.deepEqual(charges.data, []);
});

/** The scenario with one step's clock jumps turned into no-ops. */
function withoutJump(name: ScenarioName, stepName: string) {
  const original = scenarios[name];
  return {
    ...original,
    steps(options: any) {
      return original.steps(options).map((def: any) => {
        if (def.name !== stepName) return def;
        return {
          ...def,
          run(ctx: any) {
            const noJumpKit = Object.create(ctx.kit, {
              advance: {
                value: async () => ({ ...ctx.clock, jumps: 0 }),
              },
            });
            const proxy = new Proxy(ctx, { get: (target, key) => (key === 'kit' ? noJumpKit : target[key]) });
            return def.run(proxy);
          },
        };
      });
    },
  };
}

const JUMPS_THAT_MATTER: [ScenarioName, string][] = [
  ['trial-converts', 'trial-ended'],
  ['trial-converts', 'renewed'],
  ['trial-canceled', 'trial-ended'],
  ['renewal-fails', 'renewal-failed'],
  ['renewal-fails', 'retrying'],
  ['renewal-fails', 'dunning-ended'],
];

for (const [name, stepName] of JUMPS_THAT_MATTER) {
  test(`${name}: removing the "${stepName}" jump fails that step`, async () => {
    const { kit, stripe } = makeKit();
    await assert.rejects(runScenario(withoutJump(name, stepName), { kit, startTime: T0, statusTimeoutMs: 3000 }), (err) => {
      assert.equal(err.step.name, stepName);
      return true;
    });
    assert.ok(stripe.calls.some((c: any) => c.name === 'testClocks.del'));
  });
}

test('dispute: when no dispute shows up in time, the clock moves a day and the search runs again', async () => {
  const { seen, stripe } = await run('dispute', {}, { disputeAfterSeconds: 3600 });
  assert.deepEqual(names(seen), ['setup', 'dispute-opened']);
  const advances = stripe.calls.filter((c: any) => c.name === 'testClocks.advance').map((c: any) => c.args.frozen_time);
  assert.deepEqual(advances, [T0 + DAY]);
  assert.equal(seen[1].step.frozenTime, T0 + DAY);
  assert.equal(seen[1].data.dispute.reason, 'fraudulent');
  assert.equal(seen[1].data.disputeFallback, true);
  // the first search ran for the whole disputeTimeoutMs before giving up
  const listsBeforeAdvance = stripe.calls.findIndex((c: any) => c.name === 'testClocks.advance');
  assert.ok(stripe.calls.slice(0, listsBeforeAdvance).filter((c: any) => c.name === 'charges.list').length > 1);
});

test('dispute: with no dispute even after the extra day, the step fails and cleans up', async () => {
  const { kit, stripe } = makeKit({ disputeAfterSeconds: 2 * DAY });
  await assert.rejects(runScenario('dispute', { kit, startTime: T0 }), (err) => {
    assert.equal(err.step.name, 'dispute-opened');
    assert.match(err.message, /a dispute on a charge/);
    return true;
  });
  assert.ok(stripe.calls.some((c: any) => c.name === 'testClocks.del'));
});

test('dispute: by default the dispute is found without moving the clock', async () => {
  const { stripe } = await run('dispute');
  assert.equal(stripe.calls.filter((c: any) => c.name === 'testClocks.advance').length, 0);
});

test('dispute: the one day fallback is reported as a notice', async () => {
  const { kit } = makeKit({ disputeAfterSeconds: 3600 });
  const events: any[] = [];
  const result = await runScenario('dispute', { kit, startTime: T0, onProgress: (e) => events.push(e) });
  assert.equal(result.notices.length, 1);
  assert.equal(result.notices[0].step, 'dispute-opened');
  assert.match(result.notices[0].message, /advanced 1 day as a fallback/);
  assert.match(result.notices[0].message, /not guarantee that dispute timing on test clocks follows clock time/);
  const notice = events.find((e) => e.type === 'notice');
  assert.equal(notice.step.name, 'dispute-opened');
});

test('dispute: no notice when the dispute is found right away', async () => {
  const { result, seen } = await run('dispute');
  assert.deepEqual(result.notices, []);
  assert.equal(seen[1].data.disputeFallback, undefined);
});
