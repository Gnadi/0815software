import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  // The server's files are not in this tsconfig's include; without it named here, Vite 8 looks
  // further up and finds the site's tsconfig, which needs the site's node_modules.
  tsconfig: './tsconfig.json',
  plugins: [react()],
  // React's and every other bundled package's licence asks that its notice travels with the code.
  build: { outDir: 'dist/client', license: { fileName: 'THIRD-PARTY-LICENSES.md' } },
  server: {
    port: {{VITE_PORT}},
    proxy: {
      '/api': `http://localhost:${process.env.PORT ?? {{PORT}}}`,
    },
  },
});
