import test = require('node:test');
import assert = require('node:assert/strict');
import { assertTestModeKey, assertNotLive, TestModeRequiredError } from '../../dist/lib/guard';
import { createKit } from '../../dist/lib/kit';
import { runScenario } from '../../dist/lib/runner';
import { main } from '../../dist/lib/cli';
import { createFakeStripe, makeKit } from '../helpers/fake-stripe';
import Stripe = require('stripe');
import util = require('node:util');

test('accepts test mode secret and restricted keys', () => {
  assert.equal(assertTestModeKey('sk_test_abc123'), 'sk_test_abc123');
  assert.equal(assertTestModeKey('rk_test_abc123'), 'rk_test_abc123');
});

const refused = [
  ['live secret key', 'sk_live_abc123'],
  ['live restricted key', 'rk_live_abc123'],
  ['publishable test key', 'pk_test_abc123'],
  ['publishable live key', 'pk_live_abc123'],
  ['webhook secret', 'whsec_abc123'],
  ['uppercase prefix', 'SK_TEST_abc123'],
  ['leading whitespace', ' sk_test_abc123'],
  ['prefix without separator', 'sk_testabc'],
  ['test marker later in the key', 'sk_live_sk_test_abc'],
  ['empty string', ''],
  ['undefined', undefined],
  ['null', null],
  ['number', 42],
  ['object', { key: 'sk_test_abc' }],
];

for (const [label, key] of refused) {
  test(`refuses ${label}`, () => {
    assert.throws(() => assertTestModeKey(key), TestModeRequiredError);
  });
}

test('the refusal message never contains the secret part of the key', () => {
  try {
    assertTestModeKey('sk_live_SuperSecretValue123');
    assert.fail('should have thrown');
  } catch (err: any) {
    assert.match(err.message, /sk_live_/);
    assert.doesNotMatch(err.message, /SuperSecretValue123/);
  }
});

test('createKit refuses a live key before touching an injected client', () => {
  const stripe = createFakeStripe();
  assert.throws(() => createKit({ apiKey: 'sk_live_abc', client: stripe }), TestModeRequiredError);
  // @ts-expect-error apiKey is required
  assert.throws(() => createKit({ client: stripe }), TestModeRequiredError);
  assert.equal(stripe.calls.length, 0);
});

test('runScenario refuses a live key and makes no API calls', async () => {
  const stripe = createFakeStripe();
  await assert.rejects(runScenario('trial-converts', { apiKey: 'sk_live_abc', client: stripe }), TestModeRequiredError);
  assert.equal(stripe.calls.length, 0);
});

test('the CLI refuses a live key with exit code 1', async () => {
  let called = false;
  const stderr = { text: '', write(s: any) { this.text += s; } };
  const code = await main(['run', 'trial-converts'], {
    env: { STRIPE_TEST_SECRET_KEY: 'sk_live_abc' },
    stdout: { write() {} },
    stderr,
    runScenario: async () => {
      called = true;
      return { scenario: 'none', runId: 'run', ids: {}, timeline: [], notices: [], kept: false, cleanedUp: true };
    },
  });
  assert.equal(code, 1);
  assert.equal(called, false);
  assert.match(stderr.text, /test mode key/);
});

test('the CLI refuses when no key is set', async () => {
  const stderr = { text: '', write(s: any) { this.text += s; } };
  const code = await main(['run', 'trial-converts'], { env: {}, stdout: { write() {} }, stderr });
  assert.equal(code, 1);
  assert.match(stderr.text, /STRIPE_TEST_SECRET_KEY/);
});

test('assertNotLive throws on a live mode object and passes test objects through', () => {
  assert.throws(() => assertNotLive({ livemode: true }, 'customer'), TestModeRequiredError);
  const obj = { livemode: false };
  assert.equal(assertNotLive(obj), obj);
});

test('a live mode object coming back from Stripe stops the kit', async () => {
  const { kit } = makeKit({ liveClock: true });
  await assert.rejects(kit.createClock(new Date('2026-01-01T00:00:00Z')), TestModeRequiredError);
});

test('a live key inside an injected stripe-node client is refused before any request', async () => {
  const live = new Stripe('sk_live_abc123');
  assert.throws(() => createKit({ apiKey: 'sk_test_x', client: live }), (err) => {
    assert.ok(err instanceof TestModeRequiredError);
    assert.match(err.message, /"client"/);
    assert.doesNotMatch(err.message, /abc123/);
    return true;
  });
  // A test key inside a real client is accepted.
  assert.ok(createKit({ apiKey: 'sk_test_x', client: new Stripe('sk_test_abc123') }));
});

test('runScenario with a test apiKey and a live client makes no calls', async () => {
  const stripe = createFakeStripe({ authenticatorKey: 'sk_live_abc' });
  await assert.rejects(runScenario('trial-converts', { apiKey: 'sk_test_x', client: stripe }), TestModeRequiredError);
  assert.equal(stripe.calls.length, 0);
});

test('a live key in the older "auth" api field is refused too', () => {
  const stripe = createFakeStripe({ authField: 'Bearer rk_live_abc' });
  assert.throws(() => createKit({ apiKey: 'sk_test_x', client: stripe }), TestModeRequiredError);
  const ok = createFakeStripe({ authField: 'Bearer sk_test_abc' });
  assert.ok(createKit({ apiKey: 'sk_test_x', client: ok }));
});

test('a client whose key cannot be read is probed with a read-only call before any write', async () => {
  const stripe = createFakeStripe({ liveKey: true });
  await assert.rejects(runScenario('trial-converts', { apiKey: 'sk_test_x', client: stripe }), (err) => {
    assert.ok(err instanceof TestModeRequiredError);
    assert.match(err.message, /test clocks/);
    return true;
  });
  assert.deepEqual(stripe.calls.map((c: any) => c.name), ['testClocks.list']);
});

test('every kit primitive that writes runs the probe first', async () => {
  for (const call of [
    (kit: any) => kit.createClock(1767225600),
    (kit: any) => kit.ensurePrice(),
    (kit: any) => kit.createCustomerOnClock('clock_1'),
    (kit: any) => kit.subscribe('cus_1', 'price_1'),
    (kit: any) => kit.setPaymentMethod('cus_1', 'pm_card_visa'),
    (kit: any) => kit.advance('clock_1', 1767225600),
    (kit: any) => kit.archivePrice({ created: true, priceId: 'price_1', productId: 'prod_1' }),
    (kit: any) => kit.cleanup('clock_1'),
  ]) {
    const stripe = createFakeStripe({ liveKey: true });
    const kit = createKit({ apiKey: 'sk_test_x', client: stripe });
    await assert.rejects(call(kit), TestModeRequiredError);
    assert.deepEqual(stripe.calls.map((c: any) => c.name), ['testClocks.list']);
  }
});

test('the probe runs once per kit', async () => {
  const { kit, stripe } = makeKit();
  await kit.createClock(new Date('2026-01-01T00:00:00Z'));
  await kit.createClock(new Date('2026-01-01T00:00:00Z'));
  assert.equal(stripe.calls.filter((c: any) => c.name === 'testClocks.list').length, 1);
});

test('the clock is created before the price, so a refusal leaves no product behind', async () => {
  const { kit, stripe } = makeKit({ fail: { 'testClocks.create': new Error('live mode') } });
  await assert.rejects(runScenario('trial-converts', { kit }), /live mode/);
  assert.ok(!stripe.calls.some((c: any) => c.name === 'prices.create'));
});

test('runScenario refuses a kit that did not come from createKit', async () => {
  const stripe = createFakeStripe();
  const { kit } = makeKit();
  const lookalike = { ...kit, stripe };
  await assert.rejects(runScenario('trial-converts', { kit: lookalike }), TestModeRequiredError);
  // @ts-expect-error a look-alike, not a kit
  await assert.rejects(runScenario('trial-converts', { kit: { stripe } }), TestModeRequiredError);
  assert.equal(stripe.calls.length, 0);
});

test('runScenario probes an injected kit before any write', async () => {
  const stripe = createFakeStripe({ liveKey: true });
  const kit = createKit({ apiKey: 'sk_test_x', client: stripe });
  await assert.rejects(runScenario('trial-converts', { kit }), TestModeRequiredError);
  assert.deepEqual(stripe.calls.map((c: any) => c.name), ['testClocks.list']);
});

test('the kit never prints the key when logged or serialized', () => {
  const secret = 'sk_test_DoNotPrintThisValue123';
  for (const client of [undefined, new Stripe(secret), createFakeStripe({ authenticatorKey: secret })]) {
    const kit = createKit({ apiKey: secret, client });
    assert.ok(kit.stripe, 'the client is still reachable as kit.stripe');
    assert.equal((kit.settings as unknown as Record<string, unknown>).apiKey, undefined);
    assert.equal((kit.settings as unknown as Record<string, unknown>).client, undefined);
    for (const text of [JSON.stringify(kit), util.inspect(kit), util.inspect(kit, { depth: 10 }), util.inspect(kit.settings)]) {
      assert.doesNotMatch(text, /DoNotPrintThisValue123/);
    }
  }
});

test('the probe also reads the balance and refuses unless it says livemode: false', async () => {
  for (const balanceLivemode of [true, undefined, null, 'false']) {
    const stripe = createFakeStripe({ balanceLivemode });
    const kit = createKit({ apiKey: 'sk_test_x', client: stripe });
    await assert.rejects(kit.createClock(1767225600), (err) => {
      assert.ok(err instanceof TestModeRequiredError);
      assert.match(err.message, /balance did not report livemode: false/);
      return true;
    });
    assert.deepEqual(stripe.calls.map((c: any) => c.name), ['testClocks.list', 'balance.retrieve']);
  }
});

test('an empty test clock list is not enough on its own: the balance is checked too', async () => {
  // The list has nothing whose livemode could be read.
  const stripe = createFakeStripe({ balanceLivemode: true });
  assert.deepEqual((await stripe.testHelpers.testClocks.list({ limit: 1 })).data, []);
  stripe.calls.length = 0;
  await assert.rejects(runScenario('trial-converts', { apiKey: 'sk_test_x', client: stripe }), TestModeRequiredError);
  assert.deepEqual(stripe.calls.map((c: any) => c.name), ['testClocks.list', 'balance.retrieve']);
});

test('a balance read that fails is a refusal', async () => {
  const stripe = createFakeStripe({ fail: { 'balance.retrieve': new Error('permission denied') } });
  const kit = createKit({ apiKey: 'rk_test_x', client: stripe });
  await assert.rejects(kit.ensurePrice(), (err) => {
    assert.ok(err instanceof TestModeRequiredError);
    assert.match(err.message, /Could not read the balance.*permission denied/);
    return true;
  });
  assert.ok(!stripe.calls.some((c: any) => c.name === 'prices.create'));
});

test('a live clock in the probe\'s list stops the kit before the balance read or any write', async () => {
  const stripe = createFakeStripe({ liveClock: true });
  await stripe.testHelpers.testClocks.create({ frozen_time: 1767225600, name: 'somebody else' });
  stripe.calls.length = 0;
  const kit = createKit({ apiKey: 'sk_test_x', client: stripe });
  await assert.rejects(kit.createClock(1767225600), (err) => {
    assert.ok(err instanceof TestModeRequiredError);
    assert.match(err.message, /live mode test clock/);
    return true;
  });
  assert.deepEqual(stripe.calls.map((c: any) => c.name), ['testClocks.list']);
});

test('a probe that failed runs again on the next call instead of staying failed', async () => {
  let failures = 1;
  const { kit, stripe } = makeKit({
    fail: { 'testClocks.list': () => (failures-- > 0 ? new Error('connection reset') : null) },
  });
  await assert.rejects(kit.createClock(1767225600), (err) => {
    assert.ok(err instanceof TestModeRequiredError);
    assert.match(err.message, /connection reset/);
    return true;
  });
  assert.ok(!stripe.calls.some((c: any) => c.name === 'testClocks.create'));
  const clock = await kit.createClock(1767225600);
  assert.match(clock.clockId, /^clock_/);
  assert.equal(stripe.calls.filter((c: any) => c.name === 'testClocks.list').length, 2);
  // Once it has passed it is not repeated.
  await kit.createClock(1767225600);
  assert.equal(stripe.calls.filter((c: any) => c.name === 'testClocks.list').length, 2);
});
