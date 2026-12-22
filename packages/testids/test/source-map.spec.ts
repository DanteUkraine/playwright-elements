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

test('the injected helper import goes after the directive prologue, which stays first', async () => {
  const ts: Ts = await loadTypescript();
  const firstStatements = (text: string): string[] =>
    ts
      .createSourceFile('out.tsx', text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
      .statements.slice(0, 3)
      .map((statement) => statement.getText().replace(/\s+/g, ' '));
  for (const [label, prologue] of [
    ['one directive', "'use client';\n"],
    ['two directives', "'use strict';\n'use client';\n"],
    ['no semicolon', '"use client"\n'],
  ] as const) {
    const code = `${prologue}export const View = () => <main {...testIdProps('board.header')}>x</main>;\n`;
    const result = await transform(code, false);
    const statements = firstStatements(result.code!);
    const directives = prologue.trim().split('\n').map((line) => line.replace(/;$/, ''));
    expect(statements.slice(0, directives.length).map((s) => s.replace(/;$/, '')), label).toEqual(directives);
    expect(statements[directives.length], label).toMatch(/^import \{ stampProps as __peStampProps \} from '@playwright-elements\/testids\/stamp';$/);
    const map = lineShiftMap(code, result.code!, result.edits ?? [], 'view.tsx');
    const mapped = decodeLines(map!.mappings);
    const outputLines = result.code!.split('\n');
    const viewAt = outputLines.findIndex((line) => line.startsWith('export const View'));
    expect(mapped[viewAt], label).toBe(directives.length);
  }
});

test('a string that is not the first statement is no prologue: the import still opens the module', async () => {
  const code = "const ready = 1;\n'use client';\nexport const View = () => <main {...testIdProps('board.header')}>x</main>;\n";
  const result = await transform(code, false);
  expect(result.code!.startsWith("import { stampProps as __peStampProps } from '@playwright-elements/testids/stamp';\n")).toBe(true);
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

test('with keepLines, every line keeps its number: a multi-line stamp stripped, and the runtime import kept on the line it joins, after any directive', async () => {
  const ts: Ts = await loadTypescript();
  const body = ['export const View = () => (', '  <header', "    {...testIdProps('board.header')}", '  >Board</header>', ');', 'export const marker = 1;'];
  const prologues: Record<string, string[]> = {
    'no directive': [],
    "'use client';": ["'use client';"],
    "'use client'": ["'use client'"],
    "'use client' 'use strict';": ["'use client'", "'use strict';"],
  };
  const lanes = { strip: true, keep: false };
  const seen: Record<string, { lines: number; marker: number; syntax: unknown; first: string }> = {};
  for (const [directives, prologue] of Object.entries(prologues)) {
    const code = [...prologue, ...body].join('\n');
    for (const [lane, strip] of Object.entries(lanes)) {
      const sourceFile = ts.createSourceFile('view.tsx', code, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
      const result = transformMacroModule(ts, code, 'view.tsx', 'data-testid', strip, sourceFile, undefined, true, undefined, true);
      expect(result.errors).toEqual([]);
      const out = result.code!;
      const parsed = ts.createSourceFile('out.tsx', out, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
      const transpiled = ts.transpileModule(out, { fileName: 'out.tsx', reportDiagnostics: true, compilerOptions: { jsx: ts.JsxEmit.Preserve } });
      seen[`${directives}, ${lane}`] = {
        lines: out.split('\n').length - code.split('\n').length,
        marker: out.split('\n').indexOf('export const marker = 1;') - (prologue.length + body.length - 1),
        syntax: transpiled.diagnostics,
        first: parsed.statements[0].getText(parsed),
      };
    }
  }
  const expected = (first: string) => ({ lines: 0, marker: 0, syntax: [], first });
  expect(seen).toEqual({
    'no directive, strip': expected('export const View = () => (\n  <header\n\n  >Board</header>\n);'),
    'no directive, keep': expected("import { stampProps as __peStampProps } from '@playwright-elements/testids/stamp';"),
    "'use client';, strip": expected("'use client';"),
    "'use client';, keep": expected("'use client';"),
    "'use client', strip": expected("'use client'"),
    "'use client', keep": expected("'use client';"),
    "'use client' 'use strict';, strip": expected("'use client'"),
    "'use client' 'use strict';, keep": expected("'use client'"),
  });
});
