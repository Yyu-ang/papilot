import fs from 'node:fs';
import path from 'node:path';
import { brotliCompressSync, constants, gzipSync } from 'node:zlib';
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import { licenseInfoPlugin } from './scripts/licenses.ts';
import { serviceWorkerVersion, stampServiceWorker } from './scripts/service-worker-version.ts';

/** Names the service worker's cache after this build (see public/sw.js).
 *
 *  The stamp goes in after everything is written, because the digest is taken
 *  over the emitted index.html: that file is what points at this build's hashed
 *  assets, so a change there must change the cache name. */
function stampServiceWorkerVersion(version: string): Plugin {
  let outDir = 'dist';
  return {
    name: 'stamp-service-worker-version',
    apply: 'build',
    configResolved(config) {
      outDir = config.build.outDir;
    },
    closeBundle() {
      const swFile = path.join(outDir, 'sw.js');
      const htmlFile = path.join(outDir, 'index.html');
      if (!fs.existsSync(swFile) || !fs.existsSync(htmlFile)) return;
      const stamp = serviceWorkerVersion(version, fs.readFileSync(htmlFile, 'utf8'));
      const stamped = stampServiceWorker(fs.readFileSync(swFile, 'utf8'), stamp);
      if (stamped !== fs.readFileSync(swFile, 'utf8')) fs.writeFileSync(swFile, stamped);
    },
  };
}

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

/** Version of this package, for the service worker's cache name. */
const pkgVersion = JSON.parse(fs.readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version as string;

export default defineConfig(async ({ mode }) => ({
  // The workspace and playground both reuse PDF components from the engine.
  resolve: { dedupe: ['react', 'react-dom'] },
  base: mode === 'playground' ? '/demo/' : '/',
  plugins: [react(), licenseInfoPlugin(), stampServiceWorkerVersion(pkgVersion), ...(mode === 'playground' ? [(await import('./scripts/playground-assets.ts')).playgroundAssets()] : [precompressAssets()])],
  build: { outDir: mode === 'playground' ? '_site/demo' : 'dist', ...(mode === 'playground' ? { rolldownOptions: { input: ['index.html', 'src/web/playground/review.html'] } } : {}) },
}));
