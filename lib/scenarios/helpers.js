'use strict';

const { periodEnd } = require('../kit');

/** Advances the scenario's clock, splitting the jump to respect the price's interval limit. */
async function jump(ctx, to) {
  const result = await ctx.kit.advance(ctx.clock, to, {
    maxStepSeconds: ctx.maxStepSeconds,
    timeoutMs: ctx.options.advanceTimeoutMs,
    signal: ctx.signal,
  });
  ctx.clock = { ...ctx.clock, frozenTime: result.frozenTime, status: result.status, clock: result.clock };
  return result;
}

async function setupSubscription(ctx, { paymentMethod, trialDays }) {
  ctx.customer = await ctx.kit.createCustomerOnClock(ctx.clock, {
    paymentMethod,
    email: ctx.options.email,
    name: ctx.options.customerName,
    metadata: ctx.options.customerMetadata,
  });
  ctx.subscription = await ctx.kit.subscribe(ctx.customer, ctx.priceInfo, { trialDays });
}

function currentPeriodEnd(ctx) {
  const end = periodEnd(ctx.subscription.subscription);
  if (typeof end !== 'number') {
    throw new Error('Could not read the current period end from the subscription');
  }
  return end;
}

module.exports = { jump, setupSubscription, currentPeriodEnd };
