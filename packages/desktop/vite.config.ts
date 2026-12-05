import { defineConfig } from 'vite';
import { fileURLToPath, URL } from 'node:url';

const here = (p: string) => fileURLToPath(new URL(p, import.meta.url));

export default defineConfig({
  root: here('./src/renderer'),
  base: './',
  build: {
    outDir: here('./dist/renderer'),
    emptyOutDir: true,
    target: 'chrome122',
    sourcemap: false,
    assetsDir: 'assets',
  },
  server: {
    port: 5273,
    strictPort: true,
  },
});
