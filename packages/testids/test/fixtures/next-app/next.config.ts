import type { NextConfig } from 'next';
import { resolve } from 'node:path';
import { withTestIds } from '@playwright-elements/testids/next';

// The app lives inside the toolchain directory, which holds the lockfile and node_modules.
const root = resolve(process.cwd(), '../..');
// A project loader of its own: the adapter's loader must still read each module first.
const projectLoader = resolve(process.cwd(), 'project-loader.cjs');

const config: NextConfig = {
  outputFileTracingRoot: root,
  turbopack: { root, rules: { '*.tsx': { condition: { not: 'foreign' }, loaders: [projectLoader] } } },
  webpack: (webpack) => {
    webpack.module.rules.push({ test: /\.tsx$/, exclude: /node_modules/, enforce: 'pre', use: [projectLoader] });
    return webpack;
  },
};

export default withTestIds(config, { forward: ['next/link#default'] });
