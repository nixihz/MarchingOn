import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react(), {
    name: 'marchingon-codex-download',
    apply: 'build',
    async generateBundle() {
      const { buildCodexArchive } = await import('./scripts/codex-install-bundle.mjs');
      const { filename, bytes, checksum } = await buildCodexArchive();
      const fileName = `install/downloads/${filename}`;
      this.emitFile({ type: 'asset', fileName, source: bytes });
      this.emitFile({ type: 'asset', fileName: `${fileName}.sha256`, source: checksum });
    },
  }],
  server: {
    host: '127.0.0.1',
    port: 5173,
    strictPort: true,
    proxy: {
      '/api': {
        target: `http://127.0.0.1:${process.env.MARCHINGON_PORT ?? '4140'}`,
        changeOrigin: true,
      },
    },
  },
});
