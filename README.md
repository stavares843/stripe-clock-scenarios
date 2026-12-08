# stripe-clock-scenarios

[![npm](https://img.shields.io/npm/v/stripe-clock-scenarios)](https://www.npmjs.com/package/stripe-clock-scenarios)

Run ready-made Stripe billing scenarios on Stripe Test Clocks, and check your
app after every time jump.

![Terminal animation of stripe-clock-scenarios running](https://raw.githubusercontent.com/stavares843/stripe-clock-scenarios/main/docs/stripe-clock-scenarios.gif)

A trial that ends in 14 days, a renewal that fails next month, a dunning
period that runs out three weeks later: these are the billing paths that break
in production, and they are the hardest to test because they take real days.
Stripe Test Clocks let you move a customer's time forward on demand. This
package wraps them in a few primitives and four scenarios, so you can watch
your app go from `trialing` to `active`, or from `past_due` to `canceled`, in
a few minutes.

```js
const { runScenario } = require('stripe-clock-scenarios');

await runScenario('renewal-fails', {
  apiKey: process.env.STRIPE_TEST_SECRET_KEY,
  price: 'price_pro_monthly',
  onStep: async ({ step, subscription }) => {
    // Stripe has moved time forward and your webhooks have fired.
    // Check what your app did about it.
    console.log(step.name, step.at, subscription.status);
  },
});
```

It only runs with a **test mode** key. An `apiKey` that does not start with
`sk_test_` or `rk_test_` is refused before any request is made. If you pass
your own Stripe `client`, the key inside it is checked the same way, also
before any request. Then, before the first write, the kit makes two read-only
calls and refuses to go on if either fails: it lists test clocks, which only
works in test mode, and it reads the balance, which must report
`livemode: false`. The balance read covers an account with no test clocks,
where the list has nothing whose `livemode` could be checked. A scenario creates its test clock before anything else, so the
product and price are never created on a client that fails that check. A
`kit` passed to `runScenario` must come from `createKit`, which runs the same
checks.

## Install

```sh
npm install --save-dev stripe-clock-scenarios stripe
```


`stripe` (the official Node SDK, versions 14 to 23) is a peer dependency.
Node 20 or newer, which is also what current `stripe` versions need. The
package is written in TypeScript and ships its type definitions.

## Scenarios

| Scenario | What it shows |
| --- | --- |
| `trial-converts` | A trial with a working card ends, the first invoice is paid, and the subscription renews once. |
| `trial-canceled` | The customer cancels during the trial. By default the cancel takes effect at trial end, and nothing is charged. |
| `renewal-fails` | A paying customer's card starts failing. The renewal goes `past_due`, Stripe retries, and the subscription ends `canceled`, `unpaid` or `paused` when dunning runs out. |
| `dispute` | The first charge succeeds and is then disputed as fraudulent. Optionally submits test evidence to close it as won or lost. |

Each scenario is a list of steps. After every step the runner waits for the
subscription to reach the status in the "Expect" column, and for any check
listed there (an invoice paid, a retry made) to hold, then calls your
`onStep` callback, and only moves on once that callback resolves. A check
that does not hold within `statusTimeoutMs` fails the step. `T0` is the
clock's start time (now, unless you pass `startTime`).

### trial-converts

Options: `trialDays` (default 7).

| Step | Clock moves to | What happens in Stripe | Expect |
| --- | --- | --- | --- |
| `setup` | `T0` | Customer with `pm_card_visa`, subscription with a trial. | `trialing` |
| `trial-will-end` | trial end minus 2 days | `customer.subscription.trial_will_end` is sent (3 days before the end by default). Skipped for trials of 3 days or less, where Stripe sends it at creation. | `trialing` |
| `trial-ended` | trial end plus 2 hours | The first paid invoice is created, finalized and charged. | `active`, and `latest_invoice` is a `subscription_cycle` invoice with `status` `paid` and `amount_paid` above 0 (not the $0 invoice from the start of the trial) |
| `renewed` | next period end plus 2 hours | The renewal invoice is created and paid. | `active`, and `latest_invoice` is a new invoice (not the one from `trial-ended`) with `billing_reason` `subscription_cycle` and `status` `paid` |

The 2 hour margin is there because Stripe keeps a subscription's new invoice
as a draft for about an hour before it finalizes and charges it.

### trial-canceled

Options: `trialDays` (default 7), `immediate` (default `false`).

| Step | Clock moves to | What happens in Stripe | Expect |
| --- | --- | --- | --- |
| `setup` | `T0` | Customer with `pm_card_visa`, subscription with a trial. | `trialing` |
| `cancel-requested` | halfway through the trial | `cancel_at_period_end: true` is set. With `immediate: true` the subscription is canceled right away instead. | `trialing` (`canceled`, and no successful charges for the customer, if immediate) |
| `trial-ended` | trial end plus 2 hours | The subscription ends without a charge. Not run when `immediate` is set. | `canceled`, and no successful charges for the customer |

### renewal-fails

Options: `retryDays` (default 5), `dunningDays` (default 21),
`retryingStatus` (default `['past_due']`), `finalStatus` (default
`['canceled', 'unpaid', 'paused']`). `retryDays` and `dunningDays` are whole
days, 1 or more, with `retryDays` no more than `dunningDays`. `finalStatus` is
one or more of `canceled`, `unpaid`, `paused` and `past_due` (a single string
works too), and `retryingStatus` is one or more statuses. Anything else is
refused before any request is made.

| Step | Clock moves to | What happens in Stripe | Expect |
| --- | --- | --- | --- |
| `setup` | `T0` | Customer with `pm_card_visa`, subscription with no trial. The first invoice is paid. | `active` |
| `card-starts-failing` | (no move) | `pm_card_chargeCustomerFail` is attached and made the default. It attaches fine but every charge on it fails. | `active` |
| `renewal-failed` | renewal plus 2 hours | The renewal invoice is charged and fails: `invoice.payment_failed`. Its id is saved as `data.renewalInvoiceId`. | `retryingStatus`, and `latest_invoice` is an unpaid `subscription_cycle` invoice |
| `retrying` | the first scheduled retry plus 2 hours (at most renewal plus `dunningDays`) | Stripe has made its first retry, per your retry settings. Still failing. | `retryingStatus`, and the renewal invoice has `attempt_count` above 1 and at least two failed charges |
| `dunning-ended` | each scheduled retry in turn, at most renewal plus `dunningDays` | Retries are exhausted. What happens now is your account's setting under Billing, "Manage failed payments": cancel the subscription, mark it unpaid, pause it, or leave it past due. | `finalStatus` |

Neither step guesses the retry schedule. `retrying` reads the renewal
invoice's `next_payment_attempt` and jumps to 2 hours after it, so a first
retry that Smart Retries puts on day 6 or day 9 is still caught. If
`next_payment_attempt` is `null` (no retry scheduled, for example with
retries turned off) the step fails and says so; if the first retry is later
than `dunningDays` after the renewal, it fails and tells you to raise
`dunningDays`. Only when the invoice carries no `next_payment_attempt` field
at all does it fall back to a fixed jump of `retryDays` after the renewal.

`retrying` and `dunning-ended` read the renewal invoice by the id
`renewal-failed` saved, not the subscription's `latest_invoice`. With a short
billing interval (a daily or weekly price) the next cycle's invoice becomes
`latest_invoice` while the renewal is still being retried.

`retrying` proves a retry was really charged. `attempt_count` alone is not
enough: Stripe keeps counting scheduled retries even when it does not run them
(for example after a decline it will not retry without a new payment method).
So the step also counts the failed charges on the renewal invoice's
PaymentIntent, found through `invoicePayments.list` on API versions from
2025-03-31 on and through `invoice.payment_intent` before that, and wants at
least two.

`dunning-ended` does not guess when retries are over either. It reads the
renewal invoice's `next_payment_attempt`, jumps to 2 hours after that retry, and
repeats until Stripe sets it to `null`, which means no retry is scheduled. If
a retry is scheduled later than `dunningDays` after the renewal, the step
fails and tells you to raise `dunningDays`. If `next_payment_attempt` is not
after the clock (Stripe still reports the retry it has just run), both
`retrying` and `dunning-ended` read the invoice again for up to
`statusTimeoutMs`, then fail with an error that says so, rather than jump to a
time the clock has already passed. If the invoice carries no
`next_payment_attempt` at all, it jumps straight to renewal plus
`dunningDays`.

Stripe's Smart Retries default is up to 8 retries within 2 weeks, and the
window can be configured up to 1 or 2 months. With a window longer than 21
days, raise `dunningDays`.

Your account's failed payment settings (Billing, "Manage failed payments")
change the statuses this scenario sees, so set the expectations to match:

- **Leave the subscription past due** when retries run out: the subscription
  stays `past_due` at the end. Pass `finalStatus: ['past_due']`
  (`--final-status past_due` on the CLI).
- **Pause the subscription after the first failed payment**: `renewal-failed`
  and `retrying` see `paused` rather than `past_due`. Pass
  `retryingStatus: ['paused']`, and `finalStatus: ['paused']` if it stays
  paused.

### dispute

Options: `evidence` (`'winning_evidence'` or `'losing_evidence'`, default none),
`disputeTimeoutMs` (default 60000).

| Step | Clock moves to | What happens in Stripe | Expect |
| --- | --- | --- | --- |
| `setup` | `T0` | Customer with `pm_card_createDispute`, subscription with no trial. The first charge succeeds. | `active` |
| `dispute-opened` | (no move; 1 day as a fallback, see below) | Stripe opens a fraudulent dispute on that charge: `charge.dispute.created`. `data.dispute` holds it. | `active` |
| `dispute-closed` | (no move) | Only with `evidence`: submits Stripe's test evidence value and waits for the dispute to be `won` or `lost`. | `active` |

**Dispute timing on test clocks is not guaranteed to follow clock time.**
Stripe does not document whether a dispute on a clock object waits for the
clock. The step expects the dispute right away and polls for up to
`disputeTimeoutMs`. If nothing has appeared, it advances the clock by one day
and polls again. That advance is a hedge, not a documented behavior: when it
happens the run says so (a `note:` line on the CLI, a `notice` event in
`onProgress`, an entry in `result.notices`, and `data.disputeFallback` set to
`true`), so you know the dispute may have arrived because of the extra wait
rather than the clock.

A dispute does not change the subscription's status. What your app does about
it (flag the account, pause access) is up to you, which is what `onStep` is for.

## The onStep callback

```js
onStep: async ({ step, clock, customer, subscription, stripe, ids, data }) => {}
```

| Field | What it is |
| --- | --- |
| `step` | `{ index, name, description, expect, frozenTime, at, status }`. `at` is the clock time as an ISO string. |
| `clock` | The Stripe test clock object, `ready` at its new time. |
| `customer` | The Stripe customer, fetched fresh after the step. |
| `subscription` | The Stripe subscription, fetched fresh, with `latest_invoice` expanded. |
| `stripe` | The Stripe client, for any extra checks. |
| `ids` | `{ priceId, clockId, customerId, subscriptionId }`. |
| `data` | Scenario specific extras, such as `data.dispute`. |
| `signal` | The `signal` you passed to `runScenario`, if any. |

If `onStep` throws, the scenario stops, the clock is deleted, and the error is
rethrown as a `ScenarioStepError` whose `cause` is your error.

To stop a run from outside, pass an `AbortSignal` as `signal`. Once it fires,
the run stops at its next wait (a clock advance, a status poll, or your
`onStep`), and the clock is still deleted before the error is thrown.

## Idempotency keys

Every create call a scenario makes (the clock, the throwaway price, the
customer, each payment method attach, the subscription) sends an idempotency
key of the form `stripe-clock-scenarios:<runId>:<step>:<object>`. If a
request is retried, by stripe-node's own network retries or by you, Stripe
returns the object it already made instead of creating a second one. `runId`
defaults to a random UUID per run and is returned as `result.runId`; pass
your own `runId` (letters, digits, `-` and `_`) to make the keys reproducible.
Stripe keeps keys for at least 24 hours, so reuse a `runId` only to retry the
same run. The primitives take an optional `idempotencyKey` too and send none
without it.

## Webhooks

Objects on a test clock are normal test mode objects. When the clock moves,
Stripe generates the same events it would in real time
(`customer.subscription.updated`, `invoice.created`, `invoice.paid`,
`invoice.payment_failed`, `customer.subscription.deleted`,
`charge.dispute.created` and so on) and sends them to your test mode webhook
endpoints. Locally, `stripe listen --forward-to localhost:3000/webhooks`
works as usual.

Two things to keep in mind:

- A clock jump can produce a burst of events at once, and they are not
  guaranteed to arrive in order. Your handler should not rely on
  `invoice.paid` arriving after `customer.subscription.updated`.
- The clock is "ready" when Stripe has finished processing, not when your app
  has finished handling the webhooks. In `onStep`, poll your own state rather
  than reading it once. `pollUntil` helps:

```js
const { pollUntil } = require('stripe-clock-scenarios');

await pollUntil(async () => (await db.user.findByEmail(email)).plan === 'past_due', {
  timeoutMs: 30000,
  intervalMs: 1000,
});
```

To wait on Stripe's side, use `kit.waitForSubscriptionStatus(subscription,
'past_due')` (or an array of statuses). The runner already does this after
every step.

## Playwright

A notes app with a "Pro plan" shows a banner when the trial is about to end and
locks Pro features when payment fails. The test signs a user up, hands the
user's id to Stripe as customer metadata so the webhook handler can find them,
and checks the UI after each jump.

```js
// tests/billing.spec.js
const { test, expect } = require('@playwright/test');
const { runScenario } = require('stripe-clock-scenarios');

test('a failed renewal locks Pro features', async ({ page }) => {
  test.setTimeout(10 * 60 * 1000); // clock advances take seconds to minutes

  const user = await signUpTestUser(page); // your own helper

  await runScenario('renewal-fails', {
    apiKey: process.env.STRIPE_TEST_SECRET_KEY,
    price: process.env.PRO_PLAN_PRICE_ID,
    email: user.email,
    customerMetadata: { userId: user.id },
    onStep: async ({ step }) => {
      await page.goto('/settings/billing');

      if (step.name === 'renewal-failed') {
        await expect(page.getByText('Your last payment failed')).toBeVisible({ timeout: 30_000 });
        await expect(page.getByRole('button', { name: 'Export to PDF' })).toBeEnabled();
      }

      if (step.name === 'dunning-ended') {
        await expect(page.getByText('Your Pro plan has ended')).toBeVisible({ timeout: 30_000 });
        await expect(page.getByRole('button', { name: 'Export to PDF' })).toBeDisabled();
      }
    },
  });
});
```

`expect(...).toBeVisible({ timeout })` already retries, which covers the delay
between the clock being ready and your webhook handler updating the database.

## CLI

```sh
npx stripe-clock-scenarios list
npx stripe-clock-scenarios run trial-converts --price price_123
npx stripe-clock-scenarios run renewal-fails --pause
npx stripe-clock-scenarios run renewal-fails --final-status past_due --dunning-days 45
npx stripe-clock-scenarios run dispute --evidence losing_evidence
npx stripe-clock-scenarios sweep
```

| Option | Meaning |
| --- | --- |
| `--price <id>` | Use your recurring price. Without it a throwaway monthly "Pro plan" price is created and archived at the end. |
| `--trial-days <n>` | Trial length for the trial scenarios, a whole number of days, 1 or more (default 7). |
| `--immediate` | `trial-canceled`: cancel right away. |
| `--evidence <value>` | `dispute`: `winning_evidence` or `losing_evidence`. |
| `--retry-days <n>` | `renewal-fails`: `retryDays`, the fixed jump used only when the invoice has no `next_payment_attempt` (default 5). Whole days, 1 or more. |
| `--dunning-days <n>` | `renewal-fails`: `dunningDays`, the latest a retry may be scheduled after the renewal (default 21). Whole days, 1 or more, and not less than `--retry-days`. |
| `--final-status <list>` | `renewal-fails`: `finalStatus`, comma separated, from `canceled`, `unpaid`, `paused` and `past_due` (default `canceled,unpaid,paused`). Pass `past_due` if your account is set to leave the subscription past due when retries run out. |
| `--start <iso date>` | Start time for the clock, such as `2026-03-01T00:00:00Z`. |
| `--timeout <seconds>` | Max wait for each clock advance (default 120). When a long jump is split into several advances (see Caveats), this is the limit for each one, not for the whole jump. |
| `--pause` | Wait for Enter after each step, so you can click around your app at each point in time. Needs a terminal on stdin (refused with exit code 2 otherwise). If the input closes while waiting (Ctrl+D), the run stops, cleans up and exits 1. |
| `--keep` | Do not delete the clock at the end. |
| `--json` | Print the result as JSON. |

A flag value that does not parse (a `--trial-days` of 0, a `--timeout` that is
not a number, a `--start` that is not a date, an unknown `--evidence` or
`--final-status`, a `--retry-days` above `--dunning-days`) exits
with code 2 and the usage text, before anything is sent to Stripe.

Ctrl+C (SIGINT) or SIGTERM stops the run at its next wait, deletes the clock,
archives a throwaway price, and exits with code 130. A second Ctrl+C exits at
once; run `stripe-clock-scenarios sweep --older-than 0` afterwards to remove
what was left. The plain `sweep` skips anything younger than an hour, which
would include this run; `--older-than 0` also removes any other run in
progress, so only use it when nothing else is running.

The CLI reads the key only from the `STRIPE_TEST_SECRET_KEY` environment
variable; there is no flag for it. Typing `export STRIPE_TEST_SECRET_KEY=sk_test_...`
at a prompt still puts the key in your shell history, so set it one of these
ways instead:

```sh
# Prompt for it without echoing it or saving it to history
read -s STRIPE_TEST_SECRET_KEY && export STRIPE_TEST_SECRET_KEY

# Or keep it in a .env file that git ignores, and let Node (20.6+) load it
echo '.env' >> .gitignore   # once
node --env-file=.env node_modules/.bin/stripe-clock-scenarios run trial-converts
```

## Primitives

For flows the scenarios do not cover, use the building blocks directly. The
primitives that create or move something (`createClock`,
`createCustomerOnClock`, `setPaymentMethod`, `subscribe`, `advance`,
`ensurePrice`, `cleanup`, `findDispute`) return the ids they touched next to
the Stripe object. The `waitFor*` helpers return the Stripe object itself
(`waitForClockReady` the test clock, `waitForSubscriptionStatus` the
subscription). Every primitive accepts either an id string, a primitive's
result, or a Stripe object.

```js
const { createKit, DAY } = require('stripe-clock-scenarios');

const kit = createKit({ apiKey: process.env.STRIPE_TEST_SECRET_KEY });

const price = await kit.ensurePrice({ price: 'price_pro_monthly' });
// or a throwaway one: await kit.ensurePrice({ unitAmount: 900, interval: 'month' })

const clock = await kit.createClock(new Date('2026-01-01T00:00:00Z'));
// { clockId, frozenTime, status, clock }

try {
  const customer = await kit.createCustomerOnClock(clock, { paymentMethod: 'pm_card_visa' });
  // { clockId, customerId, paymentMethodId, customer }

  const sub = await kit.subscribe(customer, price, { trialDays: 14 });
  // { customerId, priceId, subscriptionId, status, subscription }

  await kit.advance(clock, clock.frozenTime + 15 * DAY);
  // { clockId, frozenTime, status: 'ready', jumps, clock }

  const subscription = await kit.waitForSubscriptionStatus(sub, 'active');
  // the Stripe subscription object: subscription.id, subscription.status, ...
} finally {
  await kit.cleanup(clock); // { clockId, deleted: true }
  await kit.archivePrice(price); // only archives prices the kit created
}
```

| Primitive | Notes |
| --- | --- |
| `createClock(frozenTime?, { name, idempotencyKey })` | `frozenTime` is a `Date` or unix seconds. Default now. |
| `createCustomerOnClock(clock, { paymentMethod, email, name, metadata, idempotencyKey })` | `paymentMethod` is a Stripe test token, default `pm_card_visa`. Pass `null` for no card. The card attach uses `idempotencyKey` plus `:payment-method`. |
| `setPaymentMethod(customer, token, { idempotencyKey })` | Attaches a test token and makes it the invoice default. |
| `subscribe(customer, price, { trialDays, trialEnd, params, idempotencyKey })` | `params` is merged into the create call. |
| `advance(clock, to, { timeoutMs, intervalMs, maxStepSeconds, signal })` | Advances, then polls until the clock is `ready` at the new time. Throws `TimeoutError` on timeout and `ClockFailedError` on `internal_failure`. With `maxStepSeconds` a long jump is split into several advances, and `timeoutMs` (default 120000) applies to each of them, not to the whole jump. |
| `waitForClockReady(clock, { timeoutMs, atLeast })` | Polls until the clock is `ready` (and at or past `atLeast`, unix seconds). Returns the Stripe test clock object. |
| `waitForSubscriptionStatus(sub, status or [statuses], { timeoutMs, expand })` | Polls Stripe until the subscription reaches one of the statuses. Returns the Stripe subscription object, not ids. |
| `findDispute(customer, { timeoutMs })` | Polls the customer's charges until one has a dispute. Returns `{ customerId, chargeId, disputeId, dispute }`. |
| `ensurePrice({ price } or { unitAmount, currency, interval, productName, idempotencyKey })` | Uses your price, or creates a throwaway one. |
| `cleanup(clock, { timeoutMs })` | Deletes the clock, which deletes its customers and cancels their subscriptions. A clock that is still advancing gets up to `timeoutMs` to become ready first (default: `cleanupWaitMs`, 30 seconds, or `advanceTimeoutMs`, whichever is longer, so a jump that is still within its time is not given up on), and a failed delete is retried twice. A clock that is already gone counts as done. |
| `sweep({ olderThanSeconds, dryRun })` | Removes what earlier runs left behind. See Cleanup. |
| `pollUntil(fn, { timeoutMs, intervalMs, signal })` | Generic poller, also exported on its own. Returns what `fn` returned. `timeoutMs` defaults to 30000 and `intervalMs` to 1000; anything that is not a finite number above 0 is refused. |

Useful Stripe test tokens: `pm_card_visa` (works), `pm_card_chargeCustomerFail`
(attaches, then every charge fails), `pm_card_createDispute` (charge succeeds,
then is disputed as fraudulent), `pm_card_createDisputeProductNotReceived`.

## Prices

Pass your own recurring price id with `price`, and the scenario subscribes to
it as is. It is never modified or archived.

Without `price`, the kit creates a throwaway monthly price (15.00 USD) on a
product called "Pro plan (stripe-clock-scenarios)", and archives both at the
end. Stripe does not let you delete a product that has prices, so archived is
as clean as it gets. Products and prices are not attached to the clock, so
deleting the clock does not remove them.

## Cleanup

`runScenario` deletes the clock after a pass, after a failed step, and after
your `onStep` throws. Deleting a clock deletes the customers on it and cancels
their subscriptions. Pass `keep: true` to leave everything in place for
inspection in the Dashboard (Billing, Subscriptions, Simulations).

Once cleanup has run, a failed run throws a `ScenarioRunError` with the
partial result on `error.result` and anything cleanup could not remove on
`error.cleanupErrors`. A failed step, check or `onStep` is a
`ScenarioStepError` (a subclass) with `error.step`. Anything else, such as a
Stripe error while creating the clock or the `signal`'s abort reason, is
wrapped: the original is on `error.cause` and is never changed. A run that
passes but cannot clean up throws a `ScenarioRunError` too.

### Sweeping up after killed runs

Cleanup does not run when the process is killed outright (a CI job hits
its time limit, a worker is killed with SIGKILL). So everything the kit
creates is tagged: test clocks get a name starting with
`stripe-clock-scenarios: ` (clocks have no metadata), and customers,
subscriptions, payment methods, prices and products get
`metadata.created_by = 'stripe-clock-scenarios'`. `sweep` finds what is left
and removes it: it deletes the tagged clocks (which takes their customers and
subscriptions with them) and archives the tagged prices and products. Nothing
without the tag is touched.

```sh
npx stripe-clock-scenarios sweep --dry-run       # list only
npx stripe-clock-scenarios sweep --older-than 30 # skip anything newer than 30 minutes
npx stripe-clock-scenarios sweep --older-than 0  # everything tagged, runs in progress too
```

```js
const { sweep } = require('stripe-clock-scenarios');

const { clocks, prices, products, errors } = await sweep({
  apiKey: process.env.STRIPE_TEST_SECRET_KEY,
  olderThanSeconds: 3600,
});
```

`olderThanSeconds` (`--older-than` in minutes on the CLI) leaves recent
objects alone, so a sweep does not delete the clock of a run that is still
going in another job. It defaults to 3600 seconds (60 minutes on the CLI).
Pass 0 to sweep everything tagged, including a run that is still in
progress; only do that when you know nothing else is running. An object
that carries no creation time is only swept with 0. A sweep that could not remove
something reports it in `errors` (exit code 1 on the CLI) and carries on
with the rest.

## Caveats

Stripe's limits, from the
[test clocks documentation](https://docs.stripe.com/billing/testing/test-clocks/api-advanced-usage)
at the time of writing:

- **Two intervals per advance.** One advance can move up to two billing
  intervals of the shortest price on the clock: two months for a monthly
  price, two weeks for a weekly one. With no subscriptions, up to two years.
  The runner reads your price's interval and splits longer jumps into
  several advances of at most two of that interval (counting a month as 28
  days and a year as 365 to stay on the safe side). It ignores
  `interval_count`: Stripe does not document whether a price that bills every
  3 months gets a six month limit, so the runner assumes it does not and
  uses two plain months.
- **Three customers per clock, three subscriptions per customer.** Each
  scenario uses one of each, so they fit. A clock also allows up to ten quotes
  that are not attached to customers.
- **Clocks only move forward.** `advance` refuses to go back.
- **Clocks expire.** Stripe deletes a clock 30 days after it was created, with
  everything on it.
- **List endpoints skip clock objects** unless you filter by customer,
  subscription or clock. A plain `GET /v1/invoices` will not show them.
- **Rate limits.** A subscription on a clock can hit Stripe's limits of 10 new
  invoices per subscription per minute and 20 per day. Stripe's advice is to
  move the clock a few minutes before making more requests on the
  subscription.
- **Bank debits** (for example `us_bank_account`) are not collected during a
  clock advance, so the failure scenarios use cards.
- **Your app's clock is not Stripe's clock.** Timestamps on clock objects
  (`trial_end`, `current_period_end`, invoice dates) are in simulated time. If
  your app compares them with its own `Date.now()`, it will see a trial that
  ended weeks ago or has not started. Prefer reading status fields over
  comparing dates, or have a way to inject time into your app.
- **Advances take time.** Usually a few seconds, sometimes longer for a busy
  clock. The default timeout is 2 minutes per advance call (a jump split into
  several advances gets 2 minutes for each); give your test runner a timeout
  of several minutes per scenario.

What this package could not confirm from Stripe's docs, so treat with care:

- **Retry schedule.** How many retries happen and when depends on your
  account's Smart Retries or custom schedule (by default up to 8 retries
  within 2 weeks, configurable up to 1 or 2 months). `renewal-fails` follows
  `next_payment_attempt` rather than assuming a schedule, but it gives up
  when a retry is scheduled more than `dunningDays` (21) after the renewal.
  `retryDays` (5) is only used when the invoice has no
  `next_payment_attempt` to read. Check your settings.
- **Finding the retry charges.** `retrying` counts failed charges on the
  renewal invoice's PaymentIntent, read through invoice payments. That a
  failed attempt shows up there with its PaymentIntent is taken from the API
  reference, not seen in a run.
- **Dispute timing.** Stripe documents a separate test card for a dispute
  that arrives asynchronously, which implies that `pm_card_createDispute`
  opens its dispute synchronously with the charge. Whether a dispute on a
  clock object follows clock time is not documented, so it is not
  guaranteed. The `dispute-opened` step expects the dispute right away,
  polls for up to a minute, and only then advances the clock one day as a
  hedge, which it reports as a notice (see the dispute scenario).
- **API versions.** Recent Stripe API versions moved `current_period_end` from
  the subscription onto its items. The kit reads either.

## Developing

The source is TypeScript in `src/`, compiled to `dist/` by `npm run build`.
Both test commands build first, then compile the tests in `tests/` against
the build and run them with `node --test`.

```sh
npm run build             # compile src/ to dist/
npm test                  # unit tests against an in-memory fake, never calls Stripe
RUN_STRIPE_INTEGRATION=1 STRIPE_TEST_SECRET_KEY=sk_test_... npm run test:integration
```

`npm test` never talks to Stripe, even with a key in the environment. The
integration tests run only through `npm run test:integration` with
`RUN_STRIPE_INTEGRATION=1`, and fail if the key is missing.

In GitHub Actions, the "Stripe integration" workflow
(`.github/workflows/integration.yml`) runs them against real Stripe with a
test mode key. It runs on demand (`workflow_dispatch`) and on pushes to
`main`, and only when the repository has a `STRIPE_TEST_KEY` secret
(`STRIPE_TEST_SECRET_KEY` is accepted as a fallback); without one the job is
skipped and a notice says why. Before installing anything it checks the key's
prefix and refuses anything that is not `sk_test_` or `rk_test_`, so a
`sk_live_` key never reaches the tests (the kit would refuse it too). The key
is only ever passed through the environment and is never printed. Leftovers
are swept at the end, even when a test fails. Secrets are not available to
workflows started from forks, so the job is skipped there as well.

## License

MIT
