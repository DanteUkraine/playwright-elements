/**
 * The lane flag in a browser with no `process` at all.
 *
 * `src/flag.ts` reads the environment inside two `try` blocks, and the `catch`
 * arm is the whole reason runtime mode is safe: a bundle that carried no
 * `define` has no `process` to read, and the flag must answer "disabled" rather
 * than throw on the way to rendering. In Node those arms never run, so the
 * shipped `lib/flag.js` was executed on three of its branches and the two only a
 * browser reaches were asserted nowhere.
 *
 * Each case loads the SHIPPED module in a fresh process with a chosen global
 * scope, so the answer is the real one and the dump still attributes it to the
 * file. Removing `process` in-process - `vm`, or a patched require - would leave
 * the module unattributed and measure nothing.
 */

import { test, expect } from '@playwright/test';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';

const FLAG = join(__dirname, '../lib/flag.js');

/**
 * Loads the shipped flag in a new process whose global scope is `setup`, and
 * answers the constant it exported. A child that fails is an error, not a
 * `false`: the two must not be confused.
 */
const enabledWith = (setup: string): boolean => {
  const script = [
    'const realProcess = process;',
    setup,
    `const flag = require(${JSON.stringify(FLAG)});`,
    'realProcess.stdout.write(String(flag.TEST_IDS_ENABLED));',
  ].join('\n');
  const result = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8' });
  if (result.status !== 0) {
    throw new Error(`the flag child exited ${result.status}: ${result.stderr}`);
  }
  return result.stdout.trim() === 'true';
};

/** A Node-shaped global: an `env` object and a version string. */
const nodeWith = (env: Record<string, string>): string =>
  `globalThis.process = { env: ${JSON.stringify(env)}, version: 'v22.0.0' };`;

test.describe('the flag folds the environment it is given', () => {
  test('a browser with no process at all disables the attribute', () => {
    // Both try blocks throw here, which is what the catch arms exist for.
    expect(enabledWith('delete globalThis.process;')).toBe(false);
  });

  test('a browser that shims process without a version is not Node', () => {
    expect(enabledWith('globalThis.process = { env: {} };')).toBe(false);
  });

  test('Node with no NODE_ENV keeps IDs, so a test process keeps them', () => {
    expect(enabledWith(nodeWith({}))).toBe(true);
  });

  test('NODE_ENV=production disables, and any other value enables', () => {
    expect(enabledWith(nodeWith({ NODE_ENV: 'production' }))).toBe(false);
    expect(enabledWith(nodeWith({ NODE_ENV: 'development' }))).toBe(true);
  });

  test('PE_TESTIDS wins over NODE_ENV in both directions', () => {
    expect(enabledWith(nodeWith({ PE_TESTIDS: 'on', NODE_ENV: 'production' }))).toBe(true);
    expect(enabledWith(nodeWith({ PE_TESTIDS: 'off', NODE_ENV: 'development' }))).toBe(false);
  });

  test('a PE_TESTIDS that is neither on nor off is not a lane', () => {
    // Anything else falls through to NODE_ENV rather than being read as truthy.
    expect(enabledWith(nodeWith({ PE_TESTIDS: '1', NODE_ENV: 'production' }))).toBe(false);
    expect(enabledWith(nodeWith({ PE_TESTIDS: 'yes', NODE_ENV: 'development' }))).toBe(true);
  });
});
