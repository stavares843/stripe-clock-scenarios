import { periodEnd } from '../kit';
import type { AdvanceResult, Invoice, ScenarioContext, StripeObject, Subscription, TimeInput } from '../types';

/** Advances the scenario's clock, splitting the jump to respect the price's interval limit. */
export async function jump(ctx: ScenarioContext, to: TimeInput): Promise<AdvanceResult> {
  const result = await ctx.kit.advance(ctx.clock!, to, {
    maxStepSeconds: ctx.maxStepSeconds,
    timeoutMs: ctx.options.advanceTimeoutMs,
    signal: ctx.signal,
  });
  ctx.clock = { ...ctx.clock!, frozenTime: result.frozenTime, status: result.status, clock: result.clock };
  return result;
}

export async function setupSubscription(ctx: ScenarioContext, { paymentMethod, trialDays }: { paymentMethod: string; trialDays?: number }): Promise<void> {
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

export function currentPeriodEnd(ctx: ScenarioContext): number {
  const end = periodEnd(ctx.subscription!.subscription);
  if (typeof end !== 'number') {
    throw new Error('Could not read the current period end from the subscription');
  }
  return end;
}

/** The subscription's latest invoice, which the runner expands. Read invoice only once problem is unset. */
export function latestInvoice(subscription: Subscription | null | undefined): { invoice: Invoice; problem?: string } {
  const invoice = subscription && subscription.latest_invoice;
  if (!invoice) return { problem: 'the subscription has no latest_invoice' } as { invoice: Invoice; problem: string };
  if (typeof invoice === 'string') return { problem: `latest_invoice ${invoice} is not expanded` } as { invoice: Invoice; problem: string };
  return { invoice };
}

/** Charges on the customer that went through, newest first. */
export async function succeededCharges(ctx: ScenarioContext): Promise<StripeObject[]> {
  const charges = await ctx.stripe.charges.list({ customer: ctx.customer!.customerId, limit: 100 });
  return charges.data.filter((c) => c.status === 'succeeded');
}

const idOrNull = (value: any): string | null => (typeof value === 'string' ? value : value && typeof value.id === 'string' ? value.id : null);

/**
 * Failed charges on an invoice, retries included. From API version 2025-03-31 the PaymentIntent is
 * reached through invoice payments; before that the invoice carries payment_intent.
 */
export async function failedChargesOnInvoice(ctx: ScenarioContext, invoice: Invoice): Promise<StripeObject[]> {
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
  const failed: StripeObject[] = [];
  for (const id of intents) {
    const charges = await ctx.stripe.charges.list({ payment_intent: id, limit: 100 });
    for (const c of charges.data) if (c.status === 'failed') failed.push(c);
  }
  return failed;
}
