import { resolve } from 'node:path';
import { build } from 'vite';

await build({
  root: resolve('frontend'),
  configFile: false,
  envFile: false,
  publicDir: false,
  build: { outDir: resolve('frontend/dist'), emptyOutDir: true },
});
