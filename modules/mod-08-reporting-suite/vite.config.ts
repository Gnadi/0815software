import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
// Copy-in: the service worker of an installable module (scripts/pwa-plugin.mjs).
import { serviceWorker } from './scripts/pwa-plugin.mjs';

export default defineConfig({
  // The server's files are not in this tsconfig's include; without it named here, Vite 8 looks
  // further up and finds the site's tsconfig, which needs the site's node_modules.
  tsconfig: './tsconfig.json',
  plugins: [react(), serviceWorker()],
  // React's and every other bundled package's licence asks that its notice travels with the code.
  build: { outDir: 'dist/client', license: { fileName: 'THIRD-PARTY-LICENSES.md' } },
  server: {
    port: 5198,
    proxy: {
      '/api': `http://localhost:${process.env.PORT ?? 3008}`,
      '/embed': `http://localhost:${process.env.PORT ?? 3008}`,
    },
  },
});
