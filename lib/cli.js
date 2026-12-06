'use strict';

const { parseArgs } = require('node:util');
const readline = require('node:readline');
const { runScenario, sweep, listScenarios } = require('./runner');
const { DEFAULT_SWEEP_AGE_SECONDS } = require('./kit');
const { assertTestModeKey } = require('./guard');

const USAGE = `Usage:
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

/**
 * Resolves when Enter is pressed. Rejects when the input closes first (Ctrl+D,
 * a closed pipe) or the run is aborted, so the scenario stops and cleans up
 * instead of carrying on with nobody watching.
 */
function waitForEnter(input, output, { signal, onInterrupt } = {}) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) {
      reject(signal.reason instanceof Error ? signal.reason : new Error('Interrupted'));
      return;
    }
    const rl = readline.createInterface({ input, output });
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      if (signal) signal.removeEventListener('abort', onAbort);
      fn(value);
      rl.close();
    };
    const onAbort = () => finish(reject, signal.reason instanceof Error ? signal.reason : new Error('Interrupted'));
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    // In a terminal, readline reads Ctrl+C itself instead of the process
    // getting SIGINT. Hand it to the same handler.
    rl.on('SIGINT', () => {
      if (onInterrupt) onInterrupt();
      else finish(reject, new Error('Interrupted'));
    });
    rl.on('close', () => finish(reject, new Error('Input closed while waiting for Enter (--pause)')));
    rl.question('  Press Enter to continue... ', () => finish(resolve));
  });
}

const EVIDENCE_VALUES = ['winning_evidence', 'losing_evidence'];
const { END_STATUSES } = require('./scenarios/renewal-fails');

function parseWholeDays(raw, flag) {
  if (!/^\d+$/.test(raw) || Number(raw) < 1) {
    throw new Error(`${flag} must be a whole number of days, 1 or more. Got "${raw}".`);
  }
  return Number(raw);
}

/** Turns the run flags into scenario options, throwing on a value that does not parse. */
function parseRunOptions(values) {
  const options = {};
  if (values['trial-days'] !== undefined) {
    options.trialDays = parseWholeDays(values['trial-days'], '--trial-days');
  }
  if (values['retry-days'] !== undefined) {
    options.retryDays = parseWholeDays(values['retry-days'], '--retry-days');
  }
  if (values['dunning-days'] !== undefined) {
    options.dunningDays = parseWholeDays(values['dunning-days'], '--dunning-days');
  }
  if (options.retryDays !== undefined && options.dunningDays !== undefined && options.retryDays > options.dunningDays) {
    throw new Error(`--retry-days (${options.retryDays}) cannot be more than --dunning-days (${options.dunningDays}).`);
  }
  if (values['final-status'] !== undefined) {
    const raw = values['final-status'];
    const list = raw.split(',').map((s) => s.trim()).filter(Boolean);
    const bad = list.filter((s) => !END_STATUSES.includes(s));
    if (list.length === 0 || bad.length) {
      throw new Error(`--final-status must be a comma separated list of ${END_STATUSES.join(', ')}. Got "${raw}".`);
    }
    options.finalStatus = [...new Set(list)];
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
  if (values.evidence !== undefined) {
    if (!EVIDENCE_VALUES.includes(values.evidence)) {
      throw new Error(`--evidence must be one of ${EVIDENCE_VALUES.join(', ')}. Got "${values.evidence}".`);
    }
    options.evidence = values.evidence;
  }
  return options;
}

async function main(argv, io = {}) {
  const env = io.env || process.env;
  const out = io.stdout || process.stdout;
  const err = io.stderr || process.stderr;
  const run = io.runScenario || runScenario;
  const print = (line = '') => out.write(`${line}\n`);

  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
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
      },
    });
  } catch (e) {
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

  let runOptions = {};
  if (command === 'run') {
    try {
      runOptions = parseRunOptions(values);
    } catch (e) {
      err.write(`${e.message}\n\n${USAGE}\n`);
      return 2;
    }
  }

  const stdin = io.stdin || process.stdin;
  if (command === 'run' && values.pause && !stdin.isTTY) {
    err.write(`--pause needs an interactive terminal to read Enter from, and stdin is not one.\n\n${USAGE}\n`);
    return 2;
  }

  let apiKey;
  try {
    apiKey = assertTestModeKey(env.STRIPE_TEST_SECRET_KEY);
  } catch (e) {
    err.write(`${e.message}\nSet STRIPE_TEST_SECRET_KEY to a test mode key.\n`);
    return 1;
  }

  if (command === 'sweep') {
    const doSweep = io.sweep || sweep;
    try {
      const result = await doSweep({ apiKey, kit: io.kit, olderThanSeconds, dryRun: Boolean(values['dry-run']) });
      if (values.json) {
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
    } catch (e) {
      err.write(`Sweep failed: ${e.message}\n`);
      return 1;
    }
  }

  const options = { apiKey, price: values.price, keep: values.keep, immediate: values.immediate, ...runOptions };
  if (io.kit) options.kit = io.kit;

  options.onProgress = (event) => {
    if (values.json) return;
    if (event.type === 'step:start') print(`- ${event.step.name}: ${event.step.description}`);
    if (event.type === 'step:done') {
      print(`  clock ${event.step.at}  subscription ${event.step.status || 'n/a'}`);
    }
    if (event.type === 'notice') print(`  note: ${event.message}`);
    if (event.type === 'cleanup') print(`Deleted test clock ${event.clockId}`);
  };

  // Ctrl+C or a SIGTERM from a CI runner: stop at the next wait, let the
  // runner's cleanup delete the clock and archive the price, then exit 130.
  // A second signal exits at once.
  const proc = io.process || process;
  const exit = io.exit || ((code) => process.exit(code));
  const controller = new AbortController();
  let interrupted = null;
  const onSignal = (name) => {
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
  options.signal = controller.signal;
  if (values.pause) {
    options.onStep = () => waitForEnter(stdin, out, { signal: controller.signal, onInterrupt: onSigint });
  }

  try {
    const result = await run(scenarioName, options);
    if (interrupted) return 130;
    if (values.json) print(JSON.stringify(result, null, 2));
    else {
      print(`Scenario ${result.scenario} passed.`);
      print(`  ids: ${JSON.stringify(result.ids)}`);
      if (result.kept) print(`  Kept test clock ${result.ids.clockId}. Delete it when done.`);
    }
    return 0;
  } catch (e) {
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
    proc.removeListener('SIGINT', onSigint);
    proc.removeListener('SIGTERM', onSigterm);
  }
}

module.exports = { main, waitForEnter, USAGE };
