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
 * number, a `migrate`-only run covers `scan.resolveProjectRoot`, thirteen child
 * dumps of the full run cover it too, and the single giant merge still reported
 * it as uncovered. The gate has to say the same thing about the same tree every
 * time, so each chunk (small enough that the merge stays correct) is reported
 * separately and the chunk reports are unioned here with istanbul's own
 * coverage model, which is what c8 reports with in the first place.
 *
 * Usage:
 *   node test/ci/check-coverage.mjs <dump-dir>
 */

import { cpSync, mkdirSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { execFileSync } from 'node:child_process';
import libCoverage from 'istanbul-lib-coverage';

/**
 * Dumps are merged in batches this size; larger batches lose ranges (see above).
 * Smaller batches recover a little more (25 dumps report 97.06%, 100 report
 * 96.76%) but need 4x the c8 processes, and c8 occasionally dies (SIGSEGV) when
 * it is spawned that often — a batch that dies is retried once below.
 */
const CHUNK_SIZE = 100;

const root = process.cwd();
const dumpDir = process.argv[2] ?? process.env.PE_COVERAGE_DIR;

if (!dumpDir) {
  console.error('FAIL: no coverage dump directory given (usage: check-coverage.mjs <dump-dir>)');
  process.exit(2);
}

const dumps = readdirSync(dumpDir)
  .filter((name) => name.endsWith('.json'))
  .sort();

if (!dumps.length) {
  console.error(`FAIL: no V8 coverage dumps found in ${dumpDir}`);
  console.error('Set PE_COVERAGE_DIR to a directory produced by a NODE_V8_COVERAGE run.');
  process.exit(1);
}

/** The same file set the old single report measured. */
const REPORT_FLAGS = [
  'report',
  '--all',
  '--src=packages/testids/src',
  '--src=packages/testids/lib',
  '--include=packages/testids/src/**',
  '--exclude=packages/testids/src/cli/**',
  '--exclude=packages/testids/src/vite/**',
  '--include=packages/testids/lib/**',
  '--exclude=packages/testids/**/*.d.ts',
  '--exclude=packages/testids/lib/cli/generate-registry.js',
];

const scratch = join(tmpdir(), `pe-coverage-${process.pid}`);
rmSync(scratch, { recursive: true, force: true });
mkdirSync(scratch, { recursive: true });

const coverage = libCoverage.createCoverageMap({});

/**
 * Best per-file line coverage any single chunk reported. A union can only add
 * coverage, so the merged report must never be below this: if it is, the merge
 * lost ranges and the gate would under-report the tree it just measured (that is
 * exactly how the CLI group came out 2.4 points low). Cheap invariant, checked
 * before the table is printed.
 */
const chunkBest = new Map();

try {
  for (let start = 0; start < dumps.length; start += CHUNK_SIZE) {
    const index = start / CHUNK_SIZE;
    const chunkDir = join(scratch, `dumps-${index}`);
    const reportDir = join(scratch, `report-${index}`);
    mkdirSync(chunkDir, { recursive: true });
    for (const name of dumps.slice(start, start + CHUNK_SIZE)) cpSync(join(dumpDir, name), join(chunkDir, name));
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
    const chunkReport = JSON.parse(readFileSync(join(reportDir, 'coverage-final.json'), 'utf8'));
    for (const [file, data] of Object.entries(chunkReport)) {
      if (!data || !data.l) continue;
      let covered = 0;
      for (const count of Object.values(data.l)) if (count > 0) covered += 1;
      if (covered > (chunkBest.get(file) ?? -1)) chunkBest.set(file, covered);
    }
    coverage.merge(chunkReport);
    rmSync(chunkDir, { recursive: true, force: true });
    rmSync(reportDir, { recursive: true, force: true });
  }
} finally {
  rmSync(scratch, { recursive: true, force: true });
}

const baseline = JSON.parse(readFileSync(join(root, 'packages/testids/test/quality-baseline.json'), 'utf8'));
const groups = baseline.coverage ?? [];

if (!groups.length) {
  console.error('FAIL: no coverage groups defined in packages/testids/test/quality-baseline.json');
  process.exit(1);
}

const relative = (file) => file.split(sep).join('/').replace(root.split(sep).join('/') + '/', '');

const files = Object.entries(coverage.data).map(([file, data]) => [relative(file), data]);

const lost = [];
for (const [file, best] of chunkBest) {
  const data = coverage.data[file];
  const merged = data ? data.toSummary().lines.covered : 0;
  if (merged < best) lost.push(`${relative(file)}: one chunk reported ${best} covered lines, the merged report ${merged}`);
}
if (lost.length) {
  console.error('FAIL: merging the coverage dumps lost executed lines.');
  console.error('A union can only add coverage, so this is the merge, not the suite. Report the dumps in smaller batches.');
  for (const line of lost.slice(0, 10)) console.error(`  ${line}`);
  process.exit(1);
}

let failed = false;
console.log('Group                              Lines      Min   Target   CI');
console.log('-------------------------------------------------------------------------');
for (const group of groups) {
  let covered = 0;
  let total = 0;
  for (const [rel, data] of files) {
    if (!rel.startsWith(group.prefix)) continue;
    if ((group.exclude ?? []).some((prefix) => rel.startsWith(prefix))) continue;
    const lines = data.toSummary().lines;
    covered += lines.covered;
    total += lines.total;
  }
  const pct = total ? +(100 * covered / total).toFixed(2) : 100;
  const ok = pct >= group.min;
  if (!ok) failed = true;
  const pad = (value, width) => String(value).padEnd(width);
  console.log(
    `${pad(group.name, 34)} ${pad(`${pct}%`, 9)} ${pad(`${group.min}%`, 5)} ${pad(`${group.target}%`, 8)} ${ok ? 'pass' : 'FAIL'}`,
  );
  if (!ok) {
    console.log(`  ${covered}/${total} lines; below the ratchet. Raise coverage, or lower the min only with a reviewer's sign-off.`);
  } else if (pct < group.target) {
    console.log(`  ${covered}/${total} lines; ${(group.target - pct).toFixed(2)} points below the 1.1.0 target.`);
  }
}
console.log('');

if (failed) {
  console.error('FAIL: coverage is below the ratchet.');
  process.exit(1);
}
console.log('PASS: every coverage group is at or above its ratchet.');
