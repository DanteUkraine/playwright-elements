import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { testIdsPlugin } from '@playwright-elements/testids/vite';
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/**
 * Records the modules Vite actually bundled. The manifest asserts that the
 * generated registry left the graph; artifact text alone cannot prove that, and
 * a module can be bundled with every identifier inlined away.
 */
function moduleGraphProbe() {
  return {
    name: 'module-graph-probe',
    enforce: 'post' as const,
    generateBundle(this: { getModuleIds?(): Iterable<string> }) {
      const root = process.cwd();
      const ids = [...(this.getModuleIds?.() ?? [])]
        .map((id) => id.split('?')[0])
        .filter((id) => id.startsWith(root))
        .map((id) => id.slice(root.length + 1).split('\\').join('/'));
      writeFileSync('.module-graph.json', `${JSON.stringify([...new Set(ids)].sort(), null, 2)}\n`);
    },
  };
}

export default defineConfig({
  resolve: { alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) } },
  plugins: [testIdsPlugin({ strip: 'strict' }), react(), moduleGraphProbe()],
  build: { sourcemap: true },
});
