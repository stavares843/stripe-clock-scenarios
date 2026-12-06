import { assertTestModeKey, assertTestModeClient, assertNotLive, TestModeRequiredError } from './guard';
import { toUnix, iso } from './time';
import type {
  AdvanceResult, CleanupResult, ClockRef, ClockResult, CustomerRef, CustomerResult, DisputeResult, Kit, KitOptions,
  KitSettings, PaymentMethodResult, PollOptions, PriceInfo, PriceRef, StripeApi, StripeObject, SubscribeResult,
  Subscription, SubscriptionRef, SweepOptions, SweepResult, TestClock, TimeInput, WaitOptions,
} from './types';

const DEFAULTS: KitSettings = {
  pollIntervalMs: 2000,
  advanceTimeoutMs: 120000,
  statusTimeoutMs: 30000,
  cleanupWaitMs: 30000,
};

export class TimeoutError extends Error {
  constructor(message?: string) {
    super(message);
    this.name = 'TimeoutError';
  }
}

export class ClockFailedError extends Error {
  constructor(message?: string) {
    super(message);
    this.name = 'ClockFailedError';
  }
}

/** What subscribe sends to subscriptions.create; params can add any other field. */
interface SubscriptionCreateParams {
  customer: string;
  items: Array<{ price: string }>;
  metadata?: Record<string, string>;
  trial_end?: number;
  trial_period_days?: number;
  [key: string]: unknown;
}

const realSleep = (ms: number): Promise<void> => new Promise<void>((r) => setTimeout(r, ms));

function loadStripe(): new (key: string, config: Record<string, unknown>) => StripeApi {
  let mod: any;
  try {
    mod = require('stripe');
  } catch {
    throw new Error(
      'The "stripe" package is a peer dependency of stripe-clock-scenarios. Install it with: npm install --save-dev stripe'
    );
  }
  return typeof mod === 'function' ? mod : mod.default || mod.Stripe;
}

/** The id of an expanded object or of a bare id string; null for anything else. */
export function idOrNull(value: unknown): string | null {
  if (typeof value === 'string') return value;
  const id = value && (value as { id?: unknown }).id;
  return typeof id === 'string' ? id : null;
}

/** Accepts an id string, a primitive's return value ({ clockId }), or a Stripe object ({ id }). */
function idOf(value: unknown, key: string, what: string): string {
  if (typeof value === 'string' && value.length > 0) return value;
  const v = value as Record<string, unknown> | null | undefined;
  if (v && typeof v[key] === 'string') return v[key] as string;
  if (v && typeof v.id === 'string') return v.id;
  throw new TypeError(`Expected a ${what} id, a ${what} object, or the result of the primitive that created it`);
}

/** End of the current billing period. Newer API versions moved it onto the subscription items. */
export function periodEnd(subscription: Subscription | null | undefined): number | undefined {
  if (!subscription) return undefined;
  if (typeof subscription.current_period_end === 'number') return subscription.current_period_end;
  const items = subscription.items && subscription.items.data;
  if (items && items.length) {
    const ends: number[] = items.map((i: { current_period_end?: unknown }) => i.current_period_end).filter((n: unknown) => typeof n === 'number');
    if (ends.length) return Math.min(...ends);
  }
  return undefined;
}

// Tagged so sweep() can find a killed run's leftovers; clocks have no metadata, so by name.
export const CREATED_BY = 'stripe-clock-scenarios';
export const CLOCK_NAME_PREFIX = `${CREATED_BY}: ` as const;
const tag = (metadata?: Record<string, string>) => ({ ...(metadata || {}), created_by: CREATED_BY });

/** With an idempotency key, a create retried after a dropped connection returns the first object. */
function requestOptions(idempotencyKey: unknown): [] | [{ idempotencyKey: string }] {
  if (idempotencyKey == null) return [];
  if (typeof idempotencyKey !== 'string' || idempotencyKey.length === 0 || idempotencyKey.length > 255) {
    throw new TypeError('idempotencyKey must be a non-empty string of at most 255 characters');
  }
  return [{ idempotencyKey }];
}

/** A key derived from another one, for a second create inside the same primitive. */
const subKey = (idempotencyKey: string | undefined, suffix: string) => (idempotencyKey == null ? undefined : `${idempotencyKey}:${suffix}`);

// sweep() leaves anything younger alone, so a run in progress elsewhere keeps its clock.
export const DEFAULT_SWEEP_AGE_SECONDS = 3600;

const POLL_DEFAULTS = { timeoutMs: 30000, intervalMs: 1000 };

/** The error a poll or a scenario stops with once its AbortSignal fires. */
export function abortError(signal: AbortSignal | null | undefined): Error {
  const reason = signal && signal.reason;
  if (reason instanceof Error) return reason;
  const err = new Error(reason !== undefined ? String(reason) : 'The operation was aborted');
  err.name = 'AbortError';
  return err;
}

export function throwIfAborted(signal: AbortSignal | null | undefined): void {
  if (signal && signal.aborted) throw abortError(signal);
}

/** Resolves with `promise`, or rejects as soon as `signal` aborts. */
export function raceAbort<T>(promise: Promise<T>, signal: AbortSignal | null | undefined): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(abortError(signal));
  let onAbort: () => void;
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(abortError(signal));
    signal.addEventListener('abort', onAbort, { once: true });
  });
  return Promise.race([promise, aborted]).finally(() => signal.removeEventListener('abort', onAbort));
}

/** Copies `obj` without the keys whose value is undefined, so they do not override defaults. */
export function definedOnly<T extends object>(obj: T | undefined): Partial<T> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(obj || {})) {
    if (value !== undefined) out[key] = value;
  }
  return out as Partial<T>;
}

function assertPositiveMs(value: unknown, name: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new RangeError(`${name} must be a finite number of milliseconds greater than 0, got ${String(value)}`);
  }
  return value;
}

/** Calls check until it returns something truthy; also for your own app's state. A fired signal stops it. */
export async function pollUntil<T>(check: () => T | Promise<T>, options: PollOptions = {}): Promise<NonNullable<T>> {
  const { timeoutMs, intervalMs, sleep, now, describe, signal }: PollOptions & typeof POLL_DEFAULTS = { ...POLL_DEFAULTS, ...definedOnly(options) };
  assertPositiveMs(timeoutMs, 'timeoutMs');
  assertPositiveMs(intervalMs, 'intervalMs');
  const wait = sleep || realSleep;
  const clock = now || Date.now;
  const start = clock();
  for (;;) {
    throwIfAborted(signal);
    const result = await check();
    if (result) return result as NonNullable<T>;
    if (clock() - start >= timeoutMs) {
      throw new TimeoutError(`Timed out after ${timeoutMs}ms waiting for ${describe ? describe() : 'condition'}`);
    }
    await raceAbort(wait(intervalMs), signal);
  }
}

/** Resolves with `promise`, but a TimeoutError from it is replaced by makeError's error. */
export async function onTimeout<T>(promise: Promise<T>, makeError: (err: TimeoutError) => Error): Promise<T> {
  try {
    return await promise;
  } catch (err) {
    if (err instanceof TimeoutError) throw makeError(err);
    throw err;
  }
}

/** Runs a test mode probe; its failure becomes a TestModeRequiredError with the original as cause. */
async function refuse<T>(fn: () => Promise<T>, message: string): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    const reason = err && (err as { message?: unknown }).message;
    const refusal = new TestModeRequiredError(`${message} (${String(reason)})`);
    refusal.cause = err;
    throw refusal;
  }
}

/**
 * Listing clocks fails with a live key; an empty list has no livemode, so the balance is read too.
 */
async function verifyTestMode(stripe: StripeApi): Promise<true> {
  const list = await refuse(
    () => stripe.testHelpers.testClocks.list({ limit: 1 }),
    'Could not list test clocks, so this client is not usable in test mode. Refusing to make any changes.'
  );
  if (!list || !Array.isArray(list.data)) {
    throw new TestModeRequiredError('Listing test clocks returned an unexpected response. Refusing to make any changes.');
  }
  for (const clock of list.data) assertNotLive(clock, 'test clock');
  const balance = await refuse(
    () => stripe.balance.retrieve(),
    'Could not read the balance to confirm test mode. Refusing to make any changes.'
  );
  if (!balance || balance.livemode !== false) {
    throw new TestModeRequiredError(
      `The balance did not report livemode: false (got ${balance ? String(balance.livemode) : 'no balance'}). Refusing to make any changes.`
    );
  }
  return true;
}

async function listAll<T extends StripeObject>(resource: { list(params?: Record<string, unknown>): Promise<{ data: T[]; has_more?: boolean }> }, params?: Record<string, unknown>): Promise<T[]> {
  const out: T[] = [];
  let startingAfter: string | undefined;
  for (;;) {
    const page = await resource.list({ limit: 100, ...params, ...(startingAfter ? { starting_after: startingAfter } : {}) });
    for (const item of page.data) out.push(assertNotLive(item));
    if (!page.has_more || page.data.length === 0) return out;
    startingAfter = page.data[page.data.length - 1].id;
  }
}

/**
 * Removes what killed or kept runs left: clocks by name prefix, and prices and products tagged
 * created_by. olderThanSeconds keeps a run in progress elsewhere; nothing untagged is touched.
 */
async function sweepTagged(
  { stripe, now, verify, cleanup }: { stripe: StripeApi; now: () => number; verify: () => Promise<true>; cleanup: (clockId: string) => Promise<unknown> },
  { olderThanSeconds = DEFAULT_SWEEP_AGE_SECONDS, dryRun = false }: SweepOptions = {},
): Promise<SweepResult> {
  if (typeof olderThanSeconds !== 'number' || !Number.isFinite(olderThanSeconds) || olderThanSeconds < 0) {
    throw new RangeError(`olderThanSeconds must be a finite number of seconds, 0 or more, got ${String(olderThanSeconds)}`);
  }
  await verify();
  const cutoff = Math.floor(now() / 1000) - olderThanSeconds;
  // An unknown age counts as old only when the caller asked to sweep everything.
  const old = (obj: StripeObject): boolean => (typeof obj.created === 'number' ? obj.created <= cutoff : olderThanSeconds === 0);
  const ours = (obj: StripeObject): boolean => obj.metadata?.created_by === CREATED_BY;

  const clocks = (await listAll(stripe.testHelpers.testClocks))
    .filter((c) => typeof c.name === 'string' && c.name.startsWith(CLOCK_NAME_PREFIX) && old(c))
    .map((c) => c.id);
  const prices = (await listAll(stripe.prices, { active: true })).filter((p) => ours(p) && old(p)).map((p) => p.id);
  const products = (await listAll(stripe.products, { active: true })).filter((p) => ours(p) && old(p)).map((p) => p.id);

  const result: SweepResult = { dryRun: Boolean(dryRun), clocks, prices, products, errors: [] };
  if (dryRun) return result;
  const attempt = async (what: string, id: string, fn: () => Promise<unknown>): Promise<void> => {
    try {
      await fn();
    } catch (err: any) {
      result.errors.push({ what, id, message: err && err.message, error: err });
    }
  };
  for (const id of clocks) await attempt('test clock', id, () => cleanup(id));
  for (const id of prices) await attempt('price', id, () => stripe.prices.update(id, { active: false }));
  for (const id of products) await attempt('product', id, () => stripe.products.update(id, { active: false }));
  return result;
}

// So runScenario can tell a real kit from a look-alike that would skip the guards.
const KITS = new WeakSet<object>();

export function isKit(value: unknown): value is Kit {
  return Boolean(value) && KITS.has(value as object);
}

/**
 * apiKey is always checked, and a client's key where it can be read. Before the first write the
 * kit lists test clocks (test mode only) and reads the balance, which must say livemode: false.
 */
export function createKit(options: KitOptions = {} as KitOptions): Kit {
  const apiKey = assertTestModeKey(options.apiKey);
  if (options.client) assertTestModeClient(options.client);
  // The key and the client stay in this closure, so logging the kit never prints them.
  const settings: KitSettings = { ...DEFAULTS };
  for (const name of Object.keys(DEFAULTS) as (keyof KitSettings)[]) {
    if (options[name] !== undefined) settings[name] = options[name] as number;
    assertPositiveMs(settings[name], name);
  }
  const sleep = options.sleep || realSleep;
  const now = options.now || Date.now;

  // The client is only typed as unknown on the way in; the guards above and the probe check it.
  const stripe: StripeApi = options.client
    ? (options.client as StripeApi)
    : new (loadStripe())(apiKey, { appInfo: { name: 'stripe-clock-scenarios' }, ...(options.stripeConfig || {}) });

  // The probe runs once per kit; a failed one runs again on the next call.
  let verified: Promise<true> | null = null;
  const verify = (): Promise<true> => {
    if (!verified) {
      verified = verifyTestMode(stripe);
      verified.catch(() => {
        verified = null;
      });
    }
    return verified;
  };

  // options.signal is every wait's default; a method's own signal overrides it, and null turns it off.
  const signalFor = (s: AbortSignal | null | undefined) => (s === undefined ? options.signal : s);
  const poll = <T>(check: () => T | Promise<T>, opts?: PollOptions): Promise<NonNullable<T>> =>
    pollUntil(check, { sleep, now, ...definedOnly(opts), signal: signalFor(opts && opts.signal) });

  async function createClock(frozenTime: TimeInput = new Date(now()), { name, idempotencyKey }: { name?: string; idempotencyKey?: string } = {}): Promise<ClockResult> {
    const frozen = toUnix(frozenTime);
    const reqOpts = requestOptions(idempotencyKey);
    await verify();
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

  async function setPaymentMethod(customer: CustomerRef, paymentMethod: string, { idempotencyKey }: { idempotencyKey?: string } = {}): Promise<PaymentMethodResult> {
    const customerId = idOf(customer, 'customerId', 'customer');
    const reqOpts = requestOptions(idempotencyKey);
    await verify();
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

  async function createCustomerOnClock(
    clock: ClockRef,
    { paymentMethod = 'pm_card_visa', email, name, metadata, idempotencyKey }: {
      paymentMethod?: string | null; email?: string; name?: string; metadata?: Record<string, string>; idempotencyKey?: string;
    } = {},
  ): Promise<CustomerResult> {
    const clockId = idOf(clock, 'clockId', 'test clock');
    const reqOpts = requestOptions(idempotencyKey);
    await verify();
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
    let paymentMethodId: string | null = null;
    if (paymentMethod) {
      ({ paymentMethodId } = await setPaymentMethod(customer.id, paymentMethod, {
        idempotencyKey: subKey(idempotencyKey, 'payment-method'),
      }));
    }
    return { clockId, customerId: customer.id, paymentMethodId, customer };
  }

  async function subscribe(
    customer: CustomerRef,
    price: PriceRef,
    { trialDays, trialEnd, params, idempotencyKey }: { trialDays?: number; trialEnd?: TimeInput; params?: Record<string, unknown>; idempotencyKey?: string } = {},
  ): Promise<SubscribeResult> {
    const customerId = idOf(customer, 'customerId', 'customer');
    const priceId = idOf(price, 'priceId', 'price');
    const reqOpts = requestOptions(idempotencyKey);
    const body: SubscriptionCreateParams = { customer: customerId, items: [{ price: priceId }], ...(params || {}) };
    body.metadata = tag(body.metadata);
    await verify();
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

  async function retrieveClock(clockId: string): Promise<TestClock> {
    return assertNotLive(await stripe.testHelpers.testClocks.retrieve(clockId), 'test clock');
  }

  async function waitForClockReady(
    clock: ClockRef,
    { timeoutMs = settings.advanceTimeoutMs, intervalMs = settings.pollIntervalMs, atLeast, signal }: WaitOptions & { atLeast?: number } = {},
  ): Promise<TestClock> {
    const clockId = idOf(clock, 'clockId', 'test clock');
    let last: TestClock | undefined;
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

  /** Moves the clock to `to` and waits for Stripe; maxStepSeconds splits a jump to stay inside the per-advance limit. */
  async function advance(
    clock: ClockRef,
    to: TimeInput,
    { timeoutMs = settings.advanceTimeoutMs, intervalMs = settings.pollIntervalMs, maxStepSeconds, signal }: WaitOptions & { maxStepSeconds?: number } = {},
  ): Promise<AdvanceResult> {
    const clockId = idOf(clock, 'clockId', 'test clock');
    const target = toUnix(to);
    await verify();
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
      throwIfAborted(signalFor(signal));
      await stripe.testHelpers.testClocks.advance(clockId, { frozen_time: next });
      jumps += 1;
      current = await waitForClockReady(clockId, { timeoutMs, intervalMs, atLeast: next, signal });
    }
    return { clockId, frozenTime: current.frozen_time, status: current.status, jumps, clock: current };
  }

  async function waitForSubscriptionStatus(
    subscription: SubscriptionRef,
    expected: string | string[],
    { timeoutMs = settings.statusTimeoutMs, intervalMs = settings.pollIntervalMs, expand, signal }: WaitOptions & { expand?: string[] } = {},
  ): Promise<Subscription> {
    const subscriptionId = idOf(subscription, 'subscriptionId', 'subscription');
    const wanted = Array.isArray(expected) ? expected : [expected];
    let last: Subscription | undefined;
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

  /** Your price, or a throwaway monthly "Pro plan" one; created tells cleanup whether to archive it. */
  async function ensurePrice({ price, currency = 'usd', unitAmount = 1500, interval = 'month', productName = 'Pro plan (stripe-clock-scenarios)', idempotencyKey }: {
    price?: PriceRef; currency?: string; unitAmount?: number; interval?: 'day' | 'week' | 'month' | 'year'; productName?: string; idempotencyKey?: string;
  } = {}): Promise<PriceInfo> {
    const reqOpts = requestOptions(idempotencyKey);
    await verify();
    if (price) {
      const priceId = idOf(price, 'priceId', 'price');
      const existing = assertNotLive(await stripe.prices.retrieve(priceId), 'price');
      if (!existing.recurring) {
        throw new Error(`Price ${priceId} is not a recurring price. Subscription scenarios need one.`);
      }
      return { priceId, productId: idOrNull(existing.product), created: false, price: existing };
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
    return { priceId: created.id, productId: idOrNull(created.product), created: true, price: created };
  }

  /** Products with prices cannot be deleted, so throwaway ones are archived instead. */
  async function archivePrice(priceInfo: PriceInfo | null | undefined): Promise<{ archived: boolean; priceId?: string; productId?: string | null }> {
    if (!priceInfo || !priceInfo.created) return { archived: false };
    await verify();
    await stripe.prices.update(priceInfo.priceId, { active: false });
    if (priceInfo.productId) await stripe.products.update(priceInfo.productId, { active: false });
    return { archived: true, priceId: priceInfo.priceId, productId: priceInfo.productId };
  }

  const isGone = (err: any): boolean => Boolean(err) && (err.code === 'resource_missing' || err.statusCode === 404);

  /**
   * Deleting a clock removes its customers and subscriptions. An advancing clock gets timeoutMs to
   * be ready first, at least advanceTimeoutMs since an advance may take that long.
   */
  async function cleanup(
    clock: ClockRef,
    { timeoutMs = Math.max(settings.cleanupWaitMs, settings.advanceTimeoutMs), intervalMs = settings.pollIntervalMs }: { timeoutMs?: number; intervalMs?: number } = {},
  ): Promise<CleanupResult> {
    const clockId = idOf(clock, 'clockId', 'test clock');
    await verify();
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

  /** Waits until one of the customer's charges carries a dispute. */
  async function findDispute(customer: CustomerRef, { timeoutMs = 60000, intervalMs = settings.pollIntervalMs, signal }: WaitOptions = {}): Promise<DisputeResult> {
    const customerId = idOf(customer, 'customerId', 'customer');
    return poll<DisputeResult | null>(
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
    verifyTestMode: verify,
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
    sweep: (opts?: SweepOptions) => sweepTagged({ stripe, now, verify, cleanup }, opts),
    findDispute,
    pollUntil: poll,
    settings,
    stripe,
  } satisfies Kit;
  // Non-enumerable: the client holds the key, and logging the kit must not walk into it.
  Object.defineProperty(kit, 'stripe', { enumerable: false, writable: false });
  KITS.add(kit);
  return kit;
}
