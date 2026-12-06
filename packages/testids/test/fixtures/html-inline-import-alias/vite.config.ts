import { fileURLToPath, URL } from 'node:url';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { testIdsPlugin } from '@playwright-elements/testids/vite';

export default defineConfig({
  plugins: [testIdsPlugin({ strip: 'strict' }), react()],
  resolve: {
    alias: { '@extra': fileURLToPath(new URL('./extra', import.meta.url)) },
  },
  build: { sourcemap: true },
});
