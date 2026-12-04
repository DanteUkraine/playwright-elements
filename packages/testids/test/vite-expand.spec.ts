/**
 * Unit contract of build-time import expansion.
 *
 * Vite turns `import.meta.glob` and template or concatenated `import()` into
 * concrete modules before bundling. The analysis has to include exactly those
 * modules: expanding too little makes the strict build refuse a static
 * application, expanding too much analyses files that never reach the bundle
 * and can fail a build for code that ships nowhere.
 *
 * Measured against `lib/`, where the adapter ships and where check-coverage.sh
 * looks for it.
 */

import { test, expect } from '@playwright/test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import * as ts from 'typescript';
import { expandBuildTimeImports, globToRegExp } from '../lib/vite/expand';

let root = '';
const cleanup: string[] = [];

/** Writes `files` under a fresh project and returns its root. */
const project = (files: readonly string[]): string => {
  const dir = mkdtempSync(join(tmpdir(), 'pe-expand-'));
  cleanup.push(dir);
  for (const file of files) {
    const full = join(dir, file);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, 'export const value = 1;\n');
  }
  return dir;
};

test.afterEach(() => {
  for (const dir of cleanup.splice(0)) rmSync(dir, { recursive: true, force: true });
  root = '';
});

/** Expands `code` as a file at `from` (relative to the project root). */
const expand = (from: string, code: string): string[] => {
  const file = join(root, from);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, code);
  return expandBuildTimeImports(ts, file, code, root).map((match) => relative(root, match).split('\\').join('/'));
};

test.describe('globToRegExp', () => {
  test('a single star stays inside one segment', () => {
    expect(globToRegExp('a/*.ts').test('a/x.ts')).toBe(true);
    expect(globToRegExp('a/*.ts').test('a/b/x.ts')).toBe(false);
  });

  test('a double star crosses segments, including zero', () => {
    expect(globToRegExp('a/**/b.ts').test('a/b.ts')).toBe(true);
    expect(globToRegExp('a/**/b.ts').test('a/x/y/b.ts')).toBe(true);
    expect(globToRegExp('a/**').test('a/x/y/b.ts')).toBe(true);
  });

  test('dots are literal, not wildcards', () => {
    expect(globToRegExp('*.ts').test('a.ts')).toBe(true);
    expect(globToRegExp('*.ts').test('axts')).toBe(false);
  });
});

test.describe('expandBuildTimeImports', () => {
  test('an eager or lazy glob denotes every matching file', () => {
    root = project(['src/App.tsx', 'src/widgets/a.ts', 'src/widgets/b.ts', 'src/widgets/deep/c.ts']);
    expect(expand('src/App.tsx', "export const all = import.meta.glob('./widgets/*.ts');")).toEqual([
      'src/widgets/a.ts',
      'src/widgets/b.ts',
    ]);
  });

  test('a double-star glob reaches nested files', () => {
    root = project(['src/App.tsx', 'src/widgets/a.ts', 'src/widgets/deep/c.ts']);
    expect(expand('src/App.tsx', "export const all = import.meta.glob('./widgets/**/*.ts');")).toEqual([
      'src/widgets/a.ts',
      'src/widgets/deep/c.ts',
    ]);
  });

  test('a glob without a wildcard still denotes its one file', () => {
    root = project(['src/App.tsx', 'src/widgets/only.tsx']);
    expect(expand('src/App.tsx', "export const all = import.meta.glob('./widgets/only.tsx', { eager: true });")).toEqual([
      'src/widgets/only.tsx',
    ]);
  });

  test('an array of patterns honours negation', () => {
    root = project(['src/App.tsx', 'src/widgets/a.ts', 'src/widgets/b.ts']);
    expect(
      expand('src/App.tsx', "export const all = import.meta.glob(['./widgets/*.ts', '!./widgets/b.ts']);"),
    ).toEqual(['src/widgets/a.ts']);
  });

  test('a template import expands through its static prefix', () => {
    root = project(['src/App.tsx', 'src/widgets/Card.tsx', 'src/widgets/Other.tsx']);
    expect(expand('src/App.tsx', 'export const load = (name: string) => import(`./widgets/${name}.tsx`);')).toEqual([
      'src/widgets/Card.tsx',
      'src/widgets/Other.tsx',
    ]);
  });

  test('a concatenated import expands the same way', () => {
    root = project(['src/App.tsx', 'src/widgets/Card.tsx']);
    expect(expand('src/App.tsx', "export const load = (name: string) => import('./widgets/' + name + '.tsx');")).toEqual([
      'src/widgets/Card.tsx',
    ]);
  });

  test('a specifier computed at runtime expands to nothing', () => {
    root = project(['src/App.tsx', 'src/widgets/Card.tsx']);
    expect(expand('src/App.tsx', 'export const load = (name: string) => import(name);')).toEqual([]);
    // Without a static directory prefix Vite cannot bundle it either.
    expect(expand('src/App.tsx', 'export const load = (name: string) => import(`${name}.tsx`);')).toEqual([]);
  });

  test('a glob requested as raw text is not expanded', () => {
    root = project(['src/App.tsx', 'src/widgets/a.tsx']);
    expect(expand('src/App.tsx', "export const all = import.meta.glob('./widgets/*.tsx', { query: '?raw' });")).toEqual([]);
    expect(expand('src/App.tsx', "export const all = import.meta.glob('./widgets/*.tsx', { as: 'raw' });")).toEqual([]);
  });

  test('a rooted pattern is resolved against the project, not the file', () => {
    root = project(['src/App.tsx', 'src/widgets/a.ts']);
    expect(expand('src/App.tsx', "export const all = import.meta.glob('/src/widgets/*.ts');")).toEqual([
      'src/widgets/a.ts',
    ]);
  });

  test('dependencies and build output are never expanded', () => {
    root = project(['src/App.tsx', 'src/node_modules/dep/x.ts', 'src/dist/y.ts']);
    expect(expand('src/App.tsx', "export const all = import.meta.glob('./**/*.ts');")).toEqual([]);
  });

  test('the result is deterministic and unique', () => {
    root = project(['src/App.tsx', 'src/widgets/a.ts']);
    const code = "export const all = import.meta.glob(['./widgets/*.ts', './widgets/a.ts']);";
    expect(expand('src/App.tsx', code)).toEqual(['src/widgets/a.ts']);
  });
});

test.describe('expandBuildTimeImports — partially static specifiers', () => {
  test('a concatenation with only one static side wildcards the other', () => {
    root = project(['src/App.tsx', 'src/widgets/a.ts', 'src/widgets/b.ts']);
    // `'./widgets/' + name`: the right operand is dynamic, so it becomes a `*` hole.
    expect(expand('src/App.tsx', "export const load = (name: string) => import('./widgets/' + name);")).toEqual([
      'src/widgets/a.ts',
      'src/widgets/b.ts',
    ]);
  });

  test('a glob with negation excludes its matches', () => {
    root = project(['src/App.tsx', 'src/widgets/a.ts', 'src/widgets/b.ts', 'src/widgets/skip.ts']);
    expect(expand('src/App.tsx', "export const all = import.meta.glob(['./widgets/*.ts', '!./widgets/skip.ts']);")).toEqual([
      'src/widgets/a.ts',
      'src/widgets/b.ts',
    ]);
  });
});
