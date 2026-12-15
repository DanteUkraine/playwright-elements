/**
 * The per-module work of the Vite adapter does not grow with the project.
 *
 * Both shortcuts answer a question the plain form answers by reading every
 * stamp, so each is compared with that plain form on generated input, and the
 * adapter is checked to ask the project-wide question per build, not per module.
 */

import { test, expect } from '@playwright/test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createStampIndex, validateStamps, type StampRecord } from '../src/cli/stamps';
import { tokenScanner } from '../src/vite/tokens';

/** A seeded generator: a failure names an input that can be replayed. */
const random = (seed: number) => (below: number): number => {
  seed = (seed + 0x6d2b79f5) | 0;
  let mixed = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
  return ((mixed ^ (mixed >>> 14)) >>> 0) % below;
};

const PATHS = ['a', 'a.b', 'a.b.c', 'a.bb', 'b', 'b.x', 'b.x.y', 'c.d', 'c.dd', 'e.f', 'g.h', 'g.h.i', 'k', 'm.n', 'o.p', 'q.r'];

const declare = (next: (below: number) => number, file: string, most: number): StampRecord[] =>
  Array.from({ length: next(most) }, (_, line) => ({ path: PATHS[next(PATHS.length)], dynamic: false, location: `${file}:${line + 1}:1` }));

test('the index agrees with validateStamps on every module of random projects', () => {
  const verdicts: boolean[] = [];
  for (let seed = 1; seed <= 400; seed += 1) {
    const next = random(seed);
    const files = Array.from({ length: 1 + next(5) }, (_, i) => `/app/f${i}.tsx`);
    const project = files.flatMap((file) => declare(next, file, 3));
    const index = createStampIndex(project);
    const owners = [...files, '/app/new.tsx'];
    for (let question = 0; question < 8; question += 1) {
      const owner = owners[next(owners.length)];
      const stamps = declare(next, owner, 3);
      const others = project.filter((stamp) => !stamp.location.startsWith(`${owner}:`));
      const clean = validateStamps([...others, ...stamps]).length === 0;
      expect(index.accepts(owner, stamps), `seed ${seed}, question ${question}`).toBe(clean);
      verdicts.push(clean);
    }
  }
  expect(verdicts.filter(Boolean).length, 'clean verdicts').toBeGreaterThan(500);
  expect(verdicts.filter((clean) => !clean).length, 'conflicts').toBeGreaterThan(500);
});

test('the scanner finds exactly the tokens a substring search finds, in the same order', () => {
  const pieces = ['pe1.', 'pe1', 'a', 'a.b', '.b', 'bb', '@', '@1:x', '.', '"', ' ', 'pe1.a', 'pe1.pe1.a', 'é', '_'];
  let hits = 0;
  for (let seed = 1; seed <= 2_000; seed += 1) {
    const next = random(seed);
    const tokens = new Set(Array.from({ length: next(8) }, () => `pe1.${PATHS[next(PATHS.length)]}${next(3) === 0 ? '@' : ''}`));
    const text = Array.from({ length: next(14) }, () => (next(3) === 0 ? `pe1.${PATHS[next(PATHS.length)]}` : pieces[next(pieces.length)])).join('');
    const expected = [...tokens].filter((token) => text.includes(token));
    expect(tokenScanner(tokens)(text), `seed ${seed}: ${text}`).toEqual(expected);
    hits += expected.length;
  }
  expect(hits).toBeGreaterThan(500);
});

test('a clean build validates the whole project per build, not per module', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'pe-scaling-')));
  const stampsModule = require(resolve(__dirname, '../lib/cli/stamps.js')) as { validateStamps: typeof validateStamps };
  const original = stampsModule.validateStamps;
  let passes = 0;
  stampsModule.validateStamps = (stamps) => {
    passes += 1;
    return original(stamps);
  };
  try {
    mkdirSync(join(dir, 'src'));
    writeFileSync(join(dir, 'tsconfig.json'), JSON.stringify({ compilerOptions: { jsx: 'preserve', types: [] }, include: ['src'] }));
    const modules = Array.from({ length: 40 }, (_, i) => ({
      id: join(dir, 'src', `c${i}.tsx`),
      code: `export const C${i} = () => <p {...testIdProps('scale.c${i}')} />;\n`,
    }));
    for (const { id, code } of modules) writeFileSync(id, code);

    const { testIdsPlugin } = require(resolve(__dirname, '../lib/vite/index.js')) as typeof import('../lib/vite/index');
    const plugin = testIdsPlugin();
    const context = {
      error: (message: unknown): never => {
        throw new Error(String(message));
      },
    } as unknown as ThisParameterType<typeof plugin.buildStart>;
    plugin.apply({}, { command: 'build' });
    plugin.configResolved({ root: dir } as Parameters<typeof plugin.configResolved>[0]);
    await plugin.buildStart.call(context);
    for (const { id, code } of modules) {
      const result = await plugin.transform.call(context, code, id);
      expect(result?.code, id).not.toContain('testIdProps');
    }
    await plugin.buildEnd.call(context);
    expect(passes).toBe(2);
  } finally {
    stampsModule.validateStamps = original;
    rmSync(dir, { recursive: true, force: true });
  }
});
