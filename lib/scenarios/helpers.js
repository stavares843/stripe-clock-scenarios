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
    idempotencyKey: ctx.idempotencyKey('customer'),
  });
  ctx.subscription = await ctx.kit.subscribe(ctx.customer, ctx.priceInfo, {
    trialDays,
    idempotencyKey: ctx.idempotencyKey('subscription'),
  });
}

function currentPeriodEnd(ctx) {
  const end = periodEnd(ctx.subscription.subscription);
  if (typeof end !== 'number') {
    throw new Error('Could not read the current period end from the subscription');
  }
  return end;
}

/** The subscription's latest invoice, which the runner expands. */
function latestInvoice(subscription) {
  const invoice = subscription && subscription.latest_invoice;
  if (!invoice) return { problem: 'the subscription has no latest_invoice' };
  if (typeof invoice === 'string') return { problem: `latest_invoice ${invoice} is not expanded` };
  return { invoice };
}

/** Charges on the customer that went through, newest first. */
async function succeededCharges(ctx) {
  const charges = await ctx.stripe.charges.list({ customer: ctx.customer.customerId, limit: 100 });
  return charges.data.filter((c) => c.status === 'succeeded');
}

const idOrNull = (value) => (typeof value === 'string' ? value : value && typeof value.id === 'string' ? value.id : null);

/**
 * The failed charges on one invoice. From API version 2025-03-31 an invoice
 * points to its PaymentIntent through invoice payments; before that it
 * carries payment_intent itself. Every charge attempt, retries included, is a
 * charge on that PaymentIntent.
 */
async function failedChargesOnInvoice(ctx, invoice) {
  const intents = new Set();
  const payments = ctx.stripe.invoicePayments;
  if (payments && typeof payments.list === 'function') {
    const list = await payments.list({ invoice: invoice.id, limit: 100 });
    for (const p of list.data) {
      const id = p.payment && idOrNull(p.payment.payment_intent);
      if (id) intents.add(id);
    }
  }
  const own = idOrNull(invoice.payment_intent);
  if (own) intents.add(own);
  const failed = [];
  for (const id of intents) {
    const charges = await ctx.stripe.charges.list({ payment_intent: id, limit: 100 });
    for (const c of charges.data) if (c.status === 'failed') failed.push(c);
  }
  return failed;
}

module.exports = { jump, setupSubscription, currentPeriodEnd, latestInvoice, succeededCharges, failedChargesOnInvoice };
