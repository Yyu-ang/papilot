import type { PDFDocumentProxy, PDFPageProxy } from 'pdfjs-dist';
import { fullPageViewport } from './pdf-crop.ts';

export async function resolvePdfDestination(document: PDFDocumentProxy, destination: string | unknown[]) {
  const explicit = typeof destination === 'string' ? await document.getDestination(destination) : destination;
  if (!Array.isArray(explicit)) return null;
  const [target] = explicit;
  let pageNumber: number | null = null;
  if (target && typeof target === 'object') {
    const ref = target as { num: number; gen: number };
    pageNumber = document.cachedPageNumber(ref) ?? await document.getPageIndex(ref).then(index => index + 1, () => null);
  } else if (Number.isInteger(target)) pageNumber = (target as number) + 1;
  return pageNumber && pageNumber >= 1 && pageNumber <= document.numPages ? { pageNumber, explicit } : null;
}

// Hyperref marks the start of each bibliography entry. Read the name tree
// once per PDF, retaining section boundaries as well as citation starts.
type CitationAnchor = { x: number; y: number; citation: boolean };
const citationAnchors = new WeakMap<PDFDocumentProxy, Promise<Map<number, CitationAnchor[]>>>();
export async function citationEnd(document: PDFDocumentProxy, page: PDFPageProxy, name: unknown, destination: unknown[]) {
  const [, kind, x, y] = destination;
  if (typeof name !== 'string' || !name.startsWith('cite.') || (kind as { name?: string })?.name !== 'XYZ'
    || typeof x !== 'number' || typeof y !== 'number' || page.rotate || !page.ref) return;
  let anchors = citationAnchors.get(document);
  if (!anchors) {
    anchors = document.getDestinations().then(entries => {
      const points = new Map<number, CitationAnchor[]>();
      for (const [key, [ref, type, left, top]] of entries) {
        const citation = key.startsWith('cite.');
        if (!citation && !/^(?:part|chapter|appendix|(?:sub){0,2}section|(?:sub)?paragraph)\*?\./.test(key)) continue;
        if (type?.name !== 'XYZ' || !ref?.num || !Number.isFinite(top) || !Number.isFinite(left)) continue;
        const group = points.get(ref.num) ?? [];
        group.push({ x: left, y: top, citation });
        points.set(ref.num, group);
      }
      return points;
    });
    citationAnchors.set(document, anchors);
  }
  const group = (await anchors).get(page.ref.num);
  if (!group) return;
  let end = page.view[1];
  for (const point of group) {
    const offset = Math.abs(point.x - x);
    // Multiple citation margins still allow column clipping, but there
    // is no reliable vertical bound for an individual entry.
    if (point.citation && offset >= 1) return null;
    // A centered heading can be well to the right of the citation.
    // Disregard headings back in the preceding column.
    if (x - point.x > (page.view[2] - page.view[0]) / 4) continue;
    if (point.y < y) end = Math.max(end, point.y);
  }
  return end;
}

type TextRun = { left: number; right: number; baseline: number; size: number; top: number; bottom: number };

// Count lines rather than runs. Math and kerned words can be split into
// individual glyphs, and scripts can sit just above or below the baseline.
function blockLines(runs: TextRun[]) {
  const lines: { left: number; baseline: number; size: number }[] = [];
  for (const { left, baseline, size } of runs.sort((a, b) => a.baseline - b.baseline)) {
    const line = lines.at(-1);
    if (!line || baseline - line.baseline > 0.6 * Math.max(size, line.size)) {
      lines.push({ left, baseline, size });
    } else {
      line.left = Math.min(line.left, left);
      if (size > line.size) { line.size = size; line.baseline = baseline; }
    }
  }
  return lines;
}

function citationColumn(runs: TextRun[], anchor: number, width: number, top: number, bottom: number, multiColumn: boolean) {
  const visible = runs.filter(run => run.bottom >= top && run.top <= bottom);
  if (!visible.length) return { left: 0, right: width, margin: anchor };
  let contentLeft = Infinity, contentRight = -Infinity;
  for (const run of visible) {
    contentLeft = Math.min(contentLeft, run.left);
    contentRight = Math.max(contentRight, run.right);
  }
  const contentWidth = contentRight - contentLeft;
  // Assemble runs on the same baseline into contiguous segments first so
  // multi-run titles (math, italics) and twoside margins are evaluated as
  // one line rather than individual font runs.
  const rows: TextRun[][] = [];
  for (const run of [...visible].sort((a, b) => a.baseline - b.baseline)) {
    const row = rows.at(-1);
    if (!row || run.baseline - row[0].baseline > 0.6 * Math.max(run.size, row[0].size)) rows.push([run]);
    else row.push(run);
  }
  const segmented = rows.map(row => {
    row.sort((a, b) => a.left - b.left);
    const segments: TextRun[] = [];
    for (const run of row) {
      const seg = segments.at(-1);
      if (!seg || run.left - seg.right > 0.75 * Math.min(run.size, seg.size)) {
        segments.push({ ...run });
      } else {
        seg.right = Math.max(seg.right, run.right);
        seg.top = Math.min(seg.top, run.top);
        seg.bottom = Math.max(seg.bottom, run.bottom);
        seg.size = Math.max(seg.size, run.size);
      }
    }
    return { row, segments };
  });
  const spanning: TextRun[] = [];
  const columnRuns: TextRun[] = [];
  const multiRows = segmented.filter(({ segments }) => segments.length > 1);
  const isCenteredBanner = (index: number, sole: TextRun) => {
    const center = sole.left + sole.right;
    if (Math.abs(center - width) < 1.5 * sole.size || Math.abs(center - (contentLeft + contentRight)) < 1.5 * sole.size) return true;
    // A twoside multi-line title above a short right column shifts the
    // observed content center, but floats off the column margins underneath.
    if (sole.left <= contentLeft + 2 * sole.size) return false;
    const reference = multiRows.length ? multiRows : segmented.filter((_, j) => j !== index);
    return !reference.some(other => other.segments.some(seg => Math.abs(seg.left - sole.left) < 0.8 * sole.size));
  };
  for (const [index, { row, segments }] of segmented.entries()) {
    const sole = segments.length === 1 ? segments[0] : null;
    if (sole && (sole.right - sole.left >= width / 2 || isCenteredBanner(index, sole))) {
      spanning.push(sole);
    } else {
      for (const run of row) {
        if (run.right - run.left >= width / 2) spanning.push(run);
        else columnRuns.push(run);
      }
    }
  }
  const blocks: { left: number; right: number; top: number; bottom: number; size: number; runs: TextRun[] }[] = [];
  for (const run of columnRuns.sort((a, b) => a.left - b.left)) {
    let block = blocks.at(-1);
    // Justified words can be widely spaced in narrow columns.
    if (!block || run.left - block.right > 0.75 * Math.min(run.size, block.size)) {
      block = { left: run.left, right: run.right, top: run.top, bottom: run.bottom, size: run.size, runs: [] };
      blocks.push(block);
    }
    block.runs.push(run);
    block.size = Math.min(block.size, run.size);
    block.right = Math.max(block.right, run.right);
    block.top = Math.min(block.top, run.top);
    block.bottom = Math.max(block.bottom, run.bottom);
  }
  let left = 0, right = width, margin = anchor;
  for (let i = 1; i < blocks.length; i++) {
    const a = blocks[i - 1], b = blocks[i];
    const start = Math.max(a.top, b.top), stop = Math.min(a.bottom, b.bottom);
    if (stop <= start || b.left - a.left < contentWidth / 4) continue;
    const gutter = (a.right + b.left) / 2;
    if (spanning.some(run => run.left < gutter && run.right > gutter
      && run.bottom > start && run.top < stop)) continue;
    // Natbib places its anchor a hanging indent before the first glyph,
    // sometimes on the far side of the gutter.
    const onRight = Math.abs(anchor - b.left) < Math.abs(anchor - a.left);
    // Multiple citation margins already establish columns, even if one
    // entry is a single line. Otherwise look for neighboring body text.
    if (!multiColumn) {
      const lines = blockLines(onRight ? a.runs : b.runs);
      if (onRight) {
        if (lines.length < 2) continue;
        // Widely spaced hanging labels share the entry baselines.
        if (lines.every((line, j) => !j || line.baseline - lines[j - 1].baseline > 2.5 * line.size)
          && lines.every(line => b.runs.some(run => Math.abs(run.baseline - line.baseline) < 0.3 * line.size))) continue;
      } else {
        // Table cells (including multi-line wrapped rows) align every left row
        // to the right block's baselines. Neighboring prose has consecutive
        // unpaired lines plus unmatched left baselines or a long run outside it.
        if (lines.length < 3) continue;
        const paired = (line: { baseline: number; size: number }, other: TextRun[]) =>
          other.some(run => Math.abs(run.baseline - line.baseline) <= 0.1 * line.size);
        const consecutiveUnpaired = lines.some((line, j) => j > 0 && !paired(line, a.runs) && !paired(lines[j - 1], a.runs));
        const aLines = blockLines(a.runs);
        const leftUnpaired = aLines.some(line => line.baseline >= b.top && line.baseline <= b.bottom && !paired(line, b.runs));
        const sandwiched = lines.some(line => line.baseline > aLines[0].baseline && line.baseline < aLines[aLines.length - 1].baseline && !paired(line, a.runs));
        const beyondLeft = !sandwiched
          && (lines.filter(line => line.baseline < a.top).length >= 3 || lines.filter(line => line.baseline > a.bottom).length >= 3);
        if (!consecutiveUnpaired || (!leftUnpaired && !beyondLeft)) continue;
        if (!lines.some((line, j) => j > 0
          && line.left - b.left < 0.5 * line.size && lines[j - 1].left - b.left < 0.5 * line.size
          && line.baseline - lines[j - 1].baseline <= 2.5 * line.size)) continue;
      }
    }
    if (onRight) {
      left = gutter;
      margin = b.left;
    } else {
      right = gutter;
      margin = a.left;
      break;
    }
  }
  return { left, right, margin };
}

// Use the original viewport: reader margin crops must not hide a reference.
export function pdfPeekRegion(page: PDFPageProxy, destination: unknown[], width: number, height: number, text?: Awaited<ReturnType<PDFPageProxy['getTextContent']>> | null, end?: number | null) {
  const full = fullPageViewport(page, { scale: 1 });
  // Keep ordinary PDF text at least at its 96-dpi reading size. Shrinking an
  // entire page into a small card makes equations and references unreadable.
  const viewport = fullPageViewport(page, { scale: Math.max(96 / 72, width / full.width) });
  const [x0, , , y1] = page.view;
  const number = (value: unknown, fallback: number) => typeof value === 'number' && Number.isFinite(value) ? value : fallback;
  const kind = (destination[1] as { name?: string } | undefined)?.name;
  let x = x0, y = y1;
  if (kind === 'XYZ') { x = number(destination[2], x); y = number(destination[3], y); }
  else if (kind === 'FitH' || kind === 'FitBH') y = number(destination[2], y);
  else if (kind === 'FitV' || kind === 'FitBV') x = number(destination[2], x);
  else if (kind === 'FitR') { x = number(destination[2], x); y = number(destination[5], y); }
  const [targetX, targetY] = viewport.convertToViewportPoint(x, y);
  const clipHeight = Math.min(height, viewport.height);
  // Include context above caption destinations as well as the lines below.
  const top = Math.max(0, Math.min(targetY - clipHeight * 0.4, viewport.height - clipHeight));
  if (end !== undefined && text) {
    const pageRuns = text.items.flatMap(item => {
      if (!('str' in item) || !item.str.trim()) return [];
      const [left, baseline] = full.convertToViewportPoint(item.transform[4], item.transform[5]);
      const size = item.height * page.userUnit;
      return [{ left, baseline, right: left + item.width * page.userUnit, size, top: baseline - size, bottom: baseline + size * 0.3 }];
    });
    // A neighboring heading or section anchor must never set the height
    // of a reference. Show the ordinary preview within the column instead.
    const [anchor, start] = full.convertToViewportPoint(x, y);
    const column = citationColumn(pageRuns, anchor, full.width, top / viewport.scale, (top + clipHeight) / viewport.scale, end === null);
    if (end === null || column.left || column.right < full.width) {
      const clipWidth = Math.min(width, (column.right - column.left) * viewport.scale);
      const left = Math.max(column.left * viewport.scale, Math.min(column.margin * viewport.scale - 32, column.right * viewport.scale - clipWidth));
      return { viewport, left, top, width: clipWidth, height: clipHeight };
    }

    // The destination can be on the baseline itself. Use anchors to select
    // the lines, then bound the padding by the neighboring text's ink.
    const [, stop] = full.convertToViewportPoint(x, end);
    let before = 0, after = full.height;
    const runs = pageRuns.filter(run => {
      if (run.baseline < start) { before = Math.max(before, run.bottom); return false; }
      if (run.baseline >= stop) { after = Math.min(after, run.top); return false; }
      return true;
    }).sort((a, b) => a.baseline - b.baseline);
    if (runs.length) {
      // Use the main text baseline of each line, not an inline script's
      // baseline or size, when checking for a new heading or a block gap.
      let { top, bottom } = runs[0], last = runs[0];
      let low = last.left, high = last.right;
      for (const run of runs) {
        const step = run.baseline - last.baseline;
        if (step > 0.6 * Math.max(last.size, run.size)) {
          if (step > 2.5 * last.size || run.size > 1.15 * last.size) {
            after = Math.min(after, run.top);
            break;
          }
          last = run;
        } else if (run.size > last.size) last = run;
        top = Math.min(top, run.top); bottom = Math.max(bottom, run.bottom);
        low = Math.min(low, run.left); high = Math.max(high, run.right);
      }
      const scale = Math.min(viewport.scale, (width - 16) / (high - low));
      if (scale > 0 && Math.max(before, top) < Math.min(after, bottom)) {
        const fitted = fullPageViewport(page, { scale });
        top = Math.max(before, top - 8 / scale);
        bottom = Math.min(after, bottom + 8 / scale);
        const left = Math.max(0, Math.min((low + high) * scale / 2 - width / 2, fitted.width - width));
        return { viewport: fitted, left, top: top * scale, width, height: Math.min(height, (bottom - top) * scale) };
      }
    }
  }
  const clipWidth = Math.min(width, viewport.width);
  // Captions can anchor at the middle of a table. When its local text fits,
  // center the excerpt on that content rather than cutting off its left side.
  const boxes = text?.items.flatMap(item => {
    if (!('str' in item) || !item.str.trim()) return [];
    const [left, bottom] = viewport.convertToViewportPoint(item.transform[4], item.transform[5]);
    const [right, itemTop] = viewport.convertToViewportPoint(item.transform[4] + item.width, item.transform[5] + item.height);
    return Math.max(itemTop, bottom) >= top && Math.min(itemTop, bottom) <= top + clipHeight ? [[Math.min(left, right), Math.max(left, right)]] : [];
  });
  const low = boxes?.length ? Math.min(...boxes.map(box => box[0])) : targetX;
  const high = boxes?.length ? Math.max(...boxes.map(box => box[1])) : targetX;
  const horizontal = high - low <= clipWidth - 16 ? (low + high - clipWidth) / 2 : targetX - 32;
  const left = Math.max(0, Math.min(horizontal, viewport.width - clipWidth));
  return { viewport, left, top, width: clipWidth, height: clipHeight };
}
