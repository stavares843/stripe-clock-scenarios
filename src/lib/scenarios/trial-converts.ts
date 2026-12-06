import { DAY } from '../time';
import { currentPeriodEnd, cycleInvoice, jump, jumpPast, setupStep, trialEnd } from './helpers';
import type { ScenarioOptions, StepDefinition } from '../types';

const defaults = { trialDays: 7 };
type Options = ScenarioOptions & typeof defaults;
interface Data {
  firstInvoiceId?: string;
  renewalInvoiceId?: string;
}
type Step = StepDefinition<Options, Data>;

const scenario = {
  name: 'trial-converts',
  summary: 'A trial with a working card ends, the first invoice is paid, and the subscription renews once.',
  defaults,
  steps(options: Options): Step[] {
    const steps: Step[] = [
      setupStep({ paymentMethod: 'pm_card_visa', trialDays: options.trialDays, expect: ['trialing'] }),
    ];
    // trial_will_end fires three days before the end, or at creation for a trial of 3 days or less.
    if (options.trialDays > 3) {
      steps.push({
        name: 'trial-will-end',
        description: 'Two days before the trial ends (inside the 3 day trial_will_end window).',
        expect: ['trialing'],
        async run(ctx) {
          await jump(ctx, trialEnd(ctx) - 2 * DAY);
        },
      });
    }
    steps.push(
      {
        name: 'trial-ended',
        description: 'Two hours after the trial ends: the first paid invoice is finalized, charged and paid.',
        expect: ['active'],
        async run(ctx) {
          await jumpPast(ctx, trialEnd(ctx));
        },
        verify(ctx, subscription) {
          // Until the trial-end invoice exists, latest_invoice is the paid $0 one from the trial's start.
          const { invoice, problem } = cycleInvoice(subscription, 'the subscription_cycle invoice for the end of the trial');
          if (problem !== undefined) return problem;
          if (invoice.status !== 'paid') return `the first invoice ${invoice.id} is ${invoice.status}, expected paid`;
          if (!((invoice.amount_paid ?? 0) > 0)) {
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
          await jumpPast(ctx, currentPeriodEnd(ctx));
        },
        verify(ctx, subscription) {
          const { invoice, problem } = cycleInvoice(subscription, 'subscription_cycle');
          if (problem !== undefined) return problem;
          if (invoice.id === ctx.data.firstInvoiceId) {
            return `no renewal invoice yet: latest_invoice is still the first one, ${invoice.id}`;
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

export = scenario;
