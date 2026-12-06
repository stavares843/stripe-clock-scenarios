import { parseArgs } from 'node:util';
import readline = require('node:readline');
import { runScenario, sweep, listScenarios } from './runner';
import { abortError, DEFAULT_SWEEP_AGE_SECONDS, definedOnly, raceAbort } from './kit';
import { assertTestModeKey } from './guard';
import { scenarios } from './scenarios';
import type { Evidence, Kit, RenewalEndStatus, ScenarioName, ScenarioOptions, ScenarioResult, SweepResult } from './types';

export const USAGE = `Usage:
  stripe-clock-scenarios list
  stripe-clock-scenarios run <scenario> [options]
  stripe-clock-scenarios sweep [--older-than <minutes>] [--dry-run] [--json]

Options for run:
  --price <price_id>      Use your own recurring price. Without it a throwaway
                          monthly "Pro plan" price is created and archived after.
  --trial-days <n>        Trial length for the trial scenarios (default 7).
  --immediate             trial-canceled: cancel right away instead of at trial end.
  --evidence <value>      dispute: submit winning_evidence or losing_evidence.
  --retry-days <n>        renewal-fails: days after the renewal to jump to when the
                          invoice has no next_payment_attempt to follow (default 5).
  --dunning-days <n>      renewal-fails: latest a retry may be scheduled, in days
                          after the renewal (default 21).
  --final-status <list>   renewal-fails: comma separated statuses accepted once
                          retries run out, from canceled, unpaid, paused, past_due
                          (default canceled,unpaid,paused). Use past_due if your
                          account leaves the subscription past due.
  --start <iso date>      Frozen start time for the clock (default: now).
  --timeout <seconds>     Max wait for each clock advance, per chunk when a long
                          jump is split (default 120).
  --pause                 Wait for Enter after each step so you can inspect your app.
                          Needs a terminal on stdin. Closing the input stops the
                          run, cleans up, and exits 1.
  --keep                  Do not delete the clock at the end (it expires on its own).
  --json                  Print the result as JSON.

Options for sweep (removes what killed runs left behind: test clocks named
"stripe-clock-scenarios: ...", and prices and products whose
metadata.created_by is "stripe-clock-scenarios"):
  --older-than <minutes>  Only touch objects created at least this long ago
                          (default 60), so a run in progress is left alone.
                          --older-than 0 sweeps everything tagged, including
                          a run that is still going.
  --dry-run               List what would be removed, change nothing.

The key is read from STRIPE_TEST_SECRET_KEY and must start with sk_test_ or rk_test_.`;

interface Writable {
  write(chunk: string): unknown;
}

interface ProcessLike {
  on(event: string, listener: () => void): unknown;
  removeListener(event: string, listener: () => void): unknown;
}

/** Rejects when the input closes or the run aborts first, so nobody-watching runs stop and clean up. */
function waitForEnter(
  input: unknown,
  output: unknown,
  { signal, onInterrupt }: { signal?: AbortSignal; onInterrupt?: () => void } = {},
): Promise<void> {
  if (signal && signal.aborted) return Promise.reject(abortError(signal));
  const rl = readline.createInterface({ input, output });
  const answered = new Promise<void>((resolve, reject) => {
    // In a terminal readline takes Ctrl+C instead of the process; hand it to the same handler.
    rl.on('SIGINT', () => {
      if (onInterrupt) onInterrupt();
      else reject(new Error('Interrupted'));
    });
    rl.on('close', () => reject(new Error('Input closed while waiting for Enter (--pause)')));
    rl.question('  Press Enter to continue... ', () => resolve());
  });
  return raceAbort(answered, signal).finally(() => rl.close());
}

// The flag for each scenario option, so a scenario's own error names what the user typed.
const FLAGS: Record<string, string> = {
  trialDays: '--trial-days',
  retryDays: '--retry-days',
  dunningDays: '--dunning-days',
  finalStatus: '--final-status',
  evidence: '--evidence',
};

function parseWholeDays(raw: string, flag: string): number {
  if (!/^\d+$/.test(raw) || Number(raw) < 1) {
    throw new Error(`${flag} must be a whole number of days, 1 or more. Got "${raw}".`);
  }
  return Number(raw);
}

const CLI_OPTIONS = {
  price: { type: 'string' },
  'trial-days': { type: 'string' },
  immediate: { type: 'boolean' },
  evidence: { type: 'string' },
  'retry-days': { type: 'string' },
  'dunning-days': { type: 'string' },
  'final-status': { type: 'string' },
  start: { type: 'string' },
  timeout: { type: 'string' },
  pause: { type: 'boolean' },
  keep: { type: 'boolean' },
  json: { type: 'boolean' },
  'older-than': { type: 'string' },
  'dry-run': { type: 'boolean' },
  help: { type: 'boolean', short: 'h' },
} as const;

type CliValues = { [K in keyof typeof CLI_OPTIONS]?: (typeof CLI_OPTIONS)[K]['type'] extends 'boolean' ? boolean : string };

/** Turns the run flags into scenario options, throwing on a value that does not parse. */
function parseRunOptions(values: CliValues): ScenarioOptions {
  const options: ScenarioOptions = {};
  if (values['trial-days'] !== undefined) {
    options.trialDays = parseWholeDays(values['trial-days'], '--trial-days');
  }
  if (values['retry-days'] !== undefined) {
    options.retryDays = parseWholeDays(values['retry-days'], '--retry-days');
  }
  if (values['dunning-days'] !== undefined) {
    options.dunningDays = parseWholeDays(values['dunning-days'], '--dunning-days');
  }
  if (values['final-status'] !== undefined) {
    const list = values['final-status'].split(',').map((s) => s.trim()).filter(Boolean);
    // Unchecked here: checkWithScenarios below has renewal-fails check the statuses.
    options.finalStatus = [...new Set(list)] as RenewalEndStatus[];
  }
  if (values.timeout !== undefined) {
    const raw = values.timeout;
    const seconds = Number(raw);
    if (raw.trim() === '' || !Number.isFinite(seconds) || seconds <= 0) {
      throw new Error(`--timeout must be a number of seconds greater than 0. Got "${raw}".`);
    }
    options.advanceTimeoutMs = seconds * 1000;
  }
  if (values.start !== undefined) {
    const date = new Date(values.start);
    if (values.start.trim() === '' || Number.isNaN(date.getTime())) {
      throw new Error(`--start must be a date, such as 2026-03-01T00:00:00Z. Got "${values.start}".`);
    }
    options.startTime = date;
  }
  // Unchecked here too: the dispute scenario checks it.
  if (values.evidence !== undefined) options.evidence = values.evidence as Evidence;
  checkWithScenarios(options);
  return options;
}

/** Every scenario checks the options it reads, so a bad flag fails before any Stripe call. */
function checkWithScenarios(options: ScenarioOptions): void {
  try {
    for (const scenario of Object.values(scenarios)) scenario.steps({ ...scenario.defaults, ...definedOnly(options) });
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    throw new Error(message.replace(/\b(trialDays|retryDays|dunningDays|finalStatus|evidence)\b/g, (name) => FLAGS[name]));
  }
}

export interface CliIo {
  env?: Record<string, string | undefined>;
  stdout?: Writable;
  stderr?: Writable;
  stdin?: { isTTY?: boolean };
  /** Test seams: stand-ins for the real runScenario and sweep. */
  runScenario?: typeof runScenario;
  sweep?: typeof sweep;
  kit?: Kit;
  process?: ProcessLike;
  exit?: (code: number) => void;
}

export async function main(argv: string[], io: CliIo = {}): Promise<number> {
  const env = io.env || process.env;
  const out = io.stdout || process.stdout;
  const err = io.stderr || process.stderr;
  const print = (line = '') => out.write(`${line}\n`);

  let parsed: { values: CliValues; positionals: string[] };
  try {
    parsed = parseArgs({ args: argv, allowPositionals: true, options: CLI_OPTIONS });
  } catch (e: any) {
    err.write(`${e.message}\n\n${USAGE}\n`);
    return 2;
  }
  const { values, positionals } = parsed;
  const [command, scenarioName] = positionals;

  if (values.help || !command) {
    print(USAGE);
    return command || values.help ? 0 : 2;
  }

  if (command === 'list') {
    for (const s of listScenarios()) print(`${s.name.padEnd(16)} ${s.summary}`);
    return 0;
  }

  if (!((command === 'run' && scenarioName) || (command === 'sweep' && !scenarioName))) {
    err.write(`${USAGE}\n`);
    return 2;
  }

  let olderThanSeconds = DEFAULT_SWEEP_AGE_SECONDS;
  if (command === 'sweep' && values['older-than'] !== undefined) {
    const minutes = Number(values['older-than']);
    if (values['older-than'].trim() === '' || !Number.isFinite(minutes) || minutes < 0) {
      err.write(`--older-than must be a number of minutes, 0 or more. Got "${values['older-than']}".\n\n${USAGE}\n`);
      return 2;
    }
    olderThanSeconds = minutes * 60;
  }

  let runOptions: ScenarioOptions = {};
  if (command === 'run') {
    try {
      runOptions = parseRunOptions(values);
    } catch (e: any) {
      err.write(`${e.message}\n\n${USAGE}\n`);
      return 2;
    }
  }

  const stdin = io.stdin || process.stdin;
  if (command === 'run' && values.pause && !stdin.isTTY) {
    err.write(`--pause needs an interactive terminal to read Enter from, and stdin is not one.\n\n${USAGE}\n`);
    return 2;
  }

  let apiKey: string;
  try {
    apiKey = assertTestModeKey(env.STRIPE_TEST_SECRET_KEY);
  } catch (e: any) {
    err.write(`${e.message}\nSet STRIPE_TEST_SECRET_KEY to a test mode key.\n`);
    return 1;
  }

  const term: Terminal = { print, err, json: Boolean(values.json) };
  if (command === 'sweep') {
    return runSweepCommand(io.sweep || sweep, { apiKey, kit: io.kit, olderThanSeconds, dryRun: Boolean(values['dry-run']) }, term);
  }
  const options: ScenarioOptions = { apiKey, price: values.price, keep: values.keep, immediate: values.immediate, ...runOptions };
  if (io.kit) options.kit = io.kit;
  return runRunCommand(io.runScenario || runScenario, scenarioName, options, {
    term,
    pause: values.pause ? { input: stdin, output: out } : null,
    proc: io.process || process,
    exit: io.exit || ((code: number) => process.exit(code)),
  });
}

interface Terminal {
  print(line?: string): void;
  err: Writable;
  json: boolean;
}

async function runSweepCommand(doSweep: NonNullable<CliIo['sweep']>, options: Parameters<typeof sweep>[0], { print, err, json }: Terminal): Promise<number> {
  try {
    const result: SweepResult = await doSweep(options);
    if (json) {
      const errors = result.errors.map(({ what, id, message }) => ({ what, id, message }));
      print(JSON.stringify({ ...result, errors }, null, 2));
    } else {
      const verb = result.dryRun ? 'Would' : 'Did';
      print(`${verb} delete ${result.clocks.length} test clock(s): ${result.clocks.join(', ') || 'none'}`);
      print(`${verb} archive ${result.prices.length} price(s): ${result.prices.join(', ') || 'none'}`);
      print(`${verb} archive ${result.products.length} product(s): ${result.products.join(', ') || 'none'}`);
    }
    for (const e of result.errors) err.write(`  could not remove ${e.what} ${e.id}: ${e.message}\n`);
    return result.errors.length ? 1 : 0;
  } catch (e: any) {
    err.write(`Sweep failed: ${e.message}\n`);
    return 1;
  }
}

/**
 * Ctrl+C or a CI SIGTERM aborts the controller, so the run stops at the next wait and cleanup runs;
 * a second signal exits at once.
 */
function installSignalHandlers(proc: ProcessLike, exit: (code: number) => void, err: Writable, controller: AbortController) {
  let interrupted: string | null = null;
  const onSignal = (name: string) => {
    if (interrupted) {
      err.write(`Second ${name}: exiting without finishing cleanup. Run "stripe-clock-scenarios sweep --older-than 0" to remove what is left (it also removes any other run in progress).\n`);
      exit(130);
      return;
    }
    interrupted = name;
    err.write(`\nReceived ${name}. Stopping and cleaning up (press Ctrl+C again to exit at once)...\n`);
    controller.abort(new Error(`Interrupted by ${name}`));
  };
  const onSigint = () => onSignal('SIGINT');
  const onSigterm = () => onSignal('SIGTERM');
  proc.on('SIGINT', onSigint);
  proc.on('SIGTERM', onSigterm);
  return {
    interrupted: () => interrupted,
    onSigint,
    remove() {
      proc.removeListener('SIGINT', onSigint);
      proc.removeListener('SIGTERM', onSigterm);
    },
  };
}

async function runRunCommand(
  run: NonNullable<CliIo['runScenario']>,
  scenarioName: string,
  options: ScenarioOptions,
  { term, pause, proc, exit }: { term: Terminal; pause: { input: unknown; output: unknown } | null; proc: ProcessLike; exit: (code: number) => void },
): Promise<number> {
  const { print, err, json } = term;
  options.onProgress = (event) => {
    if (json) return;
    if (event.type === 'step:start') print(`- ${event.step.name}: ${event.step.description}`);
    if (event.type === 'step:done') {
      print(`  clock ${event.step.at}  subscription ${event.step.status || 'n/a'}`);
    }
    if (event.type === 'notice') print(`  note: ${event.message}`);
    if (event.type === 'cleanup') print(`Deleted test clock ${event.clockId}`);
  };

  const controller = new AbortController();
  const signals = installSignalHandlers(proc, exit, err, controller);
  options.signal = controller.signal;
  if (pause) {
    options.onStep = () => waitForEnter(pause.input, pause.output, { signal: controller.signal, onInterrupt: signals.onSigint });
  }

  try {
    const result: ScenarioResult = await run(scenarioName as ScenarioName, options);
    if (signals.interrupted()) return 130;
    if (json) print(JSON.stringify(result, null, 2));
    else {
      print(`Scenario ${result.scenario} passed.`);
      print(`  ids: ${JSON.stringify(result.ids)}`);
      if (result.kept) print(`  Kept test clock ${result.ids.clockId}. Delete it when done.`);
    }
    return 0;
  } catch (e: any) {
    const interrupted = signals.interrupted();
    if (interrupted) err.write(`Scenario ${scenarioName} interrupted by ${interrupted}.\n`);
    else err.write(`Scenario ${scenarioName} failed: ${e.message}\n`);
    if (e.cleanupErrors) {
      for (const c of e.cleanupErrors) err.write(`  cleanup also failed: ${c.message}\n`);
    }
    if (e.result && e.result.ids) err.write(`  ids: ${JSON.stringify(e.result.ids)}\n`);
    if (interrupted && e.result) {
      err.write(e.result.cleanedUp || !e.result.ids.clockId ? '  Cleaned up.\n' : '  Clock not deleted. Run "stripe-clock-scenarios sweep --older-than 0" (it also removes any other run in progress).\n');
    }
    return interrupted ? 130 : 1;
  } finally {
    signals.remove();
  }
}
