import test = require('node:test');
import assert = require('node:assert/strict');
import { runScenario } from '../../dist/lib/runner';
import { makeKit, DAY } from '../helpers/fake-stripe';

const T0 = Date.UTC(2026, 0, 1) / 1000;
const CREATES = ['testClocks.create', 'prices.create', 'customers.create', 'paymentMethods.attach', 'subscriptions.create'];

const keyed = (stripe: any) =>
  stripe.calls.filter((c: any) => CREATES.includes(c.name)).map((c: any) => [c.name, c.options && c.options.idempotencyKey]);

test('every create call in a scenario carries an idempotency key built from the run id and step', async () => {
  const { kit, stripe } = makeKit();
  const result = await runScenario('renewal-fails', { kit, startTime: T0, runId: 'run_1' });
  assert.equal(result.runId, 'run_1');
  const p = 'stripe-clock-scenarios:run_1';
  assert.deepEqual(keyed(stripe), [
    ['testClocks.create', `${p}:start:clock`],
    ['prices.create', `${p}:start:price`],
    ['customers.create', `${p}:0-setup:customer`],
    ['paymentMethods.attach', `${p}:0-setup:customer:payment-method`],
    ['subscriptions.create', `${p}:0-setup:subscription`],
    ['paymentMethods.attach', `${p}:1-card-starts-failing:payment-method`],
  ]);
});

test('the same run id gives the same keys, and a new run gets a new random run id', async () => {
  const a = makeKit();
  const b = makeKit();
  const c = makeKit();
  await runScenario('trial-converts', { kit: a.kit, startTime: T0, runId: 'same' });
  await runScenario('trial-converts', { kit: b.kit, startTime: T0, runId: 'same' });
  const third = await runScenario('trial-converts', { kit: c.kit, startTime: T0 });
  assert.deepEqual(keyed(a.stripe), keyed(b.stripe));
  assert.match(third.runId, /^[0-9a-f-]{36}$/);
  assert.ok(keyed(c.stripe).every(([, key]: any) => key.includes(third.runId)));
  const keys = keyed(a.stripe).map(([, key]: any) => key);
  assert.equal(new Set(keys).size, keys.length, 'no two creates share a key');
});

test('a create retried with the same key returns the first object instead of a duplicate', async () => {
  const { kit, stripe } = makeKit();
  const clock = await kit.createClock(T0, { idempotencyKey: 'k:clock' });
  const again = await kit.createClock(T0, { idempotencyKey: 'k:clock' });
  assert.equal(again.clockId, clock.clockId);
  const first = await kit.createCustomerOnClock(clock, { idempotencyKey: 'k:customer' });
  const second = await kit.createCustomerOnClock(clock, { idempotencyKey: 'k:customer' });
  assert.equal(second.customerId, first.customerId);
  assert.equal(second.paymentMethodId, first.paymentMethodId);
  assert.equal(stripe.state.customers.size, 1);
  assert.equal(stripe.state.clocks.size, 1);
  const price = await kit.ensurePrice({ idempotencyKey: 'k:price' });
  const sub1 = await kit.subscribe(first, price, { trialDays: 7, idempotencyKey: 'k:sub' });
  const sub2 = await kit.subscribe(first, price, { trialDays: 7, idempotencyKey: 'k:sub' });
  assert.equal(sub2.subscriptionId, sub1.subscriptionId);
  assert.equal(stripe.state.subs.size, 1);
  assert.equal(stripe.state.prices.size, 1);
});

test('primitives send no idempotency key unless given one', async () => {
  const { kit, stripe } = makeKit();
  const clock = await kit.createClock(T0);
  await kit.createCustomerOnClock(clock);
  assert.deepEqual(keyed(stripe).map(([, key]: any) => key), [undefined, undefined, undefined]);
  await kit.advance(clock, T0 + DAY);
});

test('a bad idempotency key or run id is refused before any request', async () => {
  const { kit, stripe } = makeKit();
  await assert.rejects(kit.createClock(T0, { idempotencyKey: '' }), /idempotencyKey must be/);
  await assert.rejects(kit.createClock(T0, { idempotencyKey: 'x'.repeat(256) }), /idempotencyKey must be/);
  await assert.rejects(runScenario('trial-converts', { kit, runId: 'has spaces' }), /runId must be/);
  assert.equal(stripe.calls.length, 0);
});
