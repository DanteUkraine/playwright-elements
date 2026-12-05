import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { testIdsPlugin } from '@playwright-elements/testids/vite';

export default defineConfig({
  plugins: [testIdsPlugin({ strip: 'strict' }), react()],
  build: {
    sourcemap: true,
    rollupOptions: {
      input: {
        main: 'index.html',
        admin: 'admin/index.html',
      },
    },
  },
});
