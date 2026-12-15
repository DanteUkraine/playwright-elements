import { defineConfig } from 'vite5';
import { testIdsPlugin } from '@playwright-elements/testids/vite';

// The floor of the declared range, spelled as an import: this config is read by
// `vite5/bin/vite.js`, so the plugin runs under the oldest supported major.
export default defineConfig({
  plugins: [testIdsPlugin()],
  esbuild: { jsx: 'transform', jsxFactory: 'h', jsxFragment: 'Fragment' },
  build: { outDir: 'dist', emptyOutDir: true, minify: false },
});
