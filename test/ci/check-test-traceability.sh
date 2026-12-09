#!/bin/bash
# Test Traceability Check
#
# Proves that every element of the package's public contract is referenced by a
# test in packages/testids/test: every runtime export of every published entry
# point, every diagnostic code the CLI and the Vite adapter can emit, the CLI
# commands, flags and exit codes, and the plugin's stripping modes.
#
# This is a model check, not a proof: a token appearing in a spec file does not
# prove the assertion is meaningful. It does prevent the common regression -
# a new export, flag or diagnostic code shipping with no test at all.
#
# Elements without a test must be listed in packages/testids/test/quality-baseline.json
# ("untested"). The baseline is a ratchet: an unlisted element without a test
# fails, and a listed element that HAS a test now fails too, so the baseline can
# only shrink.

set -e
cd "$(dirname "$0")/../.."

echo "=========================================="
echo "Test Traceability Check"
echo "=========================================="
echo ""

if [ ! -f packages/testids/lib/index.js ]; then
  echo "Building @playwright-elements/testids..."
  npm run build --workspace @playwright-elements/testids > /dev/null 2>&1
fi

node <<'NODEEOF'
const fs = require('fs');
const path = require('path');

const root = process.cwd();
const pkg = path.join(root, 'packages/testids');
const read = (p) => fs.readFileSync(p, 'utf8');
const walk = (dir, accept, acc = []) => {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, accept, acc);
    else if (accept(full)) acc.push(full);
  }
  return acc;
};

// Test sources: every spec file under the package test tree, plus the fixture
// manifests - a manifest declares what the harness must observe, so a code or a
// mode named there is an executed assertion, not documentation.
const testSources = [
  ...walk(path.join(pkg, 'test'), (f) => f.endsWith('.spec.ts')),
  ...walk(path.join(pkg, 'test/fixtures'), (f) => f.endsWith('expect.json')),
];
const tests = testSources.map(read).join('\n');

const escape = (token) => token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const mentions = (token) =>
  /^[A-Za-z_$][\w$]*$/.test(token)
    ? new RegExp(`\\b${escape(token)}\\b`).test(tests)
    : tests.includes(token);

// 1. Runtime exports of every published entry point.
const entries = {
  '.': 'packages/testids/lib/index.js',
  '/builder': 'packages/testids/lib/builder.js',
  '/selectors': 'packages/testids/lib/selectors.js',
  '/strippable': 'packages/testids/lib/strippable.js',
  '/registry': 'packages/testids/lib/registry.js',
  '/stamp': 'packages/testids/lib/stamp.js',
  '/vite': 'packages/testids/lib/vite/index.js',
};
const exportsList = new Set();
for (const file of Object.values(entries)) {
  for (const name of Object.keys(require(path.join(root, file)))) exportsList.add(name);
}

// 2. Diagnostic codes this package can emit. Four emission shapes are in use:
//    object literals (`code: 'X'`), the validate helper (`issue('X', ...)`),
//    the CLI failure helper (`fail('X', ...)`), and a diagnostic message
//    template that starts with the code (`X: ...`).
const codes = new Set();
for (const file of walk(path.join(pkg, 'src'), (f) => f.endsWith('.ts'))) {
  const text = read(file);
  for (const match of text.matchAll(/(?:code:\s*|issue\(\s*|fail\(\s*)'([A-Z_]{3,})'/g)) codes.add(match[1]);
  for (const match of text.matchAll(/[`']([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+):\s/g)) codes.add(match[1]);
}

// 3. CLI contract: commands, flags, exit codes.
const cli = ['generate', 'check', 'migrate', 'discover'];
const flags = ['--project', '--out', '--attribute', '--no-selectors', '--from', '--format', '--version'];
const exitCodes = [0, 1, 2, 3];

// 4. Adapter modes (the flag matrix gates every strict-build decision).
const modes = ["strip: 'strict'", 'PE_TESTIDS', "attribute: 'data-pw'"];

const elements = [];
const add = (kind, token, covered) => elements.push({ id: `${kind}:${token}`, covered });
for (const name of [...exportsList].sort()) add('export', name, mentions(name));
for (const code of [...codes].sort()) add('code', code, mentions(code));
for (const token of cli) add('cli', token, mentions(token));
for (const token of flags) add('flag', token, mentions(token));
for (const token of modes) add('mode', token, mentions(token));
for (const code of exitCodes) {
  add('exit', String(code), new RegExp(`status\\)\\.toBe\\(${code}\\)`).test(tests));
}

const baselinePath = path.join(pkg, 'test/quality-baseline.json');
const baseline = JSON.parse(read(baselinePath));
const known = new Set(baseline.untested ?? []);

const uncovered = elements.filter((e) => !e.covered).map((e) => e.id);
const fresh = uncovered.filter((id) => !known.has(id));
const stale = [...known].filter((id) => !uncovered.includes(id));
const covered = elements.length - uncovered.length;

console.log(`Elements checked: ${elements.length} (${exportsList.size} exports, ${codes.size} codes, ${cli.length} commands, ${flags.length} flags, ${exitCodes.length} exit codes, ${modes.length} modes)`);
console.log(`Covered: ${covered}  Uncovered: ${uncovered.length}  Baseline entries: ${known.size}`);
console.log('');

let failed = false;
if (fresh.length) {
  failed = true;
  console.error('FAIL: public elements with no test and no baseline entry:');
  for (const id of fresh) console.error(`  - ${id}`);
  console.error('Add a test in packages/testids/test, or record the gap in quality-baseline.json with a reason.');
}
if (stale.length) {
  failed = true;
  console.error('FAIL: baseline entries that are now covered (the ratchet must shrink):');
  for (const id of stale) console.error(`  - ${id}`);
  console.error('Remove them from packages/testids/test/quality-baseline.json.');
}
if (!failed) {
  console.log('PASS: every public element is tested or recorded as a known gap.');
  if (uncovered.length) console.log(`Known gaps: ${uncovered.join(', ')}`);
}
process.exit(failed ? 1 : 0);
NODEEOF
