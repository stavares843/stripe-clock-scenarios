import { DAY } from '../time';
import { jump, setupSubscription } from './helpers';
import type { DisputeResult, StepDefinition } from '../types';

// Stripe's test values for dispute evidence: they close the dispute as won or lost.
const EVIDENCE = ['winning_evidence', 'losing_evidence'];

const scenario = {
  name: 'dispute',
  summary: 'The first charge succeeds and is then disputed as fraudulent. Optionally submits test evidence to close it as won or lost.',
  defaults: { evidence: null, disputeTimeoutMs: 60000 },
  steps(options: Record<string, any>): StepDefinition[] {
    if (options.evidence && !EVIDENCE.includes(options.evidence)) {
      throw new Error(`evidence must be one of ${EVIDENCE.join(', ')}`);
    }
    const steps: StepDefinition[] = [
      {
        name: 'setup',
        description: 'Customer with pm_card_createDispute subscribes with no trial. The first charge succeeds.',
        expect: ['active'],
        async run(ctx) {
          await setupSubscription(ctx, { paymentMethod: 'pm_card_createDispute' });
        },
      },
      {
        name: 'dispute-opened',
        description: 'Waits for the dispute on the first charge (charge.dispute.created). The subscription itself stays active.',
        expect: ['active'],
        async run(ctx) {
          const find = () => ctx.kit.findDispute(ctx.customer!, { timeoutMs: options.disputeTimeoutMs, signal: ctx.signal });
          let found: DisputeResult;
          try {
            found = await find();
          } catch (err: any) {
            if (err.name !== 'TimeoutError') throw err;
            // pm_card_createDispute should dispute at once, but whether disputes follow clock time is
            // undocumented, so a one day advance is a hedge, reported as one.
            ctx.notice(
              `No dispute appeared within ${options.disputeTimeoutMs}ms, so the clock is being advanced 1 day as a fallback. ` +
                'Stripe does not guarantee that dispute timing on test clocks follows clock time; if the dispute shows up now, ' +
                'it may have been the extra wait rather than the clock that did it.'
            );
            ctx.data.disputeFallback = true;
            await jump(ctx, ctx.clock!.frozenTime + DAY);
            found = await find();
          }
          ctx.data.dispute = found.dispute;
          ctx.data.chargeId = found.chargeId;
        },
      },
    ];
    if (options.evidence) {
      steps.push({
        name: 'dispute-closed',
        description: `Submits "${options.evidence}" as evidence and waits for the dispute to close.`,
        expect: ['active'],
        async run(ctx) {
          const id = ctx.data.dispute.id;
          await ctx.stripe.disputes.update(id, { evidence: { uncategorized_text: options.evidence } });
          ctx.data.dispute = await ctx.kit.pollUntil(
            async () => {
              const d = await ctx.stripe.disputes.retrieve(id);
              return ['won', 'lost'].includes(d.status) ? d : null;
            },
            { timeoutMs: options.disputeTimeoutMs, intervalMs: ctx.kit.settings.pollIntervalMs, signal: ctx.signal, describe: () => `dispute ${id} to close` }
          );
        },
      });
    }
    return steps;
  },
};

export = scenario;
