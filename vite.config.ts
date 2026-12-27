import fs from 'node:fs';
import path from 'node:path';
import { brotliCompressSync, constants, gzipSync } from 'node:zlib';
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import { licenseInfoPlugin } from './scripts/licenses.ts';

function precompressAssets(): Plugin {
  return {
    name: 'precompress-static-assets',
    apply: 'build',
    // Vite still rewrites asset URLs during generateBundle. Compress the final bytes.
    writeBundle({ dir }, bundle) {
      if (!dir) return;
      for (const name of Object.keys(bundle)) {
        if (!/^assets\/.*\.(js|css)$/.test(name)) continue;
        const file = path.join(dir, name);
        const source = fs.readFileSync(file);
        if (source.length < 8192) continue;
        fs.writeFileSync(file + '.gz', gzipSync(source));
        fs.writeFileSync(file + '.br', brotliCompressSync(source, { params: { [constants.BROTLI_PARAM_QUALITY]: 7 } }));
      }
    },
  };
}

export default defineConfig(async ({ mode }) => ({
  // The workspace and playground both reuse PDF components from the engine.
  resolve: { dedupe: ['react', 'react-dom'] },
  base: mode === 'playground' ? '/demo/' : '/',
  plugins: [react(), licenseInfoPlugin(), ...(mode === 'playground' ? [(await import('./scripts/playground-assets.ts')).playgroundAssets()] : [precompressAssets()])],
  build: { outDir: mode === 'playground' ? '_site/demo' : 'dist', ...(mode === 'playground' ? { rolldownOptions: { input: ['index.html', 'src/web/playground/review.html'] } } : {}) },
}));
