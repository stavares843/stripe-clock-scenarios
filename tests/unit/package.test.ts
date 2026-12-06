import test = require('node:test');
import assert = require('node:assert/strict');
import fs = require('node:fs');
import path = require('node:path');
import { spawnSync } from 'node:child_process';

const root = path.join(__dirname, '..', '..');
const pkg = require('../../package.json');

test('every runtime export is declared in dist/lib/index.d.ts', () => {
  const dts = fs.readFileSync(path.join(root, 'dist', 'lib', 'index.d.ts'), 'utf8');
  // The generated file re-exports values by name; `export type { ... }` lines carry no runtime value.
  const declared = new Set([
    ...[...dts.matchAll(/^export (?:declare )?(?:function|const|class) (\w+)/gm)].map((m) => m[1]),
    ...[...dts.matchAll(/^export \{([^}]*)\} from/gm)].flatMap((m) => m[1].split(',').map((n) => n.trim()).filter(Boolean)),
  ]);
  const runtime = Object.keys(require('../../dist/lib'));
  assert.deepEqual(runtime.filter((name) => !declared.has(name)), []);
  assert.deepEqual([...declared].filter((name) => !runtime.includes(name)), []);
});

test('package.json exports the entry point, its types and package.json', () => {
  assert.equal(pkg.exports['.'].default, './dist/lib/index.js');
  assert.equal(pkg.exports['.'].types, './dist/lib/index.d.ts');
  assert.equal(pkg.exports['./package.json'], './package.json');
  assert.ok(fs.existsSync(path.join(root, pkg.exports['.'].default)));
  assert.ok(fs.existsSync(path.join(root, pkg.exports['.'].types)));
});

test('the peer range has an upper bound and includes the dev version of stripe', () => {
  assert.match(pkg.peerDependencies.stripe, /^>=14\.0\.0 <\d+$/);
  const upper = Number(pkg.peerDependencies.stripe.split('<')[1]);
  const stripePkg = JSON.parse(fs.readFileSync(path.join(root, 'node_modules', 'stripe', 'package.json'), 'utf8'));
  const devMajor = Number(stripePkg.version.split('.')[0]);
  assert.ok(devMajor < upper, `stripe ${devMajor} is outside the peer range`);
});

test('the bin target exists, starts with a shebang, and runs list', () => {
  const bin = path.join(root, pkg.bin['stripe-clock-scenarios']);
  assert.ok(fs.existsSync(bin), `${bin} is missing`);
  assert.ok(fs.readFileSync(bin, 'utf8').startsWith('#!'));
  // No environment, so no key can reach it; list never calls Stripe anyway.
  const run = spawnSync(process.execPath, [bin, 'list'], { env: {}, encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /trial-converts/);
});
