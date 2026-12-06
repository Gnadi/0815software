import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  // Test and server files are in no tsconfig's include; without this, Vite 8 looks
  // further up and finds the site's tsconfig, which needs the site's node_modules.
  tsconfig: './tsconfig.json',
  plugins: [react()],
  build: { outDir: 'dist/client' },
  server: {
    port: {{VITE_PORT}},
    proxy: {
      '/api': `http://localhost:${process.env.PORT ?? {{PORT}}}`,
    },
  },
});
