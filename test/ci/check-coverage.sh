#!/bin/bash
# Coverage Gate
#
# The Vite adapter and the CLI are measured globally (they decide what ships),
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
#   * in-process specs import ../src/*.ts and ../lib/*.js, so those lines are
#     measured through the test runner's transform
#   * the CLI bin and the Vite plugin run in child processes from lib/*.js,
#     so the CLI is measured on the files as they sit on disk
#
# Reporting is delegated to test/ci/check-coverage.mjs, which merges the dumps in
# batches. Merging the whole run in ONE c8 process silently loses executed
# ranges (a module the suite worker executes end to end, and that a spawned
# `generate-registry` executes partially, is reported as uncovered by the single
# giant merge while the chunked merge sees it), which is what made this gate
# report a different number for the same tree. Do not replace the chunked merge
# with one `c8 report` call.
#
# Dumps are also reported in two classes (the suite worker, and the child
# processes it spawns): one batch never mixes them, because c8 drops the denser
# record when a mostly-empty record of the same file shares its batch. See
# `dumpClassOf` in check-coverage.mjs.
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

node test/ci/check-coverage.mjs "$COVERAGE_DIR"
