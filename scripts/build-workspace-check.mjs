// Build only the renderer. The UI suite supplies its own isolated IPC fixture.
import { build } from 'vite';
import path from 'node:path';

await build({
  configFile: false,
  base: './',
  logLevel: 'error',
  define: {
    __DELEPI_UPDATE_BASE_URL_DEFAULT__: JSON.stringify(''),
    __DELEPI_UPDATE_ACCESS_KEY_OVERRIDE__: JSON.stringify(''),
  },
  resolve: {
    alias: {
      '@': path.resolve('src'),
      '@main': path.resolve('src/main'),
      '@renderer': path.resolve('src/renderer'),
      '@shared': path.resolve('src/shared'),
    },
  },
  build: { outDir: '.smoke-compiled/ui', emptyOutDir: false, minify: false },
});
