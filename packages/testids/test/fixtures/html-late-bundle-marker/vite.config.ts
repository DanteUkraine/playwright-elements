import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { testIdsPlugin } from '@playwright-elements/testids/vite';

// Another plugin rewriting the emitted HTML in a POST generateBundle — after
// the strict plugin's own post scan of the bundle. Every generateBundle hook
// shares one mutable bundle object, and closeBundle runs after all of them, so
// the late marker is still refused — also with build.write: false.
const lateBundle = {
  name: 'late-bundle',
  enforce: 'post' as const,
  generateBundle: {
    order: 'post' as const,
    handler(_options: unknown, bundle: Record<string, { source?: unknown }>) {
      const html = bundle['index.html'];
      if (html && typeof html.source === 'string') {
        // LATE_FORM=valueless injects the attribute WITHOUT a value
        // (`<div data-testid id="late">`) — the old `data-testid\\s*=` doc
        // check missed that form, the published one matches it.
        const marker =
          process.env.LATE_FORM === 'valueless'
            ? '<div id="root"></div><div data-testid id="late-valueless"></div>'
            : '<div id="root"></div><div data-testid="late-bundle-marker"></div>';
        html.source = html.source.replace('<div id="root"></div>', marker);
      }
    },
  },
};

export default defineConfig({
  plugins: [testIdsPlugin({ strip: 'strict' }), react(), lateBundle],
  build: { sourcemap: true },
});
