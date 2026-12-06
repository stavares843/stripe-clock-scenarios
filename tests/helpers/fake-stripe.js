'use strict';

// A small in-memory stand-in for the parts of the Stripe SDK the kit uses.
// It models just enough billing behaviour (trials, renewals, a failing card,
// dunning, disputes) for the scenarios to walk through their steps, and it
// records every call so tests can assert order.
//
// Billing is derived from the clock's frozen_time on every read: an invoice
// at subscription creation, one at the trial end, one per 30 day period after
// that (config.periodDays changes the length). A charge on
// pm_card_chargeCustomerFail fails and is retried every RETRY_EVERY (or
// config.retryEvery) until DUNNING has passed, then the subscription ends.
//
// Each invoice attempt that is really charged has a charge on the invoice's
// PaymentIntent (pi_<invoice id>), which invoicePayments.list points to, as in
// API versions from 2025-03-31 on. config.legacyInvoiceApi drops
// invoicePayments and puts payment_intent on the invoice instead, the older
// shape. config.retriesNotCharged counts retries in attempt_count without
// charging them, which Stripe does when there is no new payment method to try.

const DAY = 86400;
const PERIOD = 30 * DAY;
const DUNNING = 14 * DAY;
const RETRY_EVERY = 2 * DAY;
const AMOUNT = 1500;
const FAILING = 'pm_card_chargeCustomerFail';
const DISPUTING = 'pm_card_createDispute';

function stripeError(message, extra) {
  return Object.assign(new Error(message), extra);
}

function createFakeStripe(config = {}) {
  const calls = [];
  const state = {
    clocks: new Map(),
    customers: new Map(),
    subs: new Map(),
    prices: new Map(),
    products: new Map(),
    disputes: new Map(),
    pms: new Map(),
    idempotent: new Map(),
    seq: 0,
  };
  const period = config.periodDays ? config.periodDays * DAY : PERIOD;
  const readyAfter = config.readyAfter == null ? 2 : config.readyAfter;
  const staleReads = config.staleReads == null ? 1 : config.staleReads;
  const retryEvery = config.retryEvery || RETRY_EVERY;
  const nextId = (prefix) => `${prefix}_${++state.seq}`;
  // Wall clock time in unix seconds, for `created`. Follows the kit's fake time when given.
  const wallNow = () => Math.floor((config.now ? config.now() : Date.UTC(2026, 0, 1)) / 1000);

  function paginate(items, params = {}) {
    let start = 0;
    if (params.starting_after) start = items.findIndex((i) => i.id === params.starting_after) + 1;
    const limit = params.limit || 10;
    const data = items.slice(start, start + limit);
    return { object: 'list', data, has_more: start + limit < items.length };
  }

  function record(name, args, options) {
    calls.push(options === undefined ? { name, args } : { name, args, options });
    const failure = config.fail && config.fail[name];
    if (failure) {
      if (typeof failure === 'function') {
        const err = failure(args);
        if (err) throw err;
      } else {
        throw failure;
      }
    }
  }

  /**
   * Like Stripe: a create with an idempotency key it has already seen returns
   * the first response instead of creating again. Different parameters under
   * the same key are refused.
   */
  async function idempotent(name, params, options, create) {
    const key = options && options.idempotencyKey;
    if (!key) return create();
    const seen = state.idempotent.get(key);
    const body = JSON.stringify([name, params]);
    if (seen) {
      if (seen.body !== body) {
        throw stripeError('Keys for idempotent requests can only be used with the same parameters they were first used with.', {
          statusCode: 400,
          type: 'StripeIdempotencyError',
        });
      }
      return structuredClone(seen.response);
    }
    const response = await create();
    state.idempotent.set(key, { body, response: structuredClone(response) });
    return response;
  }

  function publicClock(clock) {
    const { id, object, livemode, frozen_time, status, name, created } = clock;
    return { id, object, livemode, frozen_time, status, name, created };
  }

  function clockOfCustomer(customerId) {
    const c = state.customers.get(customerId);
    return state.clocks.get(c.test_clock);
  }

  function nowFor(sub) {
    return clockOfCustomer(sub.customer).frozen_time;
  }

  function periodEndAt(sub, t) {
    const anchor = sub.trial_end || sub.start;
    if (t < anchor) return anchor;
    return anchor + (Math.floor((t - anchor) / period) + 1) * period;
  }

  /** The customer's default card at clock time `at` (the last one set at or before it). */
  function tokenAt(customer, at) {
    let token = null;
    for (const entry of customer.tokens) if (entry.at <= at) token = entry.token;
    return token;
  }

  /**
   * Every invoice the subscription has at clock time `t`, oldest first, plus
   * when and how the subscription ended, if it has.
   */
  function billing(sub, t) {
    const customer = state.customers.get(sub.customer);
    const invoices = [sub.firstInvoice];
    let endedAt = null;
    let endStatus = null;
    if (sub.canceled_at != null) {
      endedAt = sub.canceled_at;
      endStatus = 'canceled';
    }
    const boundaries = [];
    // skipTrialEndInvoice: Stripe has not made the trial-end invoice yet.
    if (sub.trial_end && !config.skipTrialEndInvoice) boundaries.push(sub.trial_end);
    let next = sub.trial_end ? sub.trial_end + period : sub.start + period;
    while (next <= t) {
      boundaries.push(next);
      next += period;
    }
    for (const b of boundaries) {
      if (b > t) break;
      if (endedAt != null && b >= endedAt) break;
      if (sub.cancel_at_period_end && sub.cancel_requested_at != null && sub.cancel_requested_at < b) {
        endedAt = b;
        endStatus = 'canceled';
        break;
      }
      const token = tokenAt(customer, b);
      const invoice = {
        id: `in_${sub.id}_${invoices.length}`,
        created: b,
        billing_reason: 'subscription_cycle',
        amount_due: AMOUNT,
        attempts: [{ at: b, token, ok: token !== FAILING, charged: true }],
      };
      invoices.push(invoice);
      if (token === FAILING) {
        for (let r = b + retryEvery; r <= b + DUNNING && r <= t; r += retryEvery) {
          const retryToken = tokenAt(customer, r);
          invoice.attempts.push({ at: r, token: retryToken, ok: retryToken !== FAILING, charged: !config.retriesNotCharged });
          if (retryToken !== FAILING) break;
        }
        const paid = invoice.attempts.some((a) => a.ok);
        if (!paid && t >= b + DUNNING) {
          endedAt = b + DUNNING;
          endStatus = config.dunningEndStatus || 'canceled';
          break;
        }
      }
    }
    return { invoices, endedAt, endStatus };
  }

  function invoiceView(sub, invoice, t) {
    const paid = invoice.amount_due === 0 || invoice.attempts.some((a) => a.ok);
    let nextAttempt = null;
    if (!paid) {
      const after = invoice.attempts[invoice.attempts.length - 1].at + retryEvery;
      if (after <= invoice.created + DUNNING && after > t) nextAttempt = after;
    }
    if (config.nextPaymentAttempt) nextAttempt = config.nextPaymentAttempt(nextAttempt, { invoice, t });
    return {
      id: invoice.id,
      object: 'invoice',
      livemode: false,
      subscription: sub.id,
      customer: sub.customer,
      created: invoice.created,
      billing_reason: invoice.billing_reason,
      amount_due: invoice.amount_due,
      amount_paid: paid ? invoice.amount_due : 0,
      status: paid ? 'paid' : 'open',
      attempt_count: invoice.attempts.length,
      ...(config.legacyInvoiceApi && invoice.attempts.length ? { payment_intent: `pi_${invoice.id}` } : {}),
      ...(config.hideNextPaymentAttempt ? {} : { next_payment_attempt: nextAttempt }),
    };
  }

  function statusOf(sub) {
    const t = nowFor(sub);
    if (config.subscriptionStatus) return config.subscriptionStatus(sub, t);
    const { invoices, endedAt, endStatus } = billing(sub, t);
    if (endedAt != null && t >= endedAt) return endStatus;
    if (sub.trial_end && t < sub.trial_end) return 'trialing';
    const latest = invoiceView(sub, invoices[invoices.length - 1], t);
    if (latest.status === 'open') return config.failedStatus || 'past_due';
    return 'active';
  }

  function view(sub, params) {
    const t = nowFor(sub);
    const { invoices } = billing(sub, t);
    const latest = invoiceView(sub, invoices[invoices.length - 1], t);
    const expand = (params && params.expand) || [];
    return {
      id: sub.id,
      object: 'subscription',
      livemode: false,
      customer: sub.customer,
      status: statusOf(sub),
      trial_end: sub.trial_end || null,
      cancel_at_period_end: Boolean(sub.cancel_at_period_end),
      metadata: sub.metadata || {},
      items: { data: [{ price: { id: sub.price }, current_period_end: periodEndAt(sub, t) }] },
      // latestInvoiceView: hand back a different expanded latest_invoice
      // without changing the subscription's status.
      latest_invoice: expand.includes('latest_invoice') ? (config.latestInvoiceView ? config.latestInvoiceView(latest, t) : latest) : latest.id,
    };
  }

  /** Every charge on the customer's invoices (or everyone's), at the clock's current time. */
  function chargesFor(customerId) {
    const charges = [];
    for (const sub of state.subs.values()) {
      if (customerId !== undefined && sub.customer !== customerId) continue;
      const t = nowFor(sub);
      for (const invoice of billing(sub, t).invoices) {
        if (invoice.amount_due === 0) continue;
        invoice.attempts.forEach((attempt, n) => {
          if (attempt.charged === false) return;
          charges.push({
            id: `ch_${invoice.id}_${n + 1}`,
            object: 'charge',
            livemode: false,
            customer: sub.customer,
            payment_intent: `pi_${invoice.id}`,
            ...(config.legacyInvoiceApi ? { invoice: invoice.id } : {}),
            created: attempt.at,
            amount: invoice.amount_due,
            status: attempt.ok ? 'succeeded' : 'failed',
            paid: attempt.ok,
            token: attempt.token,
            clockTime: t,
          });
        });
      }
    }
    return charges.reverse();
  }

  /** The invoice with this id and the subscription it belongs to, at the clock's current time. */
  function findInvoice(id) {
    for (const sub of state.subs.values()) {
      const t = nowFor(sub);
      const invoice = billing(sub, t).invoices.find((i) => i.id === id);
      if (invoice) return { sub, invoice, t };
    }
    return null;
  }
  const stripe = {
    calls,
    state,
    testHelpers: {
      testClocks: {
        async list(params) {
          record('testClocks.list', params);
          // Stripe rejects test helper endpoints for a live key.
          if (config.liveKey) {
            throw stripeError('Test clocks are only available in test mode.', { statusCode: 400, type: 'StripeInvalidRequestError' });
          }
          return paginate([...state.clocks.values()].filter((c) => !c.deleted).map(publicClock), params);
        },
        async create(params, options) {
          record('testClocks.create', params, options);
          return idempotent('testClocks.create', params, options, () => {
            const clock = {
              id: nextId('clock'),
              object: 'test_helpers.test_clock',
              livemode: Boolean(config.liveClock),
              frozen_time: params.frozen_time,
              status: 'ready',
              name: params.name,
              created: wallNow(),
              pending: 0,
              staleReads: 0,
            };
            state.clocks.set(clock.id, clock);
            return publicClock(clock);
          });
        },
        async retrieve(id) {
          record('testClocks.retrieve', id);
          const clock = state.clocks.get(id);
          if (!clock || clock.deleted) throw stripeError('No such test clock', { code: 'resource_missing', statusCode: 404 });
          if (clock.status === 'advancing') {
            // Right after an advance call a read can still show the old,
            // ready clock. The kit must not take that as the advance being done.
            if (clock.staleReads > 0) {
              clock.staleReads -= 1;
              return { ...publicClock(clock), status: 'ready' };
            }
            if (!config.neverReady) {
              clock.pending -= 1;
              if (clock.pending < 0) {
                if (config.clockFailure) {
                  clock.status = 'internal_failure';
                } else {
                  clock.status = 'ready';
                  clock.frozen_time = clock.target;
                }
              }
            }
          }
          return publicClock(clock);
        },
        async advance(id, params) {
          record('testClocks.advance', { id, ...params });
          const clock = state.clocks.get(id);
          if (clock.status === 'advancing') {
            throw stripeError('This test clock is advancing. Wait until it is ready.', { statusCode: 400 });
          }
          if (params.frozen_time < clock.frozen_time) throw stripeError('cannot move backwards');
          if (config.maxAdvanceSeconds && params.frozen_time - clock.frozen_time > config.maxAdvanceSeconds) {
            throw stripeError('advance exceeds two intervals');
          }
          // frozen_time only moves once the clock is ready again.
          clock.target = params.frozen_time;
          clock.status = 'advancing';
          clock.pending = readyAfter;
          clock.staleReads = staleReads;
          return { ...publicClock(clock), status: 'advancing' };
        },
        async del(id) {
          record('testClocks.del', id);
          const clock = state.clocks.get(id);
          if (!clock || clock.deleted) throw stripeError('No such test clock', { code: 'resource_missing', statusCode: 404 });
          if (clock.status === 'advancing' && config.allowDeleteWhileAdvancing !== true) {
            throw stripeError('This test clock is advancing and cannot be deleted yet.', { statusCode: 400 });
          }
          clock.deleted = true;
          return { id, deleted: true };
        },
      },
    },
    customers: {
      async create(params, options) {
        record('customers.create', params, options);
        return idempotent('customers.create', params, options, () => {
          const c = {
            id: nextId('cus'),
            object: 'customer',
            livemode: false,
            test_clock: params.test_clock,
            email: params.email,
            metadata: params.metadata || {},
            invoice_settings: {},
            tokens: [],
          };
          state.customers.set(c.id, c);
          const { tokens, ...visible } = c;
          return { ...visible };
        });
      },
      async update(id, params) {
        record('customers.update', { id, ...params });
        const c = state.customers.get(id);
        const pmId = params.invoice_settings && params.invoice_settings.default_payment_method;
        if (pmId) {
          c.tokens.push({ token: state.pms.get(pmId), at: clockOfCustomer(id).frozen_time });
          c.invoice_settings = { default_payment_method: pmId };
        }
        return { ...c };
      },
      async retrieve(id) {
        record('customers.retrieve', id);
        const { tokens, ...customer } = state.customers.get(id);
        return customer;
      },
    },
    paymentMethods: {
      async attach(token, params, options) {
        record('paymentMethods.attach', { token, ...params }, options);
        return idempotent('paymentMethods.attach', { token, ...params }, options, () => {
          const id = nextId('pm');
          state.pms.set(id, token);
          return { id, object: 'payment_method', livemode: false, customer: params.customer };
        });
      },
      async update(id, params) {
        record('paymentMethods.update', { id, ...params });
        return { id, object: 'payment_method', livemode: false, metadata: params.metadata || {} };
      },
    },
    subscriptions: {
      async create(params, options) {
        record('subscriptions.create', params, options);
        return idempotent('subscriptions.create', params, options, () => {
          const customer = state.customers.get(params.customer);
          const start = state.clocks.get(customer.test_clock).frozen_time;
          const trialEnd = params.trial_period_days ? start + params.trial_period_days * DAY : params.trial_end || null;
          const id = nextId('sub');
          const token = tokenAt(customer, start);
          // trialInvoiceAmount: a misbehaving setup that charges up front despite the trial.
          const amount = trialEnd ? config.trialInvoiceAmount || 0 : AMOUNT;
          const sub = {
            id,
            customer: params.customer,
            price: params.items[0].price,
            start,
            trial_end: trialEnd,
            metadata: params.metadata,
            firstInvoice: {
              id: `in_${id}_0`,
              created: start,
              billing_reason: 'subscription_create',
              amount_due: amount,
              attempts: amount ? [{ at: start, token, ok: token !== FAILING }] : [],
            },
          };
          state.subs.set(sub.id, sub);
          return view(sub, params);
        });
      },
      async retrieve(id, params) {
        record('subscriptions.retrieve', { id, ...(params || {}) });
        return view(state.subs.get(id), params);
      },
      async update(id, params) {
        record('subscriptions.update', { id, ...params });
        const sub = state.subs.get(id);
        Object.assign(sub, params);
        if (params.cancel_at_period_end) sub.cancel_requested_at = nowFor(sub);
        return view(sub, params);
      },
      async cancel(id) {
        record('subscriptions.cancel', id);
        const sub = state.subs.get(id);
        sub.canceled_at = nowFor(sub);
        return view(sub);
      },
    },
    prices: {
      async create(params, options) {
        record('prices.create', params, options);
        return idempotent('prices.create', params, options, () => {
          const product = {
            id: nextId('prod'),
            object: 'product',
            livemode: false,
            active: true,
            created: wallNow(),
            name: params.product_data && params.product_data.name,
            metadata: (params.product_data && params.product_data.metadata) || {},
          };
          state.products.set(product.id, product);
          const price = {
            id: nextId('price'),
            object: 'price',
            livemode: false,
            product: product.id,
            recurring: params.recurring,
            active: true,
            created: wallNow(),
            metadata: params.metadata || {},
          };
          state.prices.set(price.id, price);
          return { ...price };
        });
      },
      async retrieve(id) {
        record('prices.retrieve', id);
        const price = state.prices.get(id) || (config.prices && config.prices[id]);
        if (!price) throw stripeError('No such price', { code: 'resource_missing', statusCode: 404 });
        return { ...price };
      },
      async update(id, params) {
        record('prices.update', { id, ...params });
        const price = state.prices.get(id);
        if (price) Object.assign(price, params);
        return { id, ...params };
      },
      async list(params) {
        record('prices.list', params);
        const all = [...state.prices.values()].filter((p) => params.active == null || p.active === params.active);
        return paginate(all.map((p) => ({ ...p })), params);
      },
    },
    products: {
      async update(id, params) {
        record('products.update', { id, ...params });
        const product = state.products.get(id);
        if (product) Object.assign(product, params);
        return { id, ...params };
      },
      async list(params) {
        record('products.list', params);
        const all = [...state.products.values()].filter((p) => params.active == null || p.active === params.active);
        return paginate(all.map((p) => ({ ...p })), params);
      },
    },
    charges: {
      async list(params) {
        record('charges.list', params);
        const data = [];
        for (const charge of chargesFor(params.customer)) {
          if (params.payment_intent && charge.payment_intent !== params.payment_intent) continue;
          const { token, clockTime, ...visible } = charge;
          // pm_card_createDispute: the successful charge is disputed, after
          // disputeAfterSeconds of clock time (0 by default).
          const disputed = charge.paid && token === DISPUTING && clockTime - charge.created >= (config.disputeAfterSeconds || 0);
          if (disputed && !state.disputes.has(charge.id)) {
            state.disputes.set(charge.id, {
              id: `dp_${charge.id}`,
              object: 'dispute',
              livemode: false,
              charge: charge.id,
              status: 'needs_response',
              reason: 'fraudulent',
            });
          }
          data.push({ ...visible, disputed: state.disputes.has(charge.id) });
        }
        return { object: 'list', data: data.slice(0, params.limit || 10), has_more: data.length > (params.limit || 10) };
      },
    },
    invoices: {
      async retrieve(id) {
        record('invoices.retrieve', id);
        const found = findInvoice(id);
        if (!found) throw stripeError('No such invoice', { code: 'resource_missing', statusCode: 404 });
        return invoiceView(found.sub, found.invoice, found.t);
      },
    },
    invoicePayments: {
      async list(params) {
        record('invoicePayments.list', params);
        const found = findInvoice(params.invoice);
        if (!found || !found.invoice.attempts.length) return { object: 'list', data: [], has_more: false };
        const view = invoiceView(found.sub, found.invoice, found.t);
        const payment = {
          id: `inpay_${found.invoice.id}`,
          object: 'invoice_payment',
          livemode: false,
          invoice: found.invoice.id,
          status: view.status === 'paid' ? 'paid' : 'open',
          payment: { type: 'payment_intent', payment_intent: `pi_${found.invoice.id}` },
        };
        return { object: 'list', data: [payment], has_more: false };
      },
    },
    balance: {
      async retrieve() {
        record('balance.retrieve');
        // balanceLivemode lets a test hand back any value, missing included.
        const livemode = 'balanceLivemode' in config ? config.balanceLivemode : Boolean(config.liveKey);
        return { object: 'balance', livemode, available: [], pending: [] };
      },
    },
    disputes: {
      async list(params) {
        record('disputes.list', params);
        const d = state.disputes.get(params.charge);
        return { data: d ? [{ ...d }] : [] };
      },
      async update(id, params) {
        record('disputes.update', { id, ...params });
        for (const d of state.disputes.values()) {
          if (d.id === id) d.status = params.evidence.uncategorized_text === 'winning_evidence' ? 'won' : 'lost';
        }
        return { id };
      },
      async retrieve(id) {
        record('disputes.retrieve', id);
        for (const d of state.disputes.values()) if (d.id === id) return { ...d };
        throw stripeError('No such dispute');
      },
    },
  };
  if (config.legacyInvoiceApi) delete stripe.invoicePayments;
  // Like a real client, every call returns to the event loop before it
  // answers, so a loop of calls cannot starve timers (test timeouts included).
  const yieldFirst = (resource) => {
    for (const [name, value] of Object.entries(resource)) {
      if (typeof value === 'function') {
        resource[name] = async (...args) => {
          await new Promise((r) => setImmediate(r));
          return value(...args);
        };
      } else if (value && typeof value === 'object') {
        yieldFirst(value);
      }
    }
  };
  for (const key of Object.keys(stripe)) {
    if (key !== 'calls' && key !== 'state') yieldFirst(stripe[key]);
  }
  // Emulate how stripe-node stores the key, so the client key guard can read it.
  if (config.authenticatorKey) {
    stripe._authenticator = Object.assign(async () => {}, { _apiKey: config.authenticatorKey });
  }
  if (config.authField) {
    stripe.getApiField = (key) => (key === 'auth' ? config.authField : undefined);
  }
  return stripe;
}

/** Fake time: sleep() moves now() forward instead of waiting. */
function fakeTime(start = Date.UTC(2026, 0, 1)) {
  let t = start;
  return {
    now: () => t,
    sleep: async (ms) => {
      t += ms;
      await new Promise((r) => setImmediate(r));
    },
  };
}

const TEST_KEY = 'sk_test_fake_key_for_unit_tests';

module.exports = { createFakeStripe, fakeTime, TEST_KEY, DAY };

/** A kit wired to a fake client and fake time, so polling runs instantly. */
function makeKit(config = {}, kitOptions = {}) {
  const { createKit } = require('../../lib/kit');
  const time = fakeTime();
  const stripe = createFakeStripe({ now: time.now, ...config });
  const kit = createKit({ apiKey: TEST_KEY, client: stripe, sleep: time.sleep, now: time.now, pollIntervalMs: 1000, ...kitOptions });
  return { kit, stripe, time };
}

module.exports.makeKit = makeKit;
