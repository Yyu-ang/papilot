import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build as bundle } from 'esbuild';
import { build } from '../../node_modules/vite/dist/node/index.js';
import { buildLocales } from './locales.mjs';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
await buildLocales(root);
await bundle({ entryPoints: [path.join(root, 'src/extension.ts')], outfile: path.join(root, 'dist/extension.cjs'), bundle: true, platform: 'node', format: 'cjs', external: ['vscode'], sourcemap: true });
// The shared pdf.js worker entry (engine/src/web/pdf-worker.ts) prepends the
// legacy-WebView shims and is bundled by Vite for the browser and desktop
// builds, where the worker script is same-origin. A VS Code webview cannot
// spawn a worker from the cross-origin resource URL, so pdf.js reaches the
// worker through a blob wrapper that imports it; importing the bundled
// worker that way never settles in VS Code 1.119 and the reader hangs on
// "Opening the PDF…", while pdf.js's own legacy worker file imports and
// answers. VS Code's Chromium (128 in 1.96, the oldest supported host) also
// needs none of the shims, so emit pdf.js's worker file as a plain asset
// here instead of bundling the shared entry.
const pdfWorkerAsset = {
  name: 'papilot-pdf-worker-asset', enforce: 'pre',
  resolveId(source) {
    if (source.includes('pdf-worker.ts')) return '\0papilot-pdf-worker';
  },
  load(id) {
    if (id !== '\0papilot-pdf-worker') return;
    this.emitFile({
      type: 'asset',
      fileName: 'assets/pdf-worker-legacy.mjs',
      source: fs.readFileSync(path.resolve(root, '../node_modules/pdfjs-dist/legacy/build/pdf.worker.min.mjs')),
    });
    return "export default new URL('./assets/pdf-worker-legacy.mjs', import.meta.url).href;";
  },
};
for (const view of ['chat', 'paper', 'review']) await build({
  configFile: false, root, base: './', define: { 'process.env.NODE_ENV': JSON.stringify('production') }, plugins: [pdfWorkerAsset], resolve: { dedupe: ['react', 'react-dom'], alias: [
    { find: /^pdfjs-dist$/, replacement: path.resolve(root, '../node_modules/pdfjs-dist/legacy/build/pdf.mjs') },
    { find: /^pdfjs-dist\/web\//, replacement: 'pdfjs-dist/legacy/web/' },
    { find: /^pdfjs-dist\/build\//, replacement: 'pdfjs-dist/legacy/build/' },
  ] },
  build: { outDir: path.join(root, 'dist/web', view), emptyOutDir: true,
    cssCodeSplit: false,
    rolldownOptions: { input: path.join(root, 'web', view + '.tsx'), output: { entryFileNames: 'view.js', assetFileNames: asset => asset.names?.some(name => name.endsWith('.css')) ? 'view.css' : 'assets/[name]-[hash][extname]' } } },
});
