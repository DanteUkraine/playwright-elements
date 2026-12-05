import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { testIdsPlugin } from '@playwright-elements/testids/vite';

// The project polices a custom attribute, so a stamp that omits the attribute
// name would emit `data-testid` - an attribute this project never strips.
export default defineConfig({
  plugins: [testIdsPlugin({ strip: 'strict', attribute: 'data-pw' }), react()],
  build: { sourcemap: true },
});
