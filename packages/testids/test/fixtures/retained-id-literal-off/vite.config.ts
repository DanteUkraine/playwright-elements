import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { testIdsPlugin } from '@playwright-elements/testids/vite';

export default defineConfig({
  plugins: [testIdsPlugin({ strip: 'strict', verify: 'off' }), react()],
  build: { sourcemap: true },
});
