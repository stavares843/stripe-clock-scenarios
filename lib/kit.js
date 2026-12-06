'use strict';

const { assertTestModeKey, assertTestModeClient, assertNotLive, TestModeRequiredError } = require('./guard');
const { HOUR, DAY, toUnix, iso } = require('./time');

const DEFAULTS = {
  pollIntervalMs: 2000,
  advanceTimeoutMs: 120000,
  statusTimeoutMs: 30000,
  cleanupWaitMs: 30000,
};

class TimeoutError extends Error {
  constructor(message) {
    super(message);
    this.name = 'TimeoutError';
  }
}

class ClockFailedError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ClockFailedError';
  }
}

function loadStripe() {
  let mod;
  try {
    mod = require('stripe');
  } catch (err) {
    throw new Error(
      'The "stripe" package is a peer dependency of stripe-clock-scenarios. Install it with: npm install --save-dev stripe'
    );
  }
  return typeof mod === 'function' ? mod : mod.default || mod.Stripe;
}

/** Accepts an id string, a primitive's return value ({ clockId }), or a Stripe object ({ id }). */
function idOf(value, key, what) {
  if (typeof value === 'string' && value.length > 0) return value;
  if (value && typeof value[key] === 'string') return value[key];
  if (value && typeof value.id === 'string') return value.id;
  throw new TypeError(`Expected a ${what} id, a ${what} object, or the result of the primitive that created it`);
}

/** End of the current billing period. Newer API versions moved it onto the subscription items. */
function periodEnd(subscription) {
  if (!subscription) return undefined;
  if (typeof subscription.current_period_end === 'number') return subscription.current_period_end;
  const items = subscription.items && subscription.items.data;
  if (items && items.length) {
    const ends = items.map((i) => i.current_period_end).filter((n) => typeof n === 'number');
    if (ends.length) return Math.min(...ends);
  }
  return undefined;
}

// Everything the kit creates is tagged, so sweep() can find leftovers from a
// run that was killed before it could clean up. Clocks have no metadata, so
// they are tagged by name instead.
const CREATED_BY = 'stripe-clock-scenarios';
const CLOCK_NAME_PREFIX = `${CREATED_BY}: `;
const tag = (metadata) => ({ ...(metadata || {}), created_by: CREATED_BY });

/**
 * Request options carrying an idempotency key, or none. With the same key,
 * Stripe returns the first response instead of creating a second object, so
 * a create that is retried after a dropped connection does not duplicate it.
 */
function requestOptions(idempotencyKey) {
  if (idempotencyKey == null) return [];
  if (typeof idempotencyKey !== 'string' || idempotencyKey.length === 0 || idempotencyKey.length > 255) {
    throw new TypeError('idempotencyKey must be a non-empty string of at most 255 characters');
  }
  return [{ idempotencyKey }];
}

/** A key derived from another one, for a second create inside the same primitive. */
const subKey = (idempotencyKey, suffix) => (idempotencyKey == null ? undefined : `${idempotencyKey}:${suffix}`);

// sweep() leaves anything younger than this alone, so a run still in
// progress in another job keeps its clock.
const DEFAULT_SWEEP_AGE_SECONDS = 3600;

const POLL_DEFAULTS = { timeoutMs: 30000, intervalMs: 1000 };

/** The error a poll or a scenario stops with once its AbortSignal fires. */
function abortError(signal) {
  const reason = signal && signal.reason;
  if (reason instanceof Error) return reason;
  const err = new Error(reason !== undefined ? String(reason) : 'The operation was aborted');
  err.name = 'AbortError';
  return err;
}

function throwIfAborted(signal) {
  if (signal && signal.aborted) throw abortError(signal);
}

/** Resolves with `promise`, or rejects as soon as `signal` aborts. */
function raceAbort(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(abortError(signal));
  let onAbort;
  const aborted = new Promise((_, reject) => {
    onAbort = () => reject(abortError(signal));
    signal.addEventListener('abort', onAbort, { once: true });
  });
  return Promise.race([promise, aborted]).finally(() => signal.removeEventListener('abort', onAbort));
}

/** Copies `obj` without the keys whose value is undefined, so they do not override defaults. */
function definedOnly(obj) {
  const out = {};
  for (const [key, value] of Object.entries(obj || {})) {
    if (value !== undefined) out[key] = value;
  }
  return out;
}

function assertPositiveMs(value, name) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new RangeError(`${name} must be a finite number of milliseconds greater than 0, got ${String(value)}`);
  }
  return value;
}

/**
 * Generic poller: calls `check` until it returns a truthy value, then returns it.
 * Useful for waiting on your own app's state too (a DB row, an API response).
 * `timeoutMs` defaults to 30000 and `intervalMs` to 1000. With `signal` (an
 * AbortSignal) it stops with an AbortError as soon as the signal fires.
 */
async function pollUntil(check, options = {}) {
  const { timeoutMs, intervalMs, sleep, now, describe, signal } = { ...POLL_DEFAULTS, ...definedOnly(options) };
  assertPositiveMs(timeoutMs, 'timeoutMs');
  assertPositiveMs(intervalMs, 'intervalMs');
  const wait = sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
  const clock = now || Date.now;
  const start = clock();
  for (;;) {
    throwIfAborted(signal);
    const result = await check();
    if (result) return result;
    if (clock() - start >= timeoutMs) {
      throw new TimeoutError(`Timed out after ${timeoutMs}ms waiting for ${describe ? describe() : 'condition'}`);
    }
    await raceAbort(wait(intervalMs), signal);
  }
}

// Every kit createKit returns, so runScenario can tell a real kit from a
// look-alike object that would skip the guards.
const KITS = new WeakSet();

function isKit(value) {
  return Boolean(value) && KITS.has(value);
}

/**
 * Creates the kit. `apiKey` is always required and always checked. When you
 * hand in your own `client`, its key is checked too where the client exposes
 * it, and before the first write the kit makes two read-only calls: it lists
 * test clocks, which only works in test mode, and reads the balance, which
 * must say livemode: false. It stops if either fails.
 */
function createKit(options = {}) {
  const apiKey = assertTestModeKey(options.apiKey);
  if (options.client) assertTestModeClient(options.client);
  // Only the timing values are kept on kit.settings. The key and the client
  // stay in this closure, so logging or serializing the kit never prints them.
  const settings = { ...DEFAULTS };
  for (const name of Object.keys(DEFAULTS)) {
    if (options[name] !== undefined) settings[name] = options[name];
    assertPositiveMs(settings[name], name);
  }
  const sleep = options.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
  const now = options.now || Date.now;

  let stripe = options.client;
  if (!stripe) {
    const Stripe = loadStripe();
    stripe = new Stripe(apiKey, {
      appInfo: { name: 'stripe-clock-scenarios' },
      ...(options.stripeConfig || {}),
    });
  }

  // options.signal is the default for every wait. A method's own `signal`
  // option overrides it, and `signal: null` turns it off (cleanup does that).
  const poll = (check, opts) => pollUntil(check, { sleep, now, signal: options.signal, ...definedOnly(opts) });

  // Test clocks only exist in test mode, so listing them fails with a live
  // key whatever the client looks like. An empty list carries no livemode to
  // check, so the balance, which always has one, is read too. Run once,
  // before the first write; a failed probe runs again on the next call.
  let verified = null;
  function verifyTestMode() {
    if (!verified) {
      verified = (async () => {
        let list;
        try {
          list = await stripe.testHelpers.testClocks.list({ limit: 1 });
        } catch (err) {
          const refusal = new TestModeRequiredError(
            `Could not list test clocks, so this client is not usable in test mode. Refusing to make any changes. (${err && err.message})`
          );
          refusal.cause = err;
          throw refusal;
        }
        if (!list || !Array.isArray(list.data)) {
          throw new TestModeRequiredError('Listing test clocks returned an unexpected response. Refusing to make any changes.');
        }
        for (const clock of list.data) assertNotLive(clock, 'test clock');
        let balance;
        try {
          balance = await stripe.balance.retrieve();
        } catch (err) {
          const refusal = new TestModeRequiredError(
            `Could not read the balance to confirm test mode. Refusing to make any changes. (${err && err.message})`
          );
          refusal.cause = err;
          throw refusal;
        }
        if (!balance || balance.livemode !== false) {
          throw new TestModeRequiredError(
            `The balance did not report livemode: false (got ${balance ? String(balance.livemode) : 'no balance'}). Refusing to make any changes.`
          );
        }
        return true;
      })();
      verified.catch(() => {
        verified = null;
      });
    }
    return verified;
  }

  async function createClock(frozenTime = new Date(now()), { name, idempotencyKey } = {}) {
    const frozen = toUnix(frozenTime);
    const reqOpts = requestOptions(idempotencyKey);
    await verifyTestMode();
    const clock = assertNotLive(
      await stripe.testHelpers.testClocks.create(
        {
          frozen_time: frozen,
          name: `${CLOCK_NAME_PREFIX}${name || iso(frozen)}`,
        },
        ...reqOpts
      ),
      'test clock'
    );
    return { clockId: clock.id, frozenTime: clock.frozen_time, status: clock.status, clock };
  }

  async function setPaymentMethod(customer, paymentMethod, { idempotencyKey } = {}) {
    const customerId = idOf(customer, 'customerId', 'customer');
    const reqOpts = requestOptions(idempotencyKey);
    await verifyTestMode();
    // Test tokens such as pm_card_visa turn into a new pm_... id when attached.
    const attached = assertNotLive(
      await stripe.paymentMethods.attach(paymentMethod, { customer: customerId }, ...reqOpts),
      'payment method'
    );
    const pm = assertNotLive(await stripe.paymentMethods.update(attached.id, { metadata: tag() }), 'payment method');
    await stripe.customers.update(customerId, {
      invoice_settings: { default_payment_method: pm.id },
    });
    return { customerId, paymentMethodId: pm.id, paymentMethod: pm };
  }

  async function createCustomerOnClock(clock, { paymentMethod = 'pm_card_visa', email, name, metadata, idempotencyKey } = {}) {
    const clockId = idOf(clock, 'clockId', 'test clock');
    const reqOpts = requestOptions(idempotencyKey);
    await verifyTestMode();
    const customer = assertNotLive(
      await stripe.customers.create(
        {
          test_clock: clockId,
          email: email || 'scenario@example.com',
          name: name || 'Scenario Customer',
          metadata: tag(metadata),
        },
        ...reqOpts
      ),
      'customer'
    );
    let paymentMethodId = null;
    if (paymentMethod) {
      ({ paymentMethodId } = await setPaymentMethod(customer.id, paymentMethod, {
        idempotencyKey: subKey(idempotencyKey, 'payment-method'),
      }));
    }
    return { clockId, customerId: customer.id, paymentMethodId, customer };
  }

  async function subscribe(customer, price, { trialDays, trialEnd, params, idempotencyKey } = {}) {
    const customerId = idOf(customer, 'customerId', 'customer');
    const priceId = idOf(price, 'priceId', 'price');
    const reqOpts = requestOptions(idempotencyKey);
    const body = { customer: customerId, items: [{ price: priceId }], ...(params || {}) };
    body.metadata = tag(body.metadata);
    await verifyTestMode();
    if (trialEnd != null) body.trial_end = toUnix(trialEnd);
    else if (trialDays) body.trial_period_days = trialDays;
    const subscription = assertNotLive(await stripe.subscriptions.create(body, ...reqOpts), 'subscription');
    return {
      customerId,
      priceId,
      subscriptionId: subscription.id,
      status: subscription.status,
      subscription,
    };
  }

  async function retrieveClock(clockId) {
    return assertNotLive(await stripe.testHelpers.testClocks.retrieve(clockId), 'test clock');
  }

  async function waitForClockReady(clock, { timeoutMs = settings.advanceTimeoutMs, intervalMs = settings.pollIntervalMs, atLeast, signal } = {}) {
    const clockId = idOf(clock, 'clockId', 'test clock');
    let last;
    return poll(
      async () => {
        last = await retrieveClock(clockId);
        if (last.status === 'internal_failure') {
          throw new ClockFailedError(`Test clock ${clockId} reported internal_failure. Delete it and start a new one.`);
        }
        const reached = atLeast == null || last.frozen_time >= atLeast;
        return last.status === 'ready' && reached ? last : null;
      },
      {
        timeoutMs,
        intervalMs,
        signal,
        describe: () => `test clock ${clockId} to be ready (last status: ${last ? last.status : 'unknown'})`,
      }
    );
  }

  /**
   * Moves the clock forward to `to` and waits until Stripe has finished
   * processing. With `maxStepSeconds`, a long jump is split into several
   * advances so each stays inside Stripe's per-advance limit.
   */
  async function advance(clock, to, { timeoutMs = settings.advanceTimeoutMs, intervalMs = settings.pollIntervalMs, maxStepSeconds, signal } = {}) {
    const clockId = idOf(clock, 'clockId', 'test clock');
    const target = toUnix(to);
    await verifyTestMode();
    let current = await retrieveClock(clockId);
    if (current.status !== 'ready') {
      current = await waitForClockReady(clockId, { timeoutMs, intervalMs, signal });
    }
    if (target < current.frozen_time) {
      throw new RangeError(
        `Test clocks only move forward: ${clockId} is at ${iso(current.frozen_time)}, asked for ${iso(target)}`
      );
    }
    let jumps = 0;
    while (current.frozen_time < target) {
      const next = maxStepSeconds ? Math.min(target, current.frozen_time + maxStepSeconds) : target;
      // Do not start another jump once the run has been stopped.
      throwIfAborted(signal === undefined ? options.signal : signal);
      await stripe.testHelpers.testClocks.advance(clockId, { frozen_time: next });
      jumps += 1;
      current = await waitForClockReady(clockId, { timeoutMs, intervalMs, atLeast: next, signal });
    }
    return { clockId, frozenTime: current.frozen_time, status: current.status, jumps, clock: current };
  }

  async function waitForSubscriptionStatus(subscription, expected, { timeoutMs = settings.statusTimeoutMs, intervalMs = settings.pollIntervalMs, expand, signal } = {}) {
    const subscriptionId = idOf(subscription, 'subscriptionId', 'subscription');
    const wanted = Array.isArray(expected) ? expected : [expected];
    let last;
    return poll(
      async () => {
        last = await stripe.subscriptions.retrieve(subscriptionId, expand ? { expand } : undefined);
        return wanted.includes(last.status) ? last : null;
      },
      {
        timeoutMs,
        intervalMs,
        signal,
        describe: () =>
          `subscription ${subscriptionId} to reach ${wanted.join(' or ')} (last status: ${last ? last.status : 'unknown'})`,
      }
    );
  }

  /**
   * Uses your price if you pass one, otherwise creates a throwaway monthly
   * "Pro plan" price. `created` tells cleanup whether to archive it.
   */
  async function ensurePrice({ price, currency = 'usd', unitAmount = 1500, interval = 'month', productName = 'Pro plan (stripe-clock-scenarios)', idempotencyKey } = {}) {
    const reqOpts = requestOptions(idempotencyKey);
    await verifyTestMode();
    if (price) {
      const priceId = idOf(price, 'priceId', 'price');
      const existing = assertNotLive(await stripe.prices.retrieve(priceId), 'price');
      if (!existing.recurring) {
        throw new Error(`Price ${priceId} is not a recurring price. Subscription scenarios need one.`);
      }
      const productId = typeof existing.product === 'string' ? existing.product : existing.product && existing.product.id;
      return { priceId, productId, created: false, price: existing };
    }
    const created = assertNotLive(
      await stripe.prices.create({
        currency,
        unit_amount: unitAmount,
        recurring: { interval },
        product_data: { name: productName, metadata: tag() },
        metadata: tag(),
      }, ...reqOpts),
      'price'
    );
    const productId = typeof created.product === 'string' ? created.product : created.product && created.product.id;
    return { priceId: created.id, productId, created: true, price: created };
  }

  /** Products with prices cannot be deleted, so throwaway ones are archived instead. */
  async function archivePrice(priceInfo) {
    if (!priceInfo || !priceInfo.created) return { archived: false };
    await verifyTestMode();
    await stripe.prices.update(priceInfo.priceId, { active: false });
    if (priceInfo.productId) await stripe.products.update(priceInfo.productId, { active: false });
    return { archived: true, priceId: priceInfo.priceId, productId: priceInfo.productId };
  }

  const isGone = (err) => Boolean(err) && (err.code === 'resource_missing' || err.statusCode === 404);

  /**
   * Deleting a clock deletes its customers and cancels their subscriptions.
   * A clock that is still advancing (a run stopped mid jump) is given up to
   * `timeoutMs` to become ready first, and a failed delete is retried twice.
   * `timeoutMs` defaults to cleanupWaitMs or advanceTimeoutMs, whichever is
   * longer: an advance is allowed that long, so a shorter wait would give up
   * on a clock that is still within its time.
   */
  async function cleanup(clock, { timeoutMs = Math.max(settings.cleanupWaitMs, settings.advanceTimeoutMs), intervalMs = settings.pollIntervalMs } = {}) {
    const clockId = idOf(clock, 'clockId', 'test clock');
    await verifyTestMode();
    try {
      const current = await retrieveClock(clockId);
      if (current.status === 'advancing') {
        // No signal here on purpose: cleanup has to run after an abort too.
        await waitForClockReady(clockId, { timeoutMs, intervalMs, signal: null }).catch(() => {});
      }
    } catch (err) {
      if (isGone(err)) return { clockId, deleted: false, alreadyGone: true };
      // Could not read it; try the delete anyway.
    }
    for (let attempt = 1; ; attempt += 1) {
      try {
        await stripe.testHelpers.testClocks.del(clockId);
        return { clockId, deleted: true };
      } catch (err) {
        if (isGone(err)) return { clockId, deleted: false, alreadyGone: true };
        if (attempt >= 3) throw err;
        await sleep(intervalMs);
      }
    }
  }

  async function listAll(resource, params) {
    const out = [];
    let startingAfter;
    for (;;) {
      const page = await resource.list({ limit: 100, ...params, ...(startingAfter ? { starting_after: startingAfter } : {}) });
      for (const item of page.data) out.push(assertNotLive(item));
      if (!page.has_more || page.data.length === 0) return out;
      startingAfter = page.data[page.data.length - 1].id;
    }
  }

  /**
   * Finds what earlier runs left behind (a killed process, a run with keep)
   * and removes it: deletes test clocks whose name starts with
   * "stripe-clock-scenarios: ", and archives active prices and products whose
   * metadata.created_by is "stripe-clock-scenarios". Nothing else is touched.
   * `olderThanSeconds` (default 3600) skips anything created more recently,
   * so a run in progress elsewhere is left alone. 0 sweeps everything tagged.
   * An object with no `created` time is only swept when it is 0. `dryRun`
   * only lists.
   */
  async function sweep({ olderThanSeconds = DEFAULT_SWEEP_AGE_SECONDS, dryRun = false } = {}) {
    if (typeof olderThanSeconds !== 'number' || !Number.isFinite(olderThanSeconds) || olderThanSeconds < 0) {
      throw new RangeError(`olderThanSeconds must be a finite number of seconds, 0 or more, got ${String(olderThanSeconds)}`);
    }
    await verifyTestMode();
    const cutoff = Math.floor(now() / 1000) - olderThanSeconds;
    // Without a creation time an object's age is unknown, so it is only
    // treated as old when the caller asked to sweep everything.
    const old = (obj) => (typeof obj.created === 'number' ? obj.created <= cutoff : olderThanSeconds === 0);
    const ours = (obj) => Boolean(obj.metadata) && obj.metadata.created_by === CREATED_BY;

    const clocks = (await listAll(stripe.testHelpers.testClocks))
      .filter((c) => typeof c.name === 'string' && c.name.startsWith(CLOCK_NAME_PREFIX) && old(c))
      .map((c) => c.id);
    const prices = (await listAll(stripe.prices, { active: true })).filter((p) => ours(p) && old(p)).map((p) => p.id);
    const products = (await listAll(stripe.products, { active: true })).filter((p) => ours(p) && old(p)).map((p) => p.id);

    const result = { dryRun: Boolean(dryRun), clocks, prices, products, errors: [] };
    if (dryRun) return result;
    const attempt = async (what, id, fn) => {
      try {
        await fn();
      } catch (err) {
        result.errors.push({ what, id, message: err && err.message, error: err });
      }
    };
    for (const id of clocks) await attempt('test clock', id, () => cleanup(id));
    for (const id of prices) await attempt('price', id, () => stripe.prices.update(id, { active: false }));
    for (const id of products) await attempt('product', id, () => stripe.products.update(id, { active: false }));
    return result;
  }

  /** Waits until one of the customer's charges carries a dispute. */
  async function findDispute(customer, { timeoutMs = 60000, intervalMs = settings.pollIntervalMs, signal } = {}) {
    const customerId = idOf(customer, 'customerId', 'customer');
    return poll(
      async () => {
        const charges = await stripe.charges.list({ customer: customerId, limit: 10 });
        for (const charge of charges.data) {
          if (!charge.disputed) continue;
          const disputes = await stripe.disputes.list({ charge: charge.id, limit: 1 });
          if (disputes.data.length) {
            const dispute = disputes.data[0];
            return { customerId, chargeId: charge.id, disputeId: dispute.id, dispute };
          }
        }
        return null;
      },
      { timeoutMs, intervalMs, signal, describe: () => `a dispute on a charge for customer ${customerId}` }
    );
  }

  const kit = {
    verifyTestMode,
    createClock,
    createCustomerOnClock,
    setPaymentMethod,
    subscribe,
    advance,
    waitForClockReady,
    waitForSubscriptionStatus,
    ensurePrice,
    archivePrice,
    cleanup,
    sweep,
    findDispute,
    pollUntil: poll,
    settings,
  };
  // Non-enumerable: the client holds the key, and JSON.stringify(kit) or
  // console.log(kit) should not walk into it.
  Object.defineProperty(kit, 'stripe', { value: stripe, enumerable: false, writable: false });
  KITS.add(kit);
  return kit;
}

module.exports = { CREATED_BY, CLOCK_NAME_PREFIX, DEFAULT_SWEEP_AGE_SECONDS, createKit, isKit, pollUntil, raceAbort, throwIfAborted, periodEnd, idOf, TimeoutError, ClockFailedError, HOUR, DAY };
