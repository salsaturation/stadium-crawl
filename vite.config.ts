import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  build: {
    outDir: 'dist',
    emptyOutDir: true,
  },
  server: {
    port: 5173,
    // inotify instances are scarce on some machines; poll instead.
    watch: { usePolling: true, interval: 1000 },
  },
  test: {
    include: ['tests/**/*.test.ts'],
  },
});
