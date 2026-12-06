'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { main } = require('../../lib/cli');
const { makeKit } = require('../helpers/fake-stripe');

function sink() {
  return { text: '', write(s) { this.text += s; } };
}

test('list prints every scenario', async () => {
  const out = sink();
  const code = await main(['list'], { env: {}, stdout: out, stderr: sink() });
  assert.equal(code, 0);
  for (const name of ['trial-converts', 'trial-canceled', 'renewal-fails', 'dispute']) {
    assert.match(out.text, new RegExp(name));
  }
});

test('run maps flags to scenario options', async () => {
  let got;
  const code = await main(
    ['run', 'trial-canceled', '--price', 'price_x', '--trial-days', '14', '--immediate', '--keep', '--timeout', '30', '--start', '2026-03-01T00:00:00Z'],
    {
      env: { STRIPE_TEST_SECRET_KEY: 'sk_test_x' },
      stdout: sink(),
      stderr: sink(),
      runScenario: async (name, options) => {
        got = { name, options };
        return { scenario: name, ids: {}, timeline: [], kept: true };
      },
    }
  );
  assert.equal(code, 0);
  assert.equal(got.name, 'trial-canceled');
  assert.equal(got.options.apiKey, 'sk_test_x');
  assert.equal(got.options.price, 'price_x');
  assert.equal(got.options.trialDays, 14);
  assert.equal(got.options.immediate, true);
  assert.equal(got.options.keep, true);
  assert.equal(got.options.advanceTimeoutMs, 30000);
  assert.equal(got.options.startTime.toISOString(), '2026-03-01T00:00:00.000Z');
});

test('run prints a timeline and exits 0 against a fake Stripe', async () => {
  const { kit } = makeKit();
  const out = sink();
  const code = await main(['run', 'trial-converts', '--start', '2026-01-01T00:00:00Z'], {
    env: { STRIPE_TEST_SECRET_KEY: 'sk_test_x' },
    stdout: out,
    stderr: sink(),
    kit,
  });
  assert.equal(code, 0);
  assert.match(out.text, /- setup:/);
  assert.match(out.text, /clock 2026-01-08T02:00:00.000Z {2}subscription active/);
  assert.match(out.text, /Deleted test clock clock_/);
  assert.match(out.text, /Scenario trial-converts passed/);
});

test('run exits 1 and reports ids when the scenario fails', async () => {
  const err = sink();
  const code = await main(['run', 'trial-converts'], {
    env: { STRIPE_TEST_SECRET_KEY: 'sk_test_x' },
    stdout: sink(),
    stderr: err,
    runScenario: async () => {
      throw Object.assign(new Error('boom'), { result: { ids: { clockId: 'clock_1' } } });
    },
  });
  assert.equal(code, 1);
  assert.match(err.text, /failed: boom/);
  assert.match(err.text, /clock_1/);
});

test('unknown commands and missing scenario names exit 2', async () => {
  assert.equal(await main(['dance'], { env: {}, stdout: sink(), stderr: sink() }), 2);
  assert.equal(await main(['run'], { env: {}, stdout: sink(), stderr: sink() }), 2);
  assert.equal(await main([], { env: {}, stdout: sink(), stderr: sink() }), 2);
  assert.equal(await main(['--help'], { env: {}, stdout: sink(), stderr: sink() }), 0);
});
