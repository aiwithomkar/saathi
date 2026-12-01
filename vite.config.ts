import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  server: {
    host: '127.0.0.1',
    port: 5173,
    proxy: { '/api': process.env.SAATHI_API_ORIGIN || 'http://127.0.0.1:3100' },
  },
  // Production-preview QA is static only; never inherit the live API dev proxy.
  preview: { proxy: {} },
  build: { outDir: 'dist/client', emptyOutDir: true },
});
