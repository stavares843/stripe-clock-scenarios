import test = require('node:test');
import assert = require('node:assert/strict');
import { pollUntil, createKit, TimeoutError } from '../../dist/lib/kit';
import { fakeTime, createFakeStripe, TEST_KEY, makeKit } from '../helpers/fake-stripe';

test('pollUntil times out with the default timeout when none is given', async () => {
  const time = fakeTime();
  let calls = 0;
  await assert.rejects(
    pollUntil(async () => {
      calls += 1;
      return false;
    }, { sleep: time.sleep, now: time.now }),
    (err) => {
      assert.ok(err instanceof TimeoutError);
      assert.match(err.message, /30000ms/);
      return true;
    }
  );
  // default interval of 1000ms over the 30000ms default timeout
  assert.equal(calls, 31);
});

test('pollUntil treats undefined options as missing and uses the defaults', async () => {
  const time = fakeTime();
  await assert.rejects(
    pollUntil(async () => false, { timeoutMs: undefined, intervalMs: undefined, sleep: time.sleep, now: time.now }),
    TimeoutError
  );
});

for (const [label, value] of [['NaN', NaN], ['Infinity', Infinity], ['zero', 0], ['negative', -5], ['a string', '100'], ['null', null]]) {
  test(`pollUntil rejects ${label} for timeoutMs and intervalMs without calling check`, async () => {
    let called = false;
    const check = async () => {
      called = true;
      return true;
    };
    await assert.rejects(pollUntil(check, { timeoutMs: value as number }), RangeError);
    await assert.rejects(pollUntil(check, { intervalMs: value as number }), RangeError);
    assert.equal(called, false);
  });
}

test('createKit ignores undefined timing options instead of overriding the defaults', async () => {
  const { kit } = makeKit({ neverReady: true }, { advanceTimeoutMs: undefined, pollIntervalMs: undefined, statusTimeoutMs: undefined });
  assert.equal(kit.settings.advanceTimeoutMs, 120000);
  assert.equal(kit.settings.pollIntervalMs, 2000);
  const clock = await kit.createClock(Date.UTC(2026, 0, 1) / 1000);
  await assert.rejects(kit.advance(clock, Date.UTC(2026, 0, 2) / 1000, { timeoutMs: undefined }), /Timed out after 120000ms/);
});

test('createKit rejects timing options that are not finite and positive', () => {
  for (const name of ['advanceTimeoutMs', 'statusTimeoutMs', 'pollIntervalMs']) {
    assert.throws(() => createKit({ apiKey: TEST_KEY, client: createFakeStripe(), [name]: NaN }), RangeError);
    assert.throws(() => createKit({ apiKey: TEST_KEY, client: createFakeStripe(), [name]: 0 }), RangeError);
  }
});
