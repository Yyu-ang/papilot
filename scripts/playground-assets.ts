import fs from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Plugin } from 'vite';
import { PdfDocument } from '../engine/src/render/pdf.ts';

// Serve the committed, pre-rendered example and real diff strips. Website
// builds require neither TeX nor an application server.
export function playgroundAssets(): Plugin {
  const directory = fileURLToPath(new URL('../examples/playground-paper/preview/', import.meta.url));
  const file = path.join(directory, 'main.pdf');
  const assets = new Map<string, Buffer>();
  for (const name of fs.readdirSync(directory, { recursive: true }) as string[]) {
    const entry = path.join(directory, name);
    if (fs.statSync(entry).isFile() && /\.(pdf|svg|png|webp)$/.test(name)) assets.set(name === 'main.pdf' ? 'example.pdf' : 'fixtures/' + name.split(path.sep).join('/'), fs.readFileSync(entry));
  }
  for (const name of ['wordmark.pdf', 'agents.pdf', 'agents.tex']) {
    assets.set('paper-assets/' + name, fs.readFileSync(path.join(directory, '../assets', name)));
  }
  const showcase = path.resolve(directory, '../../../docs/assets/readme-showcase');
  assets.set('paper-assets/review.png', fs.readFileSync(path.join(showcase, 'hero.png')));
  assets.set('paper-assets/notes.png', fs.readFileSync(path.join(showcase, 'notes-app.png')));
  const source = fs.readFileSync(file);
  const document = new PdfDocument(source);
  const pages: [number, number][] = [];
  try {
    for (let index = 0; index < document.length; index++) {
      const page = document.page(index);
      pages.push([page.width, page.height]);
    }
  } finally { document.close(); }
  const metadata = { key: crypto.createHash('sha256').update(source).digest('hex'), pages };
  return {
    name: 'playground-paper',
    resolveId(id) { if (id === 'virtual:playground-paper') return '\0playground-paper'; },
    load(id) { if (id === '\0playground-paper') return `export default ${JSON.stringify(metadata)}`; },
    generateBundle() { for (const [fileName, source] of assets) this.emitFile({ type: 'asset', fileName, source }); },
    configureServer(server) {
      server.middlewares.use((request, response, next) => {
        const url = request.url?.split('?')[0] || '';
        const name = url.startsWith(server.config.base) ? url.slice(server.config.base.length) : url.slice(1);
        const asset = assets.get(name);
        if (!asset) return next();
        const mime: Record<string, string> = { '.tex': 'text/plain', '.pdf': 'application/pdf', '.svg': 'image/svg+xml', '.png': 'image/png', '.webp': 'image/webp' };
        response.setHeader('Content-Type', mime[path.extname(name)]); response.end(asset);
      });
    },
  };
}
