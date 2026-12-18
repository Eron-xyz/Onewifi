import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    host: true,
    fs: {
      deny: ['.env', '.env.*', '*.{crt,pem,key,keystore,jks,db,db-*}', '**/.git/**', '**/data/**', '**/keystore.properties'],
    },
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:4000',
      },
    },
  },
  build: {
    outDir: 'dist',
    // Users may have unpacked a running local agent under dist/downloads.
    emptyOutDir: false,
    sourcemap: false,
  },
});
