import { defineConfig } from 'vite';
export default defineConfig({ base: './', build: { outDir: 'dist', chunkSizeWarningLimit: 3000 } });
