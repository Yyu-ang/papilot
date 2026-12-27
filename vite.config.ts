import fs from 'node:fs';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import { licenseInfoPlugin } from './scripts/licenses.ts';

function gzipAssets(): Plugin {
  return {
    name: 'gzip-static-assets',
    apply: 'build',
    // Vite still rewrites asset URLs during generateBundle. Compress the final bytes.
    writeBundle({ dir }, bundle) {
      if (!dir) return;
      for (const name of Object.keys(bundle)) {
        if (!/^assets\/.*\.(js|css)$/.test(name)) continue;
        const file = path.join(dir, name);
        const source = fs.readFileSync(file);
        if (source.length >= 8192) fs.writeFileSync(file + '.gz', gzipSync(source));
      }
    },
  };
}

export default defineConfig(async ({ mode }) => ({
  // The workspace and playground both reuse PDF components from the engine.
  resolve: { dedupe: ['react', 'react-dom'] },
  base: mode === 'playground' ? '/demo/' : '/',
  plugins: [react(), licenseInfoPlugin(), ...(mode === 'playground' ? [(await import('./scripts/playground-assets.ts')).playgroundAssets()] : [gzipAssets()])],
  build: { outDir: mode === 'playground' ? '_site/demo' : 'dist', ...(mode === 'playground' ? { rolldownOptions: { input: ['index.html', 'src/web/playground/review.html'] } } : {}) },
}));
