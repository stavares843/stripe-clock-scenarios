import test = require('node:test');
import assert = require('node:assert/strict');
import { TimeoutError, ClockFailedError } from '../../dist/lib/kit';
import { makeKit, DAY } from '../helpers/fake-stripe';

const T0 = Date.UTC(2026, 0, 1) / 1000;

test('advance calls Stripe once and polls until the clock is ready', async () => {
  const { kit, stripe } = makeKit({ readyAfter: 3 });
  const clock = await kit.createClock(T0);
  const result = await kit.advance(clock, T0 + 5 * DAY);

  assert.equal(result.status, 'ready');
  assert.equal(result.frozenTime, T0 + 5 * DAY);
  assert.equal(result.clockId, clock.clockId);
  assert.equal(result.jumps, 1);
  const names = stripe.calls.map((c: any) => c.name);
  assert.equal(names.filter((n: any) => n === 'testClocks.advance').length, 1);
  // one retrieve before advancing, one stale "ready" read at the old time,
  // 3 while advancing and 1 that sees ready
  assert.equal(names.filter((n: any) => n === 'testClocks.retrieve').length, 6);
});

test('advance sleeps between polls using the configured interval', async () => {
  const { kit, time } = makeKit({ readyAfter: 4, staleReads: 0 }, { pollIntervalMs: 500 });
  const clock = await kit.createClock(T0);
  const before = time.now();
  await kit.advance(clock, T0 + DAY);
  assert.equal(time.now() - before, 4 * 500);
});

test('advance accepts a Date, unix seconds or a raw clock id', async () => {
  const { kit } = makeKit();
  const clock = await kit.createClock(new Date(T0 * 1000));
  let r = await kit.advance(clock.clockId, new Date((T0 + DAY) * 1000));
  assert.equal(r.frozenTime, T0 + DAY);
  r = await kit.advance(clock.clock, T0 + 2 * DAY);
  assert.equal(r.frozenTime, T0 + 2 * DAY);
});

test('advance times out with a TimeoutError naming the clock and its last status', async () => {
  const { kit } = makeKit({ neverReady: true });
  const clock = await kit.createClock(T0);
  await assert.rejects(kit.advance(clock, T0 + DAY, { timeoutMs: 10000, intervalMs: 1000 }), (err) => {
    assert.ok(err instanceof TimeoutError);
    assert.match(err.message, new RegExp(clock.clockId));
    assert.match(err.message, /advancing/);
    return true;
  });
});

test('advance fails fast on internal_failure', async () => {
  const { kit } = makeKit({ clockFailure: true, readyAfter: 1 });
  const clock = await kit.createClock(T0);
  await assert.rejects(kit.advance(clock, T0 + DAY), ClockFailedError);
});

test('advance refuses to move a clock backwards without calling Stripe', async () => {
  const { kit, stripe } = makeKit();
  const clock = await kit.createClock(T0);
  await assert.rejects(kit.advance(clock, T0 - DAY), RangeError);
  assert.equal(stripe.calls.filter((c: any) => c.name === 'testClocks.advance').length, 0);
});

test('advance to the current time is a no-op', async () => {
  const { kit, stripe } = makeKit();
  const clock = await kit.createClock(T0);
  const r = await kit.advance(clock, T0);
  assert.equal(r.jumps, 0);
  assert.equal(stripe.calls.filter((c: any) => c.name === 'testClocks.advance').length, 0);
});

test('maxStepSeconds splits a long jump into several advances, each waited on', async () => {
  const { kit, stripe } = makeKit({ maxAdvanceSeconds: 10 * DAY });
  const clock = await kit.createClock(T0);
  const r = await kit.advance(clock, T0 + 25 * DAY, { maxStepSeconds: 10 * DAY });
  assert.equal(r.jumps, 3);
  const targets = stripe.calls.filter((c: any) => c.name === 'testClocks.advance').map((c: any) => c.args.frozen_time);
  assert.deepEqual(targets, [T0 + 10 * DAY, T0 + 20 * DAY, T0 + 25 * DAY]);
});

test('advance waits for a clock that is still advancing before jumping again', async () => {
  const { kit, stripe } = makeKit({ readyAfter: 2, staleReads: 0 });
  const clock = await kit.createClock(T0);
  await stripe.testHelpers.testClocks.advance(clock.clockId, { frozen_time: T0 + DAY });
  // Stripe refuses a second advance while the first is running.
  await assert.rejects(stripe.testHelpers.testClocks.advance(clock.clockId, { frozen_time: T0 + 2 * DAY }), /advancing/);
  const r = await kit.advance(clock, T0 + 2 * DAY);
  assert.equal(r.frozenTime, T0 + 2 * DAY);
  assert.equal(stripe.calls.filter((c: any) => c.name === 'testClocks.advance').length, 3);
});

test('a ready read that still shows the old time is not taken as the end of the advance', async () => {
  const { kit, stripe } = makeKit({ readyAfter: 1, staleReads: 3 });
  const clock = await kit.createClock(T0);
  const r = await kit.advance(clock, T0 + DAY);
  assert.equal(r.frozenTime, T0 + DAY);
  assert.equal(r.clock.frozen_time, T0 + DAY);
  // the clock really is ready afterwards, so a second advance is accepted
  await kit.advance(clock, T0 + 2 * DAY);
  assert.equal(stripe.calls.filter((c: any) => c.name === 'testClocks.advance').length, 2);
});

test('the clock keeps its old frozen_time until the advance is done', async () => {
  const { kit, stripe } = makeKit({ readyAfter: 2, staleReads: 0 });
  const clock = await kit.createClock(T0);
  await stripe.testHelpers.testClocks.advance(clock.clockId, { frozen_time: T0 + DAY });
  const mid = await stripe.testHelpers.testClocks.retrieve(clock.clockId);
  assert.equal(mid.status, 'advancing');
  assert.equal(mid.frozen_time, T0);
});

test('waitForSubscriptionStatus resolves on any of the expected statuses', async () => {
  const { kit } = makeKit();
  const clock = await kit.createClock(T0);
  const customer = await kit.createCustomerOnClock(clock);
  const price = await kit.ensurePrice();
  const sub = await kit.subscribe(customer, price, { trialDays: 7 });
  const got = await kit.waitForSubscriptionStatus(sub, ['active', 'trialing']);
  assert.equal(got.status, 'trialing');
});

test('waitForSubscriptionStatus times out with the last seen status', async () => {
  const { kit } = makeKit();
  const clock = await kit.createClock(T0);
  const customer = await kit.createCustomerOnClock(clock);
  const price = await kit.ensurePrice();
  const sub = await kit.subscribe(customer, price, { trialDays: 7 });
  await assert.rejects(kit.waitForSubscriptionStatus(sub.subscriptionId, 'active', { timeoutMs: 5000 }), (err) => {
    assert.ok(err instanceof TimeoutError);
    assert.match(err.message, /last status: trialing/);
    return true;
  });
});

test('primitives return the ids they created', async () => {
  const { kit } = makeKit();
  const clock = await kit.createClock(T0);
  assert.match(clock.clockId, /^clock_/);
  const customer = await kit.createCustomerOnClock(clock, { paymentMethod: 'pm_card_visa' });
  assert.equal(customer.clockId, clock.clockId);
  assert.match(customer.customerId, /^cus_/);
  assert.match(customer.paymentMethodId, /^pm_/);
  const price = await kit.ensurePrice();
  assert.match(price.priceId, /^price_/);
  assert.match(price.productId, /^prod_/);
  assert.equal(price.created, true);
  const sub = await kit.subscribe(customer, price);
  assert.match(sub.subscriptionId, /^sub_/);
  assert.equal(sub.customerId, customer.customerId);
  assert.equal(sub.priceId, price.priceId);
  const deleted = await kit.cleanup(clock);
  assert.deepEqual(deleted, { clockId: clock.clockId, deleted: true });
});

test('createCustomerOnClock attaches the test token and makes it the default', async () => {
  const { kit, stripe } = makeKit();
  const clock = await kit.createClock(T0);
  const customer = await kit.createCustomerOnClock(clock, { paymentMethod: 'pm_card_chargeCustomerFail' });
  const attach = stripe.calls.find((c: any) => c.name === 'paymentMethods.attach');
  assert.equal(attach.args.token, 'pm_card_chargeCustomerFail');
  const update = stripe.calls.find((c: any) => c.name === 'customers.update');
  assert.equal(update.args.invoice_settings.default_payment_method, customer.paymentMethodId);
  const create = stripe.calls.find((c: any) => c.name === 'customers.create');
  assert.equal(create.args.test_clock, clock.clockId);
});

test('createCustomerOnClock with paymentMethod: null skips the card', async () => {
  const { kit, stripe } = makeKit();
  const clock = await kit.createClock(T0);
  const customer = await kit.createCustomerOnClock(clock, { paymentMethod: null });
  assert.equal(customer.paymentMethodId, null);
  assert.equal(stripe.calls.filter((c: any) => c.name === 'paymentMethods.attach').length, 0);
});

test('subscribe passes trial_period_days or an explicit trial_end', async () => {
  const { kit, stripe } = makeKit();
  const clock = await kit.createClock(T0);
  const customer = await kit.createCustomerOnClock(clock);
  await kit.subscribe(customer, 'price_x', { trialDays: 14 });
  await kit.subscribe(customer, 'price_x', { trialEnd: T0 + 3 * DAY });
  const creates = stripe.calls.filter((c: any) => c.name === 'subscriptions.create').map((c: any) => c.args);
  assert.equal(creates[0].trial_period_days, 14);
  assert.equal(creates[1].trial_end, T0 + 3 * DAY);
  assert.equal(creates[1].trial_period_days, undefined);
});

test('cleanup treats an already deleted clock as done', async () => {
  const { kit } = makeKit();
  const clock = await kit.createClock(T0);
  await kit.cleanup(clock);
  const again = await kit.cleanup(clock);
  assert.equal(again.alreadyGone, true);
});

test('cleanup waits for an advancing clock to be ready before deleting it', async () => {
  const { kit, stripe } = makeKit({ readyAfter: 3, staleReads: 0 });
  const clock = await kit.createClock(T0);
  await stripe.testHelpers.testClocks.advance(clock.clockId, { frozen_time: T0 + DAY });
  const done = await kit.cleanup(clock);
  assert.deepEqual(done, { clockId: clock.clockId, deleted: true });
  assert.equal(stripe.calls.filter((c: any) => c.name === 'testClocks.del').length, 1);
});

test('cleanup retries a failed delete', async () => {
  let failures = 2;
  const { kit, stripe } = makeKit({
    fail: { 'testClocks.del': () => (failures-- > 0 ? new Error('lock timeout') : null) },
  });
  const clock = await kit.createClock(T0);
  const done = await kit.cleanup(clock);
  assert.equal(done.deleted, true);
  assert.equal(stripe.calls.filter((c: any) => c.name === 'testClocks.del').length, 3);
});

test('cleanup gives up after three failed deletes and throws the last error', async () => {
  const { kit, stripe } = makeKit({ fail: { 'testClocks.del': new Error('network down') } });
  const clock = await kit.createClock(T0);
  await assert.rejects(kit.cleanup(clock), /network down/);
  assert.equal(stripe.calls.filter((c: any) => c.name === 'testClocks.del').length, 3);
});
