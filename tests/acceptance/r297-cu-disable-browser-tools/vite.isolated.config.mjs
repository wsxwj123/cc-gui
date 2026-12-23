import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const clientRoot = path.resolve(__dirname, '../../../client');
const bport = Number(process.env.ISO_BACKEND_PORT || 6896);

export default defineConfig({
  root: clientRoot,
  cacheDir: process.env.ISO_VITE_CACHE || '/private/var/tmp/vite-cache-r297',
  plugins: [react()],
  server: {
    host: '127.0.0.1',
    port: Number(process.env.ISO_VITE_PORT || 6897),
    strictPort: true,
    proxy: {
      '/api': { target: `http://127.0.0.1:${bport}`, changeOrigin: true },
      '/ws': { target: `ws://127.0.0.1:${bport}`, ws: true },
    },
  },
});
