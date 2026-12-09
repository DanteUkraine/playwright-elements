import { defineConfig } from 'vite';
import { testIdsPlugin } from '@playwright-elements/testids/vite';

// Library mode: the entry module's exports ARE the package. There is no
// consumer code to keep them alive, so the analysis must never delete them.
export default defineConfig({
  plugins: [testIdsPlugin({ strip: 'strict' })],
  build: {
    minify: false,
    sourcemap: true,
    lib: {
      entry: 'src/index.ts',
      formats: ['es'],
      fileName: 'lib',
    },
  },
});
