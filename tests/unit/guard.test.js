'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { assertTestModeKey, assertNotLive, TestModeRequiredError } = require('../../lib/guard');
const { createKit } = require('../../lib/kit');
const { runScenario } = require('../../lib/runner');
const { main } = require('../../lib/cli');
const { createFakeStripe, makeKit } = require('../helpers/fake-stripe');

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
  } catch (err) {
    assert.match(err.message, /sk_live_/);
    assert.doesNotMatch(err.message, /SuperSecretValue123/);
  }
});

test('createKit refuses a live key before touching an injected client', () => {
  const stripe = createFakeStripe();
  assert.throws(() => createKit({ apiKey: 'sk_live_abc', client: stripe }), TestModeRequiredError);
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
  const stderr = { text: '', write(s) { this.text += s; } };
  const code = await main(['run', 'trial-converts'], {
    env: { STRIPE_TEST_SECRET_KEY: 'sk_live_abc' },
    stdout: { write() {} },
    stderr,
    runScenario: async () => {
      called = true;
    },
  });
  assert.equal(code, 1);
  assert.equal(called, false);
  assert.match(stderr.text, /test mode key/);
});

test('the CLI refuses when no key is set', async () => {
  const stderr = { text: '', write(s) { this.text += s; } };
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
