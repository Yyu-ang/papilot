import fs from 'node:fs';
import path from 'node:path';
import type { CompiledPaper } from './writer/build-map.ts';
import type { SectionHeading } from './note-sections.ts';
import { readSectionHeadings, readSectionNotes } from './pdf-sections.ts';
import { pathToFileURL } from 'node:url';
import { parentPort, workerData } from 'node:worker_threads';
import type { Annotation } from '../shared.ts';
import { SynctexIndex } from '../../engine/src/render/synctex.ts';
import { AnnotationPages, placeAnnotation, type AnnotationPlacement } from './annotation-placement.ts';
import { locateMark, type LineOp, type MarkRequest } from './note-location.ts';
import { placePassage, type PassageRequest } from './build-problems.ts';
import { historyPdfDifferences, type HistoryPdfRequest } from './history-pdf-differences.ts';

const { engine } = workerData as { engine: string };
const [{ PdfDocument, containsCenter }, { opcodesWithin }] = await Promise.all([
  import(pathToFileURL(path.join(engine, 'src/render/pdf.ts')).href),
  import(pathToFileURL(path.join(engine, 'src/core/diff.ts')).href),
]);
type Document = InstanceType<typeof PdfDocument>;

// The documents one request reads, each opened once and closed at its end.
async function reading<T>(work: (open: (file: string) => Document) => Promise<T>) {
  const documents = new Map<string, Document>();
  try {
    return await work(file => {
      let document = documents.get(file);
      if (!document) documents.set(file, document = new PdfDocument(file));
      return document;
    });
  } finally { for (const document of documents.values()) document.close(); }
}

// The PDF and SyncTeX index of the builds read last. Jumping from the PDF to
// its source and marking the passage back on the page ask about the same
// build again and again; parsing a long paper's SyncTeX takes a noticeable
// part of a second each time. A file rewritten in place opens again, and the
// worker's idle exit frees them all.
interface OpenBuild { stamp: string; document?: Document; synctex?: SynctexIndex }
const builds = new Map<string, OpenBuild>(), KEPT = 2;
interface OpenSvgDoc { stamp: string; document: Document }
const svgDocs = new Map<string, OpenSvgDoc>(), KEPT_SVG = 4;
const stampOf = (file: string) => { try { const stat = fs.statSync(file); return `${stat.size}:${stat.mtimeMs}`; } catch { return ''; } };
const closeBuild = (build: OpenBuild) => { build.document?.close(); build.synctex?.close(); };
function openedSvg(pdf: string): Document {
  const stamp = stampOf(pdf);
  let entry = svgDocs.get(pdf);
  if (entry && entry.stamp !== stamp) {
    entry.document.close();
    svgDocs.delete(pdf);
    entry = undefined;
  }
  if (!entry) entry = { stamp, document: new PdfDocument(pdf) };
  svgDocs.delete(pdf);
  svgDocs.set(pdf, entry);
  for (const [old, evicted] of svgDocs) {
    if (svgDocs.size <= KEPT_SVG) break;
    svgDocs.delete(old);
    evicted.document.close();
  }
  return entry.document;
}
function opened({ pdf, root, cwd }: { pdf: string; root?: string; cwd?: string }) {
  const key = JSON.stringify([pdf, root, cwd]), base = pdf.replace(/\.pdf$/i, '');
  const stamp = [pdf, `${base}.synctex.gz`, `${base}.synctex`].map(stampOf).join('|');
  let build = builds.get(key);
  if (build?.stamp !== stamp) {
    if (build) closeBuild(build);
    build = { stamp };
  }
  // The most recently used stays longest.
  builds.delete(key);
  builds.set(key, build);
  for (const [old, evicted] of builds) {
    if (builds.size <= KEPT) break;
    builds.delete(old);
    closeBuild(evicted);
  }
  const current = build;
  return {
    document: () => current.document ??= new PdfDocument(pdf),
    synctex: () => current.synctex ??= new SynctexIndex(pdf, { root, cwd }),
  };
}

const operations = {
  svgPage: ({ pdf, page }: { pdf: string; page: number }) => {
    const document = openedSvg(pdf);
    if (!Number.isInteger(page) || page < 0 || page >= document.length) return null;
    return document.pageSvg(page);
  },
  differences: (request: HistoryPdfRequest) => historyPdfDifferences(engine, request),
  sectionHeadings: (compiled: CompiledPaper) => reading(async open => readSectionHeadings(open(compiled.pdf), compiled)),
  sectionNotes: ({ compiled, key, notes, headings }: { compiled: CompiledPaper; key: string; notes: Annotation[]; headings: SectionHeading[] }) => reading(async open => {
    const document = open(compiled.pdf);
    const synctex = new SynctexIndex(compiled.pdf, { root: compiled.root, cwd: compiled.cwd });
    try {
      return await readSectionNotes(document, compiled, key, notes, headings, request => locateMark(document, request, { containsCenter, opcodesWithin, synctex }));
    } finally { synctex.close(); }
  }),
  // Both read only synchronously, so no other request closes their build meanwhile.
  locate: (request: MarkRequest) => {
    const build = opened(request);
    return locateMark(build.document(), request, { containsCenter, opcodesWithin: opcodesWithin as (a: string[], b: string[], timeout: number) => LineOp[] | null, synctex: build.synctex() });
  },
  placePassage: (request: PassageRequest) => {
    const build = opened(request);
    return placePassage(build.document(), build.synctex(), request);
  },
  // Notes from earlier PDFs, placed on the current one. A note whose place
  // cannot be verified, or whose PDF cannot be read, stays where it was.
  place: ({ current, notes }: { current: string; notes: { note: Annotation; previous: string }[] }) => reading(async open => {
    const pages = new Map<string, AnnotationPages>(), of = (file: string) => {
      let found = pages.get(file);
      if (!found) pages.set(file, found = new AnnotationPages(open(file)));
      return found;
    };
    const target = of(current), placed: (AnnotationPlacement | null)[] = [];
    for (const { note, previous } of notes) {
      try { placed.push(await placeAnnotation(note, of(previous), target)); }
      catch { placed.push(null); }
    }
    return placed;
  }),
};

parentPort!.on('message', async ({ id, op, args }: { id: number; op: keyof typeof operations; args: never }) => {
  try { parentPort!.postMessage({ id, value: await operations[op](args) }); }
  catch (error) { parentPort!.postMessage({ id, error: (error as Error)?.message || String(error) }); }
});
