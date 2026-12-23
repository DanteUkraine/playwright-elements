import type { NextConfig } from 'next';
import { resolve } from 'node:path';
import { withTestIds } from '@playwright-elements/testids/next';

// The app lives inside the toolchain directory, which holds the lockfile and node_modules.
const root = resolve(process.cwd(), '../..');
// Rules whose output Turbopack names anew (`as`), and then runs the rules for that name on.
const svgLoader = resolve(process.cwd(), 'svg-loader.cjs');
const compileLoader = resolve(process.cwd(), 'compile-loader.cjs');

const config: NextConfig = {
  outputFileTracingRoot: root,
  turbopack: {
    root,
    rules: {
      '*.svg': { loaders: [svgLoader], as: '*.js' },
      ...(process.env.RENAME_PAGES ? { '*.tsx': { condition: { not: 'foreign' }, loaders: [compileLoader], as: '*.js' } } : {}),
    },
  },
};

export default withTestIds(config);
