/**
 * In-process unit tests for the CLI project scanner (`lib/cli/scan`).
 *
 * The CLI also runs as a child process per fixture, and those V8 dumps merge
 * noisily, so the scanner's own rules are pinned here in-process: the worker's
 * dump records these lines deterministically. What is covered: the `--project`
 * resolution (found / not found), the tsconfig parse (ok / unreadable /
 * throwing), the fallback scan of `src/` when no tsconfig exists, the
 * scannable-file filter and `isProjectFile`, and the compiler path form.
 */

import { test, expect } from '@playwright/test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { compilerPathFor, isProjectFile, resolveProject } from '../lib/cli/scan';
import { Failure } from '../lib/cli/diagnostics';
import type { Ts } from '../lib/cli/tsload';

const dirs: string[] = [];

test.afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const makeDir = (files: Record<string, string>): string => {
  const dir = mkdtempSync(join(tmpdir(), 'pe-scan-unit-'));
  dirs.push(dir);
  for (const [file, content] of Object.entries(files)) {
    const full = join(dir, file);
    mkdirSync(join(full, '..'), { recursive: true });
    writeFileSync(full, content);
  }
  return dir;
};

/** A minimal compiler stub: enough for resolveProject, no real parsing. */
const tsStub = (overrides: Record<string, unknown> = {}): Ts =>
  ({
    sys: {
      readFile: (file: string) => {
        try {
          return require('node:fs').readFileSync(file, 'utf8');
        } catch {
          return undefined;
        }
      },
    },
    readConfigFile: (file: string, read: (file: string) => string | undefined) => {
      if (file.includes('throwing')) throw new Error('boom');
      const text = read(file);
      if (text === undefined) return { error: { messageText: 'file not found' } };
      if (text.includes('malformed')) return { error: { messageText: 'malformed json' } };
      return { config: JSON.parse(text) };
    },
    parseJsonConfigFileContent: (_config: unknown, _sys: unknown, base: string) => {
      // Enumerate the real src/ tree so the scannable filter sees actual files.
      const fs = require('node:fs');
      const acc: string[] = [];
      const walk = (d: string): void => {
        for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
          const full = join(d, entry.name);
          if (entry.isDirectory()) walk(full);
          else acc.push(full);
        }
      };
      walk(join(base, 'src'));
      return { fileNames: acc, options: {}, errors: [] };
    },
    flattenDiagnosticMessageText: (text: unknown) => String(text),
    ScriptTarget: { ESNext: 99 },
    ModuleKind: { ESNext: 99 },
    ModuleResolutionKind: { Bundler: 99 },
    JsxEmit: { ReactJSX: 99 },
    ...overrides,
  }) as unknown as Ts;

test.describe('resolveProject', () => {
  test('an explicit --project that exists is parsed and filtered', () => {
    const dir = makeDir({
      'tsconfig.app.json': JSON.stringify({ compilerOptions: { strict: true }, include: ['src'] }),
      'src/a.ts': 'export const a = 1;',
    });
    const project = resolveProject(tsStub(), dir, 'tsconfig.app.json', join(dir, 'src/out.ts'));
    expect(project.tsconfig).toBe(join(dir, 'tsconfig.app.json'));
    expect(project.root).toBe(dir);
    // tests, .d.ts and build dirs are excluded by the scannable filter
    expect(project.files).toEqual([join(dir, 'src/a.ts')]);
    expect(isProjectFile(project, join(dir, 'src/a.ts'))).toBe(true);
    expect(isProjectFile(project, join(dir, 'src/other.ts'))).toBe(false);
  });

  test('an explicit --project that does not exist is a TSCONFIG failure', () => {
    const dir = makeDir({ 'src/a.ts': 'export const a = 1;' });
    expect(() => resolveProject(tsStub(), dir, 'missing.json', undefined)).toThrow(Failure);
    try {
      resolveProject(tsStub(), dir, 'missing.json', undefined);
    } catch (error) {
      expect((error as Failure).diagnostics[0]?.code).toBe('TSCONFIG');
    }
  });

  test('a project file the compiler cannot read stays TSCONFIG', () => {
    const dir = makeDir({ 'unreadable/tsconfig.json': 'malformed' });
    expect(() => resolveProject(tsStub(), dir, join(dir, 'unreadable/tsconfig.json'), undefined)).toThrow(Failure);
    try {
      resolveProject(tsStub(), dir, join(dir, 'unreadable/tsconfig.json'), undefined);
    } catch (error) {
      expect((error as Failure).diagnostics[0]?.code).toBe('TSCONFIG');
    }
  });

  test('a compiler that throws on the project file still yields TSCONFIG', () => {
    const dir = makeDir({ 'throwing/tsconfig.json': '{}' });
    expect(() => resolveProject(tsStub(), dir, join(dir, 'throwing/tsconfig.json'), undefined)).toThrow(Failure);
    try {
      resolveProject(tsStub(), dir, join(dir, 'throwing/tsconfig.json'), undefined);
    } catch (error) {
      expect((error as Failure).diagnostics[0]?.code).toBe('TSCONFIG');
    }
  });

  test('without a tsconfig the fallback scans src/ deterministically', () => {
    const dir = makeDir({
      'src/a.ts': 'export const a = 1;',
      'src/deep/b.ts': 'export const b = 2;',
      'src/c.test.ts': 'export const c = 3;',
      'dist/d.ts': 'export const d = 4;',
    });
    const project = resolveProject(tsStub(), dir, undefined, undefined);
    expect(project.tsconfig).toBeUndefined();
    expect(project.root).toBe(dir);
    expect(project.files).toEqual([join(dir, 'src/a.ts'), join(dir, 'src/deep/b.ts')]);
    expect(project.options).toMatchObject({ strict: true });
  });

  test('the out file is excluded from the scan', () => {
    const dir = makeDir({
      'tsconfig.json': JSON.stringify({ include: ['src'] }),
      'src/a.ts': 'export const a = 1;',
      'src/registry.generated.ts': 'export {}',
    });
    const project = resolveProject(tsStub(), dir, 'tsconfig.json', join(dir, 'src/registry.generated.ts'));
    expect(project.files).toEqual([join(dir, 'src/a.ts')]);
  });
});

test.describe('compilerPathFor', () => {
  test('backslashes are separators only on Windows', () => {
    expect(compilerPathFor('ts\\config.json', 'win32')).toBe('ts/config.json');
    expect(compilerPathFor('ts\\config.json', 'linux')).toBe('ts\\config.json');
    expect(compilerPathFor('ts\\config.json', 'darwin')).toBe('ts\\config.json');
  });
});
