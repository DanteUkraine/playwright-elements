import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { testIdsPlugin } from '@playwright-elements/testids/vite';

// Inline maps embed the map in the JS itself, so the artifact scan cannot see
// what the map carries - it has to be decoded.
export default defineConfig({
  plugins: [testIdsPlugin({ strip: 'strict' }), react()],
  build: { sourcemap: 'inline' },
});
