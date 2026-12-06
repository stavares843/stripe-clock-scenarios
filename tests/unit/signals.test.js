'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { runScenario } = require('../../lib/runner');
const { makeKit } = require('../helpers/fake-stripe');

const T0 = Date.UTC(2026, 0, 1) / 1000;
const DAY = 86400;

const callNames = (stripe) => stripe.calls.map((c) => c.name);

/** fail hook that aborts `controller` the first time the call is made, then lets it through. */
function abortOn(controller) {
  let fired = false;
  return () => {
    if (!fired) {
      fired = true;
      controller.abort(new Error('stopped'));
    }
    return null;
  };
}

test('cleanup waits as long as an advance may take, not only cleanupWaitMs', async () => {
  // The clock needs 6 polls (6 seconds) to finish; cleanupWaitMs is 3 seconds
  // but an advance is allowed 10.
  const { kit, stripe } = makeKit({ readyAfter: 6, staleReads: 0 }, { cleanupWaitMs: 3000, advanceTimeoutMs: 10000 });
  const clock = await kit.createClock(T0);
  await stripe.testHelpers.testClocks.advance(clock.clockId, { frozen_time: T0 + DAY });
  const done = await kit.cleanup(clock);
  assert.deepEqual(done, { clockId: clock.clockId, deleted: true });
  assert.equal(callNames(stripe).filter((n) => n === 'testClocks.del').length, 1);
});

test('an explicit cleanup timeoutMs is used as given', async () => {
  const { kit, stripe } = makeKit({ readyAfter: 6, staleReads: 0 }, { cleanupWaitMs: 3000, advanceTimeoutMs: 10000 });
  const clock = await kit.createClock(T0);
  await stripe.testHelpers.testClocks.advance(clock.clockId, { frozen_time: T0 + DAY });
  await assert.rejects(kit.cleanup(clock, { timeoutMs: 2000 }), /advancing/);
});

test('a run stopped mid jump waits up to the run\'s advanceTimeoutMs before deleting the clock', async () => {
  const controller = new AbortController();
  // The kit's own timeouts are short; the run allows each advance 10 seconds.
  const { kit, stripe } = makeKit(
    { readyAfter: 6, staleReads: 0, fail: { 'testClocks.advance': abortOn(controller) } },
    { cleanupWaitMs: 2000, advanceTimeoutMs: 2000 }
  );
  await assert.rejects(
    runScenario('trial-converts', { kit, startTime: T0, signal: controller.signal, advanceTimeoutMs: 10000 }),
    (err) => {
      assert.match(err.message, /stopped/);
      assert.equal(err.result.cleanedUp, true);
      assert.equal(err.cleanupErrors, undefined);
      return true;
    }
  );
  assert.ok(stripe.state.clocks.get([...stripe.state.clocks.keys()][0]).deleted);
});

test('a signal that fires while the clock is created stops the run before the price', async () => {
  const controller = new AbortController();
  const { kit, stripe } = makeKit({ fail: { 'testClocks.create': abortOn(controller) } });
  await assert.rejects(runScenario('trial-converts', { kit, startTime: T0, signal: controller.signal }), /stopped/);
  const names = callNames(stripe);
  assert.ok(!names.includes('prices.create'));
  assert.ok(!names.includes('prices.retrieve'));
  assert.ok(names.includes('testClocks.del'));
});
