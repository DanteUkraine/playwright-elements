import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { testIdsPlugin } from '@playwright-elements/testids/vite';

// A late plugin rewriting the emitted HTML in a POST generateBundle. With
// several rollup outputs, generateBundle runs once PER OUTPUT and the strict
// plugin's final re-scan must check EVERY output, not only the last one.
// LATE_OUTPUT selects where the marker lands: "one" | "two" | "none".
const lateBundle = {
  name: 'late-bundle',
  enforce: 'post' as const,
  generateBundle: {
    order: 'post' as const,
    handler(options: { entryFileNames?: unknown }, bundle: Record<string, { source?: unknown }>) {
      const where = process.env.LATE_OUTPUT ?? 'one';
      const tag = String(options.entryFileNames ?? '');
      const isOne = tag.includes('one');
      if (where === 'none') return;
      if (where === 'one' && !isOne) return;
      if (where === 'two' && isOne) return;
      const html = bundle['index.html'];
      if (html && typeof html.source === 'string') {
        html.source = html.source.replace(
          '<div id="root"></div>',
          '<div id="root"></div><div data-testid="late-multi-marker"></div>',
        );
      }
    },
  },
};

export default defineConfig({
  plugins: [testIdsPlugin({ strip: 'strict' }), react(), lateBundle],
  build: {
    sourcemap: true,
    rollupOptions: {
      output: [
        { entryFileNames: 'one/[name]-[hash].js' },
        { entryFileNames: 'two/[name]-[hash].js' },
      ],
    },
  },
});
