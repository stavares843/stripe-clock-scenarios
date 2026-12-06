'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { runScenario, listScenarios } = require('../../lib/runner');
const { makeKit, DAY } = require('../helpers/fake-stripe');

const T0 = Date.UTC(2026, 0, 1) / 1000;
const HOUR = 3600;

async function run(name, options = {}, config = {}) {
  const { kit, stripe } = makeKit(config);
  const seen = [];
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

const names = (seen) => seen.map((s) => s.step.name);
const statuses = (seen) => seen.map((s) => s.subscription && s.subscription.status);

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

test('trial-canceled cancels at trial end by default', async () => {
  const { seen, stripe } = await run('trial-canceled');
  assert.deepEqual(names(seen), ['setup', 'cancel-requested', 'trial-ended']);
  assert.deepEqual(statuses(seen), ['trialing', 'trialing', 'canceled']);
  const update = stripe.calls.find((c) => c.name === 'subscriptions.update');
  assert.equal(update.args.cancel_at_period_end, true);
  assert.equal(seen[1].step.frozenTime, T0 + 3.5 * DAY);
});

test('trial-canceled with immediate: true cancels on the spot', async () => {
  const { seen, stripe } = await run('trial-canceled', { immediate: true });
  assert.deepEqual(names(seen), ['setup', 'cancel-requested']);
  assert.deepEqual(statuses(seen), ['trialing', 'canceled']);
  assert.ok(stripe.calls.some((c) => c.name === 'subscriptions.cancel'));
});

test('renewal-fails goes active, past_due, past_due, canceled', async () => {
  const { seen, stripe } = await run('renewal-fails');
  assert.deepEqual(names(seen), ['setup', 'card-starts-failing', 'renewal-failed', 'retrying', 'dunning-ended']);
  assert.deepEqual(statuses(seen), ['active', 'active', 'past_due', 'past_due', 'canceled']);
  const attached = stripe.calls.filter((c) => c.name === 'paymentMethods.attach').map((c) => c.args.token);
  assert.deepEqual(attached, ['pm_card_visa', 'pm_card_chargeCustomerFail']);
  // the card swap happens without moving the clock
  assert.equal(seen[1].step.frozenTime, T0);
  assert.equal(seen[2].step.frozenTime, T0 + 30 * DAY + 2 * HOUR);
  assert.equal(seen[4].step.frozenTime, T0 + 51 * DAY);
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
  const attached = stripe.calls.filter((c) => c.name === 'paymentMethods.attach').map((c) => c.args.token);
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
  const order = [];
  await runScenario('trial-converts', {
    kit,
    startTime: T0,
    onStep: async ({ step }) => {
      const advancesSoFar = stripe.calls.filter((c) => c.name === 'testClocks.advance').length;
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
    .map((c) => c.name)
    .filter((n) => !n.endsWith('.retrieve'));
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
  const names = stripe.calls.map((c) => c.name);
  assert.ok(!names.includes('prices.create'));
  assert.ok(!names.includes('prices.update'));
  assert.ok(!names.includes('products.update'));
  assert.equal(result.ids.priceId, 'price_pro_monthly');
  assert.equal(stripe.calls.find((c) => c.name === 'subscriptions.create').args.items[0].price, 'price_pro_monthly');
});

test('a one-time price is refused', async () => {
  const oneTime = { id: 'price_once', object: 'price', livemode: false, product: 'prod_x', recurring: null };
  const { kit } = makeKit({ prices: { price_once: oneTime } });
  await assert.rejects(runScenario('trial-converts', { kit, price: 'price_once' }), /not a recurring price/);
});

test('jumps are split to stay within two billing intervals of the price', async () => {
  const weekly = { id: 'price_weekly', object: 'price', livemode: false, product: 'prod_w', recurring: { interval: 'week', interval_count: 1 } };
  const { stripe } = await run('renewal-fails', { price: 'price_weekly' }, { prices: { price_weekly: weekly }, maxAdvanceSeconds: 14 * DAY });
  const advances = stripe.calls.filter((c) => c.name === 'testClocks.advance');
  let prev = T0;
  for (const a of advances) {
    assert.ok(a.args.frozen_time - prev <= 14 * DAY, 'each jump is at most two weeks');
    prev = a.args.frozen_time;
  }
});

test('unknown scenario names are rejected with the list of valid ones', async () => {
  const { kit } = makeKit();
  await assert.rejects(runScenario('trial-explodes', { kit }), /Available: trial-converts, trial-canceled, renewal-fails, dispute/);
});
