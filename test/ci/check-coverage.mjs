#!/usr/bin/env node
/**
 * Coverage gate for the package suite: turns a NODE_V8_COVERAGE dump directory
 * into per-group line coverage and enforces the ratchet from
 * `packages/testids/test/quality-baseline.json`.
 *
 * Why the dumps are reported in chunks (and not by one `c8 report` call):
 * the suite spawns `generate-registry` hundreds of times, so a run leaves ~1000
 * dumps. Merging all of them in one c8 process silently LOSES executed ranges —
 * measured twice, both full runs of the same tree reported exactly the same
 * number, a module the suite worker executes end to end is also executed
 * partially by a spawned `generate-registry`, and the single giant merge still
 * reported it as uncovered. The gate has to say the same thing about the same
 * tree every time, so each chunk (small enough that the merge stays correct) is
 * reported separately and the chunk reports are unioned here with istanbul's
 * own coverage model, which is what c8 reports with in the first place.
 *
 * Usage:
 *   node test/ci/check-coverage.mjs <dump-dir>
 */

import { cpSync, mkdirSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';
import libCoverage from 'istanbul-lib-coverage';

/**
 * Dumps are merged in batches this size; larger batches lose ranges (see above).
 * Smaller batches recover a little more (25 dumps report 97.06%, 100 report
 * 96.76%) but need 4x the c8 processes, and c8 occasionally dies (SIGSEGV) when
 * it is spawned that often — a batch that dies is retried once below.
 */
/**
 * What a group can and cannot see.
 *
 * `packages/testids/lib/**` is measured on the files as they sit on disk: the
 * suite spawns `generate-registry` and Vite builds run in child processes, and
 * their dumps carry the on-disk path. `packages/testids/src/**` is measured
 * through the test runner's transform, which only the in-process specs use -
 * a Vite build driven by a fixture inlines the plugin into Vite's temporary
 * config bundle (`vite.config.ts.timestamp-*.mjs`), so the adapter's lines are
 * executed but not attributable to `src/vite` in a dump. That is why the
 * adapter group's floor is lower than the CLI's; it is a ratchet on the
 * in-process specs, not a claim about the fixture lanes.
 */

const CHUNK_SIZE = 100;

/** The same file set the old single report measured. */
const REPORT_FLAGS = [
  'report',
  '--all',
  '--src=packages/testids/src',
  '--src=packages/testids/lib',
  '--include=packages/testids/src/**',
  '--exclude=packages/testids/src/cli/**',
  '--include=packages/testids/lib/**',
  '--exclude=packages/testids/**/*.d.ts',
  '--exclude=packages/testids/lib/cli/generate-registry.js',
];

/**
 * Which kind of process wrote a dump.
 *
 * A SUITE dump comes from the Playwright worker that ran the in-process specs:
 * it executes `lib/cli/stamps.js` from `analyzeStamps` down, so its record for
 * that file is dense. A CHILD dump comes from one spawned `generate-registry`
 * (or one Vite build): it executes a narrow path, so its record for the same
 * file is mostly empty. Merging both into ONE c8 batch loses the worker's
 * ranges: measured on a 1257-dump run, the CLI group reports 97.07% when the
 * classes are reported apart and 94.17% when they share batches — the same
 * range-merging failure as the batch-size note above, triggered by the size
 * difference between the records instead of their count. The classes never
 * mix, and the batch size stays small inside each one.
 */
export const dumpClassOf = (text) => (text.includes('/packages/testids/test/') ? 'suite' : 'child');

/**
 * Covered lines in one file record of a coverage report.
 *
 * Read through istanbul's model, NOT from a `data.l` map: `c8 report
 * --reporter=json` emits `statementMap`/`s` (plus branches and functions) and
 * no line map at all. The old `if (!data.l) continue` therefore skipped every
 * file, `chunkBest` stayed empty and the loss invariant below never ran.
 */
export const lineCoverageOf = (data) => libCoverage.createFileCoverage(data).toSummary().lines.covered;

/**
 * Unions the batch reports exactly the way the gate does and keeps, per file,
 * the best line count any single batch reported. A union can only add coverage,
 * so the merged report must never be below this number.
 */
export const mergeBatchReports = (reports) => {
  const coverage = libCoverage.createCoverageMap({});
  const chunkBest = new Map();
  for (const report of reports) {
    for (const [file, data] of Object.entries(report)) {
      const covered = lineCoverageOf(data);
      if (covered > (chunkBest.get(file) ?? -1)) chunkBest.set(file, covered);
    }
    coverage.merge(report);
  }
  return { coverage, chunkBest };
};

/**
 * Files whose merged line coverage is below what one batch reported. A union
 * can only add coverage, so a negative difference is the merge losing ranges,
 * not the suite.
 */
export const lostLinesOf = (coverage, chunkBest, relative) => {
  const lost = [];
  for (const [file, best] of chunkBest) {
    const data = coverage.data[file];
    const merged = data ? data.toSummary().lines.covered : 0;
    if (merged < best) lost.push(`${relative(file)}: one chunk reported ${best} covered lines, the merged report ${merged}`);
  }
  return lost;
};

/**
 * Per-group line coverage.
 *
 * A group whose prefix matches no file is a FAILURE, not 100%: the old formula
 * divided by zero and answered `100`, so a renamed or misspelled prefix - or a
 * group that outlived its files - reported a perfect score while measuring
 * nothing. The floor was the only signal that an area was still covered, and it
 * could be satisfied by the absence of the area.
 */
export const evaluateGroups = (groups, files) =>
  groups.map((group) => {
    let covered = 0;
    let total = 0;
    for (const [rel, data] of files) {
      if (!rel.startsWith(group.prefix)) continue;
      if ((group.exclude ?? []).some((prefix) => rel.startsWith(prefix))) continue;
      const lines = data.toSummary().lines;
      covered += lines.covered;
      total += lines.total;
    }
    const pct = total ? +(100 * covered / total).toFixed(2) : 0;
    return {
      name: group.name,
      prefix: group.prefix,
      covered,
      total,
      pct,
      min: group.min,
      target: group.target,
      empty: total === 0,
      ok: total > 0 && pct >= group.min,
    };
  });

const main = () => {
  const root = process.cwd();
  const dumpDir = process.argv[2] ?? process.env.PE_COVERAGE_DIR;

  if (!dumpDir) {
    console.error('FAIL: no coverage dump directory given (usage: check-coverage.mjs <dump-dir>)');
    process.exit(2);
  }

  const dumps = readdirSync(dumpDir)
    .filter((name) => name.endsWith('.json'))
    .sort();
  const batchesOf = (names) => {
    const found = [];
    for (let start = 0; start < names.length; start += CHUNK_SIZE) found.push(names.slice(start, start + CHUNK_SIZE));
    return found;
  };

  if (!dumps.length) {
    console.error(`FAIL: no V8 coverage dumps found in ${dumpDir}`);
    console.error('Set PE_COVERAGE_DIR to a directory produced by a NODE_V8_COVERAGE run.');
    process.exit(1);
  }

  const scratch = join(tmpdir(), `pe-coverage-${process.pid}`);
  rmSync(scratch, { recursive: true, force: true });
  mkdirSync(scratch, { recursive: true });

  const reports = [];

  // Classify before batching: a suite dump and a child dump describe disjoint
  // executions of the same file, and c8 loses the denser record when the two
  // share a batch (see `dumpClassOf`).
  const classes = { suite: [], child: [] };
  for (const name of dumps) {
    classes[dumpClassOf(readFileSync(join(dumpDir, name), 'utf8'))].push(name);
  }
  const batches = [...batchesOf(classes.suite), ...batchesOf(classes.child)];

  try {
    for (let index = 0; index < batches.length; index += 1) {
      const batch = batches[index];
      const chunkDir = join(scratch, `dumps-${index}`);
      const reportDir = join(scratch, `report-${index}`);
      mkdirSync(chunkDir, { recursive: true });
      for (const name of batch) cpSync(join(dumpDir, name), join(chunkDir, name));
      // c8 can die on a large batch (SIGSEGV, exit 139) without writing a report;
      // that is the tool failing, not the suite, so the batch is retried — and a
      // report that is merely incomplete is caught by the union invariant below.
      for (let attempt = 1; ; attempt += 1) {
        try {
          execFileSync('npx', ['c8', ...REPORT_FLAGS, '--reporter=json', `--temp-directory=${chunkDir}`, `--report-dir=${reportDir}`], {
            stdio: ['ignore', 'ignore', 'inherit'],
          });
          break;
        } catch (error) {
          if (attempt >= 3) throw error;
          console.warn(`check-coverage: c8 failed on batch ${index + 1} (attempt ${attempt}), retrying`);
        }
      }
      reports.push(JSON.parse(readFileSync(join(reportDir, 'coverage-final.json'), 'utf8')));
      rmSync(chunkDir, { recursive: true, force: true });
      rmSync(reportDir, { recursive: true, force: true });
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }

  const { coverage, chunkBest } = mergeBatchReports(reports);

  const baseline = JSON.parse(readFileSync(join(root, 'packages/testids/test/quality-baseline.json'), 'utf8'));
  const groups = baseline.coverage ?? [];

  if (!groups.length) {
    console.error('FAIL: no coverage groups defined in packages/testids/test/quality-baseline.json');
    process.exit(1);
  }

  const relative = (file) => file.split(sep).join('/').replace(root.split(sep).join('/') + '/', '');

  const files = Object.entries(coverage.data).map(([file, data]) => [relative(file), data]);

  const lost = lostLinesOf(coverage, chunkBest, relative);
  if (lost.length) {
    console.error('FAIL: merging the coverage dumps lost executed lines.');
    console.error('A union can only add coverage, so this is the merge, not the suite. Report the dumps in smaller batches.');
    for (const line of lost.slice(0, 10)) console.error(`  ${line}`);
    process.exit(1);
  }

  const verdicts = evaluateGroups(groups, files);
  let failed = verdicts.some((verdict) => !verdict.ok);
  console.log('Group                              Lines      Min   Target   CI');
  console.log('-------------------------------------------------------------------------');
  for (const verdict of verdicts) {
    const pad = (value, width) => String(value).padEnd(width);
    const shown = verdict.empty ? 'no files' : `${verdict.pct}%`;
    console.log(
      `${pad(verdict.name, 34)} ${pad(shown, 9)} ${pad(`${verdict.min}%`, 5)} ${pad(`${verdict.target}%`, 8)} ${verdict.ok ? 'pass' : 'FAIL'}`,
    );
    if (verdict.empty) {
      console.log(
        `  the prefix ${JSON.stringify(verdict.prefix)} matched no measured file. A group that measures nothing cannot pass: fix the prefix, or delete the group.`,
      );
    } else if (verdict.pct < verdict.min) {
      console.log(
        `  ${verdict.covered}/${verdict.total} lines; below the ratchet. Raise coverage, or lower the min only with a reviewer's sign-off.`,
      );
    } else if (verdict.pct < verdict.target) {
      console.log(`  ${verdict.covered}/${verdict.total} lines; ${(verdict.target - verdict.pct).toFixed(2)} points below the release target.`);
    }
  }
  console.log('');

  if (failed) {
    console.error('FAIL: coverage is below the ratchet.');
    process.exit(1);
  }
  console.log('PASS: every coverage group is at or above its ratchet.');
};

// Importing this module (the regression test does) must not run the gate: a
// module-level `process.exit` would kill the test runner.
const invokedDirectly =
  process.argv[1] !== undefined && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;
if (invokedDirectly) main();
