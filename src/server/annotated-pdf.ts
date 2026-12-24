import {
  PDFArray,
  PDFBool,
  PDFDict,
  PDFDocument,
  PDFHexString,
  PDFName,
  PDFNumber,
  PDFRef,
  PDFString,
  type PDFContext,
  type PDFObject,
  type PDFPage,
} from 'pdf-lib';
import { GROUP_COLORS, GROUP_NAMES, NOTE_GROUPS, canonicalGroup, type NoteGroup } from '../note-groups.ts';
import type { MarkKind } from '../shared.ts';

export type Rect = [number, number, number, number];

// A note as the export writes it. Rectangles are fractions of the displayed
// page, origin at top-left, y growing downward.
export interface ExportNote {
  id?: string;
  page: number;
  rect: Rect;
  rects?: Rect[];
  comment: string;
  group?: NoteGroup;
  kind?: MarkKind;
  stamp?: string;
  review?: boolean;
  author?: string;
  strike?: boolean;
  /** Parent note ID when this note holds /IRT discussion replies for a strikeout. */
  replyTo?: string;
}

// A standard PDF annotation extracted from an external or round-tripped PDF,
// with geometry in displayed page fractions [0..1].
export interface ExtractedAnnotation {
  page: number;
  rect: Rect;
  rects: Rect[];
  comment: string;
  /** Combined /IRT discussion replies for a /StrikeOut annotation, kept separate
   *  from the strikeout's own replacement body. */
  strikeoutReplies?: string;
  kind?: MarkKind;
  group?: NoteGroup;
  stamp?: string;
  author?: string;
  sourceId?: string;
  externalId?: string;
  subtype: string;
}

type Rgb = [number, number, number];
type Matrix = [number, number, number, number, number, number];

const round = (value: number, places = 4) => {
  const factor = 10 ** places;
  return Math.round(value * factor) / factor;
};

const rgb = (hex: string): Rgb => [1, 3, 5].map(at => round(parseInt(hex.slice(at, at + 2), 16) / 255, 4)) as Rgb;

const NOTE_BLUE = rgb('#2563eb');
const HIGHLIGHT_YELLOW = rgb('#fde047');
const STICKY_YELLOW = rgb('#facc15');
const REVIEW_AMBER = rgb('#d97706');
const DELETE_RED = rgb('#dc2626');

const PAPILOT_NM_PREFIX = 'papilot:';
const PRINT_FLAG = 4; // ISO 32000-1 Table 165, bit 3 (Print)
const HIGHLIGHT_ALPHA = 0.45;
const POINT_ICON_SIZE = 22; // Standard ~20-24pt sticky note box
const POINT_HALF_X = 0.006;
const POINT_HALF_Y = 0.004;

function blendTowardWhite(color: Rgb, amount: number): Rgb {
  return [
    round(color[0] + (1 - color[0]) * amount, 4),
    round(color[1] + (1 - color[1]) * amount, 4),
    round(color[2] + (1 - color[2]) * amount, 4),
  ];
}

function noteColor(note: ExportNote, subtype?: 'Highlight' | 'StrikeOut' | 'Square' | 'Text'): Rgb {
  if (note.strike || note.kind === 'delete' || subtype === 'StrikeOut') return DELETE_RED;
  if (note.group) {
    const base = rgb(GROUP_COLORS[canonicalGroup(note.group)]);
    return subtype === 'Highlight' ? blendTowardWhite(base, 0.4) : base;
  }
  if (note.review) return subtype === 'Highlight' ? blendTowardWhite(REVIEW_AMBER, 0.45) : REVIEW_AMBER;
  if (subtype === 'Highlight') return HIGHLIGHT_YELLOW;
  if (subtype === 'Text') return STICKY_YELLOW;
  return NOTE_BLUE;
}

function formatPdfDate(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `D:${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}Z`;
}

const apply = (m: Matrix, x: number, y: number): [number, number] => [x * m[0] + y * m[2] + m[4], x * m[1] + y * m[3] + m[5]];

const invert = ([a, b, c, d, e, f]: Matrix): Matrix => {
  const det = a * d - b * c;
  return [d / det, -b / det, -c / det, a / det, (c * f - d * e) / det, (b * e - a * f) / det];
};

const bounds = (m: Matrix, [x0, y0, x1, y1]: number[]): Rect => {
  const points = [apply(m, x0, y0), apply(m, x1, y0), apply(m, x0, y1), apply(m, x1, y1)];
  return [
    round(Math.min(...points.map(p => p[0])), 3),
    round(Math.min(...points.map(p => p[1])), 3),
    round(Math.max(...points.map(p => p[0])), 3),
    round(Math.max(...points.map(p => p[1])), 3),
  ];
};

// Map between displayed crop space (origin top-left, y downward, points) and
// native PDF user space (CropBox intersected with MediaBox, accounting for
// page /Rotate 0/90/180/270).
function geometry(page: PDFPage) {
  const crop = page.getCropBox(), media = page.getMediaBox();
  const x = Math.max(crop.x, media.x), y = Math.max(crop.y, media.y);
  const width = Math.max(0, Math.min(crop.x + crop.width, media.x + media.width) - x);
  const height = Math.max(0, Math.min(crop.y + crop.height, media.y + media.height) - y);
  const rotation = (page.getRotation().angle % 360 + 360) % 360;
  const toPdf: Matrix = rotation === 90 ? [0, 1, 1, 0, x, y]
    : rotation === 180 ? [-1, 0, 0, 1, x + width, y]
    : rotation === 270 ? [0, -1, -1, 0, x + width, y + height]
    : [1, 0, 0, -1, x, y + height];
  const fromPdf = invert(toPdf);
  return rotation % 180 ? { w: height, h: width, rotation, toPdf, fromPdf } : { w: width, h: height, rotation, toPdf, fromPdf };
}

const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));
const clamp01 = (value: number) => clamp(value, 0, 1);

function sanitizeRect([x0, y0, x1, y1]: Rect): Rect {
  const left = clamp01(Math.min(x0, x1)), right = clamp01(Math.max(x0, x1));
  const top = clamp01(Math.min(y0, y1)), bottom = clamp01(Math.max(y0, y1));
  return [left, top, right, bottom];
}

// Convert displayed [0..1] rects into ISO 32000 /QuadPoints (8 numbers per
// quad: top-left, top-right, bottom-left, bottom-right in displayed reading
// orientation) and their bounding /Rect in PDF user space.
function rectsToQuadPoints(rects: Rect[], w: number, h: number, toPdf: Matrix): { quadPoints: number[]; rect: Rect } {
  const quadPoints: number[] = [];
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const raw of rects) {
    const [x0, y0, x1, y1] = sanitizeRect(raw);
    const tl = apply(toPdf, x0 * w, y0 * h);
    const tr = apply(toPdf, x1 * w, y0 * h);
    const bl = apply(toPdf, x0 * w, y1 * h);
    const br = apply(toPdf, x1 * w, y1 * h);
    for (const [px, py] of [tl, tr, bl, br]) {
      const rx = round(px, 3), ry = round(py, 3);
      quadPoints.push(rx, ry);
      if (rx < minX) minX = rx;
      if (ry < minY) minY = ry;
      if (rx > maxX) maxX = rx;
      if (ry > maxY) maxY = ry;
    }
  }
  return { quadPoints, rect: [minX, minY, maxX, maxY] };
}

function buildStrikeOutAppearance(
  sourceRects: Rect[],
  w: number,
  h: number,
  toPdf: Matrix,
  pdfRect: Rect,
  color: Rgb,
  ctx: PDFContext,
): PDFRef | null {
  const [rx0, ry0, rx1, ry1] = pdfRect;
  const bw = round(rx1 - rx0, 3);
  const bh = round(ry1 - ry0, 3);
  if (bw <= 0 || bh <= 0) return null;

  const ops: string[] = ['q', `${color[0]} ${color[1]} ${color[2]} RG`, '0 J'];
  for (const raw of sourceRects) {
    const [x0, y0, x1, y1] = sanitizeRect(raw);
    const ym = (y0 + y1) / 2;
    const start = apply(toPdf, x0 * w, ym * h);
    const end = apply(toPdf, x1 * w, ym * h);
    const lineHeight = (y1 - y0) * h;
    const lineWidth = round(clamp(lineHeight * 0.08, 0.9, 2.2), 3);
    const sx = round(start[0] - rx0, 3), sy = round(start[1] - ry0, 3);
    const ex = round(end[0] - rx0, 3), ey = round(end[1] - ry0, 3);
    ops.push(`${lineWidth} w ${sx} ${sy} m ${ex} ${ey} l S`);
  }
  ops.push('Q');

  const stream = ctx.flateStream(ops.join('\n'), {
    Type: 'XObject',
    Subtype: 'Form',
    FormType: 1,
    BBox: [0, 0, bw, bh],
    Matrix: [1, 0, 0, 1, 0, 0],
    Resources: {},
  });
  return ctx.register(stream);
}

function popupRectFor(disp: Rect, w: number, h: number, toPdf: Matrix): Rect {
  const popW = Math.min(200, Math.max(80, w * 0.35));
  const popH = Math.min(120, Math.max(60, h * 0.2));
  const left = clamp(disp[2], 0, Math.max(0, w - popW));
  const top = clamp(disp[1], 0, Math.max(0, h - popH));
  return bounds(toPdf, [left, top, Math.min(w, left + popW), Math.min(h, top + popH)]);
}

function subjectFor(note: ExportNote): string | undefined {
  const group = note.group ? GROUP_NAMES[canonicalGroup(note.group)] : '';
  const stamp = note.stamp?.trim() || '';
  if (group && stamp) return `${group} · ${stamp}`;
  if (stamp) return stamp;
  if (group) return group;
  return undefined;
}

// Writes standard ISO 32000 PDF annotations into each page's /Annots array
// without altering page dimensions, content streams, links, or bookmarks.
export async function annotatePdf(input: Uint8Array, notes: ExportNote[]): Promise<Uint8Array> {
  if (!notes.length) return input;
  const pdf = await PDFDocument.load(input, { updateMetadata: false });
  const count = pdf.getPageCount();
  const placed = notes.filter(note => Number.isInteger(note.page) && note.page >= 0 && note.page < count);
  if (!placed.length) return input;

  const ctx = pdf.context;
  const modified = PDFString.of(formatPdfDate(new Date()));
  const byPage = new Map<number, ExportNote[]>();
  for (const note of placed) {
    const list = byPage.get(note.page);
    if (list) list.push(note);
    else byPage.set(note.page, [note]);
  }

  for (const [pageIndex, pageNotes] of byPage) {
    const page = pdf.getPage(pageIndex);
    const { w, h, rotation, toPdf } = geometry(page);
    if (w <= 0 || h <= 0) continue;

    // Clone any existing /Annots array so shared indirect arrays between pages
    // stay independent and existing links/widgets/annotations remain intact.
    const existingAnnots = page.node.Annots();
    if (existingAnnots) page.node.set(PDFName.of('Annots'), existingAnnots.clone(ctx));

    // Export primary notes first so any strikeout discussion reply notes whose
    // parent is on this page can be emitted as standard ISO 32000 /Text /IRT
    // replies pointing to the parent strikeout rather than competing highlights.
    const pageNoteIds = new Set(pageNotes.map(note => note.id?.trim()).filter((id): id is string => Boolean(id)));
    const primaryNotes: ExportNote[] = [];
    const linkedReplies: ExportNote[] = [];
    for (const note of pageNotes) {
      const parentId = note.replyTo?.trim();
      if (parentId && pageNoteIds.has(parentId) && parentId !== note.id?.trim()) {
        linkedReplies.push(note);
      } else {
        primaryNotes.push(note);
      }
    }

    const exportedById = new Map<string, { ref: PDFRef; pdfRect: Rect }>();

    for (const note of primaryNotes) {
      const isDelete = Boolean(note.strike || note.kind === 'delete');
      const isPoint = note.kind === 'point';
      const hasRects = Boolean(note.rects?.length);

      let subtype: 'Highlight' | 'StrikeOut' | 'Square' | 'Text';
      let pdfRect: Rect;
      let quadPoints: number[] | undefined;
      let dispAnchor: Rect;
      let markupRects: Rect[] | undefined;

      if (isDelete) {
        subtype = 'StrikeOut';
        const sourceRects = hasRects ? note.rects! : [note.rect];
        const quads = rectsToQuadPoints(sourceRects, w, h, toPdf);
        quadPoints = quads.quadPoints;
        pdfRect = quads.rect;
        markupRects = sourceRects;
        const first = sanitizeRect(sourceRects[0]);
        dispAnchor = [first[0] * w, first[1] * h, first[2] * w, first[3] * h];
      } else if (hasRects) {
        subtype = 'Highlight';
        const quads = rectsToQuadPoints(note.rects!, w, h, toPdf);
        quadPoints = quads.quadPoints;
        pdfRect = quads.rect;
        markupRects = note.rects!;
        const first = sanitizeRect(note.rects![0]);
        dispAnchor = [first[0] * w, first[1] * h, first[2] * w, first[3] * h];
      } else if (isPoint) {
        subtype = 'Text';
        const [x0, y0, x1, y1] = sanitizeRect(note.rect);
        const cx = ((x0 + x1) / 2) * w;
        const cy = ((y0 + y1) / 2) * h;
        const size = Math.min(POINT_ICON_SIZE, w, h);
        const left = clamp(cx - size / 2, 0, Math.max(0, w - size));
        const top = clamp(cy - size / 2, 0, Math.max(0, h - size));
        dispAnchor = [left, top, left + size, top + size];
        pdfRect = bounds(toPdf, dispAnchor);
      } else {
        subtype = 'Square';
        const [x0, y0, x1, y1] = sanitizeRect(note.rect);
        dispAnchor = [x0 * w, y0 * h, x1 * w, y1 * h];
        pdfRect = bounds(toPdf, dispAnchor);
      }

      const color = noteColor(note, subtype);
      const hasComment = note.comment.trim().length > 0;
      const annotRef = ctx.nextRef();
      const popupRef = hasComment ? ctx.nextRef() : null;

      const annotDict = ctx.obj({
        Type: 'Annot',
        Subtype: subtype,
        P: page.ref,
        Rect: pdfRect,
        C: color,
        F: PRINT_FLAG,
        M: modified,
        Contents: PDFHexString.fromText(note.comment),
        ...(popupRef ? { Popup: popupRef } : {}),
      });

      if (quadPoints) annotDict.set(PDFName.of('QuadPoints'), ctx.obj(quadPoints));
      if (subtype !== 'Square') annotDict.set(PDFName.of('Border'), ctx.obj([0, 0, 0]));
      if (subtype === 'Highlight') {
        annotDict.set(PDFName.of('CA'), PDFNumber.of(HIGHLIGHT_ALPHA));
      }
      if (subtype === 'StrikeOut' && markupRects && rotation !== 0) {
        // PDF.js draws rotated StrikeOut lines vertically without an explicit /AP /N;
        // on standard 0° pages, omitting /AP lets macOS Preview display its clickable
        // note badge alongside the strikeout while PDF.js still draws horizontally.
        const apRef = buildStrikeOutAppearance(markupRects, w, h, toPdf, pdfRect, color, ctx);
        if (apRef) annotDict.set(PDFName.of('AP'), ctx.obj({ N: apRef }));
      }
      if (subtype === 'Square') annotDict.set(PDFName.of('BS'), ctx.obj({ W: 1.5 }));
      if (subtype === 'Text') {
        annotDict.set(PDFName.of('Name'), PDFName.of('Comment'));
        annotDict.set(PDFName.of('Open'), PDFBool.False);
      }
      const author = note.author?.trim();
      if (author) annotDict.set(PDFName.of('T'), PDFHexString.fromText(author));
      const subject = subjectFor(note);
      if (subject) annotDict.set(PDFName.of('Subj'), PDFHexString.fromText(subject));
      const id = note.id?.trim();
      if (id) {
        annotDict.set(PDFName.of('NM'), PDFHexString.fromText(`${PAPILOT_NM_PREFIX}${id}`));
        exportedById.set(id, { ref: annotRef, pdfRect });
      }

      ctx.assign(annotRef, annotDict);
      page.node.addAnnot(annotRef);

      if (popupRef) {
        const popupDict = ctx.obj({
          Type: 'Annot',
          Subtype: 'Popup',
          Rect: popupRectFor(dispAnchor, w, h, toPdf),
          Parent: annotRef,
          Open: PDFBool.False,
          F: PRINT_FLAG,
          M: modified,
          C: color,
          Border: [0, 0, 0],
          DA: PDFString.of('/Helvetica 11 Tf 0 g'),
        });
        ctx.assign(popupRef, popupDict);
        page.node.addAnnot(popupRef);
      }
    }

    for (const replyNote of linkedReplies) {
      const parent = exportedById.get(replyNote.replyTo!.trim());
      if (!parent || !replyNote.comment.trim()) continue;
      const replyRef = ctx.nextRef();
      const replyDict = ctx.obj({
        Type: 'Annot',
        Subtype: 'Text',
        P: page.ref,
        Rect: parent.pdfRect,
        IRT: parent.ref,
        RT: PDFName.of('R'),
        F: PRINT_FLAG,
        M: modified,
        Contents: PDFHexString.fromText(replyNote.comment),
      });
      // Omit /T so author prefixes already embedded in `replyNote.comment`
      // (e.g. "Sue: Agreed!") are preserved verbatim without double-prefixing.
      ctx.assign(replyRef, replyDict);
      page.node.addAnnot(replyRef);
    }
  }

  return pdf.save();
}

// ISO 32000-1 Annex D.2 PDFDocEncoding mapping for non-ISO-8859-1 byte values.
const PDF_DOC_ENCODING: Record<number, string> = {
  0x18: '\u02D8', 0x19: '\u02C7', 0x1A: '\u02C6', 0x1B: '\u02D9',
  0x1C: '\u02DD', 0x1D: '\u02DB', 0x1E: '\u02DA', 0x1F: '\u02DC',
  0x80: '\u2022', 0x81: '\u2020', 0x82: '\u2021', 0x83: '\u2026',
  0x84: '\u2014', 0x85: '\u2013', 0x86: '\u0192', 0x87: '\u2044',
  0x88: '\u2039', 0x89: '\u203A', 0x8A: '\u2212', 0x8B: '\u2030',
  0x8C: '\u201E', 0x8D: '\u201C', 0x8E: '\u201D', 0x8F: '\u2018',
  0x90: '\u2019', 0x91: '\u201A', 0x92: '\u2122', 0x93: '\uFB01',
  0x94: '\uFB02', 0x95: '\u0141', 0x96: '\u0152', 0x97: '\u0160',
  0x98: '\u0178', 0x99: '\u017D', 0x9A: '\u0131', 0x9B: '\u0142',
  0x9C: '\u0153', 0x9D: '\u0161', 0x9E: '\u017E', 0xA0: '\u20AC',
};

function unescapePdfLiteralString(raw: string): Uint8Array {
  const bytes: number[] = [];
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch !== '\\') {
      bytes.push(raw.charCodeAt(i) & 0xff);
      continue;
    }
    if (i + 1 >= raw.length) break;
    const next = raw[++i];
    if (next === 'n') bytes.push(0x0a);
    else if (next === 'r') bytes.push(0x0d);
    else if (next === 't') bytes.push(0x09);
    else if (next === 'b') bytes.push(0x08);
    else if (next === 'f') bytes.push(0x0c);
    else if (next === '(') bytes.push(0x28);
    else if (next === ')') bytes.push(0x29);
    else if (next === '\\') bytes.push(0x5c);
    else if (next === '\r') { if (raw[i + 1] === '\n') i++; }
    else if (next === '\n') { /* line continuation */ }
    else if (next >= '0' && next <= '7') {
      let octal = next;
      if (i + 1 < raw.length && raw[i + 1] >= '0' && raw[i + 1] <= '7') octal += raw[++i];
      if (i + 1 < raw.length && raw[i + 1] >= '0' && raw[i + 1] <= '7') octal += raw[++i];
      bytes.push(parseInt(octal, 8) & 0xff);
    } else {
      bytes.push(next.charCodeAt(0) & 0xff);
    }
  }
  return Uint8Array.from(bytes);
}

function hexStringToBytes(raw: string): Uint8Array {
  const clean = raw.replace(/\s+/g, '');
  const padded = clean.length % 2 === 1 ? clean + '0' : clean;
  const out = new Uint8Array(padded.length / 2);
  for (let i = 0; i < out.length; i++) {
    const byte = parseInt(padded.slice(i * 2, i * 2 + 2), 16);
    out[i] = Number.isNaN(byte) ? 0 : byte;
  }
  return out;
}

function decodePdfDocEncoding(bytes: Uint8Array): string {
  let out = '';
  for (const byte of bytes) {
    if (byte === 0x09 || byte === 0x0a || byte === 0x0d || (byte >= 0x20 && byte <= 0x7e) || byte >= 0xa1) {
      out += String.fromCharCode(byte);
    } else if (Object.hasOwn(PDF_DOC_ENCODING, byte)) {
      out += PDF_DOC_ENCODING[byte];
    }
  }
  return out;
}

export function decodePdfText(obj: PDFObject | undefined, context: PDFContext): string {
  if (!obj) return '';
  const resolved = context.lookup(obj);
  let bytes: Uint8Array;
  if (resolved instanceof PDFHexString) {
    bytes = hexStringToBytes(resolved.asString());
  } else if (resolved instanceof PDFString) {
    bytes = unescapePdfLiteralString(resolved.asString());
  } else {
    return '';
  }

  let text: string;
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    text = new TextDecoder('utf-16be').decode(bytes.subarray(2));
  } else if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    text = new TextDecoder('utf-16le').decode(bytes.subarray(2));
  } else if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    text = new TextDecoder('utf-8').decode(bytes.subarray(3));
  } else {
    text = decodePdfDocEncoding(bytes);
  }
  return text.replace(/\r\n?/g, '\n');
}

function readNumbers(obj: PDFObject | undefined, context: PDFContext): number[] | null {
  if (!obj) return null;
  const resolved = context.lookup(obj);
  if (!(resolved instanceof PDFArray)) return null;
  const out: number[] = [];
  for (let i = 0; i < resolved.size(); i++) {
    const item = context.lookup(resolved.get(i));
    if (!(item instanceof PDFNumber)) return null;
    const value = item.asNumber();
    if (!Number.isFinite(value)) return null;
    out.push(value);
  }
  return out;
}

function pdfRectToNormalized(raw: number[], w: number, h: number, fromPdf: Matrix): Rect | null {
  if (raw.length < 4 || w <= 0 || h <= 0) return null;
  const [x1, y1, x2, y2] = raw;
  const corners = [
    apply(fromPdf, x1, y1),
    apply(fromPdf, x2, y1),
    apply(fromPdf, x1, y2),
    apply(fromPdf, x2, y2),
  ];
  const minX = clamp01(Math.min(...corners.map(p => p[0])) / w);
  const maxX = clamp01(Math.max(...corners.map(p => p[0])) / w);
  const minY = clamp01(Math.min(...corners.map(p => p[1])) / h);
  const maxY = clamp01(Math.max(...corners.map(p => p[1])) / h);
  if (maxX <= minX || maxY <= minY) return null;
  return [round(minX, 6), round(minY, 6), round(maxX, 6), round(maxY, 6)];
}

function quadPointsToNormalized(quads: number[], w: number, h: number, fromPdf: Matrix): Rect[] {
  const count = Math.floor(quads.length / 8);
  const out: Rect[] = [];
  for (let i = 0; i < count; i++) {
    const base = i * 8;
    const pts = [
      apply(fromPdf, quads[base], quads[base + 1]),
      apply(fromPdf, quads[base + 2], quads[base + 3]),
      apply(fromPdf, quads[base + 4], quads[base + 5]),
      apply(fromPdf, quads[base + 6], quads[base + 7]),
    ];
    const minX = clamp01(Math.min(...pts.map(p => p[0])) / w);
    const maxX = clamp01(Math.max(...pts.map(p => p[0])) / w);
    const minY = clamp01(Math.min(...pts.map(p => p[1])) / h);
    const maxY = clamp01(Math.max(...pts.map(p => p[1])) / h);
    if (maxX > minX && maxY > minY) {
      out.push([round(minX, 6), round(minY, 6), round(maxX, 6), round(maxY, 6)]);
    }
  }
  return out;
}

function boundingRect(rects: Rect[]): Rect {
  return [
    Math.min(...rects.map(r => r[0])),
    Math.min(...rects.map(r => r[1])),
    Math.max(...rects.map(r => r[2])),
    Math.max(...rects.map(r => r[3])),
  ];
}

function pointRectFromCenter(cx: number, cy: number): Rect {
  const x0 = clamp(cx - POINT_HALF_X, 0, 1 - POINT_HALF_X * 2);
  const y0 = clamp(cy - POINT_HALF_Y, 0, 1 - POINT_HALF_Y * 2);
  return [round(x0, 6), round(y0, 6), round(x0 + POINT_HALF_X * 2, 6), round(y0 + POINT_HALF_Y * 2, 6)];
}

function pointRectFromNormalized(rect: Rect): Rect {
  return pointRectFromCenter((rect[0] + rect[2]) / 2, (rect[1] + rect[3]) / 2);
}

const GROUP_BY_NAME = new Map<string, NoteGroup>(
  NOTE_GROUPS.map(group => [GROUP_NAMES[group].toLowerCase(), group]),
);

function parsePapilotSubject(subject: string): { group?: NoteGroup; stamp?: string } {
  const trimmed = subject.trim();
  if (!trimmed) return {};
  const sep = trimmed.indexOf(' · ');
  if (sep > 0) {
    const left = GROUP_BY_NAME.get(trimmed.slice(0, sep).trim().toLowerCase());
    const right = trimmed.slice(sep + 3).trim().slice(0, 40);
    if (left) return { group: left, ...(right ? { stamp: right } : {}) };
  }
  const direct = GROUP_BY_NAME.get(trimmed.toLowerCase());
  if (direct) return { group: direct };
  return { stamp: trimmed.slice(0, 40) };
}

function rgbToHsl(r: number, g: number, b: number): [number, number, number] {
  const max = Math.max(r, g, b), min = Math.min(r, g, b);
  const l = (max + min) / 2;
  if (max === min) return [0, 0, l];
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h = max === r ? (g - b) / d + (g < b ? 6 : 0)
    : max === g ? (b - r) / d + 2
    : (r - g) / d + 4;
  h *= 60;
  return [h, s, l];
}

// Gracefully map external RGB /C colors to a Papilot color group only when the
// color clearly belongs to a group hue (leaving blues, grays, blacks, whites
// and strikeout reds ungrouped rather than forcing them into a group).
function inferGroupFromColor(color: number[] | null, subtype: string): NoteGroup | undefined {
  if (!color || color.length !== 3) return undefined;
  const [r, g, b] = color.map(clamp01);
  const [h, s, l] = rgbToHsl(r, g, b);
  if (s < 0.25 || l < 0.15 || l > 0.94) return undefined;
  if (h >= 175 && h <= 255) return undefined; // Blue/cyan stays ungrouped
  if (h < 18 || h >= 330) return subtype === 'StrikeOut' ? undefined : 'red';
  if (h < 42) return 'orange';
  if (h < 75) return 'yellow';
  if (h < 175) return 'green';
  return 'purple';
}

const TEXT_MARKUP_SUBTYPES = new Set(['Highlight', 'Underline', 'Squiggly']);
const REGION_SUBTYPES = new Set(['Square', 'Circle', 'Polygon', 'PolyLine', 'Ink']);
const IGNORED_SUBTYPES = new Set(['Link', 'Popup', 'Widget', 'PrinterMark', 'TrapNet', 'Watermark']);

interface RawPageAnnot {
  ref: PDFRef | null;
  dict: PDFDict;
  subtype: string;
  irtRef: PDFRef | null;
  isReply: boolean;
  comment: string;
  author: string;
}

// Parses standard ISO 32000 PDF annotations from any PDF into Papilot's
// normalized displayed-page coordinates [0..1], merging /IRT reply threads
// onto their parent annotation.
export async function extractPdfAnnotations(input: Uint8Array): Promise<ExtractedAnnotation[]> {
  const pdf = await PDFDocument.load(input, { updateMetadata: false });
  const ctx = pdf.context;
  const results: ExtractedAnnotation[] = [];

  for (let pageIndex = 0; pageIndex < pdf.getPageCount(); pageIndex++) {
    const page = pdf.getPage(pageIndex);
    const annots = page.node.Annots();
    if (!annots) continue;
    const { w, h, fromPdf } = geometry(page);
    if (w <= 0 || h <= 0) continue;

    const rawEntries: RawPageAnnot[] = [];
    const byRef = new Map<string, RawPageAnnot>();

    for (let i = 0; i < annots.size(); i++) {
      const entry = annots.get(i);
      const ref = entry instanceof PDFRef ? entry : null;
      const dict = ctx.lookup(entry);
      if (!(dict instanceof PDFDict)) continue;
      const subtypeObj = dict.lookupMaybe(PDFName.of('Subtype'), PDFName);
      if (!subtypeObj) continue;
      const subtype = subtypeObj.decodeText();
      if (IGNORED_SUBTYPES.has(subtype)) continue;

      const irt = dict.get(PDFName.of('IRT'));
      const irtRef = irt instanceof PDFRef ? irt : null;
      const rtObj = dict.lookupMaybe(PDFName.of('RT'), PDFName);
      const isReply = Boolean(irtRef) && (!rtObj || rtObj.decodeText() === 'R');
      const comment = decodePdfText(dict.get(PDFName.of('Contents')), ctx).trim();
      const author = decodePdfText(dict.get(PDFName.of('T')), ctx).trim();

      const item: RawPageAnnot = { ref, dict, subtype, irtRef, isReply, comment, author };
      rawEntries.push(item);
      if (ref) byRef.set(ref.toString(), item);
    }

    // Resolve /IRT reply threads onto their root parent annotation on the same page.
    const repliesByRoot = new Map<RawPageAnnot, { author: string; text: string }[]>();
    const consumedReplies = new Set<RawPageAnnot>();

    const findRoot = (start: RawPageAnnot): RawPageAnnot | null => {
      const visited = new Set<RawPageAnnot>([start]);
      let current: RawPageAnnot | undefined = start;
      while (current?.isReply && current.irtRef) {
        const parent = byRef.get(current.irtRef.toString());
        if (!parent || visited.has(parent)) return null;
        visited.add(parent);
        current = parent;
      }
      return current && current !== start ? current : null;
    };

    for (const entry of rawEntries) {
      if (!entry.isReply) continue;
      const root = findRoot(entry);
      if (!root) continue;
      consumedReplies.add(entry);
      if (entry.comment) {
        const list = repliesByRoot.get(root) || [];
        list.push({ author: entry.author, text: entry.comment });
        repliesByRoot.set(root, list);
      }
    }

    for (const entry of rawEntries) {
      if (consumedReplies.has(entry)) continue;
      const { dict, subtype } = entry;
      const isMarkup = TEXT_MARKUP_SUBTYPES.has(subtype);
      const isStrike = subtype === 'StrikeOut';
      const isRegion = REGION_SUBTYPES.has(subtype);
      const isText = subtype === 'Text';
      const isFreeText = subtype === 'FreeText';
      if (!isMarkup && !isStrike && !isRegion && !isText && !isFreeText) continue;

      const rawRect = readNumbers(dict.get(PDFName.of('Rect')), ctx);
      const normRect = rawRect ? pdfRectToNormalized(rawRect, w, h, fromPdf) : null;

      let rect: Rect | null = null;
      let rects: Rect[] = [];
      let kind: MarkKind | undefined;

      if (isMarkup || isStrike) {
        const rawQuads = readNumbers(dict.get(PDFName.of('QuadPoints')), ctx);
        const quadRects = rawQuads ? quadPointsToNormalized(rawQuads, w, h, fromPdf) : [];
        if (quadRects.length) {
          rects = quadRects;
          rect = boundingRect(quadRects);
        } else if (normRect) {
          rects = [normRect];
          rect = normRect;
        }
        if (isStrike) kind = 'delete';
      } else if (isText) {
        if (normRect) {
          rect = pointRectFromNormalized(normRect);
        } else if (rawRect && rawRect.length >= 2) {
          const [dx, dy] = apply(fromPdf, rawRect[0], rawRect[1]);
          rect = pointRectFromCenter(clamp01(dx / w), clamp01(dy / h));
        }
        kind = 'point';
      } else {
        // Region subtypes (/Square, /Circle, /Polygon, /PolyLine, /Ink) and /FreeText
        rect = normRect;
      }

      if (!rect) continue;

      const replies = repliesByRoot.get(entry) || [];
      const replyLines = replies.map(reply => reply.author ? `${reply.author}: ${reply.text}` : reply.text);

      const nm = decodePdfText(dict.get(PDFName.of('NM')), ctx).trim();
      const sourceId = nm.startsWith(PAPILOT_NM_PREFIX) ? nm.slice(PAPILOT_NM_PREFIX.length).trim() || undefined : undefined;
      const externalId = !sourceId && nm ? nm : undefined;
      const subject = decodePdfText(dict.get(PDFName.of('Subj')), ctx).trim();
      const rawColor = readNumbers(dict.get(PDFName.of('C')), ctx);

      let group: NoteGroup | undefined;
      let stamp: string | undefined;
      if (sourceId) {
        const parsed = parsePapilotSubject(subject);
        group = parsed.group;
        stamp = parsed.stamp;
      } else {
        group = inferGroupFromColor(rawColor, subtype);
      }

      if (isStrike) {
        // Keep a /StrikeOut note's comment strictly to its own replacement body;
        // Papilot treats `kind: 'delete'` comments literally as replacement text.
        // Carry any /IRT discussion replies structurally on `strikeoutReplies`
        // so the importer links them directly to the parent deletion note without
        // synthetic /NM strings that could collide with genuine external IDs.
        results.push({
          page: pageIndex,
          rect,
          rects,
          comment: entry.comment,
          ...(replyLines.length ? { strikeoutReplies: replyLines.join('\n\n') } : {}),
          kind: 'delete',
          ...(group ? { group } : {}),
          ...(stamp ? { stamp } : {}),
          ...(entry.author ? { author: entry.author } : {}),
          ...(sourceId ? { sourceId } : {}),
          ...(externalId ? { externalId } : {}),
          subtype,
        });
        continue;
      }

      const parts = [entry.comment, ...replyLines].filter(Boolean);
      const comment = parts.join('\n\n');

      // Skip empty sticky notes and empty FreeText boxes (nothing marked and no text).
      if ((isText || isFreeText) && !comment) continue;

      results.push({
        page: pageIndex,
        rect,
        rects,
        comment,
        ...(kind ? { kind } : {}),
        ...(group ? { group } : {}),
        ...(stamp ? { stamp } : {}),
        ...(entry.author ? { author: entry.author } : {}),
        ...(sourceId ? { sourceId } : {}),
        ...(externalId ? { externalId } : {}),
        subtype,
      });
    }
  }

  return results;
}
