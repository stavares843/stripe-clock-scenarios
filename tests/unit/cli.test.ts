import test = require('node:test');
import assert = require('node:assert/strict');
import { main, USAGE } from '../../dist/lib/cli';
import { makeKit } from '../helpers/fake-stripe';
import { runScenario } from '../../dist/lib/runner';
import { EventEmitter } from 'node:events';
import { PassThrough, Readable } from 'node:stream';

/** A complete result for runScenario stand-ins. */
function fakeResult(scenario: unknown, kept = false) {
  return { scenario: String(scenario), runId: 'run', ids: {}, timeline: [], notices: [], kept, cleanedUp: !kept };
}

function sink() {
  return { text: '', write(s: any) { this.text += s; } };
}

test('list prints every scenario', async () => {
  const out = sink();
  const code = await main(['list'], { env: {}, stdout: out, stderr: sink() });
  assert.equal(code, 0);
  for (const name of ['trial-converts', 'trial-canceled', 'renewal-fails', 'dispute']) {
    assert.match(out.text, new RegExp(name));
  }
});

test('run maps flags to scenario options', async () => {
  let got: any;
  const code = await main(
    ['run', 'trial-canceled', '--price', 'price_x', '--trial-days', '14', '--immediate', '--keep', '--timeout', '30', '--start', '2026-03-01T00:00:00Z'],
    {
      env: { STRIPE_TEST_SECRET_KEY: 'sk_test_x' },
      stdout: sink(),
      stderr: sink(),
      runScenario: async (name, options) => {
        got = { name, options };
        return fakeResult(name, true);
      },
    }
  );
  assert.equal(code, 0);
  assert.equal(got.name, 'trial-canceled');
  assert.equal(got.options.apiKey, 'sk_test_x');
  assert.equal(got.options.price, 'price_x');
  assert.equal(got.options.trialDays, 14);
  assert.equal(got.options.immediate, true);
  assert.equal(got.options.keep, true);
  assert.equal(got.options.advanceTimeoutMs, 30000);
  assert.equal(got.options.startTime.toISOString(), '2026-03-01T00:00:00.000Z');
});

test('run prints a timeline and exits 0 against a fake Stripe', async () => {
  const { kit } = makeKit();
  const out = sink();
  const code = await main(['run', 'trial-converts', '--start', '2026-01-01T00:00:00Z'], {
    env: { STRIPE_TEST_SECRET_KEY: 'sk_test_x' },
    stdout: out,
    stderr: sink(),
    kit,
  });
  assert.equal(code, 0);
  assert.match(out.text, /- setup:/);
  assert.match(out.text, /clock 2026-01-08T02:00:00.000Z {2}subscription active/);
  assert.match(out.text, /Deleted test clock clock_/);
  assert.match(out.text, /Scenario trial-converts passed/);
});

test('run exits 1 and reports ids when the scenario fails', async () => {
  const err = sink();
  const code = await main(['run', 'trial-converts'], {
    env: { STRIPE_TEST_SECRET_KEY: 'sk_test_x' },
    stdout: sink(),
    stderr: err,
    runScenario: async () => {
      throw Object.assign(new Error('boom'), { result: { ids: { clockId: 'clock_1' } } });
    },
  });
  assert.equal(code, 1);
  assert.match(err.text, /failed: boom/);
  assert.match(err.text, /clock_1/);
});

test('unknown commands and missing scenario names exit 2', async () => {
  assert.equal(await main(['dance'], { env: {}, stdout: sink(), stderr: sink() }), 2);
  assert.equal(await main(['run'], { env: {}, stdout: sink(), stderr: sink() }), 2);
  assert.equal(await main([], { env: {}, stdout: sink(), stderr: sink() }), 2);
  assert.equal(await main(['--help'], { env: {}, stdout: sink(), stderr: sink() }), 0);
});

test('sweep removes leftovers from earlier runs and reports them', async () => {
  const { kit, stripe } = makeKit();
  const left = await runScenario('trial-converts', { kit, startTime: Date.UTC(2026, 0, 1) / 1000, keep: true });
  const out = sink();
  const code = await main(['sweep', '--older-than', '0'], { env: { STRIPE_TEST_SECRET_KEY: 'sk_test_x' }, stdout: out, stderr: sink(), kit });
  assert.equal(code, 0);
  assert.match(out.text, new RegExp(`Did delete 1 test clock\\(s\\): ${left.ids.clockId}`));
  assert.match(out.text, /Did archive 1 price/);
  assert.ok(stripe.state.clocks.get(left.ids.clockId).deleted);
});

test('sweep --dry-run --json --older-than passes options and prints JSON', async () => {
  let got: any;
  const out = sink();
  const code = await main(['sweep', '--dry-run', '--json', '--older-than', '90'], {
    env: { STRIPE_TEST_SECRET_KEY: 'sk_test_x' },
    stdout: out,
    stderr: sink(),
    sweep: async (options) => {
      got = options;
      return { dryRun: true, clocks: ['clock_1'], prices: [], products: [], errors: [] };
    },
  });
  assert.equal(code, 0);
  assert.equal(got.olderThanSeconds, 5400);
  assert.equal(got.dryRun, true);
  assert.equal(got.apiKey, 'sk_test_x');
  assert.deepEqual(JSON.parse(out.text).clocks, ['clock_1']);
});

test('sweep defaults to --older-than 60, and --older-than 0 sweeps everything', async () => {
  const seen: any[] = [];
  const io = {
    env: { STRIPE_TEST_SECRET_KEY: 'sk_test_x' },
    stdout: sink(),
    stderr: sink(),
    sweep: async (options: any) => {
      seen.push(options.olderThanSeconds);
      return { dryRun: false, clocks: [], prices: [], products: [], errors: [] };
    },
  };
  assert.equal(await main(['sweep'], io), 0);
  assert.equal(await main(['sweep', '--older-than', '0'], io), 0);
  assert.deepEqual(seen, [3600, 0]);
});

test('sweep with no --older-than leaves a run that just started alone', async () => {
  const { kit, stripe } = makeKit();
  const running = await runScenario('trial-converts', { kit, startTime: Date.UTC(2026, 0, 1) / 1000, keep: true });
  const out = sink();
  assert.equal(await main(['sweep'], { env: { STRIPE_TEST_SECRET_KEY: 'sk_test_x' }, stdout: out, stderr: sink(), kit }), 0);
  assert.match(out.text, /Did delete 0 test clock/);
  assert.ok(!stripe.state.clocks.get(running.ids.clockId).deleted);
});

test('the sweep help text gives the default and the way to sweep everything', () => {
  assert.match(USAGE, /\(default 60\)/);
  assert.match(USAGE, /--older-than 0 sweeps everything/);
});

test('sweep exits 1 when something could not be removed, and 2 on a bad --older-than', async () => {
  const err = sink();
  const code = await main(['sweep'], {
    env: { STRIPE_TEST_SECRET_KEY: 'sk_test_x' },
    stdout: sink(),
    stderr: err,
    sweep: async () => ({ dryRun: false, clocks: ['clock_1'], prices: [], products: [], errors: [{ what: 'test clock', id: 'clock_1', message: 'busy', error: null }] }),
  });
  assert.equal(code, 1);
  assert.match(err.text, /could not remove test clock clock_1: busy/);
  for (const bad of ['-1', 'abc', '']) {
    assert.equal(await main(['sweep', '--older-than', bad], { env: { STRIPE_TEST_SECRET_KEY: 'sk_test_x' }, stdout: sink(), stderr: sink() }), 2);
  }
  assert.equal(await main(['sweep'], { env: { STRIPE_TEST_SECRET_KEY: 'sk_live_x' }, stdout: sink(), stderr: sink() }), 1);
});


function interruptedRun(signalName: any, { at = 'testClocks.advance', args = ['run', 'trial-converts', '--start', '2026-01-01T00:00:00Z'] } = {}) {
  const proc = new EventEmitter();
  let fired = false;
  const { kit, stripe } = makeKit({
    staleReads: 0,
    fail: {
      [at]: () => {
        if (!fired) {
          fired = true;
          proc.emit(signalName);
        }
        return null;
      },
    },
  });
  const out = sink();
  const err = sink();
  const exits: any[] = [];
  const done = main(args, {
    env: { STRIPE_TEST_SECRET_KEY: 'sk_test_x' },
    stdout: out,
    stderr: err,
    kit,
    process: proc,
    exit: (code) => exits.push(code),
  });
  return { done, stripe, out, err, proc, exits };
}

for (const signalName of ['SIGINT', 'SIGTERM']) {
  test(`${signalName} mid advance stops the run, deletes the clock, archives the price and exits 130`, async () => {
    const { done, stripe, err, proc } = interruptedRun(signalName);
    assert.equal(await done, 130);
    const names = stripe.calls.map((c: any) => c.name);
    // the advance in flight was waited out, then the clock deleted
    assert.equal(names.filter((n: any) => n === 'testClocks.advance').length, 1);
    assert.ok(names.includes('testClocks.del'));
    assert.ok(names.includes('prices.update'));
    assert.match(err.text, new RegExp(`Received ${signalName}`));
    assert.match(err.text, /Cleaned up/);
    // listeners are removed once main returns
    assert.equal(proc.listenerCount('SIGINT'), 0);
    assert.equal(proc.listenerCount('SIGTERM'), 0);
  });
}

test('a second signal exits at once with 130', async () => {
  const proc = new EventEmitter();
  const exits: any[] = [];
  const err = sink();
  let release;
  const done = main(['run', 'trial-converts'], {
    env: { STRIPE_TEST_SECRET_KEY: 'sk_test_x' },
    stdout: sink(),
    stderr: err,
    process: proc,
    exit: (code) => exits.push(code),
    runScenario: (_, options) =>
      new Promise((_resolve, reject) => {
        // a cleanup that hangs
        options!.signal!.addEventListener('abort', () => {
          release = () => reject(new Error('aborted'));
        });
      }),
  });
  proc.emit('SIGINT');
  proc.emit('SIGINT');
  assert.deepEqual(exits, [130]);
  assert.match(err.text, /sweep/);
  release!();
  assert.equal(await done, 130);
});

test('runScenario stops waiting on onStep when the signal fires, then cleans up', async () => {
  const { kit, stripe } = makeKit();
  const controller = new AbortController();
  await assert.rejects(
    runScenario('trial-converts', {
      kit,
      startTime: Date.UTC(2026, 0, 1) / 1000,
      signal: controller.signal,
      onStep: () => {
        controller.abort(new Error('stop'));
        return new Promise(() => {}); // never settles
      },
    }),
    /stop/
  );
  assert.ok(stripe.calls.some((c: any) => c.name === 'testClocks.del'));
  assert.ok(!stripe.calls.some((c: any) => c.name === 'testClocks.advance'));
});


function ttyInput() {
  const input = new PassThrough();
  input.isTTY = true;
  return input;
}

test('--pause waits for Enter after each step', async () => {
  const { kit, stripe } = makeKit();
  const stdin = ttyInput();
  let prompts = 0;
  const out = {
    text: '',
    write(s: any) {
      this.text += s;
      if (s.includes('Press Enter')) {
        prompts += 1;
        // the clock has not moved past the step being inspected
        setImmediate(() => stdin.write('\n'));
      }
    },
  };
  const code = await main(['run', 'trial-converts', '--pause', '--start', '2026-01-01T00:00:00Z'], {
    env: { STRIPE_TEST_SECRET_KEY: 'sk_test_x' },
    stdout: out,
    stderr: sink(),
    stdin,
    kit,
  });
  assert.equal(code, 0);
  assert.equal(prompts, 4);
  assert.ok(stripe.calls.some((c: any) => c.name === 'testClocks.del'));
});

test('--pause with input that closes stops the run, cleans up and exits 1', async () => {
  const { kit, stripe } = makeKit();
  const stdin = Readable.from([]);
  stdin.isTTY = true;
  const err = sink();
  const code = await main(['run', 'trial-converts', '--pause', '--start', '2026-01-01T00:00:00Z'], {
    env: { STRIPE_TEST_SECRET_KEY: 'sk_test_x' },
    stdout: sink(),
    stderr: err,
    stdin,
    kit,
  });
  assert.equal(code, 1);
  assert.match(err.text, /Input closed/);
  const names = stripe.calls.map((c: any) => c.name);
  assert.ok(names.includes('testClocks.del'));
  assert.ok(names.includes('prices.update'));
  assert.equal(names.filter((n: any) => n === 'testClocks.advance').length, 0);
});

test('--pause is refused with exit 2 when stdin is not a terminal', async () => {
  let called = false;
  const stdin = new PassThrough();
  const err = sink();
  const code = await main(['run', 'trial-converts', '--pause'], {
    env: { STRIPE_TEST_SECRET_KEY: 'sk_test_x' },
    stdout: sink(),
    stderr: err,
    stdin,
    runScenario: async () => {
      called = true;
      return fakeResult('none');
    },
  });
  assert.equal(code, 2);
  assert.equal(called, false);
  assert.match(err.text, /interactive terminal/);
});

test('Ctrl+C while paused aborts the run and exits 130', async () => {
  const { kit, stripe } = makeKit();
  const stdin = ttyInput();
  const proc = new EventEmitter();
  const out = {
    write(s: any) {
      if (s.includes('Press Enter')) setImmediate(() => proc.emit('SIGINT'));
    },
  };
  const code = await main(['run', 'trial-converts', '--pause', '--start', '2026-01-01T00:00:00Z'], {
    env: { STRIPE_TEST_SECRET_KEY: 'sk_test_x' },
    stdout: out,
    stderr: sink(),
    stdin,
    kit,
    process: proc,
  });
  assert.equal(code, 130);
  assert.ok(stripe.calls.some((c: any) => c.name === 'testClocks.del'));
});

const BAD_FLAGS = [
  ['--trial-days', '0'],
  ['--trial-days', '-3'],
  ['--trial-days', '2.5'],
  ['--trial-days', 'abc'],
  ['--trial-days', ''],
  ['--timeout', 'abc'],
  ['--timeout', '0'],
  ['--timeout', '-10'],
  ['--timeout', 'Infinity'],
  ['--timeout', ''],
  ['--start', 'not a date'],
  ['--start', ''],
  ['--evidence', 'please_win'],
  ['--retry-days', '0'],
  ['--retry-days', '1.5'],
  ['--retry-days', 'abc'],
  ['--dunning-days', '-1'],
  ['--dunning-days', ''],
  ['--final-status', 'deleted'],
  ['--final-status', 'canceled,bogus'],
  ['--final-status', ''],
  ['--final-status', ','],
];

for (const [flag, value] of BAD_FLAGS) {
  test(`run ${flag} "${value}" exits 2 with usage before any Stripe call`, async () => {
    let called = false;
    const err = sink();
    const code = await main(['run', 'trial-converts', `${flag}=${value}`], {
      env: { STRIPE_TEST_SECRET_KEY: 'sk_test_x' },
      stdout: sink(),
      stderr: err,
      runScenario: async () => {
        called = true;
        return fakeResult('none');
      },
    });
    assert.equal(code, 2);
    assert.equal(called, false);
    assert.match(err.text, new RegExp(flag));
    assert.match(err.text, /Usage:/);
  });
}

test('run --json prints the result as JSON and nothing else', async () => {
  const { kit } = makeKit();
  const out = sink();
  const code = await main(['run', 'trial-canceled', '--json', '--start', '2026-01-01T00:00:00Z'], {
    env: { STRIPE_TEST_SECRET_KEY: 'sk_test_x' },
    stdout: out,
    stderr: sink(),
    kit,
  });
  assert.equal(code, 0);
  const result = JSON.parse(out.text);
  assert.equal(result.scenario, 'trial-canceled');
  assert.equal(result.cleanedUp, true);
  assert.deepEqual(result.timeline.map((t: any) => t.name), ['setup', 'cancel-requested', 'trial-ended']);
  assert.match(result.ids.clockId, /^clock_/);
  assert.doesNotMatch(out.text, /sk_test/);
});

test('run --evidence closes the dispute with that evidence', async () => {
  const { kit, stripe } = makeKit();
  const out = sink();
  const code = await main(['run', 'dispute', '--evidence', 'losing_evidence', '--json', '--start', '2026-01-01T00:00:00Z'], {
    env: { STRIPE_TEST_SECRET_KEY: 'sk_test_x' },
    stdout: out,
    stderr: sink(),
    kit,
  });
  assert.equal(code, 0);
  assert.deepEqual(JSON.parse(out.text).timeline.map((t: any) => t.name), ['setup', 'dispute-opened', 'dispute-closed']);
  const update = stripe.calls.find((c: any) => c.name === 'disputes.update');
  assert.equal(update.args.evidence.uncategorized_text, 'losing_evidence');
});

test('run maps the renewal-fails flags to retryDays, dunningDays and finalStatus', async () => {
  let got: any;
  const code = await main(
    ['run', 'renewal-fails', '--retry-days', '7', '--dunning-days', '45', '--final-status', 'past_due, unpaid,past_due'],
    {
      env: { STRIPE_TEST_SECRET_KEY: 'sk_test_x' },
      stdout: sink(),
      stderr: sink(),
      runScenario: async (name, options) => {
        got = options;
        return fakeResult(name);
      },
    }
  );
  assert.equal(code, 0);
  assert.equal(got.retryDays, 7);
  assert.equal(got.dunningDays, 45);
  assert.deepEqual(got.finalStatus, ['past_due', 'unpaid']);
});

test('run --retry-days above --dunning-days exits 2 before any Stripe call', async () => {
  let called = false;
  const err = sink();
  const code = await main(['run', 'renewal-fails', '--retry-days', '10', '--dunning-days', '7'], {
    env: { STRIPE_TEST_SECRET_KEY: 'sk_test_x' },
    stdout: sink(),
    stderr: err,
    runScenario: async () => {
      called = true;
      return fakeResult('none');
    },
  });
  assert.equal(code, 2);
  assert.equal(called, false);
  assert.match(err.text, /cannot be more than --dunning-days/);
});

test('run renewal-fails --final-status past_due passes when the account leaves it past due', async () => {
  const { kit } = makeKit({ dunningEndStatus: 'past_due' });
  const out = sink();
  const code = await main(['run', 'renewal-fails', '--final-status', 'past_due', '--json', '--start', '2026-01-01T00:00:00Z'], {
    env: { STRIPE_TEST_SECRET_KEY: 'sk_test_x' },
    stdout: out,
    stderr: sink(),
    kit,
  });
  assert.equal(code, 0);
  assert.equal(JSON.parse(out.text).timeline.at(-1).status, 'past_due');
});

test('run renewal-fails without --final-status fails when the account leaves it past due', async () => {
  const { kit } = makeKit({ dunningEndStatus: 'past_due' }, { statusTimeoutMs: 3000 });
  const err = sink();
  const code = await main(['run', 'renewal-fails', '--start', '2026-01-01T00:00:00Z', '--json'], {
    env: { STRIPE_TEST_SECRET_KEY: 'sk_test_x' },
    stdout: sink(),
    stderr: err,
    kit,
  });
  assert.equal(code, 1);
  assert.match(err.text, /dunning-ended/);
});

test('run prints the dispute fallback as a note', async () => {
  const { kit } = makeKit({ disputeAfterSeconds: 3600 });
  const out = sink();
  const code = await main(['run', 'dispute', '--start', '2026-01-01T00:00:00Z'], {
    env: { STRIPE_TEST_SECRET_KEY: 'sk_test_x' },
    stdout: out,
    stderr: sink(),
    kit,
  });
  assert.equal(code, 0);
  assert.match(out.text, /note: No dispute appeared .* advanced 1 day as a fallback/);
});
