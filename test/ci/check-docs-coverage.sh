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
  '/builder': 'packages/testids/lib/builder.js',
  '/selectors': 'packages/testids/lib/selectors.js',
  '/strippable': 'packages/testids/lib/strippable.js',
  '/registry': 'packages/testids/lib/registry.js',
  '/stamp': 'packages/testids/lib/stamp.js',
};
const names = new Set();
for (const file of Object.values(entries)) {
  for (const key of Object.keys(require(path.join(root, file)))) names.add(key);
}
for (const name of [...names].sort()) {
  if (!pkgReadme.includes(name)) fail(`packages/testids/README.md does not mention export "${name}"`);
  if (!siteDocs.includes(name)) fail(`docs/test_ids.md does not mention export "${name}"`);
}
if (!failed) ok(`all ${names.size} runtime exports documented in package README + docs/test_ids.md`);

// 2. New 1.1.0 surface must be present in README + site docs + agent guide.
const mustHave = {
  'packages/testids/README.md': ['defineTestId', 'testIdPathToValue', 'defineTestIdScope', 'testIdsPlugin', 'generate-registry', 'selectorScopes', 'PE_TESTIDS', 'AGENTS.md'],
  'docs/test_ids.md': ['defineTestId', 'defineTestIdScope', 'testIdsPlugin', 'generate-registry', 'selectorScopes', 'PE_TESTIDS'],
  'README.md': ['defineTestId', 'generate-registry'],
  'packages/testids/AGENTS.md': ['defineTestId', 'defineTestIdScope', 'testIdsPlugin', 'generate-registry', 'testIdPathToValue'],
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
if (!failed) ok('1.1.0 feature surface present in README / docs / root README / AGENTS.md');

// 3. CLI contract in the agent guide: commands, flags, exit codes, diagnostics.
const cliMust = [
  'generate', 'check', 'migrate', 'discover',
  '--project', '--out', '--attribute', '--no-selectors', '--from', '--format', '--version',
  '0', '1', '2', '3',
  'DUPLICATE_PATH', 'DUPLICATE_KIND', 'DUPLICATE_VALUE', 'LEAF_AND_GROUP',
  'PREFIX_COLLISION', 'INVALID_ALIAS', 'KEY_COLLISION', 'INVALID_KEY',
  'DUPLICATE_SCOPE', 'INVALID_SCOPE', 'SCOPE_CYCLE',
  'OUT_OF_DATE', 'UNOWNED_OUTPUT', 'UNSAFE_OUTPUT', 'PATH_OUTSIDE_ROOT', 'OUTPUT_LOCKED',
  'TYPESCRIPT_MISSING', 'RAW_ATTRIBUTE', 'SIDE_EFFECT', 'TESTID_IN_BUSINESS_CODE',
];
const missingCli = cliMust.filter((c) => !agents.includes(c));
if (missingCli.length) fail(`AGENTS.md missing CLI contract tokens: ${missingCli.join(', ')}`);
else ok('AGENTS.md documents the full CLI contract (commands, flags, exit codes, diagnostic catalog)');

// 4. package.json bin + files must include the agent guide and the bin.
const pkg = JSON.parse(read('packages/testids/package.json'));
if (!pkg.bin || !pkg.bin['generate-registry']) fail('package.json bin.generate-registry missing');
if (!Array.isArray(pkg.files) || !pkg.files.includes('AGENTS.md')) fail('packages/testids package.json files must include AGENTS.md');
else ok('package.json ships the bin and AGENTS.md');

if (failed) { console.error('\n❌ Documentation coverage FAILED'); process.exit(1); }
console.log('\n✅ Documentation coverage OK');
NODEEOF
