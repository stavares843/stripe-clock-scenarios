import test = require('node:test');
import assert = require('node:assert/strict');
import { runScenario, ScenarioRunError, ScenarioStepError } from '../../dist/lib/runner';
import { makeKit } from '../helpers/fake-stripe';

const T0 = Date.UTC(2026, 0, 1) / 1000;

const callNames = (stripe: any) => stripe.calls.map((c: any) => c.name);

test('a throwing onStep still deletes the clock and archives the price', async () => {
  const { kit, stripe } = makeKit();
  const boom = new Error('app did not show the trial banner');
  await assert.rejects(
    runScenario('trial-converts', {
      kit,
      startTime: T0,
      onStep: ({ step }) => {
        if (step.name === 'trial-will-end') throw boom;
      },
    }),
    (err) => {
      assert.ok(err instanceof ScenarioStepError);
      assert.equal(err.step!.name, 'trial-will-end');
      assert.equal(err.cause, boom);
      assert.match(err.message, /trial banner/);
      assert.equal(err.result!.cleanedUp, true);
      return true;
    }
  );
  const names = callNames(stripe);
  assert.ok(names.includes('testClocks.del'));
  assert.ok(names.includes('prices.update'));
  // nothing ran after the failing step
  assert.equal(names.filter((n: any) => n === 'testClocks.advance').length, 1);
});

test('a Stripe error inside a step still cleans up', async () => {
  const { kit, stripe } = makeKit({ fail: { 'subscriptions.create': new Error('card_declined') } });
  await assert.rejects(runScenario('renewal-fails', { kit, startTime: T0 }), /Step "setup" failed: card_declined/);
  assert.ok(callNames(stripe).includes('testClocks.del'));
});

test('a status that never arrives fails the step and cleans up', async () => {
  const { kit, stripe } = makeKit({ subscriptionStatus: () => 'incomplete' });
  await assert.rejects(
    runScenario('trial-converts', { kit, startTime: T0, statusTimeoutMs: 3000 }),
    /Step "setup" expected the subscription to be trialing.*last status: incomplete/
  );
  assert.ok(callNames(stripe).includes('testClocks.del'));
});

test('a clock that never becomes ready fails and cleans up', async () => {
  const { kit, stripe } = makeKit({ neverReady: true });
  await assert.rejects(runScenario('trial-converts', { kit, startTime: T0, advanceTimeoutMs: 5000 }), /Timed out/);
  assert.ok(callNames(stripe).includes('testClocks.del'));
});

test('if cleanup also fails, the original error is thrown with cleanupErrors attached', async () => {
  const delError = new Error('network down');
  const { kit } = makeKit({ fail: { 'testClocks.del': delError } });
  await assert.rejects(
    runScenario('trial-converts', {
      kit,
      startTime: T0,
      onStep: () => {
        throw new Error('assertion in app');
      },
    }),
    (err) => {
      assert.match(err.message, /assertion in app/);
      assert.deepEqual(err.cleanupErrors, [delError]);
      return true;
    }
  );
});

test('archiving still runs when deleting the clock fails', async () => {
  const { kit, stripe } = makeKit({ fail: { 'testClocks.del': new Error('network down') } });
  await assert.rejects(runScenario('trial-converts', { kit, startTime: T0 }), /Scenario passed but cleanup failed: network down/);
  assert.ok(callNames(stripe).includes('prices.update'));
});

test('a failure before the clock exists makes no delete call', async () => {
  const { kit, stripe } = makeKit({ fail: { 'testClocks.create': new Error('rate limited') } });
  await assert.rejects(runScenario('trial-converts', { kit }), /rate limited/);
  assert.ok(!callNames(stripe).includes('testClocks.del'));
});

test('a price failure after the clock exists still deletes the clock', async () => {
  const { kit, stripe } = makeKit({ fail: { 'prices.create': new Error('rate limited') } });
  await assert.rejects(runScenario('trial-converts', { kit }), /rate limited/);
  assert.ok(callNames(stripe).includes('testClocks.del'));
});

test('keep: true leaves the clock and price in place', async () => {
  const { kit, stripe } = makeKit();
  const result = await runScenario('trial-converts', { kit, startTime: T0, keep: true });
  assert.equal(result.kept, true);
  assert.equal(result.cleanedUp, false);
  assert.ok(!callNames(stripe).includes('testClocks.del'));
  assert.ok(!callNames(stripe).includes('prices.update'));
});

test('a stopped run wraps the abort reason instead of changing it', async () => {
  const controller = new AbortController();
  const reason = new Error('stopped');
  const { kit } = makeKit({ fail: { 'prices.create': () => (controller.abort(reason), null) } });
  await assert.rejects(runScenario('trial-converts', { kit, startTime: T0, signal: controller.signal }), (err) => {
    assert.ok(err instanceof ScenarioRunError);
    assert.equal(err.cause, reason);
    assert.match(err.message, /stopped/);
    assert.equal(err.result!.cleanedUp, true);
    return true;
  });
  assert.equal(controller.signal.reason, reason);
  assert.deepEqual(Object.keys(reason), []);
});

test('a failure outside a step leaves the original error untouched and rides on cause', async () => {
  const original = new Error('rate limited');
  const delError = new Error('network down');
  const { kit } = makeKit({ fail: { 'prices.create': original, 'testClocks.del': delError } });
  await assert.rejects(runScenario('trial-converts', { kit, startTime: T0 }), (err) => {
    assert.ok(err instanceof ScenarioRunError);
    assert.ok(!(err instanceof ScenarioStepError));
    assert.equal(err.cause, original);
    assert.deepEqual(err.cleanupErrors, [delError]);
    return true;
  });
  assert.deepEqual(Object.keys(original), []);
});

test('a pass whose cleanup fails throws a ScenarioRunError with the result', async () => {
  const { kit } = makeKit({ fail: { 'testClocks.del': new Error('network down') } });
  await assert.rejects(runScenario('trial-converts', { kit, startTime: T0 }), (err) => {
    assert.ok(err instanceof ScenarioRunError);
    assert.equal(err.result!.scenario, 'trial-converts');
    assert.equal(err.result!.cleanedUp, false);
    return true;
  });
});
