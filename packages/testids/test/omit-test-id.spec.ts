/**
 * `omitTestIdAttribute` in both lanes.
 *
 * The flag is a module constant folded at load time, so the stripping lane is
 * exercised in a child process with `NODE_ENV=production` — the same way a
 * bundler folds it.
 */

import { test, expect } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { omitTestIdAttribute, testIds } from '../src/strippable';

/**
 * The lane is a constant of the module, so every cell runs in its own process
 * with both inputs pinned. `PE_TESTIDS` alone is not enough: the helper used to
 * inherit `NODE_ENV` from whoever started the run, and a shell (or a runner)
 * that exports `NODE_ENV=production` turned every "enabled" cell into a
 * stripped one. Measured before the fix: three tests in this file failed under
 * `NODE_ENV=production`, all seven passed with it unset.
 */
const child = (env: Record<string, string>, body: string): string =>
  execFileSync(process.execPath, ['-e', `const m = require(${JSON.stringify(resolve(__dirname, '../lib/strippable.js'))});\n${body}`], {
    encoding: 'utf8',
    env: { ...process.env, PE_TESTIDS: '', NODE_ENV: 'development', ...env },
  });

test('the enabled lane returns the same object', () => {
  // Through the helper, not in this process: the module here was loaded when
  // the worker started, and `TEST_IDS_ENABLED` would then answer for the
  // runner's environment rather than for the lane under test.
  const output = child({}, `
    const props = { id: 'x', className: 'c' };
    console.log(JSON.stringify({ enabled: m.TEST_IDS_ENABLED, same: m.omitTestIdAttribute(props) === props }));
  `);
  expect(JSON.parse(output)).toEqual({ enabled: true, same: true });
});

test('the stripping lane drops the attribute case-insensitively and keeps every other own enumerable key', () => {
  const output = child({ NODE_ENV: 'production' }, `
    const sym = Symbol('keep');
    const props = { id: 1, className: 'c', 'DATA-TESTID': 'gone', 'data-testid': 'gone too', [sym]: 2 };
    const out = m.omitTestIdAttribute(props);
    console.log(JSON.stringify({ keys: Object.keys(out), id: out.id, className: out.className, sym: out[sym], same: out === props }));
  `);
  expect(JSON.parse(output)).toEqual({ keys: ['id', 'className'], id: 1, className: 'c', sym: 2, same: false });
});

test('a getter runs once and its value survives the copy', () => {
  const output = child({ NODE_ENV: 'production' }, `
    let reads = 0;
    const props = { get label() { reads += 1; return 'v'; }, 'data-testid': 'x' };
    const out = m.omitTestIdAttribute(props);
    console.log(JSON.stringify({ label: out.label, reads }));
  `);
  expect(JSON.parse(output)).toEqual({ label: 'v', reads: 1 });
});

test('an own __proto__ key stays a plain property', () => {
  const output = child({ NODE_ENV: 'production' }, `
    const props = Object.fromEntries([['__proto__', { polluted: true }], ['data-testid', 'x']]);
    const out = m.omitTestIdAttribute(props);
    console.log(JSON.stringify({ own: Object.hasOwn(out, '__proto__'), proto: Object.getPrototypeOf(out) === Object.prototype }));
  `);
  expect(JSON.parse(output)).toEqual({ own: true, proto: true });
});

test('the injected lane decision wins over the environment, and the default keeps the environment', () => {
  // Six cells: two environments x the default, `false` and `true`. The build
  // adapters write the third argument; an unrewritten call must still follow
  // the flag, and neither may invert the other.
  const lane = (env: Record<string, string>) =>
    JSON.parse(
      child(
        env,
        `
    const props = { id: 1, 'data-testid': 'x' };
    const read = (value) => (Object.hasOwn(value, 'data-testid') ? 'kept' : 'stripped');
    console.log(JSON.stringify({
      default: read(m.omitTestIdAttribute(props)),
      keep: read(m.omitTestIdAttribute(props, void 0, false)),
      strip: read(m.omitTestIdAttribute(props, void 0, true)),
    }));
  `,
      ),
    );
  expect(lane({})).toEqual({ default: 'kept', keep: 'kept', strip: 'stripped' });
  expect(lane({ NODE_ENV: 'production' })).toEqual({ default: 'stripped', keep: 'kept', strip: 'stripped' });
});

test('the flag module is a constant the adapters can swap', () => {
  // The two variants are what the resolvers hand a bundle: unconditional
  // constants, so the lane cannot be decided by an environment a browser does
  // not have.
  const strip = child({}, `console.log(JSON.stringify(require(${JSON.stringify(resolve(__dirname, '../lib/flag.strip.js'))}).TEST_IDS_ENABLED));`);
  const keep = child({}, `console.log(JSON.stringify(require(${JSON.stringify(resolve(__dirname, '../lib/flag.keep.js'))}).TEST_IDS_ENABLED));`);
  expect(JSON.parse(strip)).toBe(false);
  expect(JSON.parse(keep)).toBe(true);
});

test('testIds.value and testIds.props follow the same flag', () => {
  const enabled = child({}, `
    const id = m.testIds.value('pe1.board.header');
    console.log(JSON.stringify({ value: id, props: m.testIds.props('pe1.board.header') }));
  `);
  expect(JSON.parse(enabled)).toEqual({ value: 'pe1.board.header', props: { 'data-testid': 'pe1.board.header' } });
  const stripped = child({ NODE_ENV: 'production' }, `
    console.log(JSON.stringify({ value: typeof m.testIds.value('pe1.board.header'), props: m.testIds.props('pe1.board.header') }));
  `);
  expect(JSON.parse(stripped)).toEqual({ value: 'undefined', props: {} });
});
