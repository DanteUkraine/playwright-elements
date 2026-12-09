#!/bin/bash
# Conditional Skip Check
#
# A skipped test reports green while proving nothing. The suite previously hid
# its most important coverage this way: every strict-build test in
# vite-plugin.spec.ts is wrapped in `test.skip(installFailed, ...)`, so an
# unreachable npm registry silently removed the adapter's whole E2E lane from CI.
#
# Rule: spec files may not contain conditional skips (`test.skip`, `test.fixme`,
# `describe.skip`) unless the file's count is recorded in
# packages/testids/test/quality-baseline.json ("conditionalSkips"). The baseline
# is a ratchet: counts may only go down, and a file that no longer has skips must
# be removed from it.

set -e
cd "$(dirname "$0")/../.."

echo "=========================================="
echo "Conditional Skip Check"
echo "=========================================="
echo ""

node <<'NODEEOF'
const fs = require('fs');
const path = require('path');

const root = process.cwd();
const testDir = path.join(root, 'packages/testids/test');

const walk = (dir, acc = []) => {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, acc);
    else if (full.endsWith('.spec.ts')) acc.push(full);
  }
  return acc;
};

// Conditional skip forms. `test.skip()` with no arguments is included on
// purpose: it skips at runtime from inside a test body, which is the same
// silent-coverage failure in a different shape.
const SKIP_PATTERNS = [
  /\b(?:test|it)\.skip\s*\(/g,
  /\b(?:test|it)\.fixme\s*\(/g,
  /\b(?:test|it)\.describe\.skip\s*\(/g,
  /\bdescribe\.skip\s*\(/g,
];

const actual = {};
for (const file of walk(testDir)) {
  const text = fs.readFileSync(file, 'utf8');
  let count = 0;
  for (const pattern of SKIP_PATTERNS) count += (text.match(pattern) ?? []).length;
  if (count) actual[path.relative(testDir, file).split(path.sep).join('/')] = count;
}

const baselinePath = path.join(testDir, 'quality-baseline.json');
const baseline = JSON.parse(fs.readFileSync(baselinePath, 'utf8')).conditionalSkips ?? {};

const files = [...new Set([...Object.keys(actual), ...Object.keys(baseline)])].sort();
let failed = false;
const rows = [];

for (const file of files) {
  const now = actual[file] ?? 0;
  const allowed = baseline[file] ?? 0;
  if (now > allowed) {
    failed = true;
    rows.push({ file, now, allowed, verdict: allowed === 0 ? 'NEW conditional skip' : 'count increased' });
  } else if (now < allowed) {
    failed = true;
    rows.push({ file, now, allowed, verdict: now === 0 ? 'baseline is stale, remove the entry' : 'count decreased, lower the entry' });
  } else if (now > 0) {
    rows.push({ file, now, allowed, verdict: 'known gap (baseline)' });
  }
}

const totalNow = Object.values(actual).reduce((a, b) => a + b, 0);
const totalAllowed = Object.values(baseline).reduce((a, b) => a + b, 0);
console.log(`Conditional skips in spec files: ${totalNow} (baseline allows ${totalAllowed})`);
for (const row of rows) {
  console.log(`  ${row.file}: ${row.now}/${row.allowed} - ${row.verdict}`);
}
console.log('');

if (failed) {
  console.error('FAIL: conditional skips must not grow, and a stale baseline must be cleaned up.');
  console.error('Fix the test (make the infrastructure deterministic) instead of skipping it.');
  process.exit(1);
}
console.log('PASS: no new conditional skips.');
NODEEOF
