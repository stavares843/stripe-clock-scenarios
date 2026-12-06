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

test('sweep removes leftovers from earlier runs and reports them', async () => {
  const { runScenario } = require('../../lib/runner');
  const { kit, stripe } = makeKit();
  const left = await runScenario('trial-converts', { kit, startTime: Date.UTC(2026, 0, 1) / 1000, keep: true });
  const out = sink();
  const code = await main(['sweep'], { env: { STRIPE_TEST_SECRET_KEY: 'sk_test_x' }, stdout: out, stderr: sink(), kit });
  assert.equal(code, 0);
  assert.match(out.text, new RegExp(`Did delete 1 test clock\\(s\\): ${left.ids.clockId}`));
  assert.match(out.text, /Did archive 1 price/);
  assert.ok(stripe.state.clocks.get(left.ids.clockId).deleted);
});

test('sweep --dry-run --json --older-than passes options and prints JSON', async () => {
  let got;
  const out = sink();
  const code = await main(['sweep', '--dry-run', '--json', '--older-than', '90'], {
    env: { STRIPE_TEST_SECRET_KEY: 'sk_test_x' },
    stdout: out,
    stderr: sink(),
    sweep: async (options) => {
      got = options;
      return { dryRun: true, clocks: ['clock_1'], prices: [], products: [], errors: [] };
    },
  });
  assert.equal(code, 0);
  assert.equal(got.olderThanSeconds, 5400);
  assert.equal(got.dryRun, true);
  assert.equal(got.apiKey, 'sk_test_x');
  assert.deepEqual(JSON.parse(out.text).clocks, ['clock_1']);
});

test('sweep exits 1 when something could not be removed, and 2 on a bad --older-than', async () => {
  const err = sink();
  const code = await main(['sweep'], {
    env: { STRIPE_TEST_SECRET_KEY: 'sk_test_x' },
    stdout: sink(),
    stderr: err,
    sweep: async () => ({ dryRun: false, clocks: ['clock_1'], prices: [], products: [], errors: [{ what: 'test clock', id: 'clock_1', message: 'busy' }] }),
  });
  assert.equal(code, 1);
  assert.match(err.text, /could not remove test clock clock_1: busy/);
  for (const bad of ['-1', 'abc', '']) {
    assert.equal(await main(['sweep', '--older-than', bad], { env: { STRIPE_TEST_SECRET_KEY: 'sk_test_x' }, stdout: sink(), stderr: sink() }), 2);
  }
  assert.equal(await main(['sweep'], { env: { STRIPE_TEST_SECRET_KEY: 'sk_live_x' }, stdout: sink(), stderr: sink() }), 1);
});
