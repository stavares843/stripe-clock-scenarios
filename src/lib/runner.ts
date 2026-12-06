import { randomUUID } from 'node:crypto';
import { createKit, definedOnly, isKit, onTimeout, raceAbort, throwIfAborted } from './kit';
import { TestModeRequiredError } from './guard';
import { scenarios } from './scenarios';
import { iso, toUnix, maxStepForPrice } from './time';
import type {
  Kit, KitOptions, ScenarioContext, ScenarioDefinition, ScenarioName, ScenarioOptions, ScenarioResult, Step,
  StepDefinition, Subscription, SweepOptions, SweepResult,
} from './types';

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));
const toError = (err: unknown): Error => (err instanceof Error ? err : new Error(String(err)));

/**
 * What runScenario throws once cleanup has run: `result` is the partial result, `cleanupErrors`
 * what cleanup could not remove, and `cause` the original error.
 */
export class ScenarioRunError extends Error {
  declare result?: ScenarioResult;
  declare cleanupErrors?: Error[];

  constructor(message?: string, { cause, result, cleanupErrors }: { cause?: unknown; result?: ScenarioResult; cleanupErrors?: Error[] } = {}) {
    super(message);
    this.name = 'ScenarioRunError';
    if (cause !== undefined) this.cause = cause;
    if (result) this.result = result;
    if (cleanupErrors) this.cleanupErrors = cleanupErrors;
  }
}

/** A step, its check or your onStep failed; `step` says which and `cause` is the original error. */
export class ScenarioStepError extends ScenarioRunError {
  declare step?: Step;

  constructor(message?: string, { step, cause }: { step?: Step; cause?: unknown } = {}) {
    super(message, { cause });
    this.name = 'ScenarioStepError';
    this.step = step;
  }
}

type Report = NonNullable<ScenarioOptions['onProgress']>;

function resolveScenario(scenario: ScenarioName | ScenarioDefinition): ScenarioDefinition {
  if (scenario && typeof scenario === 'object') return scenario;
  const found = (scenarios as Record<string, ScenarioDefinition>)[scenario];
  if (!found) {
    throw new Error(`Unknown scenario "${scenario}". Available: ${Object.keys(scenarios).join(', ')}`);
  }
  return found;
}

/** Runs a step's own check on fresh reads until it returns null or the status timeout runs out. */
async function verifyStep(
  kit: Kit, ctx: ScenarioContext, step: Step, verify: NonNullable<StepDefinition['verify']>, id: string, first: Subscription,
): Promise<Subscription> {
  let problem: string | null = null;
  let latest = first;
  let fresh = false;
  const polled = kit.pollUntil(
    async () => {
      if (fresh) latest = await ctx.stripe.subscriptions.retrieve(id, { expand: ['latest_invoice'] });
      fresh = true;
      problem = await verify(ctx, latest);
      return problem ? null : latest;
    },
    {
      timeoutMs: ctx.timeouts.statusMs,
      intervalMs: kit.settings.pollIntervalMs,
      signal: ctx.signal,
      describe: () => problem as string,
    }
  );
  return onTimeout(polled, (err) => new ScenarioStepError(`Step "${step.name}" check failed: ${problem}`, { step, cause: err }));
}

/** The subscription after a step: waited into an expected status, then through the step's check. */
async function readSubscription(kit: Kit, ctx: ScenarioContext, def: StepDefinition, step: Step, id: string): Promise<Subscription> {
  const expect = def.expect;
  const subscription = expect
    ? await onTimeout(
      kit.waitForSubscriptionStatus(id, expect, { expand: ['latest_invoice'], timeoutMs: ctx.timeouts.statusMs, signal: ctx.signal }),
      (err) => new ScenarioStepError(`Step "${def.name}" expected the subscription to be ${expect.join(' or ')}. ${err.message}`, { step, cause: err })
    )
    : await ctx.stripe.subscriptions.retrieve(id, { expand: ['latest_invoice'] });
  return def.verify ? verifyStep(kit, ctx, step, def.verify, id, subscription) : subscription;
}

function resolveKit(options: Partial<KitOptions> & { kit?: Kit }): Kit {
  if (options.kit === undefined) return createKit(options as KitOptions);
  if (!isKit(options.kit)) {
    throw new TestModeRequiredError(
      'options.kit must be a kit returned by createKit(), which checks the key. Pass apiKey (and optionally client) instead.'
    );
  }
  return options.kit;
}

/**
 * Runs a scenario end to end, then deletes the clock and archives a throwaway price even when a
 * step or your callback throws. A fired signal stops the run at the next wait; cleanup still runs.
 */
export async function runScenario(scenarioOrName: ScenarioName | ScenarioDefinition, options: ScenarioOptions = {}): Promise<ScenarioResult> {
  const scenario = resolveScenario(scenarioOrName);
  const kit = resolveKit(options);
  const stripe = kit.stripe;
  const opts = { ...scenario.defaults, ...definedOnly(options) };
  const steps = scenario.steps(opts);
  const report = options.onProgress || (() => {});

  const runId = options.runId != null ? options.runId : randomUUID();
  if (typeof runId !== 'string' || !/^[A-Za-z0-9_-]{1,100}$/.test(runId)) {
    throw new TypeError('runId must be 1 to 100 letters, digits, "-" or "_"');
  }

  const ctx: ScenarioContext = {
    runId,
    stepKey: 'start',
    // The same run, step and object always give the same key, so a retry returns the first object.
    idempotencyKey: (what) => `stripe-clock-scenarios:${runId}:${ctx.stepKey}:${what}`,
    timeouts: {
      advanceMs: opts.advanceTimeoutMs ?? kit.settings.advanceTimeoutMs,
      statusMs: opts.statusTimeoutMs ?? kit.settings.statusTimeoutMs,
    },
    kit,
    stripe,
    options: opts,
    priceInfo: null,
    maxStepSeconds: options.maxStepSeconds,
    signal: options.signal,
    clock: null,
    customer: null,
    subscription: null,
    data: {},
    notice: () => {},
  };
  const result: ScenarioResult = { scenario: scenario.name, runId, ids: {}, timeline: [], notices: [], kept: Boolean(options.keep), cleanedUp: false };
  const run: Run = { kit, ctx, options, result, report, current: null };
  /** Something the user should know about how a step ran, such as a fallback it took. */
  ctx.notice = (message) => {
    result.notices.push({ step: run.current ? run.current.name : null, message });
    report({ type: 'notice', step: run.current, message });
  };

  // Nothing exists yet to clean up, so a refusal is thrown as is.
  await kit.verifyTestMode();

  async function runSteps(): Promise<void> {
    // The clock goes first: it is test mode only, so a problem fails here, before a price exists.
    const start = options.startTime != null ? toUnix(options.startTime) : undefined;
    ctx.clock = await kit.createClock(start, { name: scenario.name, idempotencyKey: ctx.idempotencyKey('clock') });
    result.ids.clockId = ctx.clock.clockId;
    // Stopped while the clock was being created: do not go on to create a price.
    throwIfAborted(ctx.signal);

    ctx.priceInfo = await kit.ensurePrice({ price: options.price, idempotencyKey: ctx.idempotencyKey('price') });
    result.ids.priceId = ctx.priceInfo.priceId;
    if (ctx.maxStepSeconds == null) ctx.maxStepSeconds = maxStepForPrice(ctx.priceInfo.price);

    for (let index = 0; index < steps.length; index += 1) await runStep(run, steps[index], index);
  }

  let failed = false;
  let failure: unknown;
  try {
    await runSteps();
  } catch (err) {
    failed = true;
    failure = err;
  }
  const cleanupErrors = options.keep ? [] : await cleanUp(kit, ctx, result, report);
  if (failed) throw runError(failure, result, cleanupErrors);
  if (cleanupErrors.length) {
    throw new ScenarioRunError(`Scenario passed but cleanup failed: ${cleanupErrors.map(messageOf).join('; ')}`, { result, cleanupErrors });
  }
  return result;
}

/** One run's state, shared by its steps. */
interface Run {
  kit: Kit;
  ctx: ScenarioContext;
  options: ScenarioOptions;
  result: ScenarioResult;
  report: Report;
  current: Step | null;
}

/** Runs one step, reads the subscription it left, records it, and hands it to onStep. */
async function runStep(run: Run, def: StepDefinition, index: number): Promise<void> {
  const { kit, ctx, options, result, report } = run;
  const step: Step = { index, name: def.name, description: def.description, expect: def.expect || null };
  throwIfAborted(ctx.signal);
  ctx.stepKey = `${index}-${def.name}`;
  run.current = step;
  report({ type: 'step:start', step });

  try {
    await def.run(ctx);
  } catch (err) {
    throw new ScenarioStepError(`Step "${def.name}" failed: ${messageOf(err)}`, { step, cause: err });
  }

  if (ctx.customer) result.ids.customerId = ctx.customer.customerId;
  if (ctx.subscription) result.ids.subscriptionId = ctx.subscription.subscriptionId;

  let subscription: Subscription | null = null;
  if (ctx.subscription) {
    subscription = await readSubscription(kit, ctx, def, step, ctx.subscription.subscriptionId);
    ctx.subscription = { ...ctx.subscription, subscription, status: subscription.status };
  }

  const customer = ctx.customer ? await ctx.stripe.customers.retrieve(ctx.customer.customerId) : null;
  const clock = ctx.clock!;
  step.frozenTime = clock.frozenTime;
  step.at = iso(clock.frozenTime);
  step.status = subscription ? subscription.status : null;
  result.timeline.push({ name: step.name, at: step.at, frozenTime: step.frozenTime, status: step.status });
  report({ type: 'step:done', step });

  if (!options.onStep) return;
  const args = { step, clock: clock.clock, customer, subscription, stripe: ctx.stripe, ids: { ...result.ids }, data: { ...ctx.data }, signal: ctx.signal };
  try {
    await raceAbort(Promise.resolve(options.onStep(args)), ctx.signal);
  } catch (err) {
    throw new ScenarioStepError(`onStep for "${def.name}" threw: ${messageOf(err)}`, { step, cause: err });
  }
}

/** Deletes the clock and archives a throwaway price; returns what failed instead of throwing. */
async function cleanUp(kit: Kit, ctx: ScenarioContext, result: ScenarioResult, report: Report): Promise<Error[]> {
  const cleanupErrors: Error[] = [];
  if (ctx.clock) {
    try {
      // This run's advanceTimeoutMs can be longer than the kit's, so the wait covers it.
      await kit.cleanup(ctx.clock, { timeoutMs: Math.max(kit.settings.cleanupWaitMs, ctx.timeouts.advanceMs) });
      result.cleanedUp = true;
      report({ type: 'cleanup', clockId: ctx.clock.clockId });
    } catch (err) {
      cleanupErrors.push(toError(err));
    }
  }
  if (ctx.priceInfo) {
    try {
      await kit.archivePrice(ctx.priceInfo);
    } catch (err) {
      cleanupErrors.push(toError(err));
    }
  }
  return cleanupErrors;
}

/** The run's own step error carries the result; anything else is wrapped, so the caller's error is left as is. */
function runError(failure: unknown, result: ScenarioResult, cleanupErrors: Error[]): ScenarioRunError {
  const extra = cleanupErrors.length ? { result, cleanupErrors } : { result };
  if (failure instanceof ScenarioStepError) return Object.assign(failure, extra);
  return new ScenarioRunError(messageOf(failure), { cause: failure, ...extra });
}

/** Removes what earlier runs left behind; the same apiKey, client and kit options as runScenario. */
export async function sweep(options: (Partial<KitOptions> & { kit?: Kit }) & SweepOptions = {}): Promise<SweepResult> {
  const kit = resolveKit(options);
  return kit.sweep({ olderThanSeconds: options.olderThanSeconds, dryRun: options.dryRun });
}

export function listScenarios(): Array<{ name: string; summary: string; defaults: Record<string, unknown> }> {
  return Object.values(scenarios).map((s) => ({ name: s.name, summary: s.summary, defaults: s.defaults }));
}
