/**
 * The 1.x declaration analyser.
 *
 * It is still reachable in 2.0: the analyser reports `LEGACY_DECLARATION` and
 * teaches the grammar each form must become. It had no test of its own because
 * the CLI path only sees `testIdProps`/`stampId` call sites.
 */

import { test, expect } from '@playwright/test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import ts from 'typescript';
import { analyzeProject } from '../lib/analyze/declarations';

const dirs: string[] = [];

const analyze = (source: string): ReturnType<typeof analyzeProject> => {
  const dir = mkdtempSync(join(tmpdir(), 'pe-legacy-'));
  dirs.push(dir);
  const file = join(dir, 'declarations.ts');
  writeFileSync(file, source);
  const program = ts.createProgram([file], { target: ts.ScriptTarget.ES2022, strict: true });
  return analyzeProject(ts, program, dir, [file]);
};

test.afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

const IMPORT = "import { defineTestId, defineTestIdScope } from '@playwright-elements/testids';\n";

test('a non-literal path is DECLARATION_PATH with the call coordinates', () => {
  const result = analyze(`${IMPORT}const name = 'weather';\nexport const retry = defineTestId(name);\n`);
  const diagnostic = result.diagnostics.find((d) => d.code === 'DECLARATION_PATH');
  expect(diagnostic).toBeDefined();
  expect(diagnostic!.location).toBe('declarations.ts:3:22');
});

test('a path with invalid segments is DECLARATION_PATH', () => {
  const result = analyze(`${IMPORT}export const retry = defineTestId('weather..retry');\n`);
  expect(result.diagnostics.map((d) => d.code)).toContain('DECLARATION_PATH');
});

test('an options bag with a spread is DECLARATION_GRAMMAR', () => {
  const result = analyze(`${IMPORT}const options = { type: 'static' };\nexport const retry = defineTestId('weather.retry', { ...options });\n`);
  expect(result.diagnostics.map((d) => d.code)).toContain('DECLARATION_GRAMMAR');
});

test('an unknown option is UNKNOWN_OPTION and lists it', () => {
  const result = analyze(`${IMPORT}export const retry = defineTestId('weather.retry', { nope: 1 });\n`);
  const diagnostic = result.diagnostics.find((d) => d.code === 'UNKNOWN_OPTION');
  expect(diagnostic?.message).toContain('nope');
});

test('a repeated option is DUPLICATE_OPTION and points at both', () => {
  const result = analyze(`${IMPORT}export const retry = defineTestId('weather.retry', { type: 'static', type: 'factory' });\n`);
  const diagnostic = result.diagnostics.find((d) => d.code === 'DUPLICATE_OPTION');
  expect(diagnostic).toBeDefined();
  expect(diagnostic!.related).toContain('declarations.ts');
});

test('a bad option value is DECLARATION_TYPE', () => {
  const result = analyze(`${IMPORT}export const retry = defineTestId('weather.retry', { type: 'weird' });\n`);
  expect(result.diagnostics.map((d) => d.code)).toContain('DECLARATION_TYPE');
});

test('a scope without a usable target is DECLARATION_SCOPE', () => {
  const result = analyze(`${IMPORT}export const scope = defineTestIdScope({ name: 'bad name', parent: 'app', target: 'weather' });\n`);
  expect(result.diagnostics.map((d) => d.code)).toContain('DECLARATION_SCOPE');
});
