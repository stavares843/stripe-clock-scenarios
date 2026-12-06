import { DAY } from '../time';
import { TimeoutError } from '../kit';
import { EVIDENCE, isOneOf } from '../constants';
import { jump, setupStep } from './helpers';
import type { Dispute, DisputeResult, Evidence, ScenarioOptions, StepDefinition } from '../types';

const defaults: { evidence: Evidence | null; disputeTimeoutMs: number } = { evidence: null, disputeTimeoutMs: 60000 };
type Options = ScenarioOptions & typeof defaults;
interface Data {
  dispute?: Dispute;
  chargeId?: string;
  disputeFallback?: boolean;
}
type Step = StepDefinition<Options, Data>;

const scenario = {
  name: 'dispute',
  summary: 'The first charge succeeds and is then disputed as fraudulent. Optionally submits test evidence to close it as won or lost.',
  defaults,
  steps(options: Options): Step[] {
    if (options.evidence != null && !isOneOf(EVIDENCE, options.evidence)) {
      throw new Error(`evidence must be one of ${EVIDENCE.join(', ')}`);
    }
    const steps: Step[] = [
      setupStep({ paymentMethod: 'pm_card_createDispute', expect: ['active'], outcome: 'The first charge succeeds.' }),
      {
        name: 'dispute-opened',
        description: 'Waits for the dispute on the first charge (charge.dispute.created). The subscription itself stays active.',
        expect: ['active'],
        async run(ctx) {
          const find = () => ctx.kit.findDispute(ctx.customer!, { timeoutMs: options.disputeTimeoutMs, signal: ctx.signal });
          let found: DisputeResult;
          try {
            found = await find();
          } catch (err) {
            if (!(err instanceof TimeoutError)) throw err;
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
          if (!ctx.data.dispute) throw new Error('dispute-opened did not record a dispute');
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
