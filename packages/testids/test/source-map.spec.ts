/**
 * The transform's source map.
 *
 * A stripping build deletes a JSX spread; when that spread spans lines, every
 * line after it moves. The transform used to answer `map: null`, which tells the
 * bundler "the lines are unchanged" - a lie the debugger pays for. These tests
 * decode the map this package emits and check that a line after the edit still
 * points at its own source line.
 */

import { test, expect } from '@playwright/test';
import { transformMacroModule } from '../src/vite/macro';
import { lineShiftMap } from '../src/vite/source-map';
import { loadTypescript, type Ts } from '../src/cli/tsload';

const BASE64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

/** Decodes the `[generatedColumn, source, line, column]` deltas per line. */
const decodeLines = (mappings: string): number[] => {
  const lines: number[] = [];
  let sourceLine = 0;
  for (const line of mappings.split(';')) {
    if (line === '') {
      lines.push(sourceLine);
      continue;
    }
    const values: number[] = [];
    let value = 0;
    let shift = 0;
    for (const char of line) {
      const digit = BASE64.indexOf(char);
      value += (digit & 0x1f) << shift;
      if (digit & 0x20) {
        shift += 5;
      } else {
        values.push(value & 1 ? -(value >> 1) : value >> 1);
        value = 0;
        shift = 0;
      }
    }
    sourceLine += values[2] ?? 0;
    lines.push(sourceLine);
  }
  return lines;
};

const transform = async (code: string, strip: boolean) => {
  const ts: Ts = await loadTypescript();
  const sourceFile = ts.createSourceFile('view.tsx', code, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const result = transformMacroModule(ts, code, 'view.tsx', 'data-testid', strip, sourceFile, undefined);
  expect(result.errors).toEqual([]);
  return result;
};

test('a multi-line stamp is removed and the lines after it keep their source line', async () => {
  const code = [
    'export const View = () => (',
    '  <main>',
    '    <header',
    '      {...testIdProps(',
    "        'board.header',",
    '      )}',
    '    >',
    '      Board',
    '    </header>',
    '  </main>',
    ');',
    'export const marker = 1;',
    '',
  ].join('\n');
  const result = await transform(code, true);
  expect(result.code).not.toContain('testIdProps');
  const map = lineShiftMap(code, result.code!, result.edits ?? [], 'view.tsx');
  expect(map).not.toBeNull();
  // The five-line spread is gone: the marker sits on output line 8 (0-based)
  // and it is still source line 11 (0-based) - line 12 to a reader.
  const outputLines = result.code!.split('\n');
  const markerAt = outputLines.findIndex((line) => line.includes('export const marker'));
  const mapped = decodeLines(map!.mappings);
  expect(map!.mappings.split(';')).toHaveLength(outputLines.length);
  expect(markerAt).toBe(8);
  expect(mapped[markerAt]).toBe(11);
  // The `>` that closed the opening tag is now output line 3, source line 6:
  // an edit in the middle must not drag the lines before it either.
  expect(mapped[3]).toBe(6);
  expect(map!.sourcesContent[0]).toBe(code);
});

test('an edit that stays on one line keeps map: null, which is the truth', async () => {
  const code = "export const View = () => <main {...testIdProps('board.header')}>x</main>;\n";
  const result = await transform(code, true);
  expect(result.code).not.toContain('testIdProps');
  expect(lineShiftMap(code, result.code!, result.edits ?? [], 'view.tsx')).toBeNull();
});

test('the injected helper import shifts every line by one and says so', async () => {
  const code = "export const View = () => <main {...testIdProps('board.header')}>x</main>;\n";
  const result = await transform(code, false);
  expect(result.code).toContain('stampProps');
  const map = lineShiftMap(code, result.code!, result.edits ?? [], 'view.tsx');
  expect(map).not.toBeNull();
  const mapped = decodeLines(map!.mappings);
  // Line 0 of the output is the injected import; line 1 is the original line 0.
  expect(mapped[0]).toBe(0);
  expect(mapped[1]).toBe(0);
});
