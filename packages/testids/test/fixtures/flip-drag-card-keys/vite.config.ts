import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { fileURLToPath, URL } from 'node:url';
import { testIdsPlugin } from '@playwright-elements/testids/vite';

export default defineConfig({
  plugins: [testIdsPlugin({ strip: 'strict' }), react()],
  resolve: { alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) } },
  build: { sourcemap: true },
});
