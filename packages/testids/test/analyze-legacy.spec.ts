/**
 * The 1.x declaration analyser and the dangling-reference net.
 *
 * Both are still reachable in 2.0: the analyser reports `LEGACY_DECLARATION`
 * (and the grammars it teaches), and the net fails a production bundle that
 * still reads a name the transform removed. They had no test of their own
 * because the CLI path only sees `testIdProps`/`stampId` call sites.
 */

import { test, expect } from '@playwright/test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import ts from 'typescript';
import { analyzeProject } from '../lib/analyze/declarations';
import { danglingDiagnostic, findDanglingReferences } from '../lib/vite/dangling';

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

test('the dangling-reference net names the surviving read and its coordinates', () => {
  const code = 'export const title = weather.retry;\n';
  const references = findDanglingReferences(ts, new Set(['weather']), 'chunk.js', code);
  expect(references).toEqual([{ name: 'weather', line: 1, character: 22 }]);
});

test('a name the output still declares is not dangling', () => {
  const code = 'const weather = { retry: 1 };\nexport const title = weather.retry;\n';
  expect(findDanglingReferences(ts, new Set(['weather']), 'chunk.js', code)).toEqual([]);
});

test('the dangling diagnostic names DANGLING_REFERENCE and the identifier', () => {
  const message = danglingDiagnostic({ name: 'weather', line: 1, character: 22 });
  expect(message).toContain('DANGLING_REFERENCE');
  expect(message).toContain('"weather"');
  expect(message).toContain('the production bundle would throw');
});
