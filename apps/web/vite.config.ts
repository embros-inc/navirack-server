import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { i18nSplit } from './i18n-split.ts';

export default defineConfig({
  plugins: [i18nSplit(), react(), tailwindcss()],
  server: { port: 5173, proxy: { '/api': { target: 'http://localhost:3001', changeOrigin: false, ws: true } } },
});
