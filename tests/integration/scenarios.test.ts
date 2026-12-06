// Real Stripe, through `npm run test:integration` only: skipped unless RUN_STRIPE_INTEGRATION=1,
// so a key that happens to be set never makes `npm test` talk to Stripe.

import test = require('node:test');
import assert = require('node:assert/strict');
import { runScenario, createKit } from '../../dist/lib';

const apiKey = process.env.STRIPE_TEST_SECRET_KEY;
const optedIn = process.env.RUN_STRIPE_INTEGRATION === '1';
if (optedIn && !apiKey) {
  throw new Error('RUN_STRIPE_INTEGRATION=1 but STRIPE_TEST_SECRET_KEY is not set.');
}
const skip = optedIn ? false : 'set RUN_STRIPE_INTEGRATION=1 and STRIPE_TEST_SECRET_KEY to run against Stripe';
const TEN_MINUTES = 10 * 60 * 1000;

test('primitives: clock, customer, subscription, advance, cleanup', { skip, timeout: TEN_MINUTES }, async () => {
  const kit = createKit({ apiKey: apiKey as string });
  const price = await kit.ensurePrice();
  const clock = await kit.createClock(new Date());
  try {
    const customer = await kit.createCustomerOnClock(clock, { paymentMethod: 'pm_card_visa' });
    const sub = await kit.subscribe(customer, price, { trialDays: 7 });
    assert.equal(sub.status, 'trialing');
    const moved = await kit.advance(clock, clock.frozenTime + 8 * 86400);
    assert.equal(moved.status, 'ready');
    await kit.waitForSubscriptionStatus(sub, 'active', { timeoutMs: 60000 });
  } finally {
    const done = await kit.cleanup(clock);
    assert.equal(done.deleted, true);
    await kit.archivePrice(price);
  }
});

test('trial-converts', { skip, timeout: TEN_MINUTES }, async () => {
  const seen: any[] = [];
  const result = await runScenario('trial-converts', { apiKey, onStep: ({ step }) => { seen.push(step.status); } });
  assert.deepEqual(seen, ['trialing', 'trialing', 'active', 'active']);
  assert.equal(result.cleanedUp, true);
});

test('trial-canceled', { skip, timeout: TEN_MINUTES }, async () => {
  const result = await runScenario('trial-canceled', { apiKey });
  assert.equal(result.timeline.at(-1)!.status as string, 'canceled');
});

test('renewal-fails', { skip, timeout: TEN_MINUTES }, async () => {
  const result = await runScenario('renewal-fails', { apiKey });
  assert.deepEqual(result.timeline.slice(0, 4).map((t) => t.status), ['active', 'active', 'past_due', 'past_due']);
  assert.ok(['canceled', 'unpaid', 'paused'].includes(result.timeline.at(-1)!.status as string));
});

test('dispute', { skip, timeout: TEN_MINUTES }, async () => {
  let dispute: any;
  await runScenario('dispute', {
    apiKey,
    evidence: 'losing_evidence',
    onStep: ({ data }) => {
      if (data.dispute) dispute = data.dispute;
    },
  });
  assert.equal(dispute.status, 'lost');
});
