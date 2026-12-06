'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { runScenario, sweep } = require('../../lib/runner');
const { CLOCK_NAME_PREFIX, CREATED_BY, createKit } = require('../../lib/kit');
const { TestModeRequiredError } = require('../../lib/guard');
const { makeKit, createFakeStripe } = require('../helpers/fake-stripe');

const T0 = Date.UTC(2026, 0, 1) / 1000;
const HOUR_MS = 3600 * 1000;

test('everything the kit creates is tagged', async () => {
  const { kit, stripe } = makeKit();
  await runScenario('trial-converts', { kit, startTime: T0, keep: true, customerMetadata: { created_by: 'someone else', userId: 'u1' } });
  const args = (name) => stripe.calls.find((c) => c.name === name).args;
  assert.ok(args('testClocks.create').name.startsWith(CLOCK_NAME_PREFIX));
  assert.equal(args('customers.create').metadata.created_by, CREATED_BY);
  assert.equal(args('customers.create').metadata.userId, 'u1');
  assert.equal(args('subscriptions.create').metadata.created_by, CREATED_BY);
  assert.equal(args('paymentMethods.update').metadata.created_by, CREATED_BY);
  assert.equal(args('prices.create').metadata.created_by, CREATED_BY);
  assert.equal(args('prices.create').product_data.metadata.created_by, CREATED_BY);
});

test('sweep deletes tagged clocks and archives tagged prices and products, and nothing else', async () => {
  const { kit, stripe } = makeKit();
  // Someone else's objects in the same account.
  const theirs = await stripe.testHelpers.testClocks.create({ frozen_time: T0, name: 'checkout tests' });
  const theirPrice = await stripe.prices.create({ recurring: { interval: 'month' }, product_data: { name: 'Team' } });
  // Two runs that were never cleaned up.
  const a = await runScenario('trial-converts', { kit, startTime: T0, keep: true });
  const b = await runScenario('dispute', { kit, startTime: T0, keep: true });

  const result = await kit.sweep();
  assert.deepEqual(result.clocks.sort(), [a.ids.clockId, b.ids.clockId].sort());
  assert.deepEqual(result.prices.sort(), [a.ids.priceId, b.ids.priceId].sort());
  assert.equal(result.products.length, 2);
  assert.deepEqual(result.errors, []);

  assert.ok(stripe.state.clocks.get(a.ids.clockId).deleted);
  assert.ok(stripe.state.clocks.get(b.ids.clockId).deleted);
  assert.ok(!stripe.state.clocks.get(theirs.id).deleted);
  assert.equal(stripe.state.prices.get(a.ids.priceId).active, false);
  assert.equal(stripe.state.prices.get(theirPrice.id).active, true);
  assert.equal(stripe.state.products.get(theirPrice.product).active, true);

  // A second sweep finds nothing.
  const again = await kit.sweep();
  assert.deepEqual([again.clocks, again.prices, again.products], [[], [], []]);
});

test('sweep with dryRun lists without changing anything', async () => {
  const { kit, stripe } = makeKit();
  const run = await runScenario('trial-converts', { kit, startTime: T0, keep: true });
  const result = await kit.sweep({ dryRun: true });
  assert.equal(result.dryRun, true);
  assert.deepEqual(result.clocks, [run.ids.clockId]);
  assert.ok(!stripe.calls.some((c) => ['testClocks.del', 'prices.update', 'products.update'].includes(c.name)));
});

test('sweep leaves objects newer than olderThanSeconds alone', async () => {
  const { kit, time } = makeKit();
  await runScenario('trial-converts', { kit, startTime: T0, keep: true });
  const fresh = await kit.sweep({ olderThanSeconds: 3600, dryRun: true });
  assert.deepEqual([fresh.clocks, fresh.prices, fresh.products], [[], [], []]);
  await time.sleep(2 * HOUR_MS);
  const later = await kit.sweep({ olderThanSeconds: 3600, dryRun: true });
  assert.equal(later.clocks.length, 1);
  assert.equal(later.prices.length, 1);
  await assert.rejects(kit.sweep({ olderThanSeconds: NaN }), RangeError);
});

test('sweep pages through long lists', async () => {
  const { kit, stripe } = makeKit();
  for (let i = 0; i < 230; i += 1) await stripe.testHelpers.testClocks.create({ frozen_time: T0, name: `other ${i}` });
  const clock = await kit.createClock(T0);
  const result = await kit.sweep({ dryRun: true });
  assert.deepEqual(result.clocks, [clock.clockId]);
  assert.equal(stripe.calls.filter((c) => c.name === 'testClocks.list' && c.args.limit === 100).length, 3);
});

test('sweep collects errors and carries on', async () => {
  const { kit } = makeKit({ fail: { 'prices.update': new Error('rate limited') } });
  await runScenario('trial-converts', { kit, startTime: T0, keep: true });
  const result = await kit.sweep();
  assert.equal(result.errors.length, 1);
  assert.equal(result.errors[0].what, 'price');
  assert.equal(result.clocks.length, 1);
  assert.equal(result.products.length, 1);
});

test('the sweep function refuses a live key and a client that fails the probe', async () => {
  await assert.rejects(sweep({ apiKey: 'sk_live_x' }), TestModeRequiredError);
  const stripe = createFakeStripe({ liveKey: true });
  await assert.rejects(sweep({ apiKey: 'sk_test_x', client: stripe }), TestModeRequiredError);
  assert.deepEqual(stripe.calls.map((c) => c.name), ['testClocks.list']);
  const ok = createFakeStripe();
  const result = await sweep({ kit: createKit({ apiKey: 'sk_test_x', client: ok }) });
  assert.deepEqual(result.clocks, []);
});
