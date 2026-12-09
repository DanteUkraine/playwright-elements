import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { testIdsPlugin } from '@playwright-elements/testids/vite';

// Another plugin rewriting the page in a post hook: the source HTML never
// carried the attribute, so only a scan of the final emitted file sees it.
const injectPost = {
  name: 'inject-post',
  transformIndexHtml: {
    order: 'post' as const,
    handler(html: string) {
      return html.replace('<div id="root"></div>', '<div id="root"></div><div data-testid="post-marker"></div>');
    },
  },
};

export default defineConfig({
  plugins: [testIdsPlugin({ strip: 'strict' }), react(), injectPost],
  build: { sourcemap: true },
});
