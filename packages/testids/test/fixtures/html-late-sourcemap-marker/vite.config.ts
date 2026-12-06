import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { testIdsPlugin } from '@playwright-elements/testids/vite';

// A late plugin (enforce: post + generateBundle order: post) puts a marker back
// into every chunk's map AND into the serialized .map asset AFTER the strict
// plugin's own generateBundle sanitized them. closeBundle is the last hook
// with the bundles in hand and must clean them again — on rollup (Vite 5) the
// returned output shares these objects, so write:false consumers get clean maps
// too. LATE_OUTPUT selects the target output in a multi-output build:
// "all" | "one" | "two"; MULTI_OUTPUT=1 switches on two rollup outputs.
const lateMaps = {
  name: 'late-maps',
  enforce: 'post' as const,
  generateBundle: {
    order: 'post' as const,
    handler(options: { entryFileNames?: unknown }, bundle: Record<string, unknown>) {
      const where = process.env.LATE_OUTPUT ?? 'all';
      if (where === 'none') return;
      const tag = String(options.entryFileNames ?? '');
      const isOne = tag.includes('one');
      if (where === 'one' && !isOne) return;
      if (where === 'two' && isOne) return;
      const mark = '/* source-only-test-id */';
      for (const [name, item] of Object.entries(bundle)) {
        const chunk = item as { map?: { sourcesContent?: unknown }; source?: unknown; code?: string };
        if (chunk.map && typeof chunk.map === 'object' && Array.isArray((chunk.map as { sourcesContent?: unknown }).sourcesContent)) {
          (chunk.map as { sourcesContent: unknown[] }).sourcesContent = (chunk.map as { sourcesContent: unknown[] }).sourcesContent.map(() => mark);
        }
        if (/\.map$/i.test(name)) {
          // LATE_BINARY_MAP=1 writes the asset as bytes (new TextEncoder().encode(...)),
          // the form a plugin gets when it serializes the map itself: closeBundle
          // must decode, sanitize and re-encode it, not just handle string sources.
          const text = typeof chunk.source === 'string'
            ? chunk.source
            : chunk.source instanceof Uint8Array
              ? new TextDecoder().decode(chunk.source)
              : undefined;
          if (text !== undefined) {
            try {
              const map = JSON.parse(text) as { sourcesContent?: unknown[] };
              if (Array.isArray(map.sourcesContent)) {
                map.sourcesContent = map.sourcesContent.map(() => mark);
                chunk.source = process.env.LATE_BINARY_MAP === '1'
                  ? new TextEncoder().encode(JSON.stringify(map))
                  : JSON.stringify(map);
              }
            } catch {
              // not JSON — leave it
            }
          }
        }
      }
    },
  },
};

export default defineConfig({
  plugins: [testIdsPlugin({ strip: 'strict' }), react(), lateMaps],
  build: {
    sourcemap: true,
    ...(process.env.MULTI_OUTPUT === '1'
      ? {
          rollupOptions: {
            output: [{ entryFileNames: 'one/[name]-[hash].js' }, { entryFileNames: 'two/[name]-[hash].js' }],
          },
        }
      : {}),
  },
});
