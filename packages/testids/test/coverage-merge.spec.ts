/**
 * The coverage gate's union invariant, tested without spawning c8.
 *
 * `c8 report --reporter=json` writes `statementMap`/`s` (plus branches and
 * functions) and NO `l` line map. The gate used to skip every record whose
 * `data.l` was missing, so `chunkBest` stayed empty and the "merging the dumps
 * lost executed lines" check could never fire - a green gate that measured
 * nothing of what it claimed. The numbers are read through istanbul's model
 * now, and these cases pin both the count and the per-batch invariant: a batch
 * that is not part of the merged map must be reported as lost.
 */

import { test, expect } from '@playwright/test';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

interface LinesSummary {
  readonly covered: number;
  readonly total: number;
}

interface FileCoverage {
  toSummary(): { readonly lines: LinesSummary };
}

interface MergedCoverage {
  readonly data: Record<string, FileCoverage>;
}

interface CoverageModule {
  lineCoverageOf(data: unknown): number;
  dumpClassOf(text: string): 'suite' | 'child';
  mergeBatchReports(reports: readonly Record<string, unknown>[]): {
    readonly coverage: MergedCoverage;
    readonly chunkBest: Map<string, number>;
  };
  lostLinesOf(
    coverage: MergedCoverage,
    chunkBest: Map<string, number>,
    relative: (file: string) => string,
  ): string[];
  evaluateGroups(
    groups: readonly { name: string; prefix: string; exclude?: readonly string[]; min: number; target: number }[],
    files: readonly (readonly [string, FileCoverage])[],
  ): {
    readonly name: string;
    readonly pct: number;
    readonly total: number;
    readonly empty: boolean;
    readonly ok: boolean;
  }[];
}

const SCRIPT = resolve(__dirname, '../../../test/ci/check-coverage.mjs');

const load = async (): Promise<CoverageModule> =>
  (await import(pathToFileURL(SCRIPT).href)) as unknown as CoverageModule;

/** One file record in the shape `c8 report --reporter=json` really emits. */
const fileReport = (path: string, statements: readonly number[]): Record<string, unknown> => {
  const statementMap: Record<string, unknown> = {};
  const s: Record<string, number> = {};
  statements.forEach((count, index) => {
    statementMap[index] = {
      start: { line: index + 1, column: 0 },
      end: { line: index + 1, column: 10 },
    };
    s[index] = count;
  });
  return { path, statementMap, s, branchMap: {}, b: {}, fnMap: {}, f: {} };
};

test('a group whose prefix matches no measured file fails instead of reporting 100%', async () => {
  // The old formula answered 100 for an empty group, so a renamed prefix or a
  // group that outlived its files looked like perfect coverage of nothing.
  const module = await load();
  const files = [['packages/testids/lib/cli/a.js', { toSummary: () => ({ lines: { covered: 9, total: 10 } }) }] as const];
  const [cli, ghost] = module.evaluateGroups(
    [
      { name: 'cli', prefix: 'packages/testids/lib/cli/', min: 90, target: 92 },
      { name: 'ghost', prefix: 'packages/testids/lib/nope/', min: 1, target: 2 },
    ],
    files,
  );
  expect(cli.ok).toBe(true);
  expect(cli.pct).toBe(90);
  expect(ghost.empty).toBe(true);
  expect(ghost.total).toBe(0);
  expect(ghost.pct).toBe(0);
  expect(ghost.ok).toBe(false);
});

test('a c8 record without an `l` map still reports its covered lines', async () => {
  const module = await load();
  const data = fileReport('/virtual/x.js', [1, 0, 2]);
  expect('l' in data).toBe(false);
  expect(module.lineCoverageOf(data)).toBe(2);
  const { chunkBest } = module.mergeBatchReports([{ '/virtual/x.js': data }]);
  expect([...chunkBest.entries()]).toEqual([['/virtual/x.js', 2]]);
});

test('a separate batch is part of the union and of the per-batch best', async () => {
  const module = await load();
  const first = { '/virtual/x.js': fileReport('/virtual/x.js', [1, 1]) };
  const second = { '/virtual/x.js': fileReport('/virtual/x.js', [0, 0, 1]) };
  const { coverage, chunkBest } = module.mergeBatchReports([first, second]);
  // The union keeps every executed line ...
  expect(coverage.data['/virtual/x.js'].toSummary().lines.covered).toBe(3);
  // ... and the best single batch is recorded, so a later merge that drops the
  // second batch is measurable instead of invisible.
  expect(chunkBest.get('/virtual/x.js')).toBe(2);
});

test('a merge that loses a batch is reported with both numbers', async () => {
  const module = await load();
  // Fresh records per call: istanbul keeps the FileCoverage it is handed, and a
  // shared object would let the second merge change the first map under us.
  const first = () => ({ '/virtual/x.js': fileReport('/virtual/x.js', [1, 1]) });
  // This batch alone covers one line MORE than the map below: dropping it is
  // exactly the failure the invariant exists to report.
  const second = () => ({ '/virtual/x.js': fileReport('/virtual/x.js', [1, 1, 1]) });
  const both = module.mergeBatchReports([first(), second()]);
  const merged = module.mergeBatchReports([first()]);
  const lost = module.lostLinesOf(merged.coverage, both.chunkBest, (file) => file);
  expect(lost.join('\n')).toContain('one chunk reported 3 covered lines, the merged report 2');
});

/**
 * The gate never batches a suite dump with a child dump: the worker executes
 * `lib/cli/stamps.js` densely while one spawned CLI covers a narrow path, and
 * one c8 batch over both loses the worker's ranges (measured: 97.07% apart,
 * 94.17% mixed, over the same dumps). The classifier is the whole fix, so it is
 * pinned here instead of only in a comment.
 */
test('a dump is classified by the worker that wrote it, not by its name', async () => {
  const module = await load();
  // A Playwright worker dump carries the spec modules it loaded …
  expect(module.dumpClassOf('{"result":[{"url":"file:///repo/packages/testids/test/stamps-analyzer.spec.ts"}]}')).toBe('suite');
  // … and a spawned CLI never loads a test file at all.
  expect(module.dumpClassOf('{"result":[{"url":"file:///repo/packages/testids/lib/cli/stamps.js"}]}')).toBe('child');
  expect(module.dumpClassOf('{"result":[]}')).toBe('child');
});
