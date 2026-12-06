import { periodEnd } from '../kit';
import { HOUR } from '../time';
import type { AdvanceResult, Charge, Invoice, ScenarioContext, StepDefinition, Subscription, TimeInput } from '../types';

/** How far past an event the clock lands, so Stripe has run it. */
export const SETTLE = 2 * HOUR;

/** Advances the scenario's clock, splitting the jump to respect the price's interval limit. */
export async function jump(ctx: ScenarioContext, to: TimeInput): Promise<AdvanceResult> {
  const result = await ctx.kit.advance(ctx.clock!, to, {
    maxStepSeconds: ctx.maxStepSeconds,
    timeoutMs: ctx.timeouts.advanceMs,
    signal: ctx.signal,
  });
  ctx.clock = { ...ctx.clock!, frozenTime: result.frozenTime, status: result.status, clock: result.clock };
  return result;
}

/** Jumps to SETTLE after `t`. */
export function jumpPast(ctx: ScenarioContext, t: number): Promise<AdvanceResult> {
  return jump(ctx, t + SETTLE);
}

async function setupSubscription(ctx: ScenarioContext, { paymentMethod, trialDays }: { paymentMethod: string; trialDays?: number }): Promise<void> {
  ctx.customer = await ctx.kit.createCustomerOnClock(ctx.clock!, {
    paymentMethod,
    email: ctx.options.email,
    name: ctx.options.customerName,
    metadata: ctx.options.customerMetadata,
    idempotencyKey: ctx.idempotencyKey('customer'),
  });
  ctx.subscription = await ctx.kit.subscribe(ctx.customer, ctx.priceInfo!, {
    trialDays,
    idempotencyKey: ctx.idempotencyKey('subscription'),
  });
}

/** The first step of every scenario: a customer on the clock with `paymentMethod` subscribes. */
export function setupStep({ paymentMethod, trialDays, expect, outcome }: {
  paymentMethod: string; trialDays?: number; expect: string[]; outcome?: string;
}): StepDefinition {
  const trial = trialDays === undefined ? 'no trial' : `a ${trialDays} day trial`;
  return {
    name: 'setup',
    description: `Customer with ${paymentMethod} subscribes with ${trial}.${outcome ? ` ${outcome}` : ''}`,
    expect,
    async run(ctx) {
      await setupSubscription(ctx, { paymentMethod, trialDays });
    },
  };
}

export function currentPeriodEnd(ctx: ScenarioContext): number {
  const end = periodEnd(ctx.subscription!.subscription);
  if (typeof end !== 'number') {
    throw new Error('Could not read the current period end from the subscription');
  }
  return end;
}

export function trialEnd(ctx: ScenarioContext): number {
  const end = ctx.subscription!.subscription.trial_end;
  if (typeof end !== 'number') {
    throw new Error(`Subscription ${ctx.subscription!.subscriptionId} has no trial_end, so the trial cannot be followed`);
  }
  return end;
}

export type InvoiceCheck = { invoice: Invoice; problem?: undefined } | { invoice?: undefined; problem: string };

/** The subscription's latest invoice, which the runner expands. */
export function latestInvoice(subscription: Subscription | null | undefined): InvoiceCheck {
  const invoice = subscription && subscription.latest_invoice;
  if (!invoice) return { problem: 'the subscription has no latest_invoice' };
  if (typeof invoice === 'string') return { problem: `latest_invoice ${invoice} is not expanded` };
  return { invoice };
}

/** The latest invoice when it is a subscription_cycle one; `label` names it in the problem otherwise. */
export function cycleInvoice(subscription: Subscription, label: string): InvoiceCheck {
  const found = latestInvoice(subscription);
  if (found.problem !== undefined) return found;
  const { invoice } = found;
  if (invoice.billing_reason !== 'subscription_cycle') {
    return { problem: `the latest invoice ${invoice.id} has billing_reason ${invoice.billing_reason}, expected ${label}` };
  }
  return found;
}

/** Charges on the customer that went through, newest first. */
export async function succeededCharges(ctx: ScenarioContext): Promise<Charge[]> {
  const charges = await ctx.stripe.charges.list({ customer: ctx.customer!.customerId, limit: 100 });
  return charges.data.filter((c) => c.status === 'succeeded');
}

const idOrNull = (value: any): string | null => (typeof value === 'string' ? value : value && typeof value.id === 'string' ? value.id : null);

/**
 * Failed charges on an invoice, retries included. From API version 2025-03-31 the PaymentIntent is
 * reached through invoice payments; before that the invoice carries payment_intent.
 */
export async function failedChargesOnInvoice(ctx: ScenarioContext, invoice: Invoice): Promise<Charge[]> {
  const intents = new Set<string>();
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
  const failed: Charge[] = [];
  for (const id of intents) {
    const charges = await ctx.stripe.charges.list({ payment_intent: id, limit: 100 });
    for (const c of charges.data) if (c.status === 'failed') failed.push(c);
  }
  return failed;
}
