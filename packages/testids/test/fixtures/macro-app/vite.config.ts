import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { testIdsPlugin } from '@playwright-elements/testids/vite';

// The probe entry (E2E duplicate-check page) exists only in the E2E lane, so a
// production artifact never contains the test runtime.
const e2e = process.env.PE_TESTIDS === 'on';

export default defineConfig({
  plugins: [testIdsPlugin({ macro: true }), react()],
  build: {
    sourcemap: true,
    rollupOptions: {
      input: e2e ? { main: 'index.html', probe: 'probe.html' } : { main: 'index.html' },
    },
  },
});
