'use strict';

const { HOUR, DAY } = require('../time');
const { jump, setupSubscription, currentPeriodEnd, latestInvoice } = require('./helpers');

module.exports = {
  name: 'trial-converts',
  summary: 'A trial with a working card ends, the first invoice is paid, and the subscription renews once.',
  defaults: { trialDays: 7 },
  steps(options) {
    const steps = [
      {
        name: 'setup',
        description: `Customer with pm_card_visa subscribes with a ${options.trialDays} day trial.`,
        expect: ['trialing'],
        async run(ctx) {
          await setupSubscription(ctx, { paymentMethod: 'pm_card_visa', trialDays: options.trialDays });
        },
      },
    ];
    // Stripe sends customer.subscription.trial_will_end three days before the
    // trial ends. For a trial of 3 days or less it fires at creation instead.
    if (options.trialDays > 3) {
      steps.push({
        name: 'trial-will-end',
        description: 'Two days before the trial ends (inside the 3 day trial_will_end window).',
        expect: ['trialing'],
        async run(ctx) {
          await jump(ctx, ctx.subscription.subscription.trial_end - 2 * DAY);
        },
      });
    }
    steps.push(
      {
        name: 'trial-ended',
        description: 'Two hours after the trial ends: the first paid invoice is finalized, charged and paid.',
        expect: ['active'],
        async run(ctx) {
          await jump(ctx, ctx.subscription.subscription.trial_end + 2 * HOUR);
        },
        verify(ctx, subscription) {
          const { invoice, problem } = latestInvoice(subscription);
          if (problem) return problem;
          // Until the trial-end invoice exists, latest_invoice is the $0 one
          // from the start of the trial, which is paid too.
          if (invoice.billing_reason !== 'subscription_cycle') {
            return `the latest invoice ${invoice.id} has billing_reason ${invoice.billing_reason}, expected the subscription_cycle invoice for the end of the trial`;
          }
          if (invoice.status !== 'paid') return `the first invoice ${invoice.id} is ${invoice.status}, expected paid`;
          if (!(invoice.amount_paid > 0)) {
            return `the first invoice ${invoice.id} has amount_paid ${invoice.amount_paid}, expected a charge above 0`;
          }
          ctx.data.firstInvoiceId = invoice.id;
          return null;
        },
      },
      {
        name: 'renewed',
        description: 'Two hours after the next period starts: a new renewal invoice (billing_reason subscription_cycle) is paid.',
        expect: ['active'],
        async run(ctx) {
          await jump(ctx, currentPeriodEnd(ctx) + 2 * HOUR);
        },
        verify(ctx, subscription) {
          const { invoice, problem } = latestInvoice(subscription);
          if (problem) return problem;
          if (invoice.id === ctx.data.firstInvoiceId) {
            return `no renewal invoice yet: latest_invoice is still the first one, ${invoice.id}`;
          }
          if (invoice.billing_reason !== 'subscription_cycle') {
            return `the latest invoice ${invoice.id} has billing_reason ${invoice.billing_reason}, expected subscription_cycle`;
          }
          if (invoice.status !== 'paid') return `the renewal invoice ${invoice.id} is ${invoice.status}, expected paid`;
          ctx.data.renewalInvoiceId = invoice.id;
          return null;
        },
      }
    );
    return steps;
  },
};
