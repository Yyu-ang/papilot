import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { parentPort, workerData } from 'node:worker_threads';
import type { ReviewSnapshot } from './ai-review.ts';

const { pdf, key, engine } = workerData as { pdf: string; key?: string; engine: string };
const { PdfDocument }: typeof import('../../engine/src/render/pdf.ts') = await import(pathToFileURL(path.join(engine, 'src/render/pdf.ts')).href);
const bytes = fs.readFileSync(pdf);
const document = new PdfDocument(bytes);
const lines: ReviewSnapshot['lines'] = [];
try {
  for (let index = 0; index < document.length; index++) {
    const page = document.page(index), [left, top] = page.bounds;
    for (const [number, line] of page.lines.entries()) {
      const text = line.text.trim();
      if (!text) continue;
      const [x0, y0, x1, y1] = line.rect;
      const rect = [(x0 - left) / page.width, (y0 - top) / page.height, (x1 - left) / page.width, (y1 - top) / page.height]
        .map(value => Math.max(0, Math.min(1, value))) as ReviewSnapshot['lines'][number]['rect'];
      if (rect[2] <= rect[0] || rect[3] <= rect[1]) continue;
      lines.push({ id: `p${index + 1}-l${number + 1}`, page: index, text, rect });
    }
  }
  if (!lines.length) throw new Error('This PDF has no selectable text to review.');
  parentPort!.postMessage({ key: key ?? createHash('sha256').update(bytes).digest('hex').slice(0, 16), lines } satisfies ReviewSnapshot);
} finally { document.close(); }
