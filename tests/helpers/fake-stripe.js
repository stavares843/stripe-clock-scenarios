'use strict';

// A small in-memory stand-in for the parts of the Stripe SDK the kit uses.
// It models just enough billing behaviour (trials, renewals, a failing card,
// dunning, disputes) for the scenarios to walk through their steps, and it
// records every call so tests can assert order.

const DAY = 86400;
const PERIOD = 30 * DAY;
const DUNNING = 14 * DAY;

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
    seq: 0,
  };
  const readyAfter = config.readyAfter == null ? 2 : config.readyAfter;
  const staleReads = config.staleReads == null ? 1 : config.staleReads;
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

  function record(name, args) {
    calls.push({ name, args });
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
    return anchor + (Math.floor((t - anchor) / PERIOD) + 1) * PERIOD;
  }

  function statusOf(sub) {
    if (config.subscriptionStatus) return config.subscriptionStatus(sub, nowFor(sub));
    const t = nowFor(sub);
    if (sub.canceled) return 'canceled';
    if (sub.trial_end && t < sub.trial_end) return 'trialing';
    if (sub.cancel_at_period_end && sub.trial_end && t >= sub.trial_end) return 'canceled';
    const customer = state.customers.get(sub.customer);
    const token = customer.default_token;
    if (token === 'pm_card_chargeCustomerFail' && customer.swapped_at != null) {
      const failedRenewal = periodEndAt(sub, customer.swapped_at);
      if (t >= failedRenewal + DUNNING) return config.dunningEndStatus || 'canceled';
      if (t >= failedRenewal) return 'past_due';
    }
    return 'active';
  }

  function view(sub) {
    const t = nowFor(sub);
    return {
      id: sub.id,
      object: 'subscription',
      livemode: false,
      customer: sub.customer,
      status: statusOf(sub),
      trial_end: sub.trial_end || null,
      cancel_at_period_end: Boolean(sub.cancel_at_period_end),
      items: { data: [{ price: { id: sub.price }, current_period_end: periodEndAt(sub, t) }] },
      latest_invoice: { id: `in_for_${sub.id}`, status: 'paid' },
    };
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
        async create(params) {
          record('testClocks.create', params);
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
      async create(params) {
        record('customers.create', params);
        const c = { id: nextId('cus'), object: 'customer', livemode: false, test_clock: params.test_clock, email: params.email, invoice_settings: {} };
        state.customers.set(c.id, c);
        return { ...c };
      },
      async update(id, params) {
        record('customers.update', { id, ...params });
        const c = state.customers.get(id);
        const pmId = params.invoice_settings && params.invoice_settings.default_payment_method;
        if (pmId) {
          const token = state.pms.get(pmId);
          if (c.default_token) c.swapped_at = clockOfCustomer(id).frozen_time;
          c.default_token = token;
          c.invoice_settings = { default_payment_method: pmId };
        }
        return { ...c };
      },
      async retrieve(id) {
        record('customers.retrieve', id);
        return { ...state.customers.get(id) };
      },
    },
    paymentMethods: {
      async attach(token, params) {
        record('paymentMethods.attach', { token, ...params });
        const id = nextId('pm');
        state.pms.set(id, token);
        return { id, object: 'payment_method', livemode: false, customer: params.customer };
      },
      async update(id, params) {
        record('paymentMethods.update', { id, ...params });
        return { id, object: 'payment_method', livemode: false, metadata: params.metadata || {} };
      },
    },
    subscriptions: {
      async create(params) {
        record('subscriptions.create', params);
        const customer = state.customers.get(params.customer);
        const start = state.clocks.get(customer.test_clock).frozen_time;
        const sub = {
          id: nextId('sub'),
          customer: params.customer,
          price: params.items[0].price,
          start,
          trial_end: params.trial_period_days ? start + params.trial_period_days * DAY : params.trial_end || null,
        };
        state.subs.set(sub.id, sub);
        return view(sub);
      },
      async retrieve(id, params) {
        record('subscriptions.retrieve', { id, ...(params || {}) });
        return view(state.subs.get(id));
      },
      async update(id, params) {
        record('subscriptions.update', { id, ...params });
        const sub = state.subs.get(id);
        Object.assign(sub, params);
        return view(sub);
      },
      async cancel(id) {
        record('subscriptions.cancel', id);
        const sub = state.subs.get(id);
        sub.canceled = true;
        return view(sub);
      },
    },
    prices: {
      async create(params) {
        record('prices.create', params);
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
        const c = state.customers.get(params.customer);
        if (c.default_token !== 'pm_card_createDispute') return { data: [] };
        const chargeId = `ch_for_${c.id}`;
        if (!state.disputes.has(chargeId)) {
          state.disputes.set(chargeId, { id: `dp_for_${c.id}`, object: 'dispute', livemode: false, charge: chargeId, status: 'needs_response', reason: 'fraudulent' });
        }
        return { data: [{ id: chargeId, disputed: true }] };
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
