#!/bin/bash
# Coverage Gate
#
# The strict adapter and the CLI are measured globally (they decide what ships),
# so a passing suite is not evidence of coverage. This gate runs the package
# suite under V8 coverage and enforces per-group line thresholds from
# packages/testids/test/quality-baseline.json ("coverage").
#
# Two numbers per group:
#   min    - CI gate. A ratchet: it may only go up. Set just below the measured
#            baseline so it blocks regressions without inventing coverage.
#   target - the release goal for 1.1.0 stable. Reported, not enforced.
#
# Measurement model (both paths are required, and both are easy to get wrong):
#   * in-process specs import ../src/*.ts, so browser modules are measured in src/
#   * the CLI bin and the Vite plugin run in child processes from lib/*.js,
#     so those are measured in lib/
#
# Usage:
#   test/ci/check-coverage.sh                  # run the suite, then gate
#   test/ci/check-coverage.sh --report-only    # reuse PE_COVERAGE_DIR dumps
#   PE_COVERAGE_DIR=/tmp/v8 test/ci/check-coverage.sh --report-only
#   test/ci/check-coverage.sh -- <playwright filter args>

set -e
cd "$(dirname "$0")/../.."

echo "=========================================="
echo "Coverage Gate"
echo "=========================================="
echo ""

REPORT_ONLY=0
while [ "${1:-}" = "--report-only" ]; do
  REPORT_ONLY=1
  shift
done
if [ "${1:-}" = "--" ]; then shift; fi

COVERAGE_DIR="${PE_COVERAGE_DIR:-$(mktemp -d)}"
REPORT_DIR="$(mktemp -d)"

if [ "$REPORT_ONLY" -eq 0 ]; then
  rm -rf "$COVERAGE_DIR"
  mkdir -p "$COVERAGE_DIR"
  echo "Running package suite with V8 coverage into ${COVERAGE_DIR}..."
  NODE_V8_COVERAGE="$COVERAGE_DIR" npx playwright test --config=packages/testids/playwright.unit.config.ts "$@"
  # V8 dumps are flushed by worker and child processes at exit, and the runner
  # can return before the last one lands; merging a partial set undercounts.
  # Wait until the dump count settles so the gate measures the finished run.
  prev=-1
  for _ in $(seq 1 20); do
    count=$(ls "$COVERAGE_DIR"/*.json 2>/dev/null | wc -l)
    if [ "$count" -eq "$prev" ]; then break; fi
    prev=$count
    sleep 1
  done
  echo ""
fi

if ! ls "$COVERAGE_DIR"/*.json > /dev/null 2>&1; then
  echo "FAIL: no V8 coverage dumps found in ${COVERAGE_DIR}"
  echo "Set PE_COVERAGE_DIR to a directory produced by a NODE_V8_COVERAGE run."
  exit 1
fi

npx c8 report \
  --temp-directory="$COVERAGE_DIR" \
  --all \
  --src=packages/testids/src \
  --src=packages/testids/lib \
  --include='packages/testids/src/**' \
  --exclude='packages/testids/src/cli/**' \
  --exclude='packages/testids/src/vite/**' \
  --include='packages/testids/lib/**' \
  --exclude='packages/testids/**/*.d.ts' \
  --exclude='packages/testids/lib/cli/generate-registry.js' \
  --reporter=text \
  --reporter=json-summary \
  --report-dir="$REPORT_DIR" > /dev/null

REPORT_DIR="$REPORT_DIR" node <<'NODEEOF'
const fs = require('fs');
const path = require('path');

const root = process.cwd();
const reportDir = process.env.REPORT_DIR;
const summary = JSON.parse(fs.readFileSync(path.join(reportDir, 'coverage-summary.json'), 'utf8'));
const baseline = JSON.parse(fs.readFileSync(path.join(root, 'packages/testids/test/quality-baseline.json'), 'utf8'));
const groups = baseline.coverage ?? [];

const relative = (file) => file.split(path.sep).join('/').replace(root.split(path.sep).join('/') + '/', '');
const files = Object.entries(summary).filter(([file]) => file !== 'total');

let failed = false;
console.log('Group                              Lines      Min   Target   CI');
console.log('-------------------------------------------------------------------------');
for (const group of groups) {
  const matches = files.filter(([file]) => {
    const rel = relative(file);
    if (!rel.startsWith(group.prefix)) return false;
    return !(group.exclude ?? []).some((prefix) => rel.startsWith(prefix));
  });
  const covered = matches.reduce((sum, [, data]) => sum + data.lines.covered, 0);
  const total = matches.reduce((sum, [, data]) => sum + data.lines.total, 0);
  const pct = total ? +(100 * covered / total).toFixed(2) : 100;
  const ok = pct >= group.min;
  if (!ok) failed = true;
  const pad = (value, width) => String(value).padEnd(width);
  console.log(
    `${pad(group.name, 34)} ${pad(`${pct}%`, 9)} ${pad(`${group.min}%`, 5)} ${pad(`${group.target}%`, 8)} ${ok ? 'pass' : 'FAIL'}`
  );
  if (!ok) {
    console.log(`  ${covered}/${total} lines; below the ratchet. Raise coverage, or lower the min only with a reviewer's sign-off.`);
  } else if (pct < group.target) {
    console.log(`  ${covered}/${total} lines; ${(group.target - pct).toFixed(2)} points below the 1.1.0 target.`);
  }
}
console.log('');

if (!groups.length) {
  console.error('FAIL: no coverage groups defined in packages/testids/test/quality-baseline.json');
  process.exit(1);
}
if (failed) {
  console.error('FAIL: coverage is below the ratchet.');
  process.exit(1);
}
console.log('PASS: every coverage group is at or above its ratchet.');
NODEEOF
