'use strict';

const { createKit, TimeoutError } = require('./kit');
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
 * Runs a scenario end to end: price, clock, customer, subscription, each time
 * jump in order, then deletes the clock (and archives a throwaway price) even
 * when a step or your callback throws.
 */
async function runScenario(scenarioOrName, options = {}) {
  const scenario = resolveScenario(scenarioOrName);
  const kit = options.kit || createKit(options);
  const stripe = kit.stripe;
  const opts = { ...scenario.defaults, ...options };
  const steps = scenario.steps(opts);
  const report = options.onProgress || (() => {});

  const ctx = {
    kit,
    stripe,
    options: opts,
    priceInfo: null,
    maxStepSeconds: options.maxStepSeconds,
    clock: null,
    customer: null,
    subscription: null,
    data: {},
  };
  const timeline = [];
  const result = { scenario: scenario.name, ids: {}, timeline, kept: Boolean(options.keep), cleanedUp: false };

  let failure;
  try {
    ctx.priceInfo = await kit.ensurePrice({ price: options.price });
    result.ids.priceId = ctx.priceInfo.priceId;
    if (ctx.maxStepSeconds == null) ctx.maxStepSeconds = maxStepForPrice(ctx.priceInfo.price);

    const start = options.startTime != null ? toUnix(options.startTime) : undefined;
    ctx.clock = await kit.createClock(start, { name: `${scenario.name} (stripe-clock-scenarios)` });
    result.ids.clockId = ctx.clock.clockId;

    for (let index = 0; index < steps.length; index += 1) {
      const def = steps[index];
      const step = { index, name: def.name, description: def.description, expect: def.expect || null };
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
          await options.onStep({
            step,
            clock: ctx.clock.clock,
            customer,
            subscription,
            stripe,
            ids: { ...result.ids },
            data: { ...ctx.data },
          });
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
          await kit.cleanup(ctx.clock);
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

function listScenarios() {
  return Object.values(scenarios).map((s) => ({ name: s.name, summary: s.summary, defaults: s.defaults }));
}

module.exports = { runScenario, listScenarios, ScenarioStepError };
