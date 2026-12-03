/**
 * Inline source maps end to end.
 *
 * With `build.sourcemap: 'inline'` the map travels inside the JS as base64, so
 * an artifact grep proves nothing: the removed source text and identifier names
 * are still there, just encoded. This decodes every map the build produced and
 * asserts the plugin sanitized it before it was serialized.
 */

import { test, expect } from '@playwright/test';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { buildLane, generate, scaffold } from './strict-lanes';
import { prepareFixture } from './toolchain';

const filesIn = (dir: string, extension: string): string[] => {
  const found: string[] = [];
  const walk = (current: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith(extension)) found.push(full);
    }
  };
  walk(dir);
  return found.sort();
};

const INLINE_MAP = /sourceMappingURL=data:application\/json;(?:charset=utf-8;)?base64,([A-Za-z0-9+/=]+)/g;

interface SourceMap {
  readonly sources: string[];
  readonly sourcesContent?: (string | null)[];
  readonly names: string[];
  readonly mappings?: string;
}

/** Independent decoder: a segment is `[column]`, `[column, source, line, col]` or 5 fields. */
const BASE64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const decodeSegment = (segment: string): number[] => {
  const fields: number[] = [];
  let value = 0;
  let shift = 0;
  for (const char of segment) {
    const digit = BASE64.indexOf(char);
    if (digit < 0) throw new Error(`"${char}" is not a Base64 VLQ digit`);
    value += (digit & 31) << shift;
    if (digit & 32) {
      shift += 5;
      continue;
    }
    fields.push(value & 1 ? -(value >>> 1) : value >>> 1);
    value = 0;
    shift = 0;
  }
  return fields;
};

const segmentsOf = (map: SourceMap): string[] =>
  (map.mappings ?? '').split(';').flatMap((line) => line.split(',').filter((segment) => segment.length > 0));

const decodeInline = (code: string): SourceMap => {
  const match = /base64,([A-Za-z0-9+/=]+)/.exec(code);
  expect(match, 'the payload must carry an inline map').not.toBeNull();
  return JSON.parse(Buffer.from(match![1], 'base64').toString('utf8')) as SourceMap;
};

test('an inline map carries no removed text, no identifier names and no test id', () => {
  const app = prepareFixture('inline-sourcemap');
  try {
    scaffold(app.dir);
    generate(app.dir);
    const prod = buildLane(app.dir, 'prod', {});
    expect(prod.status, prod.output).toBe(0);

    const scripts = filesIn(join(app.dir, 'prod'), '.js');
    expect(scripts.length, 'the fixture must emit at least one script').toBeGreaterThan(0);

    let decoded = 0;
    for (const script of scripts) {
      const code = readFileSync(script, 'utf8');
      // The raw scan is not enough: assert it first, then decode what it hides.
      expect(code).not.toContain('data-testid');
      expect(code).not.toContain('app-hero');
      for (const match of code.matchAll(INLINE_MAP)) {
        const map = JSON.parse(Buffer.from(match[1], 'base64').toString('utf8')) as SourceMap;
        decoded++;
        expect(map.sources.length, 'a map must list its sources').toBeGreaterThan(0);
        expect(Array.isArray(map.sourcesContent), 'the fixture must ship sourcesContent').toBe(true);
        expect(map.sourcesContent!.length).toBeGreaterThan(0);
        expect(map.sourcesContent!.every((content) => content === null)).toBe(true);
        expect(map.names).toEqual([]);
        // An empty name table is only valid when no segment still indexes it.
        // Linear: ~24k segments per map, so one collect-and-compare, not one
        // assertion per segment (which turned this test into a multi-minute crawl).
        const illegal = segmentsOf(map)
          .map((segment) => ({ segment, fields: decodeSegment(segment).length }))
          .filter(({ fields }) => fields !== 1 && fields !== 4);
        expect(illegal, 'segments keeping a name index').toEqual([]);
        // Belt and braces: the decoded map as a whole returns no removed text.
        expect(JSON.stringify(map)).not.toContain('app-hero');
        expect(JSON.stringify(map)).not.toContain('testIdProps');
      }
    }
    expect(decoded, 'the build must actually inline its maps').toBeGreaterThan(0);
  } finally {
    app.cleanup();
  }
});

test('sanitizing drops the name table and the segments that used it', () => {
  const { sanitizeInlineMaps } = require('../src/vite/index') as typeof import('../src/vite/index');
  const map = {
    version: 3,
    sources: ['App.tsx'],
    sourcesContent: ['const testIdProps = 1;'],
    names: ['testIdProps', 'heroId'],
    mappings: 'AAAAA,CAACC;AACAA,EAAEA',
  };
  const code = `const a = 1;\n//# sourceMappingURL=data:application/json;base64,${Buffer.from(
    JSON.stringify(map),
    'utf8',
  ).toString('base64')}`;

  const cleaned = decodeInline(sanitizeInlineMaps(code));
  expect(cleaned.names).toEqual([]);
  expect(cleaned.sourcesContent).toEqual([null]);
  const segments = segmentsOf(cleaned);
  expect(segments, 'no segment may be dropped').toHaveLength(4);
  expect(segments.map((segment) => decodeSegment(segment).length)).toEqual([4, 4, 4, 4]);
});

test('a map whose mappings cannot be parsed is emptied, not invalidated', () => {
  const { sanitizeInlineMaps } = require('../src/vite/index') as typeof import('../src/vite/index');
  const map = { version: 3, sources: ['App.tsx'], sourcesContent: ['x'], names: ['x'], mappings: '!!!not-vlq!!!' };
  const code = `//# sourceMappingURL=data:application/json;base64,${Buffer.from(JSON.stringify(map), 'utf8').toString(
    'base64',
  )}`;

  const cleaned = decodeInline(sanitizeInlineMaps(code));
  expect(cleaned.names).toEqual([]);
  expect(cleaned.mappings).toBe('');
});
