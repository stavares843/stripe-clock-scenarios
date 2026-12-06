import test = require('node:test');
import assert = require('node:assert/strict');
import { runScenario } from '../../dist/lib/runner';
import { makeKit } from '../helpers/fake-stripe';

const T0 = Date.UTC(2026, 0, 1) / 1000;
const DAY = 86400;

const callNames = (stripe: any) => stripe.calls.map((c: any) => c.name);

/** fail hook that aborts `controller` the first time the call is made, then lets it through. */
function abortOn(controller: any) {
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
  assert.equal(callNames(stripe).filter((n: any) => n === 'testClocks.del').length, 1);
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

test('a split jump does not start its next chunk once the signal has fired', async () => {
  for (const where of ['call', 'kit']) {
    const controller = new AbortController();
    let advances = 0;
    let fired = false;
    const config = {
      readyAfter: 0,
      staleReads: 0,
      maxAdvanceSeconds: 10 * DAY,
      fail: {
        'testClocks.advance': () => {
          advances += 1;
          return null;
        },
        // Fires on the read that sees the first chunk finished, so the wait
        // for that chunk returns normally.
        'testClocks.retrieve': () => {
          if (advances === 1 && !fired) {
            fired = true;
            controller.abort(new Error('stopped'));
          }
          return null;
        },
      },
    };
    const { kit, stripe } = makeKit(config, where === 'kit' ? { signal: controller.signal } : {});
    const clock = await kit.createClock(T0);
    const options = { maxStepSeconds: 10 * DAY, ...(where === 'call' ? { signal: controller.signal } : {}) };
    await assert.rejects(kit.advance(clock, T0 + 25 * DAY, options), /stopped/, where);
    assert.equal(callNames(stripe).filter((n: any) => n === 'testClocks.advance').length, 1, where);
  }
});

test('cleanup still waits for an advancing clock when the kit\'s signal has fired', async () => {
  const controller = new AbortController();
  const { kit, stripe } = makeKit({ readyAfter: 3, staleReads: 0 }, { signal: controller.signal });
  const clock = await kit.createClock(T0);
  await stripe.testHelpers.testClocks.advance(clock.clockId, { frozen_time: T0 + DAY });
  controller.abort(new Error('stopped'));
  const done = await kit.cleanup(clock);
  assert.deepEqual(done, { clockId: clock.clockId, deleted: true });
  assert.equal(callNames(stripe).filter((n: any) => n === 'testClocks.del').length, 1);
});

test('a signal that fires after a step\'s waits stops the run before the next step makes changes', async () => {
  const controller = new AbortController();
  const started: any[] = [];
  // The setup step's last read is the customer; the next step swaps the card.
  const { kit, stripe } = makeKit({ fail: { 'customers.retrieve': abortOn(controller) } });
  await assert.rejects(
    runScenario('renewal-fails', {
      kit,
      startTime: T0,
      signal: controller.signal,
      onProgress: (event) => {
        if (event.type === 'step:start') started.push(event.step.name);
      },
    }),
    /stopped/
  );
  assert.deepEqual(started, ['setup']);
  const attached = stripe.calls.filter((c: any) => c.name === 'paymentMethods.attach').map((c: any) => c.args.token);
  assert.deepEqual(attached, ['pm_card_visa']);
  assert.ok(callNames(stripe).includes('testClocks.del'));
});
