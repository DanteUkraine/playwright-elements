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
        html.source = html.source.replace(
          '<div id="root"></div>',
          '<div id="root"></div><div data-testid="late-bundle-marker"></div>',
        );
      }
    },
  },
};

export default defineConfig({
  plugins: [testIdsPlugin({ strip: 'strict' }), react(), lateBundle],
  build: { sourcemap: true },
});
