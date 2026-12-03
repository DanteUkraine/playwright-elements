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
}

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
