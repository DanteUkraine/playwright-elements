#!/bin/bash
# Subpath Purity Check
# 
# This script checks that:
# 1. The standalone @playwright-elements/testids package is truly dependency-free
#    (loads exactly 2 modules — stamp + the internal attribute constant, both zero-dep).
# 2. The framework's testIds/stamp subpath (a re-export) loads no Playwright
#    or lodash modules — only the re-export shim and the standalone package.

set -e

# Change to project root
cd "$(dirname "$0")/../.."

echo "=========================================="
echo "Subpath Purity Check"
echo "=========================================="
echo ""

# Build the standalone testids package if not already built
if [ ! -f packages/testids/lib/stamp.js ]; then
  echo "Building @playwright-elements/testids..."
  npm run build --workspace @playwright-elements/testids > /dev/null 2>&1
fi

echo "1. Testing packages/testids/lib/stamp.js (standalone package)..."

MODULES_LOADED=$(node -e "
  const before = Object.keys(require.cache).length;
  require('./packages/testids/lib/stamp');
  const after = Object.keys(require.cache).length;
  console.log(after - before);
")

echo "  Modules loaded: ${MODULES_LOADED}"

if [ "$MODULES_LOADED" -ne 2 ]; then
  echo ""
  echo "FAIL: testids standalone package loaded ${MODULES_LOADED} modules (expected 2)"
  echo "This indicates the package has dependencies"
  
  echo ""
  echo "Modules in require.cache:"
  node -e "
    const before = new Set(require.cache);
    require('./packages/testids/lib/stamp');
    const after = new Set(require.cache);
    const diff = [...after].filter(m => !before.has(m));
    diff.forEach(m => console.log('  -', m));
  " 2>/dev/null || true
  
  exit 1
fi

echo ""
echo "  PASS: standalone package is pure (2 modules: stamp + the internal attribute constant)"
echo ""

# Verify the standalone package doesn't load playwright or lodash
echo "2. Checking standalone package for playwright/lodash dependencies..."

node -e "
  const before = new Set(Object.keys(require.cache));
  require('./packages/testids/lib/stamp');
  const after = new Set(Object.keys(require.cache));
  const loaded = [...after].filter(m => !before.has(m));
  const bad = loaded.filter(m => {
    const n = m.replace(/\\\\/g, '/');
    return n.includes('node_modules/playwright-core') || 
           n.includes('node_modules/@playwright/test') ||
           n.includes('node_modules/lodash');
  });
  if (bad.length > 0) {
    console.error('FAIL: standalone package loaded playwright/lodash:');
    bad.forEach(m => console.error('  -', m));
    process.exit(1);
  }
  console.log('  PASS: no playwright or lodash modules loaded');
" > /dev/null 2>&1 || {
  echo "  FAIL: standalone package loaded playwright or lodash"
  exit 1
}

echo ""
echo "3. Testing lib/testIds/stamp.js (framework re-export subpath)..."

# The re-export loads: itself + the standalone package = 2 modules
# None of them should be Playwright or lodash
node -e "
  const before = new Set(Object.keys(require.cache));
  require('./lib/testIds/stamp');
  const after = new Set(Object.keys(require.cache));
  const loaded = [...after].filter(m => !before.has(m));
  
  const bad = loaded.filter(m => {
    const n = m.replace(/\\\\/g, '/');
    return n.includes('node_modules/playwright-core') || 
           n.includes('node_modules/@playwright/test') ||
           n.includes('node_modules/lodash');
  });
  
  if (bad.length > 0) {
    console.error('FAIL: framework re-export loaded playwright/lodash:');
    bad.forEach(m => console.error('  -', m));
    process.exit(1);
  }
  
  console.log('  Modules loaded: ' + loaded.length);
  console.log('  PASS: no playwright or lodash modules loaded via re-export');
"

echo ""
echo "4. Testing the adapters load without their bundler or a framework..."

for entry in packages/testids/lib/vite/index.js packages/testids/lib/esbuild/index.js packages/testids/lib/next/index.js packages/testids/lib/next/loader.js packages/testids/lib/vite/macro.js packages/testids/lib/webpack/index.js packages/testids/lib/webpack/loader.js packages/testids/lib/rsbuild/index.js packages/testids/lib/nuxt/index.js packages/testids/lib/angular/index.js; do
  echo "  Testing ${entry}..."
  node -e "
    const before = new Set(Object.keys(require.cache));
    require('./${entry}');
    const added = Object.keys(require.cache).filter((m) => !before.has(m)).map((m) => m.replace(/\\\\/g, '/'));
    const bad = added.filter((m) =>
      m.includes('node_modules/vite/') ||
      m.includes('node_modules/esbuild/') ||
      m.includes('node_modules/react/') ||
      m.includes('node_modules/@vitejs') ||
      m.includes('node_modules/next/') ||
      m.includes('node_modules/webpack/') ||
      m.includes('node_modules/@rsbuild/') ||
      m.includes('node_modules/@rspack/') ||
      m.includes('node_modules/nuxt/') ||
      m.includes('node_modules/@nuxt/') ||
      m.includes('node_modules/@angular') ||
      m.includes('node_modules/@angular-devkit/')
    );
    if (bad.length > 0) {
      console.error('FAIL: ${entry} pulled a bundler or framework module:');
      bad.forEach((m) => console.error('  - ' + m));
      process.exit(1);
    }
    console.log('  PASS: ${entry} loads ' + added.length + ' module(s), none of them a bundler or a framework');
  "
done

echo ""
echo "=========================================="
echo "SUCCESS: all purity checks passed"
echo "=========================================="
exit 0
