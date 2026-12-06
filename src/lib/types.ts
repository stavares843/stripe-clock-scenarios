import type { Evidence, RenewalEndStatus } from './constants';

export type { Evidence, RenewalEndStatus };

// Stripe objects are typed loosely on purpose: the peer range spans stripe-node majors whose
// generated types differ. Cast to your stripe-node types if you want them.

/** A Stripe API object as returned by the SDK. */
export interface StripeObject {
  id: string;
  object?: string;
  livemode?: boolean;
  created?: number;
  metadata?: Record<string, string> | null;
  [key: string]: unknown;
}

export interface TestClock extends StripeObject {
  frozen_time: number;
  status: 'ready' | 'advancing' | 'internal_failure' | string;
  name?: string | null;
}

export interface Invoice extends StripeObject {
  status?: string | null;
  billing_reason?: string | null;
  attempt_count?: number;
  amount_paid?: number;
  next_payment_attempt?: number | null;
  /** Before API version 2025-03-31. */
  payment_intent?: string | StripeObject | null;
}

export interface Charge extends StripeObject {
  status?: string;
  disputed?: boolean;
  payment_intent?: string | StripeObject | null;
}

export interface InvoicePayment extends StripeObject {
  payment?: { payment_intent?: string | StripeObject | null } | null;
}

export interface Price extends StripeObject {
  recurring?: { interval?: string } | null;
  product?: string | StripeObject | null;
}

export interface Subscription extends StripeObject {
  status: string;
  trial_end?: number | null;
  current_period_end?: number;
  items?: { data: Array<{ current_period_end?: number }> };
  /** Expanded by the runner and by waitForSubscriptionStatus({ expand: ['latest_invoice'] }). */
  latest_invoice?: string | Invoice | null;
}

export interface Dispute extends StripeObject {
  status: string;
  charge: string | StripeObject;
}

/** The stripe-node client, or anything shaped like the parts the kit calls (StripeApi). */
export type StripeClient = unknown;

/** A clock, customer, subscription or price: an id, a Stripe object, or a primitive's result. */
export type ClockRef = string | { clockId: string } | { id: string };
export type CustomerRef = string | { customerId: string } | { id: string };
export type SubscriptionRef = string | { subscriptionId: string } | { id: string };
export type PriceRef = string | { priceId: string } | { id: string };

/** A Date, unix seconds, or unix milliseconds. */
export type TimeInput = Date | number;

export interface PollOptions {
  /** Default 30000. Must be finite and greater than 0. */
  timeoutMs?: number;
  /** Default 1000. Must be finite and greater than 0. */
  intervalMs?: number;
  /** Stops the poll with an AbortError once fired. */
  signal?: AbortSignal | null;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  describe?: () => string;
}

export interface KitOptions {
  /** Required. Must start with sk_test_ or rk_test_. */
  apiKey: string;
  /** Your own stripe-node client. Its key is checked too where it can be read. */
  client?: StripeClient;
  /** Extra config for the client the kit creates (ignored with `client`). */
  stripeConfig?: Record<string, unknown>;
  /** Default 2000. */
  pollIntervalMs?: number;
  /** Default 120000, per advance. */
  advanceTimeoutMs?: number;
  /** Default 30000. */
  statusTimeoutMs?: number;
  /** How long cleanup waits for an advancing clock. Default 30000. */
  cleanupWaitMs?: number;
  /** Default signal for every wait the kit does. */
  signal?: AbortSignal;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

export interface KitSettings {
  pollIntervalMs: number;
  advanceTimeoutMs: number;
  statusTimeoutMs: number;
  cleanupWaitMs: number;
}

export interface ClockResult {
  clockId: string;
  frozenTime: number;
  status: string;
  clock: TestClock;
}

export interface AdvanceResult extends ClockResult {
  jumps: number;
}

export interface CustomerResult {
  clockId: string;
  customerId: string;
  paymentMethodId: string | null;
  customer: StripeObject;
}

export interface PaymentMethodResult {
  customerId: string;
  paymentMethodId: string;
  paymentMethod: StripeObject;
}

export interface SubscribeResult {
  customerId: string;
  priceId: string;
  subscriptionId: string;
  status: string;
  subscription: Subscription;
}

export interface PriceInfo {
  priceId: string;
  productId?: string | null;
  /** True when the kit created the price, so archivePrice will archive it. */
  created: boolean;
  price: Price;
}

export interface DisputeResult {
  customerId: string;
  chargeId: string;
  disputeId: string;
  dispute: Dispute;
}

export interface CleanupResult {
  clockId: string;
  deleted: boolean;
  alreadyGone?: boolean;
}

export interface SweepOptions {
  /**
   * Leave anything created more recently than this alone. Default 3600, so a
   * run in progress elsewhere keeps its clock. 0 sweeps everything tagged.
   */
  olderThanSeconds?: number;
  /** List only. */
  dryRun?: boolean;
}

export interface SweepResult {
  dryRun: boolean;
  /** Test clock ids deleted (or that would be). */
  clocks: string[];
  prices: string[];
  products: string[];
  errors: Array<{ what: string; id: string; message: string; error: unknown }>;
}

export interface WaitOptions {
  timeoutMs?: number;
  intervalMs?: number;
  signal?: AbortSignal | null;
}

export interface Kit {
  /** The Stripe client. Not enumerable, so logging the kit does not print it. */
  readonly stripe: StripeApi;
  readonly settings: KitSettings;
  /** Lists test clocks once, which only works in test mode. Runs before the first write. */
  verifyTestMode(): Promise<true>;
  createClock(frozenTime?: TimeInput, options?: { name?: string; idempotencyKey?: string }): Promise<ClockResult>;
  createCustomerOnClock(
    clock: ClockRef,
    options?: {
      paymentMethod?: string | null;
      email?: string;
      name?: string;
      metadata?: Record<string, string>;
      /** Also used, with ":payment-method" appended, for attaching the card. */
      idempotencyKey?: string;
    }
  ): Promise<CustomerResult>;
  setPaymentMethod(customer: CustomerRef, paymentMethod: string, options?: { idempotencyKey?: string }): Promise<PaymentMethodResult>;
  subscribe(
    customer: CustomerRef,
    price: PriceRef,
    options?: { trialDays?: number; trialEnd?: TimeInput; params?: Record<string, unknown>; idempotencyKey?: string }
  ): Promise<SubscribeResult>;
  /** Resolves with the Stripe test clock object once it is ready. */
  waitForClockReady(clock: ClockRef, options?: WaitOptions & { atLeast?: number }): Promise<TestClock>;
  advance(clock: ClockRef, to: TimeInput, options?: WaitOptions & { maxStepSeconds?: number }): Promise<AdvanceResult>;
  /** Resolves with the Stripe subscription object once it has one of the statuses. */
  waitForSubscriptionStatus(
    subscription: SubscriptionRef,
    expected: string | string[],
    options?: WaitOptions & { expand?: string[] }
  ): Promise<Subscription>;
  ensurePrice(options?: {
    price?: PriceRef;
    currency?: string;
    unitAmount?: number;
    interval?: 'day' | 'week' | 'month' | 'year';
    productName?: string;
    idempotencyKey?: string;
  }): Promise<PriceInfo>;
  archivePrice(priceInfo: PriceInfo | null | undefined): Promise<{ archived: boolean; priceId?: string; productId?: string | null }>;
  cleanup(clock: ClockRef, options?: { timeoutMs?: number; intervalMs?: number }): Promise<CleanupResult>;
  sweep(options?: SweepOptions): Promise<SweepResult>;
  findDispute(customer: CustomerRef, options?: WaitOptions): Promise<DisputeResult>;
  pollUntil<T>(check: () => T | Promise<T>, options?: PollOptions): Promise<NonNullable<T>>;
}


export type ScenarioName = 'trial-converts' | 'trial-canceled' | 'renewal-fails' | 'dispute';

export interface Step {
  index: number;
  name: string;
  description: string;
  expect: string[] | null;
  frozenTime?: number;
  /** The clock time as an ISO string. */
  at?: string;
  status?: string | null;
}

export interface ScenarioIds {
  priceId?: string;
  clockId?: string;
  customerId?: string;
  subscriptionId?: string;
}

export interface OnStepArgs {
  step: Step;
  clock: TestClock;
  customer: StripeObject | null;
  subscription: Subscription | null;
  stripe: StripeApi;
  ids: ScenarioIds;
  data: Record<string, any>;
  signal?: AbortSignal;
}

export interface ScenarioOptions extends Partial<KitOptions> {
  /** A kit from createKit. Without it, apiKey is required. */
  kit?: Kit;
  /** Your own recurring price. Without it a throwaway one is created and archived. */
  price?: PriceRef;
  startTime?: TimeInput;
  /** Base of the idempotency keys for this run (letters, digits, - and _). Default: a random UUID. */
  runId?: string;
  keep?: boolean;
  maxStepSeconds?: number;
  signal?: AbortSignal;
  onStep?: (args: OnStepArgs) => void | Promise<void>;
  onProgress?: (
    event:
      | { type: 'step:start' | 'step:done'; step: Step }
      | { type: 'notice'; step: Step | null; message: string }
      | { type: 'cleanup'; clockId: string }
  ) => void;
  email?: string;
  customerName?: string;
  customerMetadata?: Record<string, string>;
  // Scenario options
  trialDays?: number;
  immediate?: boolean;
  /** renewal-fails: fixed jump, in days after the renewal, used only when the invoice has no next_payment_attempt. */
  retryDays?: number;
  /** renewal-fails: the latest a retry may be scheduled, in days after the renewal. */
  dunningDays?: number;
  /** renewal-fails: one or more of canceled, unpaid, paused, past_due. */
  finalStatus?: RenewalEndStatus | RenewalEndStatus[];
  /** renewal-fails: statuses renewal-failed and retrying accept. Default ['past_due']. */
  retryingStatus?: string | string[];
  evidence?: Evidence | null;
  disputeTimeoutMs?: number;
}

export interface ScenarioResult {
  scenario: string;
  /** The run id the idempotency keys were built from. */
  runId: string;
  /** Fallbacks and other things a step did that you should know about. */
  notices: Array<{ step: string | null; message: string }>;
  ids: ScenarioIds;
  timeline: Array<{ name: string; at: string; frozenTime: number; status: string | null }>;
  kept: boolean;
  cleanedUp: boolean;
}

export interface ScenarioDefinition {
  name: string;
  summary: string;
  defaults: Record<string, unknown>;
  steps(options: Record<string, any>): StepDefinition[];
}

type Params = Record<string, unknown>;
type RequestOptions = { idempotencyKey: string };

interface ListPage<T> {
  data: T[];
  has_more?: boolean;
}

interface Listable<T> {
  list(params?: Params): Promise<ListPage<T>>;
}

/** The parts of stripe-node the kit calls, typed only as far as the kit reads them. */
export interface StripeApi {
  testHelpers: {
    testClocks: Listable<TestClock> & {
      create(params: Params, options?: RequestOptions): Promise<TestClock>;
      retrieve(id: string): Promise<TestClock>;
      advance(id: string, params: Params): Promise<TestClock>;
      del(id: string): Promise<unknown>;
    };
  };
  balance: { retrieve(): Promise<{ livemode?: boolean; [key: string]: unknown }> };
  customers: {
    create(params: Params, options?: RequestOptions): Promise<StripeObject>;
    update(id: string, params: Params): Promise<StripeObject>;
    retrieve(id: string): Promise<StripeObject>;
  };
  paymentMethods: {
    attach(id: string, params: Params, options?: RequestOptions): Promise<StripeObject>;
    update(id: string, params: Params): Promise<StripeObject>;
  };
  subscriptions: {
    create(params: Params, options?: RequestOptions): Promise<Subscription>;
    retrieve(id: string, params?: Params): Promise<Subscription>;
    update(id: string, params: Params): Promise<Subscription>;
    cancel(id: string): Promise<Subscription>;
  };
  prices: Listable<Price> & {
    retrieve(id: string): Promise<Price>;
    create(params: Params, options?: RequestOptions): Promise<Price>;
    update(id: string, params: Params): Promise<StripeObject>;
  };
  products: Listable<StripeObject> & { update(id: string, params: Params): Promise<StripeObject> };
  charges: Listable<Charge>;
  disputes: Listable<Dispute> & {
    retrieve(id: string): Promise<Dispute>;
    update(id: string, params: Params): Promise<Dispute>;
  };
  invoices: { retrieve(id: string): Promise<Invoice> };
  /** From API version 2025-03-31. */
  invoicePayments?: Listable<InvoicePayment>;
}

/** What a scenario step works with; built by runScenario. Options and Data narrow it per scenario. */
export interface ScenarioContext<Options extends ScenarioOptions = ScenarioOptions & Record<string, any>, Data extends object = Record<string, any>> {
  stepKey: string;
  idempotencyKey(what: string): string;
  /** The run's advance and status timeouts, with the kit's settings filled in. */
  timeouts: { advanceMs: number; statusMs: number };
  notice(message: string): void;
  kit: Kit;
  stripe: StripeApi;
  options: Options;
  priceInfo: PriceInfo | null;
  maxStepSeconds: number | undefined;
  signal: AbortSignal | undefined;
  clock: ClockResult | null;
  customer: CustomerResult | null;
  subscription: SubscribeResult | null;
  data: Data;
}

/** A scenario step as the built-in scenarios define it. */
export interface StepDefinition<Options extends ScenarioOptions = ScenarioOptions & Record<string, any>, Data extends object = Record<string, any>> {
  name: string;
  description: string;
  expect?: string[];
  run(ctx: ScenarioContext<Options, Data>): Promise<void>;
  verify?(ctx: ScenarioContext<Options, Data>, subscription: Subscription): string | null | Promise<string | null>;
}
