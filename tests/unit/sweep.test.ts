import test = require('node:test');
import assert = require('node:assert/strict');
import { runScenario, sweep } from '../../dist/lib/runner';
import { CLOCK_NAME_PREFIX, CREATED_BY, createKit } from '../../dist/lib/kit';
import { TestModeRequiredError } from '../../dist/lib/guard';
import { makeKit, createFakeStripe } from '../helpers/fake-stripe';
import fs = require('node:fs');
import path = require('node:path');

const T0 = Date.UTC(2026, 0, 1) / 1000;
const HOUR_MS = 3600 * 1000;

test('everything the kit creates is tagged', async () => {
  const { kit, stripe } = makeKit();
  await runScenario('trial-converts', { kit, startTime: T0, keep: true, customerMetadata: { created_by: 'someone else', userId: 'u1' } });
  const args = (name: any) => stripe.calls.find((c: any) => c.name === name).args;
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

  const result = await kit.sweep({ olderThanSeconds: 0 });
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
  const again = await kit.sweep({ olderThanSeconds: 0 });
  assert.deepEqual([again.clocks, again.prices, again.products], [[], [], []]);
});

test('sweep with dryRun lists without changing anything', async () => {
  const { kit, stripe } = makeKit();
  const run = await runScenario('trial-converts', { kit, startTime: T0, keep: true });
  const result = await kit.sweep({ olderThanSeconds: 0, dryRun: true });
  assert.equal(result.dryRun, true);
  assert.deepEqual(result.clocks, [run.ids.clockId]);
  assert.ok(!stripe.calls.some((c: any) => ['testClocks.del', 'prices.update', 'products.update'].includes(c.name)));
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
  const result = await kit.sweep({ olderThanSeconds: 0, dryRun: true });
  assert.deepEqual(result.clocks, [clock.clockId]);
  assert.equal(stripe.calls.filter((c: any) => c.name === 'testClocks.list' && c.args.limit === 100).length, 3);
});

test('sweep collects errors and carries on', async () => {
  const { kit } = makeKit({ fail: { 'prices.update': new Error('rate limited') } });
  await runScenario('trial-converts', { kit, startTime: T0, keep: true });
  const result = await kit.sweep({ olderThanSeconds: 0 });
  assert.equal(result.errors.length, 1);
  assert.equal(result.errors[0].what, 'price');
  assert.equal(result.clocks.length, 1);
  assert.equal(result.products.length, 1);
});

test('the sweep function refuses a live key and a client that fails the probe', async () => {
  await assert.rejects(sweep({ apiKey: 'sk_live_x' }), TestModeRequiredError);
  const stripe = createFakeStripe({ liveKey: true });
  await assert.rejects(sweep({ apiKey: 'sk_test_x', client: stripe }), TestModeRequiredError);
  assert.deepEqual(stripe.calls.map((c: any) => c.name), ['testClocks.list']);
  const ok = createFakeStripe();
  const result = await sweep({ kit: createKit({ apiKey: 'sk_test_x', client: ok }) });
  assert.deepEqual(result.clocks, []);
});

test('by default sweep leaves anything younger than an hour alone', async () => {
  const { kit, stripe, time } = makeKit();
  const run = await runScenario('trial-converts', { kit, startTime: T0, keep: true });
  const fresh = await kit.sweep();
  assert.deepEqual([fresh.clocks, fresh.prices, fresh.products], [[], [], []]);
  assert.ok(!stripe.state.clocks.get(run.ids.clockId).deleted);
  await time.sleep(59 * 60 * 1000);
  assert.deepEqual((await kit.sweep({ dryRun: true })).clocks, []);
  await time.sleep(2 * 60 * 1000);
  const old = await kit.sweep();
  assert.deepEqual(old.clocks, [run.ids.clockId]);
  assert.ok(stripe.state.clocks.get(run.ids.clockId).deleted);
});

test('olderThanSeconds: 0 sweeps a run that was created a moment ago', async () => {
  const { kit } = makeKit();
  const run = await runScenario('trial-converts', { kit, startTime: T0, keep: true });
  const result = await kit.sweep({ olderThanSeconds: 0, dryRun: true });
  assert.deepEqual(result.clocks, [run.ids.clockId]);
  assert.deepEqual(result.prices, [run.ids.priceId]);
});

test('an object with no created time is only swept with olderThanSeconds: 0', async () => {
  const { kit, stripe, time } = makeKit();
  const clock = await kit.createClock(T0);
  const price = await kit.ensurePrice();
  delete stripe.state.clocks.get(clock.clockId).created;
  delete stripe.state.prices.get(price.priceId).created;
  delete stripe.state.products.get(price.productId).created;
  await time.sleep(2 * HOUR_MS);
  for (const olderThanSeconds of [undefined, 60, 3600]) {
    const kept = await kit.sweep({ olderThanSeconds, dryRun: true });
    assert.deepEqual([kept.clocks, kept.prices, kept.products], [[], [], []], `olderThanSeconds ${olderThanSeconds}`);
  }
  const all = await kit.sweep({ olderThanSeconds: 0, dryRun: true });
  assert.deepEqual([all.clocks, all.prices, all.products], [[clock.clockId], [price.priceId], [price.productId]]);
});

test('the integration workflow sweeps only what is older than 30 minutes', () => {
  const workflow = fs.readFileSync(path.join(__dirname, '../../.github/workflows/integration.yml'), 'utf8');
  const sweeps = workflow.split('\n').filter((line: any) => /stripe-clock-scenarios\.js sweep/.test(line));
  assert.equal(sweeps.length, 1);
  assert.match(sweeps[0], /sweep --older-than 30\s*$/);
});
