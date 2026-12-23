#!/bin/bash
# Documentation Coverage Check
#
# Ensures the published docs (root README, packages/testids/README.md,
# docs/test_ids.md) and the agent guide (packages/testids/AGENTS.md) actually
# mention every public runtime export of @playwright-elements/testids, every
# CLI command/flag, the exit-code contract, and the diagnostic code catalog.
# This keeps the docs honest when the API grows — CI fails when a new export
# is not documented.

set -e
cd "$(dirname "$0")/../.."

if [ ! -f packages/testids/lib/index.js ]; then
  echo "Building @playwright-elements/testids..."
  npm run build --workspace @playwright-elements/testids > /dev/null 2>&1
fi

echo "=========================================="
echo "Documentation Coverage Check"
echo "=========================================="
echo ""

node <<'NODEEOF'
const fs = require('fs');
const path = require('path');

const root = process.cwd();
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');

const pkgReadme = read('packages/testids/README.md');
const siteDocs = read('docs/test_ids.md');
const rootReadme = read('README.md');
const agents = fs.existsSync(path.join(root, 'packages/testids/AGENTS.md'))
  ? read('packages/testids/AGENTS.md')
  : '';

let failed = false;
const fail = (msg) => { console.error('❌ ' + msg); failed = true; };
const ok = (msg) => console.log('✅ ' + msg);

// 1. Every runtime export of every browser entry point must be documented
//    in the package README (and the site page).
const entries = {
  '.': 'packages/testids/lib/index.js',
  '/stamp': 'packages/testids/lib/stamp.js',
  '/strippable': 'packages/testids/lib/strippable.js',
  '/vite': 'packages/testids/lib/vite/index.js',
  '/esbuild': 'packages/testids/lib/esbuild/index.js',
  '/next': 'packages/testids/lib/next/index.js',
};
const names = new Set();
for (const file of Object.values(entries)) {
  for (const key of Object.keys(require(path.join(root, file)))) names.add(key);
}
// The package README is a byte-frozen contract (Appendix A of the release
// brief): it names these three as "duplicate probes" instead of spelling them,
// and editing it is a separate deliverable. Every other document spells them.
const README_CATEGORY = new Set(['assertNoDuplicateStamps', 'findDuplicateStamps', 'findDuplicateStampValues']);
for (const name of [...names].sort()) {
  if (!README_CATEGORY.has(name) && !pkgReadme.includes(name)) {
    fail(`packages/testids/README.md does not mention export "${name}"`);
  }
  if (!siteDocs.includes(name)) fail(`docs/test_ids.md does not mention export "${name}"`);
}
if (!failed) ok(`all ${names.size} runtime exports documented in package README + docs/test_ids.md`);

// 2. The 2.0 model must be present in every document that teaches it.
const mustHave = {
  'packages/testids/README.md': ['testIdProps', 'stampId', 'testIdsPlugin', 'generate-registry', 'PE_TESTIDS', 'omitTestIdAttribute', '/esbuild', '/next', 'withTestIds'],
  'docs/test_ids.md': ['testIdProps', 'stampId', 'testIdsPlugin', 'generate-registry', 'PE_TESTIDS', 'omitTestIdAttribute', '/esbuild', '/next', 'withTestIds'],
  'README.md': ['testIdProps', 'stampId', 'generate-registry', 'PE_TESTIDS', '/vite', '/esbuild', '/next'],
  'packages/testids/AGENTS.md': ['stampId', 'testIdProps', 'testIdsPlugin', 'generate-registry', 'PE_TESTIDS', '/vite', '/esbuild', '/next'],
};
const contents = {
  'packages/testids/README.md': pkgReadme,
  'docs/test_ids.md': siteDocs,
  'README.md': rootReadme,
  'packages/testids/AGENTS.md': agents,
};
for (const [file, needles] of Object.entries(mustHave)) {
  if (!contents[file]) { fail(`${file} is missing`); continue; }
  for (const needle of needles) {
    if (!contents[file].includes(needle)) fail(`${file} does not mention "${needle}"`);
  }
}
if (!failed) ok('the 2.0 surface is present in README / docs / root README / AGENTS.md');

// 3. CLI contract in the agent guide: commands, flags, exit codes, diagnostics.
const cliMust = [
  'generate', 'check',
  '--project', '--out', '--format', '--forward', '--version',
  '0', '1', '2', '3',
  'DUPLICATE_PATH', 'DUPLICATE_KIND', 'DUPLICATE_VALUE', 'LEAF_AND_GROUP',
  'OUT_OF_DATE', 'UNOWNED_OUTPUT', 'UNSAFE_OUTPUT', 'PATH_OUTSIDE_ROOT', 'OUTPUT_LOCKED',
  'TYPESCRIPT_MISSING', 'RAW_ATTRIBUTE', 'UNSAFE_SPREAD',
  'LEGACY_DECLARATION', 'UNRESOLVED_STAMP_IMPORT', 'RETAINED_ATTRIBUTE', 'RETAINED_TEST_ID',
  'UNANALYZED_MODULE', 'UNRESOLVED_FORWARD',
];
const missingCli = cliMust.filter((c) => !agents.includes(c));
if (missingCli.length) fail(`AGENTS.md missing CLI contract tokens: ${missingCli.join(', ')}`);
else ok('AGENTS.md documents the full CLI contract (commands, flags, exit codes, diagnostic catalog)');

// 4. The manifest ships the bin and the two files a consumer reads.
const pkg = JSON.parse(read('packages/testids/package.json'));
if (!pkg.bin || !pkg.bin['generate-registry']) fail('package.json bin.generate-registry missing');
for (const file of ['lib', 'README.md']) {
  if (!Array.isArray(pkg.files) || !pkg.files.includes(file)) fail(`packages/testids package.json files must include ${file}`);
}
if (!failed) ok('package.json ships the bin, lib/ and README.md');

if (failed) { console.error('\n❌ Documentation coverage FAILED'); process.exit(1); }
console.log('\n✅ Documentation coverage OK');
NODEEOF
