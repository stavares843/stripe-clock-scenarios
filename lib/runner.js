'use strict';

const { randomUUID } = require('node:crypto');
const { createKit, isKit, raceAbort, throwIfAborted, TimeoutError } = require('./kit');
const { TestModeRequiredError } = require('./guard');
const { scenarios } = require('./scenarios');
const { iso, toUnix, maxStepForPrice } = require('./time');

class ScenarioStepError extends Error {
  constructor(message, { step, cause } = {}) {
    super(message);
    this.name = 'ScenarioStepError';
    this.step = step;
    if (cause) this.cause = cause;
  }
}

function resolveScenario(scenario) {
  if (scenario && typeof scenario === 'object') return scenario;
  const found = scenarios[scenario];
  if (!found) {
    throw new Error(`Unknown scenario "${scenario}". Available: ${Object.keys(scenarios).join(', ')}`);
  }
  return found;
}

/**
 * Runs a step's own check (an invoice was paid, a retry happened, nothing was
 * charged) on fresh reads until it passes or the status timeout runs out.
 * `def.verify(ctx, subscription)` returns null when satisfied, or a sentence
 * saying what is wrong.
 */
async function verifyStep(kit, ctx, def, step, first, options) {
  const id = ctx.subscription.subscriptionId;
  let problem = null;
  let latest = first;
  let fresh = false;
  try {
    return await kit.pollUntil(
      async () => {
        if (fresh) latest = await ctx.stripe.subscriptions.retrieve(id, { expand: ['latest_invoice'] });
        fresh = true;
        problem = await def.verify(ctx, latest);
        return problem ? null : latest;
      },
      {
        timeoutMs: options.statusTimeoutMs != null ? options.statusTimeoutMs : kit.settings.statusTimeoutMs,
        intervalMs: kit.settings.pollIntervalMs,
        signal: ctx.signal,
        describe: () => problem,
      }
    );
  } catch (err) {
    if (!(err instanceof TimeoutError)) throw err;
    throw new ScenarioStepError(`Step "${def.name}" check failed: ${problem}`, { step, cause: err });
  }
}

function resolveKit(options) {
  if (options.kit === undefined) return createKit(options);
  if (!isKit(options.kit)) {
    throw new TestModeRequiredError(
      'options.kit must be a kit returned by createKit(), which checks the key. Pass apiKey (and optionally client) instead.'
    );
  }
  return options.kit;
}

/**
 * Runs a scenario end to end: clock, price, customer, subscription, each time
 * jump in order, then deletes the clock (and archives a throwaway price) even
 * when a step or your callback throws. With `signal` (an AbortSignal) the run
 * stops at the next wait once the signal fires, and cleanup still runs.
 */
async function runScenario(scenarioOrName, options = {}) {
  const scenario = resolveScenario(scenarioOrName);
  const kit = resolveKit(options);
  const stripe = kit.stripe;
  const opts = { ...scenario.defaults, ...options };
  const steps = scenario.steps(opts);
  const report = options.onProgress || (() => {});

  const runId = options.runId != null ? options.runId : randomUUID();
  if (typeof runId !== 'string' || !/^[A-Za-z0-9_-]{1,100}$/.test(runId)) {
    throw new TypeError('runId must be 1 to 100 letters, digits, "-" or "_"');
  }

  const ctx = {
    runId,
    stepKey: 'start',
    /**
     * Idempotency key for one create call: the same run id, step and object
     * always give the same key, so a retried request returns the first
     * object instead of making a second one.
     */
    idempotencyKey: (what) => `stripe-clock-scenarios:${runId}:${ctx.stepKey}:${what}`,
    kit,
    stripe,
    options: opts,
    priceInfo: null,
    maxStepSeconds: options.maxStepSeconds,
    signal: options.signal,
    clock: null,
    customer: null,
    subscription: null,
    data: {},
  };
  const timeline = [];
  const notices = [];
  const result = { scenario: scenario.name, runId, ids: {}, timeline, notices, kept: Boolean(options.keep), cleanedUp: false };
  let current = null;
  /** Something the user should know about how a step ran, such as a fallback it took. */
  ctx.notice = (message) => {
    notices.push({ step: current ? current.name : null, message });
    report({ type: 'notice', step: current, message });
  };

  let failure;
  // Proves the client is in test mode before anything is created. Nothing to
  // clean up yet, so a refusal is thrown as is.
  await kit.verifyTestMode();

  try {
    // The clock goes first: it is test mode only, so if anything were off it
    // fails here, before a product or price exists.
    const start = options.startTime != null ? toUnix(options.startTime) : undefined;
    ctx.clock = await kit.createClock(start, { name: scenario.name, idempotencyKey: ctx.idempotencyKey('clock') });
    result.ids.clockId = ctx.clock.clockId;
    // Stopped while the clock was being created: do not go on to create a price.
    throwIfAborted(ctx.signal);

    ctx.priceInfo = await kit.ensurePrice({ price: options.price, idempotencyKey: ctx.idempotencyKey('price') });
    result.ids.priceId = ctx.priceInfo.priceId;
    if (ctx.maxStepSeconds == null) ctx.maxStepSeconds = maxStepForPrice(ctx.priceInfo.price);

    for (let index = 0; index < steps.length; index += 1) {
      const def = steps[index];
      const step = { index, name: def.name, description: def.description, expect: def.expect || null };
      throwIfAborted(ctx.signal);
      ctx.stepKey = `${index}-${def.name}`;
      current = step;
      report({ type: 'step:start', step });

      try {
        await def.run(ctx);
      } catch (err) {
        throw new ScenarioStepError(`Step "${def.name}" failed: ${err.message}`, { step, cause: err });
      }

      if (ctx.customer) result.ids.customerId = ctx.customer.customerId;
      if (ctx.subscription) result.ids.subscriptionId = ctx.subscription.subscriptionId;

      let subscription = null;
      if (ctx.subscription) {
        const id = ctx.subscription.subscriptionId;
        if (def.expect) {
          try {
            subscription = await kit.waitForSubscriptionStatus(id, def.expect, {
              expand: ['latest_invoice'],
              timeoutMs: options.statusTimeoutMs,
              signal: ctx.signal,
            });
          } catch (err) {
            if (!(err instanceof TimeoutError)) throw err;
            throw new ScenarioStepError(
              `Step "${def.name}" expected the subscription to be ${def.expect.join(' or ')}. ${err.message}`,
              { step, cause: err }
            );
          }
        } else {
          subscription = await stripe.subscriptions.retrieve(id, { expand: ['latest_invoice'] });
        }
        if (def.verify) subscription = await verifyStep(kit, ctx, def, step, subscription, options);
        ctx.subscription = { ...ctx.subscription, subscription, status: subscription.status };
      }

      const customer = ctx.customer ? await stripe.customers.retrieve(ctx.customer.customerId) : null;
      step.frozenTime = ctx.clock.frozenTime;
      step.at = iso(ctx.clock.frozenTime);
      step.status = subscription ? subscription.status : null;
      timeline.push({ name: step.name, at: step.at, frozenTime: step.frozenTime, status: step.status });
      report({ type: 'step:done', step });

      if (options.onStep) {
        try {
          const pending = Promise.resolve(
            options.onStep({
              step,
              clock: ctx.clock.clock,
              customer,
              subscription,
              stripe,
              ids: { ...result.ids },
              data: { ...ctx.data },
              signal: ctx.signal,
            })
          );
          await raceAbort(pending, ctx.signal);
        } catch (err) {
          throw new ScenarioStepError(`onStep for "${def.name}" threw: ${err.message}`, { step, cause: err });
        }
      }
    }
  } catch (err) {
    failure = err;
  } finally {
    const cleanupErrors = [];
    if (!options.keep) {
      if (ctx.clock) {
        try {
          // An advance in this run may take up to its advanceTimeoutMs, which
          // can be longer than the kit's, so the wait for it covers that too.
          const advanceTimeoutMs = opts.advanceTimeoutMs != null ? opts.advanceTimeoutMs : kit.settings.advanceTimeoutMs;
          await kit.cleanup(ctx.clock, { timeoutMs: Math.max(kit.settings.cleanupWaitMs, advanceTimeoutMs) });
          result.cleanedUp = true;
          report({ type: 'cleanup', clockId: ctx.clock.clockId });
        } catch (err) {
          cleanupErrors.push(err);
        }
      }
      if (ctx.priceInfo) {
        try {
          await kit.archivePrice(ctx.priceInfo);
        } catch (err) {
          cleanupErrors.push(err);
        }
      }
    }
    if (failure) {
      if (cleanupErrors.length) failure.cleanupErrors = cleanupErrors;
      failure.result = result;
      // A throw inside finally replaces the pending one, which is what we want:
      // the scenario's own failure is reported, cleanup errors ride along.
      // eslint-disable-next-line no-unsafe-finally
      throw failure;
    }
    if (cleanupErrors.length) {
      const err = new Error(`Scenario passed but cleanup failed: ${cleanupErrors.map((e) => e.message).join('; ')}`);
      err.cleanupErrors = cleanupErrors;
      err.result = result;
      // eslint-disable-next-line no-unsafe-finally
      throw err;
    }
  }
  return result;
}

/**
 * Removes what earlier runs left behind. Takes the same apiKey / client /
 * kit options as runScenario, plus olderThanSeconds and dryRun.
 */
async function sweep(options = {}) {
  const kit = resolveKit(options);
  return kit.sweep({ olderThanSeconds: options.olderThanSeconds, dryRun: options.dryRun });
}

function listScenarios() {
  return Object.values(scenarios).map((s) => ({ name: s.name, summary: s.summary, defaults: s.defaults }));
}

module.exports = { runScenario, sweep, listScenarios, ScenarioStepError };
