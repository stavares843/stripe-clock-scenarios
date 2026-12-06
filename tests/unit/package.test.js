'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..', '..');
const pkg = require('../../package.json');

test('every runtime export is declared in lib/index.d.ts', () => {
  const dts = fs.readFileSync(path.join(root, 'lib', 'index.d.ts'), 'utf8');
  const declared = new Set([...dts.matchAll(/^export (?:declare )?(?:function|const|class) (\w+)/gm)].map((m) => m[1]));
  const runtime = Object.keys(require('../../lib'));
  assert.deepEqual(runtime.filter((name) => !declared.has(name)), []);
  assert.deepEqual([...declared].filter((name) => !runtime.includes(name)), []);
});

test('package.json exports the entry point, its types and package.json', () => {
  assert.equal(pkg.exports['.'].default, './lib/index.js');
  assert.equal(pkg.exports['.'].types, './lib/index.d.ts');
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
