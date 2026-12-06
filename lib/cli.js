'use strict';

const { parseArgs } = require('node:util');
const readline = require('node:readline');
const { runScenario, listScenarios } = require('./runner');
const { assertTestModeKey } = require('./guard');

const USAGE = `Usage:
  stripe-clock-scenarios list
  stripe-clock-scenarios run <scenario> [options]

Options for run:
  --price <price_id>      Use your own recurring price. Without it a throwaway
                          monthly "Pro plan" price is created and archived after.
  --trial-days <n>        Trial length for the trial scenarios (default 7).
  --immediate             trial-canceled: cancel right away instead of at trial end.
  --evidence <value>      dispute: submit winning_evidence or losing_evidence.
  --start <iso date>      Frozen start time for the clock (default: now).
  --timeout <seconds>     Max wait for each clock advance (default 120).
  --pause                 Wait for Enter after each step so you can inspect your app.
  --keep                  Do not delete the clock at the end (it expires on its own).
  --json                  Print the result as JSON.

The key is read from STRIPE_TEST_SECRET_KEY and must start with sk_test_ or rk_test_.`;

function waitForEnter(input, output) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input, output });
    rl.question('  Press Enter to continue... ', () => {
      rl.close();
      resolve();
    });
  });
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
        start: { type: 'string' },
        timeout: { type: 'string' },
        pause: { type: 'boolean' },
        keep: { type: 'boolean' },
        json: { type: 'boolean' },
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

  if (command !== 'run' || !scenarioName) {
    err.write(`${USAGE}\n`);
    return 2;
  }

  let apiKey;
  try {
    apiKey = assertTestModeKey(env.STRIPE_TEST_SECRET_KEY);
  } catch (e) {
    err.write(`${e.message}\nSet STRIPE_TEST_SECRET_KEY to a test mode key.\n`);
    return 1;
  }

  const options = { apiKey, price: values.price, keep: values.keep, immediate: values.immediate };
  if (values['trial-days']) options.trialDays = Number(values['trial-days']);
  if (values.evidence) options.evidence = values.evidence;
  if (values.start) options.startTime = new Date(values.start);
  if (values.timeout) options.advanceTimeoutMs = Number(values.timeout) * 1000;
  if (io.kit) options.kit = io.kit;

  options.onProgress = (event) => {
    if (values.json) return;
    if (event.type === 'step:start') print(`- ${event.step.name}: ${event.step.description}`);
    if (event.type === 'step:done') {
      print(`  clock ${event.step.at}  subscription ${event.step.status || 'n/a'}`);
    }
    if (event.type === 'cleanup') print(`Deleted test clock ${event.clockId}`);
  };
  if (values.pause) {
    options.onStep = () => waitForEnter(io.stdin || process.stdin, out);
  }

  try {
    const result = await run(scenarioName, options);
    if (values.json) print(JSON.stringify(result, null, 2));
    else {
      print(`Scenario ${result.scenario} passed.`);
      print(`  ids: ${JSON.stringify(result.ids)}`);
      if (result.kept) print(`  Kept test clock ${result.ids.clockId}. Delete it when done.`);
    }
    return 0;
  } catch (e) {
    err.write(`Scenario ${scenarioName} failed: ${e.message}\n`);
    if (e.cleanupErrors) {
      for (const c of e.cleanupErrors) err.write(`  cleanup also failed: ${c.message}\n`);
    }
    if (e.result && e.result.ids) err.write(`  ids: ${JSON.stringify(e.result.ids)}\n`);
    return 1;
  }
}

module.exports = { main, USAGE };
