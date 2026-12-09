import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { testIdsPlugin } from '@playwright-elements/testids/vite';

// The bundle resolves `@domain` to the app's own module (RowKey = string), the
// same module the app's tsconfig maps. A macro program built from MERGED
// options checked the key against the root mapping (RowKey = number) and
// refused a key `tsc` accepts.
export default defineConfig({
  plugins: [testIdsPlugin({ macro: true }), react()],
  resolve: { alias: { '@domain': new URL('./app/domain.ts', import.meta.url).pathname } },
  build: { sourcemap: true },
});
