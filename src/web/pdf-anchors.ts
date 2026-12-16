import { browserStorage } from './storage.ts';

// One saved-place list per manuscript, shared by the PDF view and the HTML
// reading view: an anchor added, renamed or removed in either shows in the
// other. Each anchor carries whichever locations its view could name —
// PDF points (independent of zoom and viewport size), the source passage,
// and the HTML scroll fraction — and each view jumps by the best of those
// it understands, falling back to the others.
export interface PdfPosition { page: number; left: number; top: number }
// The source passage an anchor is bound to. A PDF capture also stores the
// revision of the file it read (with the text kept server-side), so the
// passage can be followed through later edits; an anchor saved from the
// HTML view names the file and lines only, and resolves against the
// current source as it stands.
export interface AnchorSource {
  file: string; lines: [number, number];
  revision?: string; quote?: string; kind?: string;
}
export interface PdfAnchor {
  id: string; name: string;
  page?: number; left?: number; top?: number;
  source?: AnchorSource; key?: string;
  fraction?: number;
}
export const pdfAnchorsKey = (place: string) => 'papilot:pdf-anchors:' + place;
const legacyHtmlKey = (projectId: string) => 'papilot:html-anchors:' + projectId;

const validLines = (lines: unknown): lines is [number, number] =>
  Array.isArray(lines) && lines.length === 2
  && lines.every(line => Number.isSafeInteger(line) && line > 0) && lines[1] >= lines[0];

function readSource(value: unknown): AnchorSource | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const source = value as Partial<AnchorSource>;
  if (typeof source.file !== 'string' || !source.file || !validLines(source.lines)) return undefined;
  if (source.revision !== undefined
    && (typeof source.revision !== 'string' || !/^[a-f0-9]{64}$/.test(source.revision))) return undefined;
  return {
    file: source.file, lines: source.lines,
    ...(source.revision ? { revision: source.revision } : {}),
    ...(typeof source.quote === 'string' && source.quote ? { quote: source.quote } : {}),
    ...(typeof source.kind === 'string' && source.kind ? { kind: source.kind } : {}),
  };
}

export function readPdfAnchors(place: string): PdfAnchor[] {
  try {
    const value: unknown = JSON.parse(browserStorage.getItem(pdfAnchorsKey(place)) || '[]');
    if (!Array.isArray(value)) return [];
    const ids = new Set<string>();
    return value.flatMap((item): PdfAnchor[] => {
      if (!item || typeof item !== 'object') return [];
      const anchor = item as Partial<PdfAnchor>;
      if (typeof anchor.id !== 'string' || !anchor.id || ids.has(anchor.id)
        || typeof anchor.name !== 'string' || !anchor.name.trim()) return [];
      const position = Number.isInteger(anchor.page) && anchor.page! >= 1
        && Number.isFinite(anchor.left) && Number.isFinite(anchor.top)
        ? { page: anchor.page!, left: anchor.left!, top: anchor.top! } : undefined;
      const source = readSource(anchor.source);
      const fraction = Number.isFinite(anchor.fraction)
        ? Math.min(1, Math.max(0, anchor.fraction!)) : undefined;
      // A place neither view can return to is not an anchor.
      if (!position && !source && fraction === undefined) return [];
      ids.add(anchor.id);
      return [{
        id: anchor.id, name: anchor.name, ...position,
        ...(source ? { source } : {}),
        ...(source && typeof anchor.key === 'string' && anchor.key ? { key: anchor.key } : {}),
        ...(fraction !== undefined ? { fraction } : {}),
      }];
    });
  } catch { return []; }
}

export function savePdfAnchors(place: string, anchors: PdfAnchor[]) {
  if (anchors.length) browserStorage.setItem(pdfAnchorsKey(place), JSON.stringify(anchors));
  else browserStorage.removeItem(pdfAnchorsKey(place));
}

// Bookmarks saved by the HTML view before the two views shared one list
// lived under their own key, per project rather than per document. Fold
// them into the shared list the first time the reading view opens, so no
// saved place is lost in the move; ids already present win.
export function migrateHtmlAnchors(place: string, projectId: string): PdfAnchor[] {
  const shared = readPdfAnchors(place);
  let legacy: unknown;
  try { legacy = JSON.parse(browserStorage.getItem(legacyHtmlKey(projectId)) || 'null'); }
  catch { legacy = null; }
  if (!Array.isArray(legacy) || !legacy.length) return shared;
  const ids = new Set(shared.map(anchor => anchor.id));
  const moved: PdfAnchor[] = [];
  for (const item of legacy) {
    if (!item || typeof item !== 'object') continue;
    const bookmark = item as { id?: unknown; name?: unknown; fraction?: unknown; source?: unknown };
    if (typeof bookmark.name !== 'string' || !bookmark.name.trim()
      || !Number.isFinite(bookmark.fraction)) continue;
    const id = typeof bookmark.id === 'string' && bookmark.id && !ids.has(bookmark.id)
      ? bookmark.id : crypto.randomUUID?.()
        || Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('');
    ids.add(id);
    const source = readSource(bookmark.source);
    moved.push({
      id, name: bookmark.name,
      fraction: Math.min(1, Math.max(0, bookmark.fraction as number)),
      ...(source ? { source } : {}),
    });
  }
  browserStorage.removeItem(legacyHtmlKey(projectId));
  if (!moved.length) return shared;
  const next = [...shared, ...moved];
  savePdfAnchors(place, next);
  return next;
}
