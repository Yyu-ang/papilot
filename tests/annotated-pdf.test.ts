import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { degrees, PDFArray, PDFBool, PDFDict, PDFDocument, PDFHexString, PDFName, PDFNumber, PDFStream, PDFString } from 'pdf-lib';
import { PdfDocument } from '../engine/src/render/pdf.ts';
import { notesInstructions } from '../src/notes.ts';
import { annotatePdf, decodePdfText, extractPdfAnnotations, type ExportNote } from '../src/server/annotated-pdf.ts';

const input = fs.readFileSync('examples/papilot-paper/preview/main.pdf');
type Rect = [number, number, number, number];

function mark(page: number, phrase: string): Rect[] {
  const loaded = original.page(page), [hit] = loaded.search(phrase);
  assert.ok(hit, phrase);
  const [a, b, c, d] = hit;
  return [[a / loaded.width, b / loaded.height, c / loaded.width, d / loaded.height]];
}
const note = (page: number, phrase: string, comment: string, extra: Partial<ExportNote> = {}): ExportNote => {
  const rects = mark(page, phrase);
  return { page, rect: rects[0], rects, comment, ...extra };
};
const original = new PdfDocument(input);
test.after(() => original.close());
const text = (document: PdfDocument, page: number) => document.page(page).text().replace(/\s+/g, ' ');

function pageAnnots(document: PDFDocument, page: number): PDFDict[] {
  return (document.getPage(page).node.Annots()?.asArray() || [])
    .map(ref => document.context.lookup(ref, PDFDict));
}

function links(document: PDFDocument, page: number) {
  return pageAnnots(document, page).filter(item => item.get(PDFName.of('Subtype')) === PDFName.of('Link'));
}

function assertRectClose(actual: Rect, expected: Rect, tol = 0.002, label = 'rect') {
  for (let i = 0; i < 4; i++) {
    assert.ok(
      Math.abs(actual[i] - expected[i]) <= tol,
      `${label}[${i}]: expected ${expected[i]} ± ${tol}, got ${actual[i]}`,
    );
  }
}

test('standard PDF export keeps exact page dimensions, text, links and bookmarks while writing valid /Annots', async t => {
  const highlightNote = note(3, 'Papilot organises the loop around three commitments.', 'Name the sections that implement each commitment. 🚀', {
    id: 'n-highlight',
    group: 'green',
    author: 'Ada',
  });
  const cjkNote = note(3, 'Three commitments', '这里可以更具体一点：三个承诺分别对应哪一部分实现？🎉', {
    id: 'n-cjk',
    stamp: 'Clarify',
  });
  const strikeNote = note(3, 'unreviewed text cannot leak into the paper.', 'cannot reach the paper', {
    id: 'n-strike',
    kind: 'delete',
    strike: true,
  });
  const regionNote: ExportNote = {
    id: 'n-region',
    page: 0,
    rect: [0.15, 0.36, 0.85, 0.55],
    comment: 'Trim the abstract. Ω Привет',
    group: 'purple',
  };
  const pointNote: ExportNote = {
    id: 'n-point',
    page: 0,
    rect: [0.494, 0.296, 0.506, 0.304],
    kind: 'point',
    comment: 'Check citation here 📌',
    author: 'Grace',
  };

  const bytes = await annotatePdf(input, [highlightNote, cjkNote, strikeNote, regionNote, pointNote]);
  const output = new PdfDocument(bytes);
  t.after(() => output.close());

  // Exact page count, exact dimensions, unchanged paper text, links and bookmarks.
  assert.equal(output.length, original.length, 'page count must stay identical');
  for (let p = 0; p < original.length; p++) {
    assert.deepEqual(output.page(p).bounds, original.page(p).bounds, `page ${p} dimensions unchanged`);
  }
  assert.equal(text(output, 3), text(original, 3), 'paper text is completely untouched');
  assert.equal(text(output, 0), text(original, 0), 'page 0 text is completely untouched');
  assert.deepEqual(output.outline, original.outline, 'bookmarks preserved');

  const beforePdf = await PDFDocument.load(input);
  const afterPdf = await PDFDocument.load(bytes);
  const beforeLinks = links(beforePdf, 3), afterLinks = links(afterPdf, 3);
  assert.ok(beforeLinks.length > 0);
  assert.deepEqual(afterLinks.map(String), beforeLinks.map(String), 'existing Link annotations preserved');

  // Inspect page 3 annotations directly in the PDF dictionary structure.
  const p3Annots = pageAnnots(afterPdf, 3);
  const byNm = (id: string) => p3Annots.find(dict => decodePdfText(dict.get(PDFName.of('NM')), afterPdf.context) === `papilot:${id}`);

  const hDict = byNm('n-highlight');
  assert.ok(hDict, 'Highlight annotation written');
  assert.equal(hDict.get(PDFName.of('Subtype')), PDFName.of('Highlight'));
  assert.equal(hDict.lookup(PDFName.of('F'), PDFNumber).asNumber(), 4, 'Print flag set');
  assert.ok(hDict.get(PDFName.of('M')) instanceof PDFString, 'M date string set');
  assert.ok(hDict.get(PDFName.of('Contents')) instanceof PDFHexString, 'Contents uses PDFHexString');
  assert.equal(decodePdfText(hDict.get(PDFName.of('Contents')), afterPdf.context), 'Name the sections that implement each commitment. 🚀');
  assert.equal(decodePdfText(hDict.get(PDFName.of('T')), afterPdf.context), 'Ada');
  assert.equal(decodePdfText(hDict.get(PDFName.of('Subj')), afterPdf.context), 'Green');
  const hQuads = hDict.lookup(PDFName.of('QuadPoints'), PDFArray);
  assert.equal(hQuads.size(), 8, '8 numbers per quad');
  // Standard PDF quad order: TL, TR, BL, BR in displayed orientation (for 0° rotation, y_top > y_bottom).
  const q = Array.from({ length: 8 }, (_, i) => hQuads.lookup(i, PDFNumber).asNumber());
  assert.ok(q[0] < q[2] && q[1] === q[3], 'TL and TR share top Y with left < right');
  assert.ok(q[4] < q[6] && q[5] === q[7], 'BL and BR share bottom Y with left < right');
  assert.ok(q[1] > q[5], 'top Y > bottom Y in upright PDF coordinates');
  const hPopup = hDict.lookup(PDFName.of('Popup'), PDFDict);
  assert.equal(hPopup.get(PDFName.of('Subtype')), PDFName.of('Popup'));
  assert.equal(hPopup.get(PDFName.of('Open')), PDFBool.False);
  assert.equal(hPopup.lookup(PDFName.of('F'), PDFNumber).asNumber(), 4, 'Popup Print flag set');
  assert.ok(hPopup.get(PDFName.of('Parent')), 'Popup references Parent');
  assert.ok(hDict.lookup(PDFName.of('CA'), PDFNumber).asNumber() < 0.6, 'Highlight sets translucent /CA opacity');
  assert.equal(hDict.get(PDFName.of('AP')), undefined, 'Highlight omits custom /AP so viewers render native highlight + note badge');

  const sDict = byNm('n-strike');
  assert.ok(sDict, 'StrikeOut annotation written');
  assert.equal(sDict.get(PDFName.of('Subtype')), PDFName.of('StrikeOut'));
  assert.equal(sDict.lookup(PDFName.of('QuadPoints'), PDFArray).size(), 8);
  const sColor = sDict.lookup(PDFName.of('C'), PDFArray);
  assert.ok(sColor.lookup(0, PDFNumber).asNumber() > 0.8 && sColor.lookup(1, PDFNumber).asNumber() < 0.2, 'StrikeOut is red');
  assert.equal(sDict.get(PDFName.of('AP')), undefined, '0-deg StrikeOut omits custom /AP so macOS Preview shows its note badge');
  assert.ok(sDict.lookup(PDFName.of('Popup'), PDFDict), 'Commented StrikeOut attaches a Popup');

  // Inspect page 0 annotations (/Square and /Text).
  const p0Annots = pageAnnots(afterPdf, 0);
  const p0ByNm = (id: string) => p0Annots.find(dict => decodePdfText(dict.get(PDFName.of('NM')), afterPdf.context) === `papilot:${id}`);

  const sqDict = p0ByNm('n-region');
  assert.ok(sqDict, 'Square annotation written');
  assert.equal(sqDict.get(PDFName.of('Subtype')), PDFName.of('Square'));
  const bs = sqDict.lookup(PDFName.of('BS'), PDFDict);
  assert.equal(bs.lookup(PDFName.of('W'), PDFNumber).asNumber(), 1.5);
  assert.ok(sqDict.lookup(PDFName.of('Popup'), PDFDict));

  const ptDict = p0ByNm('n-point');
  assert.ok(ptDict, 'Text sticky annotation written');
  assert.equal(ptDict.get(PDFName.of('Subtype')), PDFName.of('Text'));
  assert.equal(ptDict.get(PDFName.of('Name')), PDFName.of('Comment'));
  assert.equal(ptDict.get(PDFName.of('Open')), PDFBool.False);
  const ptRect = ptDict.lookup(PDFName.of('Rect'), PDFArray);
  const ptW = ptRect.lookup(2, PDFNumber).asNumber() - ptRect.lookup(0, PDFNumber).asNumber();
  const ptH = ptRect.lookup(3, PDFNumber).asNumber() - ptRect.lookup(1, PDFNumber).asNumber();
  assert.ok(ptW >= 20 && ptW <= 24 && ptH >= 20 && ptH <= 24, `point box ~22pt, got ${ptW}x${ptH}`);

  // Full export -> import round-trip verification.
  const extracted = await extractPdfAnnotations(bytes);
  assert.equal(extracted.length, 5);

  const byId = new Map(extracted.map(item => [item.sourceId, item]));
  const rtHighlight = byId.get('n-highlight')!;
  assert.equal(rtHighlight.page, 3);
  assert.equal(rtHighlight.kind, undefined);
  assert.equal(rtHighlight.group, 'green');
  assert.equal(rtHighlight.author, 'Ada');
  assert.equal(rtHighlight.comment, 'Name the sections that implement each commitment. 🚀');
  assertRectClose(rtHighlight.rects[0], highlightNote.rects![0], 0.001, 'highlight rect');

  const rtCjk = byId.get('n-cjk')!;
  assert.equal(rtCjk.comment, '这里可以更具体一点：三个承诺分别对应哪一部分实现？🎉');
  assert.equal(rtCjk.stamp, 'Clarify');
  assert.equal(rtCjk.group, undefined);

  const rtStrike = byId.get('n-strike')!;
  assert.equal(rtStrike.kind, 'delete');
  assert.equal(rtStrike.comment, 'cannot reach the paper');
  assert.equal(rtStrike.group, undefined);
  assertRectClose(rtStrike.rects[0], strikeNote.rects![0], 0.001, 'strike rect');

  const rtRegion = byId.get('n-region')!;
  assert.equal(rtRegion.page, 0);
  assert.equal(rtRegion.kind, undefined);
  assert.deepEqual(rtRegion.rects, []);
  assert.equal(rtRegion.group, 'purple');
  assert.equal(rtRegion.comment, 'Trim the abstract. Ω Привет');
  assertRectClose(rtRegion.rect, regionNote.rect, 0.001, 'region rect');

  const rtPoint = byId.get('n-point')!;
  assert.equal(rtPoint.page, 0);
  assert.equal(rtPoint.kind, 'point');
  assert.deepEqual(rtPoint.rects, []);
  assert.equal(rtPoint.author, 'Grace');
  assert.equal(rtPoint.comment, 'Check citation here 📌');
  const cx = (rtPoint.rect[0] + rtPoint.rect[2]) / 2, cy = (rtPoint.rect[1] + rtPoint.rect[3]) / 2;
  assert.ok(Math.abs(cx - 0.5) < 0.002 && Math.abs(cy - 0.3) < 0.002, `point center preserved: (${cx}, ${cy})`);
});

test('export and import round-trip accurately across all rotations (0/90/180/270) and CropBox offsets', async () => {
  const source = await PDFDocument.create();
  const rotations = [0, 90, 180, 270];
  for (const angle of rotations) {
    const page = source.addPage([612, 792]);
    page.setCropBox(30, 40, 520, 680);
    page.setRotation(degrees(angle));
  }
  // Add a 5th page where CropBox extends beyond MediaBox.
  const clipped = source.addPage([300, 300]);
  clipped.setCropBox(50, 50, 300, 300);

  const highlightRect: Rect = [0.2, 0.3, 0.5, 0.4];
  const squareRect: Rect = [0.6, 0.55, 0.85, 0.78];
  const pointRect: Rect = [0.244, 0.746, 0.256, 0.754];

  const notes: ExportNote[] = [
    ...rotations.flatMap((angle, page): ExportNote[] => [
      { id: `h-${angle}`, page, rect: highlightRect, rects: [highlightRect], comment: `Highlight ${angle}°` },
      { id: `so-${angle}`, page, rect: [0.2, 0.45, 0.5, 0.5], rects: [[0.2, 0.45, 0.5, 0.5]], kind: 'delete', strike: true, comment: angle === 0 ? '' : `Strike ${angle}°` },
      { id: `sq-${angle}`, page, rect: squareRect, comment: `Square ${angle}°`, group: 'orange' },
      { id: `pt-${angle}`, page, rect: pointRect, kind: 'point', comment: `Point ${angle}°` },
    ]),
    { id: 'clipped-h', page: 4, rect: [0.1, 0.2, 0.6, 0.35], rects: [[0.1, 0.2, 0.6, 0.35]], comment: 'Clipped crop' },
  ];

  const raw = await source.save();
  const exported = await annotatePdf(raw, notes);
  const afterPdf = await PDFDocument.load(exported);

  // Page boxes and rotations must be completely unchanged; rotated StrikeOuts emit /AP /N
  // while commentless StrikeOuts omit empty Popups.
  for (const [index, angle] of rotations.entries()) {
    const p = afterPdf.getPage(index);
    assert.deepEqual(p.getMediaBox(), { x: 0, y: 0, width: 612, height: 792 });
    assert.deepEqual(p.getCropBox(), { x: 30, y: 40, width: 520, height: 680 });
    assert.equal(p.getRotation().angle, angle);
    const so = pageAnnots(afterPdf, index).find(d => decodePdfText(d.get(PDFName.of('NM')), afterPdf.context) === `papilot:so-${angle}`);
    assert.ok(so, `StrikeOut ${angle}° written`);
    if (angle === 0) {
      assert.equal(so.get(PDFName.of('AP')), undefined, '0° StrikeOut omits /AP');
      assert.equal(so.get(PDFName.of('Popup')), undefined, 'commentless StrikeOut omits empty /Popup');
    } else {
      assert.ok(so.lookup(PDFName.of('AP'), PDFDict).lookup(PDFName.of('N')) instanceof PDFStream, `${angle}° StrikeOut writes /AP /N`);
      assert.ok(so.lookup(PDFName.of('Popup'), PDFDict), `${angle}° commented StrikeOut attaches /Popup`);
    }
  }
  assert.deepEqual(afterPdf.getPage(4).getMediaBox(), { x: 0, y: 0, width: 300, height: 300 });
  assert.deepEqual(afterPdf.getPage(4).getCropBox(), { x: 50, y: 50, width: 300, height: 300 });

  const extracted = await extractPdfAnnotations(exported);
  assert.equal(extracted.length, notes.length);
  const byId = new Map(extracted.map(item => [item.sourceId, item]));

  for (const [page, angle] of rotations.entries()) {
    const h = byId.get(`h-${angle}`)!;
    assert.equal(h.page, page);
    assert.equal(h.comment, `Highlight ${angle}°`);
    assertRectClose(h.rects[0], highlightRect, 0.002, `highlight ${angle}°`);

    const sq = byId.get(`sq-${angle}`)!;
    assert.equal(sq.page, page);
    assert.equal(sq.group, 'orange');
    assert.deepEqual(sq.rects, []);
    assertRectClose(sq.rect, squareRect, 0.002, `square ${angle}°`);

    const pt = byId.get(`pt-${angle}`)!;
    assert.equal(pt.page, page);
    assert.equal(pt.kind, 'point');
    const cx = (pt.rect[0] + pt.rect[2]) / 2, cy = (pt.rect[1] + pt.rect[3]) / 2;
    assert.ok(Math.abs(cx - 0.25) < 0.003 && Math.abs(cy - 0.75) < 0.003, `point ${angle}° center (${cx}, ${cy})`);
  }

  const clippedOut = byId.get('clipped-h')!;
  assert.equal(clippedOut.page, 4);
  assertRectClose(clippedOut.rects[0], [0.1, 0.2, 0.6, 0.35], 0.002, 'clipped crop');
});

test('shared indirect /Annots arrays stay isolated per page', async () => {
  const source = await PDFDocument.create(), ctx = source.context;
  const page0 = source.addPage([400, 300]), page1 = source.addPage([400, 300]);
  const sharedAnnots = ctx.register(ctx.obj([]));
  page0.node.set(PDFName.of('Annots'), sharedAnnots);
  page1.node.set(PDFName.of('Annots'), sharedAnnots);

  const bytes = await annotatePdf(await source.save(), [{
    id: 'only-p0',
    page: 0,
    rect: [0.1, 0.2, 0.4, 0.3],
    comment: 'Only on page 0',
  }]);
  const extracted = await extractPdfAnnotations(bytes);
  assert.equal(extracted.length, 1);
  assert.equal(extracted[0].page, 0);
  assert.equal(extracted[0].comment, 'Only on page 0');
});

test('extractPdfAnnotations imports external Preview/Acrobat/Zotero-style annotations, /IRT reply threads and encodings', async () => {
  const doc = await PDFDocument.create();
  const ctx = doc.context;
  const page = doc.addPage([500, 1000]); // Simple math: x/500, (1000-y)/1000

  // 1. Yellow Highlight with /QuadPoints (in Adobe order) + /IRT threaded replies (including reply-to-reply).
  const hlRef = ctx.nextRef();
  const hlDict = ctx.obj({
    Type: 'Annot',
    Subtype: 'Highlight',
    Rect: [50, 800, 250, 850],
    QuadPoints: [50, 850, 250, 850, 50, 800, 250, 800],
    C: [1, 0.95, 0.2], // Preview yellow
    T: PDFString.of('Alice'),
    Subj: PDFString.of('Highlight'), // Should NOT become a stamp for external PDFs
    Contents: PDFString.of('Check this \\(em\\204dash\\) and \\24050 caf\\351'), // PDFDocEncoding!
  });
  ctx.assign(hlRef, hlDict);

  const reply1Ref = ctx.nextRef();
  ctx.assign(reply1Ref, ctx.obj({
    Type: 'Annot',
    Subtype: 'Text',
    Rect: [50, 800, 74, 824],
    IRT: hlRef,
    T: PDFString.of('Bob'),
    Contents: PDFHexString.fromText('同意，这里需要补充说明。'), // UTF-16BE
  }));

  const reply2Ref = ctx.nextRef();
  ctx.assign(reply2Ref, ctx.obj({
    Type: 'Annot',
    Subtype: 'Text',
    Rect: [50, 800, 74, 824],
    IRT: reply1Ref, // Reply to reply -> resolves to hlRef
    Contents: PDFHexString.of('EFBBBF' + Buffer.from('UTF-8 BOM reply! 👍', 'utf8').toString('hex').toUpperCase()),
  }));

  // 2. Underline with missing /QuadPoints (falls back to /Rect) + UTF-16LE BOM string + blue color (ungrouped).
  const utf16leBytes = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('UTF-16LE note 日本語', 'utf16le')]);
  const ulRef = ctx.register(ctx.obj({
    Type: 'Annot',
    Subtype: 'Underline',
    Rect: [100, 700, 300, 720],
    C: [0.1, 0.4, 0.95], // Blue -> stays ungrouped
    Contents: PDFHexString.of(utf16leBytes.toString('hex').toUpperCase()),
  }));

  // 3. StrikeOut with red color (red strikeout stays ungrouped, kind = 'delete').
  const soRef = ctx.register(ctx.obj({
    Type: 'Annot',
    Subtype: 'StrikeOut',
    Rect: [100, 600, 200, 620],
    QuadPoints: [100, 600, 200, 600, 200, 620, 100, 620], // Alternate CCW vertex order
    C: [1, 0.1, 0.1],
    Contents: PDFString.of('Replace with clearer phrasing'),
  }));

  // 4. Square region with green color -> group 'green'.
  const sqRef = ctx.register(ctx.obj({
    Type: 'Annot',
    Subtype: 'Square',
    Rect: [50, 400, 450, 550],
    C: [0.1, 0.8, 0.3],
    Contents: PDFString.of('Redraw Figure 2'),
  }));

  // 5. Standalone Text sticky note -> kind 'point'.
  const textRef = ctx.register(ctx.obj({
    Type: 'Annot',
    Subtype: 'Text',
    Rect: [240, 290, 260, 310], // Center (250, 300) -> disp (0.5, 0.7)
    Contents: PDFString.of('Add theorem proof'),
    T: PDFString.of('Reviewer 2'),
  }));

  // 6. FreeText box -> region note.
  const ftRef = ctx.register(ctx.obj({
    Type: 'Annot',
    Subtype: 'FreeText',
    Rect: [300, 100, 450, 200],
    Contents: PDFString.of('Margin callout'),
  }));

  // 7. Non-comment subtypes that must be ignored.
  const linkRef = ctx.register(ctx.obj({ Type: 'Annot', Subtype: 'Link', Rect: [0, 0, 50, 50] }));
  const popupRef = ctx.register(ctx.obj({ Type: 'Annot', Subtype: 'Popup', Rect: [0, 0, 100, 100], Parent: hlRef }));
  const widgetRef = ctx.register(ctx.obj({ Type: 'Annot', Subtype: 'Widget', Rect: [0, 0, 50, 50], Contents: PDFString.of('ignored') }));
  const emptyStickyRef = ctx.register(ctx.obj({ Type: 'Annot', Subtype: 'Text', Rect: [10, 10, 30, 30], Contents: PDFString.of('   ') }));

  for (const ref of [hlRef, reply1Ref, reply2Ref, ulRef, soRef, sqRef, textRef, ftRef, linkRef, popupRef, widgetRef, emptyStickyRef]) {
    page.node.addAnnot(ref);
  }

  const extracted = await extractPdfAnnotations(await doc.save());
  assert.equal(extracted.length, 6, '6 comment annotations extracted; replies merged and non-comments ignored');

  // 1. Highlight + merged replies + PDFDocEncoding
  const hl = extracted[0];
  assert.equal(hl.subtype, 'Highlight');
  assert.equal(hl.group, 'yellow');
  assert.equal(hl.stamp, undefined, 'external Subj Highlight not treated as stamp');
  assert.equal(hl.author, 'Alice');
  assert.equal(hl.comment, 'Check this (em—dash) and €50 café\n\nBob: 同意，这里需要补充说明。\n\nUTF-8 BOM reply! 👍');
  assertRectClose(hl.rects[0], [0.1, 0.15, 0.5, 0.2], 0.001, 'hl rect');

  // 2. Underline fallback + UTF-16LE + blue ungrouped
  const ul = extracted[1];
  assert.equal(ul.subtype, 'Underline');
  assert.equal(ul.group, undefined);
  assert.equal(ul.comment, 'UTF-16LE note 日本語');
  assertRectClose(ul.rects[0], [0.2, 0.28, 0.6, 0.3], 0.001, 'ul rect');

  // 3. StrikeOut
  const so = extracted[2];
  assert.equal(so.kind, 'delete');
  assert.equal(so.group, undefined);
  assert.equal(so.comment, 'Replace with clearer phrasing');
  assertRectClose(so.rects[0], [0.2, 0.38, 0.4, 0.4], 0.001, 'so rect');

  // 4. Square
  const sq = extracted[3];
  assert.equal(sq.subtype, 'Square');
  assert.equal(sq.group, 'green');
  assert.deepEqual(sq.rects, []);
  assert.equal(sq.comment, 'Redraw Figure 2');
  assertRectClose(sq.rect, [0.1, 0.45, 0.9, 0.6], 0.001, 'sq rect');

  // 5. Sticky note
  const pt = extracted[4];
  assert.equal(pt.kind, 'point');
  assert.equal(pt.author, 'Reviewer 2');
  assert.equal(pt.comment, 'Add theorem proof');
  const cx = (pt.rect[0] + pt.rect[2]) / 2, cy = (pt.rect[1] + pt.rect[3]) / 2;
  assert.ok(Math.abs(cx - 0.5) < 0.002 && Math.abs(cy - 0.7) < 0.002);

  // 6. FreeText
  const ft = extracted[5];
  assert.equal(ft.subtype, 'FreeText');
  assert.equal(ft.comment, 'Margin callout');
  assertRectClose(ft.rect, [0.6, 0.8, 0.9, 0.9], 0.001, 'ft rect');
});

test('a PDF without notes is returned as it is', async () => {
  assert.equal(await annotatePdf(input, []), input);
  assert.equal(await annotatePdf(input, [{ page: 999, rect: [0, 0, 1, 1], comment: 'gone' }]), input);
});

test('exported StrikeOut /AP /N renders horizontal strokes in PDFium across 0/90/180/270 rotations and CropBox offsets', async t => {
  const source = await PDFDocument.create();
  const rotations = [0, 90, 180, 270];
  for (const angle of rotations) {
    const page = source.addPage([612, 792]);
    page.setCropBox(30, 40, 520, 680);
    page.setRotation(degrees(angle));
  }
  // Wide horizontal passage in displayed coordinates: width = 0.50 of page, height = 0.04 of page.
  const strikeRect: Rect = [0.2, 0.4, 0.7, 0.44];
  const exported = await annotatePdf(
    await source.save(),
    rotations.map((angle, page): ExportNote => ({
      id: `strike-${angle}`,
      page,
      rect: strikeRect,
      rects: [strikeRect],
      comment: `Strike ${angle}`,
      kind: 'delete',
      strike: true,
    })),
  );

  const rendered = new PdfDocument(exported);
  t.after(() => rendered.close());

  for (const [pageIndex, angle] of rotations.entries()) {
    const page = rendered.page(pageIndex);
    const raster = page.raster(page.bounds, 1, false, false, false, true);
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity, count = 0;
    for (let y = 0; y < raster.height; y++) {
      for (let x = 0; x < raster.width; x++) {
        const at = y * raster.stride + x * raster.channels;
        const r = raster.pixels[at], g = raster.pixels[at + 1], b = raster.pixels[at + 2];
        // StrikeOut color is #dc2626 (red channel dominant over green/blue).
        if (r > 170 && g < 110 && b < 110) {
          count++;
          if (x < minX) minX = x;
          if (x > maxX) maxX = x;
          if (y < minY) minY = y;
          if (y > maxY) maxY = y;
        }
      }
    }
    assert.ok(count > 50, `rotation ${angle}°: expected visible red strikeout pixels, got ${count}`);
    const spanX = maxX - minX + 1;
    const spanY = maxY - minY + 1;
    assert.ok(
      spanX > spanY * 10,
      `rotation ${angle}°: strikeout must be horizontal (spanX=${spanX} vs spanY=${spanY})`,
    );
    const normX0 = minX / raster.width, normX1 = maxX / raster.width;
    const normCy = ((minY + maxY) / 2) / raster.height;
    assert.ok(Math.abs(normX0 - 0.2) < 0.03 && Math.abs(normX1 - 0.7) < 0.03, `rotation ${angle}° horizontal extent [${normX0.toFixed(3)}, ${normX1.toFixed(3)}]`);
    assert.ok(Math.abs(normCy - 0.42) < 0.03, `rotation ${angle}° vertical center ${normCy.toFixed(3)}`);
  }
});

test('StrikeOut /IRT replies are separated from delete replacement text so notesInstructions never treats replies as replacements', async () => {
  const doc = await PDFDocument.create();
  const ctx = doc.context;
  const page = doc.addPage([500, 1000]);

  // StrikeOut with empty body + /IRT reply from Sue
  const strike1Ref = ctx.nextRef();
  ctx.assign(strike1Ref, ctx.obj({
    Type: 'Annot',
    Subtype: 'StrikeOut',
    NM: PDFHexString.fromText('papilot:del-1'),
    Rect: [50, 800, 250, 820],
    QuadPoints: [50, 820, 250, 820, 50, 800, 250, 800],
    C: [0.86, 0.15, 0.15],
    Contents: PDFString.of(''),
  }));
  const reply1Ref = ctx.register(ctx.obj({
    Type: 'Annot',
    Subtype: 'Text',
    Rect: [50, 800, 74, 824],
    IRT: strike1Ref,
    T: PDFString.of('Sue'),
    Contents: PDFString.of('Agreed!'),
  }));

  // StrikeOut with replacement body + /IRT reply from Bob
  const strike2Ref = ctx.nextRef();
  ctx.assign(strike2Ref, ctx.obj({
    Type: 'Annot',
    Subtype: 'StrikeOut',
    NM: PDFString.of('ext-strike-2'),
    Rect: [50, 700, 250, 720],
    QuadPoints: [50, 720, 250, 720, 50, 700, 250, 700],
    C: [0.86, 0.15, 0.15],
    Contents: PDFString.of('concise phrasing'),
  }));
  const reply2Ref = ctx.register(ctx.obj({
    Type: 'Annot',
    Subtype: 'Text',
    Rect: [50, 700, 74, 724],
    IRT: strike2Ref,
    T: PDFString.of('Bob'),
    Contents: PDFString.of('Also double-check notation.'),
  }));

  for (const ref of [strike1Ref, reply1Ref, strike2Ref, reply2Ref]) page.node.addAnnot(ref);

  const extracted = await extractPdfAnnotations(await doc.save());
  assert.equal(extracted.length, 2);

  const [del1, del2] = extracted;
  assert.equal(del1.kind, 'delete');
  assert.equal(del1.sourceId, 'del-1');
  assert.equal(del1.comment, '');
  assert.equal(del1.strikeoutReplies, 'Sue: Agreed!');

  assert.equal(del2.kind, 'delete');
  assert.equal(del2.externalId, 'ext-strike-2');
  assert.equal(del2.comment, 'concise phrasing');
  assert.equal(del2.strikeoutReplies, 'Bob: Also double-check notation.');

  // Verify the exact prompt produced by src/notes.ts when StrikeOut notes and their
  // separate reply notes are saved by the importer.
  const promptNotes = extracted.flatMap((item, i) => [
    {
      id: `n-${i}`,
      projectId: 'p',
      key: 'k',
      page: item.page,
      rect: item.rect,
      rects: item.rects,
      ...(item.kind ? { kind: item.kind } : {}),
      comment: item.comment,
      quote: 'old wording',
      source: null,
      createdAt: i * 2 + 1,
    },
    ...(item.strikeoutReplies ? [{
      id: `n-${i}-reply`,
      projectId: 'p',
      key: 'k',
      page: item.page,
      rect: item.rect,
      rects: item.rects,
      comment: item.strikeoutReplies,
      quote: 'old wording',
      source: null,
      createdAt: i * 2 + 2,
    }] : []),
  ]);
  const prompt = notesInstructions(promptNotes);
  assert.ok(!prompt.includes('Replace the marked text with: Sue: Agreed!'), 'replies must never become replacement text');
  assert.ok(!prompt.includes('Replace the marked text with: concise phrasing\n   \n   Bob:'), 'replies must never be appended to replacement text');
  assert.ok(prompt.includes('Note: Delete the marked text.'));
  assert.ok(prompt.includes('Note: Sue: Agreed!'));
  assert.ok(prompt.includes('Note: Replace the marked text with: concise phrasing'));
  assert.ok(prompt.includes('Note: Bob: Also double-check notation.'));

  // Re-exporting a strikeout together with its linked reply note emits the reply as an
  // ISO 32000 /Text /IRT annotation on the parent /StrikeOut so re-extraction stays structured.
  const baseDoc = await PDFDocument.create();
  baseDoc.addPage([500, 1000]);
  const reexported = await annotatePdf(await baseDoc.save(), [
    { id: 'del-1', page: 0, rect: [0.1, 0.18, 0.5, 0.2], rects: [[0.1, 0.18, 0.5, 0.2]], kind: 'delete', strike: true, comment: '' },
    { id: 'reply-1', page: 0, rect: [0.1, 0.18, 0.5, 0.2], rects: [[0.1, 0.18, 0.5, 0.2]], comment: 'Sue: Agreed!', replyTo: 'del-1' },
  ]);
  const reextracted = await extractPdfAnnotations(reexported);
  assert.equal(reextracted.length, 1);
  assert.equal(reextracted[0].sourceId, 'del-1');
  assert.equal(reextracted[0].kind, 'delete');
  assert.equal(reextracted[0].comment, '');
  assert.equal(reextracted[0].strikeoutReplies, 'Sue: Agreed!');
});
