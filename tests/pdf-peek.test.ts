import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import { degrees, PDFDocument, PDFName, PDFNumber, PDFString } from 'pdf-lib';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { continuesCitation } from '../src/web/pdf-citation.ts';
import { citationEnd, pdfPeekRegion, resolvePdfDestination } from '../src/web/pdf-destination.ts';
import { cropDocument, fullPageViewport } from '../src/web/pdf-crop.ts';

function box(left: number, right: number, top = 0, height = 10) {
  return { left, right, width: right - left, top, bottom: top + height, height };
}

test('only author-year separators join adjacent links in the same PDF text span', () => {
  for (const margin of [0, 1]) {
    for (const separator of [' (', ' [', ', ', ' ', '). ', '] [', ']. [', '; ', ' a ']) {
      const author = 'Cardelli et al.', text = author + separator + '1985';
      const bounds = (start: number, end: number) => box(start * 3, end * 3);
      const spans = [{ text, rect: bounds(0, text.length), bounds }];
      const a = box(0, author.length * 3 + margin);
      const b = box((author.length + separator.length) * 3 - margin, text.length * 3);
      assert.equal(continuesCitation(a, b, { spans, width: 595 }), [' (', ' [', ', ', ' '].includes(separator), text);
    }
  }
});

test('a period straddling the author link belongs to it, a period after the link separates citations', () => {
  for (const author of ['Cardelli et al', 'Smith et al', 'Cardelli']) {
    const abbreviation = author.endsWith('et al');
    const text = author + (abbreviation ? '. (1985)' : '. Cardelli');
    const bounds = (start: number, end: number) => box(start * 3, end * 3);
    const spans = [{ text, rect: bounds(0, text.length), bounds }];
    const a = box(0, author.length * 3 + (abbreviation ? 0.5 : 0));
    const b = bounds(author.length + (abbreviation ? 3 : 2), text.length);
    assert.equal(continuesCitation(a, b, { spans, width: 595 }), abbreviation, text);
  }
});

test('a square bracket can open a wrapped year on either line, but a closing bracket ends the citation', () => {
  for (const [first, second, join] of [['Wegner [', '1985]', true], ['Wegner', '[1985]', true], ['1]', '[1]', false]] as const) {
    const spans = [
      { text: first, rect: box(0, first.endsWith('Wegner') ? 150 : 154) },
      { text: second, rect: box(second.startsWith('[') ? 0 : 4, 28, 12) },
    ].map(span => ({ ...span, bounds: () => span.rect }));
    assert.equal(continuesCitation(box(70, 150), box(4, 25, 12), { spans, width: 595 }), join, first + second);
  }
});

test('a narrow hanging citation wraps, but two short indented paragraphs stay separate', () => {
  for (const margin of [0, 1]) {
    for (const narrow of [false, true]) {
      const end = narrow ? 150 : 72, indent = narrow ? 20 : 15;
      const a = box(narrow ? 95 : 38, end + margin, -margin, 10 + 2 * margin);
      const b = box(indent - margin, indent + 34 + margin, 12 - margin, 10 + 2 * margin);
      const spans = [
        { text: narrow ? 'See the results of Cardelli and' : 'See also Wegner', rect: box(0, end) },
        { text: narrow ? 'Wegner (1985) in their paper.' : 'Cardelli', rect: box(indent, narrow ? 150 : 49, 12) },
      ].map(span => ({ ...span, bounds: () => span.rect }));
      assert.equal(continuesCitation(a, b, { spans, width: 595 }), narrow);
    }
  }
});

test('peek resolves real named/explicit PDF destinations and rejects unavailable pages', async () => {
  const source = await PDFDocument.load(fs.readFileSync('tests/fixtures/outline.pdf'));
  source.catalog.set(PDFName.of('Names'), source.context.obj({ Dests: { Names: [PDFString.of('equation'), [source.getPage(1).ref, 'XYZ', 70, 400, null]] } }));
  const bytes = await source.save();
  const task = getDocument({ data: bytes, useSystemFonts: true });
  try {
    const document = await task.promise;
    const destinations = await document.getDestinations();
    assert.ok(destinations.size);
    for (const [name, explicit] of destinations.entries()) {
      assert.deepEqual(await resolvePdfDestination(document, name), await resolvePdfDestination(document, explicit));
      assert.ok((await resolvePdfDestination(document, name))!.pageNumber > 0);
    }
    assert.equal(await resolvePdfDestination(document, 'missing-reference'), null);
    for (const page of [-1, document.numPages, 1.5, null, '1']) assert.equal(await resolvePdfDestination(document, [page, { name: 'Fit' }]), null);
    assert.equal((await resolvePdfDestination(document, [0, { name: 'Fit' }]))?.pageNumber, 1);
  } finally { await task.destroy(); }
});

test('citation anchors on the baseline keep the first line visible without ink from the next entry', async () => {
  const source = await PDFDocument.create(), sheet = source.addPage();
  sheet.drawText('First author', { x: 70, y: 180, size: 11 });
  sheet.drawText('Second author', { x: 70, y: 164, size: 11 });
  const names = [
    PDFString.of('cite.first'), [sheet.ref, 'XYZ', 70, 180, null],
    PDFString.of('cite.second'), [sheet.ref, 'XYZ', 70, 164, null],
  ];
  source.catalog.set(PDFName.of('Names'), source.context.obj({ Dests: { Names: names } }));
  const task = getDocument({ data: await source.save(), useSystemFonts: true });
  try {
    const pdf = await task.promise, page = await pdf.getPage(1);
    const destination = (await pdf.getDestination('cite.first'))!;
    const end = await citationEnd(pdf, page, 'cite.first', destination);
    assert.equal(end, 164);
    const region = pdfPeekRegion(page, destination, 558, 330, await page.getTextContent(), end);
    const row = (y: number) => region.viewport.convertToViewportPoint(70, y)[1];
    assert.ok(region.top <= row(191), 'the full height above the first baseline fits');
    assert.ok(region.top + region.height >= row(177), 'the descenders fit');
    assert.ok(region.top + region.height <= row(175), 'the next entry starts outside the preview');
  } finally { await task.destroy(); }
});

test('a final citation fits its lines without the preceding entry or page footer', async () => {
  const source = await PDFDocument.create();
  const first = source.addPage(), second = source.addPage();
  first.drawText('Earlier entry', { x: 70, y: 144, size: 11 });
  first.drawText('Author, Year. Title of the cited paper.', { x: 70, y: 116, size: 11 });
  first.drawText('Second line', { x: 82, y: 100, size: 11 });
  first.drawText('19', { x: 280, y: 36, size: 11 });
  const names = [
    PDFString.of('cite.last'), [first.ref, 'XYZ', 70, 132, null],
    PDFString.of('cite.left'), [second.ref, 'XYZ', 70, 132, null],
    PDFString.of('cite.right'), [second.ref, 'XYZ', 310, 132, null],
  ];
  source.catalog.set(PDFName.of('Names'), source.context.obj({ Dests: { Names: names } }));
  const task = getDocument({ data: await source.save(), useSystemFonts: true });
  try {
    const pdf = await task.promise, page = await pdf.getPage(1);
    const destination = (await pdf.getDestination('cite.last'))!;
    const end = await citationEnd(pdf, page, 'cite.last', destination);
    assert.equal(end, 0);
    const region = pdfPeekRegion(page, destination, 210, 330, await page.getTextContent(), end);
    const inside = (baseline: number) => {
      const [, y] = region.viewport.convertToViewportPoint(70, baseline);
      return region.top <= y && y < region.top + region.height;
    };
    assert.deepEqual([144, 116, 100, 36].map(inside), [false, true, true, false]);
    assert.equal(await citationEnd(pdf, page, 'figure.1', destination), undefined);
    const mixed = await pdf.getPage(2), left = (await pdf.getDestination('cite.left'))!;
    const ambiguous = await citationEnd(pdf, mixed, 'cite.left', left);
    assert.equal(ambiguous, null);
    assert.equal(pdfPeekRegion(mixed, left, 558, 330, await mixed.getTextContent(), ambiguous).height, 330);
  } finally { await task.destroy(); }
});

test('a column of prose beside a bibliography keeps the general preview at reading size', async () => {
  for (const layout of ['left', 'right', 'section', 'large', 'short', 'mixed', 'left-section']) {
    const right = !layout.startsWith('left');
    const source = await PDFDocument.create(), sheet = source.addPage([600, 800]);
    const x = right ? 300 : 55, other = right ? 55 : 300;
    sheet.drawText('A spanning title across both columns of the paper', { x: 55, y: 580, size: 18 });
    sheet.drawText('References', { x, y: 540, size: 16 });
    for (const y of layout === 'short' ? [440, 426] : [540, 526, 440, 426]) sheet.drawText('Body text in the neighboring column extends far.', { x: other, y, size: 11 });
    if (layout === 'large' || layout.endsWith('section')) {
      sheet.drawText('Body heading', { x: other, y: 497, size: 16 });
    } else {
      for (const y of [510, 496, 482]) sheet.drawText(layout === 'short' ? 'Body' : 'Body text in the neighboring column.', { x: other, y, size: 11 });
    }
    sheet.drawText('[1] First author', { x, y: 508, size: 11 });
    if (layout !== 'short') {
      sheet.drawText('Continuation', { x: x + 20, y: 494, size: 11 });
      sheet.drawText('Last line', { x: x + 20, y: 482, size: 11 });
    }
    sheet.drawText('[2] Second author', { x, y: 465, size: 11 });
    const names = [
      PDFString.of('cite.first'), [sheet.ref, 'XYZ', x, 520, null],
      PDFString.of('cite.second'), [sheet.ref, 'XYZ', x, 478, null],
    ];
    if (layout === 'mixed') names.push(PDFString.of('cite.other'), [sheet.ref, 'XYZ', other, 520, null]);
    if (layout.endsWith('section')) names.push(PDFString.of('section.1'), [sheet.ref, 'XYZ', other, 503, null]);
    source.catalog.set(PDFName.of('Names'), source.context.obj({ Dests: { Names: names } }));
    const task = getDocument({ data: await source.save(), useSystemFonts: true });
    try {
      const pdf = await task.promise, page = await pdf.getPage(1);
      const dest = (await pdf.getDestination('cite.first'))!, text = await page.getTextContent();
      const end = await citationEnd(pdf, page, 'cite.first', dest);
      const region = pdfPeekRegion(page, dest, 558, 330, text, end);
      assert.equal(region.height, 330, layout);
      assert.equal(region.viewport.scale, 96 / 72);
      const visible = text.items.filter(item => {
        if (!('str' in item) || item.str.startsWith('A spanning')) return false;
        const [left] = region.viewport.convertToViewportPoint(item.transform[4], item.transform[5]);
        return left < region.left + region.width && left + item.width * region.viewport.scale > region.left;
      }).map(item => 'str' in item && item.str).join(' ');
      assert.match(visible, layout === 'short' ? /First author/ : /First author.*Continuation.*Last line/, layout);
      assert.doesNotMatch(visible, /Body/, layout);
    } finally { await task.destroy(); }
  }
});

function run(x: number, y: number, width: number) {
  return { str: 'text', transform: [10, 0, 0, 10, x, y], width, height: 10, dir: 'ltr', fontName: 'fixture', hasEOL: true };
}

test('natbib anchors before the gutter select the entire right entry even beside short or fragmented lines', async () => {
  const source = await PDFDocument.create();
  source.addPage([595, 842]);
  const task = getDocument({ data: await source.save(), useSystemFonts: true });
  try {
    const page = await (await task.promise).getPage(1);
    const entry = [run(302, 500, 220), run(312, 488, 29)];
    for (const left of [
      [run(72, 500, 220), run(72, 488, 220)],
      [run(72, 500, 43), run(72, 488, 52)],
      [500, 488].flatMap(y => Array.from({ length: 20 }, (_, i) => run(72 + i * 11, y, 8))),
    ]) {
      const text = { items: [...left, ...entry], styles: {}, lang: null };
      const dest = [0, { name: 'XYZ' }, 282, 512];
      const region = pdfPeekRegion(page, dest, 372, 324, text, null);
      const start = region.left / region.viewport.scale, stop = (region.left + region.width) / region.viewport.scale;
      assert.ok(left.every(run => run.transform[4] + run.width <= start), 'the neighboring column is excluded');
      assert.ok(entry.every(run => run.transform[4] >= start && run.transform[4] + run.width <= stop), 'both lines fit');
    }
  } finally { await task.destroy(); }
});

test('citation margins identify short columns, a nearby title and the middle of three narrow columns', async () => {
  const source = await PDFDocument.create();
  source.addPage([595, 842]);
  const task = getDocument({ data: await source.save(), useSystemFonts: true });
  try {
    const page = await (await task.promise).getPage(1);
    const check = (items: ReturnType<typeof run>[], anchor: number, low: number, high: number, end: number | null = null) => {
      const dest = [0, { name: 'XYZ' }, anchor, 512];
      const region = pdfPeekRegion(page, dest, 558, 330, { items, styles: {}, lang: null }, end);
      const start = region.left / region.viewport.scale, stop = (region.left + region.width) / region.viewport.scale;
      assert.ok(start >= low && stop <= high, JSON.stringify({ start, stop, low, high }));
      for (const item of items) {
        const x = item.transform[4];
        if (x >= low && x + item.width <= high) assert.ok(start <= x && stop >= x + item.width);
      }
      assert.equal(region.height, 330);
    };
    const left = [run(72, 500, 220), run(82, 488, 180)];
    for (const right of [
      [run(302, 500, 90)],
      [run(302, 500, 90), run(312, 488, 52)],
      [run(302, 500, 220), run(312, 488, 140), run(130, 518, 330)],
      [run(302, 500, 220), run(312, 488, 140), run(263, 518, 69), run(291, 460, 13)],
      // Multi-run centered title (math/italics) and twoside shifted text area.
      [run(302, 500, 220), run(312, 488, 140), run(244, 518, 22), run(268, 518, 8), run(277, 518, 70)],
    ]) {
      check([...left, ...right], 52, 0, 302);
      check([...left, ...right], 282, 292, 595);
    }
    // Twoside shifts the text area away from the physical page center, even with a short right entry or 2-line title.
    for (const right of [
      [run(332, 500, 220), run(342, 488, 140), run(293, 518, 69)],
      [run(332, 500, 90), run(293, 518, 69)],
      [run(332, 500, 90), run(272, 530, 110), run(274, 518, 106)],
    ]) {
      check([run(102, 500, 220), run(112, 488, 180), ...right], 82, 0, 332);
      check([run(102, 500, 220), run(112, 488, 180), ...right], 312, 322, 595);
    }
    check([...left, ...Array.from({ length: 5 }, (_, i) => run(302, 500 - 12 * i, 45 + i * 5))], 52, 0, 302, 0);
    const prose = [540, 520, 500, 480, 460].map(y => run(302, y, 55));
    check([...left, ...prose], 52, 0, 302, 0);
    check([...left, run(82, 465, 100), ...[502, 490, 478].map(y => run(302, y, 55))], 52, 0, 302, 0);
    const three = [125, 243, 361].flatMap(x => [run(x, 500, 108), run(x + 10, 488, 55)]);
    check(three, 218, 233, 361);
  } finally { await task.destroy(); }
});

test('single-column citations retain URLs, right-aligned dates, table cells and wide hanging labels', async () => {
  for (const layout of ['url', 'date', 'table', 'label', 'urls', 'equal-urls', 'tight-urls', 'sparse', 'ragged', 'cells', 'three-cells', 'wrapped-cells', 'spanning']) {
    const source = await PDFDocument.create(), sheet = source.addPage([600, 800]);
    const anchor = layout === 'label' ? 260 : 130;
    if (layout === 'label') sheet.drawText('[Cardelli & Wegner 1985]', { x: 130, y: 510, size: 10 });
    sheet.drawText('Ada Reader. Some text.', { x: anchor, y: 510, size: 10 });
    if (layout === 'url') {
      sheet.drawText('https://example.com/', { x: 364, y: 510, size: 10 });
      sheet.drawText('abcdefghijklmnopqrstuvwxyz More.', { x: 145, y: 498, size: 10 });
    }
    if (layout === 'tight-urls') {
      for (const [i, suffix] of ['123', '456', '789'].entries()) {
        const y = 510 - 12 * i;
        if (i) sheet.drawText('More text.', { x: 130, y, size: 10 });
        sheet.drawText('https://example.org/article/' + suffix, { x: 305, y, size: 10 });
      }
    } else if (layout.endsWith('urls')) {
      const equal = layout === 'equal-urls';
      sheet.drawText(equal ? 'https://example.org/article/123' : 'https://example.org/one', { x: equal ? 305 : 342, y: 510, size: 12 });
      sheet.drawText(equal ? 'https://example.org/article/456' : 'https://example.org/twenty-nine', { x: 305, y: 470, size: 12 });
    }
    if (layout === 'sparse' || layout === 'ragged') {
      for (let i = 0; i < 3; i++) {
        const ragged = layout === 'ragged';
        sheet.drawText('https://example.org/' + 'a'.repeat(ragged ? 4 * i : 8), {
          x: ragged ? 353 - 24 * i : 305, y: 510 - i * (ragged ? 12 : 20), size: 11,
        });
      }
    }
    if (layout.endsWith('cells') || layout === 'spanning') {
      if (layout === 'wrapped-cells') {
        sheet.drawText('University of London,', { x: 305, y: 510, size: 10 });
        sheet.drawText('United Kingdom', { x: 305, y: 498, size: 10 });
        sheet.drawText('Volume one', { x: 130, y: 486, size: 10 });
        sheet.drawText('Proceedings of the International', { x: 305, y: 486, size: 10 });
        sheet.drawText('Conference on Computing', { x: 305, y: 474, size: 10 });
        sheet.drawText('Volume two', { x: 130, y: 462, size: 10 });
        sheet.drawText('Proceedings of the', { x: 305, y: 462, size: 10 });
        sheet.drawText('International Conference on', { x: 305, y: 450, size: 10 });
        sheet.drawText('the History of Computing', { x: 305, y: 438, size: 10 });
      } else {
        sheet.drawText('Volume one', { x: 130, y: 498, size: 10 });
        sheet.drawText('University of London, United Kingdom', { x: 305, y: 510, size: 10 });
        sheet.drawText(layout === 'spanning' ? 'Proceedings Series, London, England' : 'Proceedings Series', { x: 305, y: 498, size: 10 });
        if (layout === 'three-cells') {
          sheet.drawText('Volume two', { x: 130, y: 486, size: 10 });
          sheet.drawText('Proceedings Series II', { x: 305, y: 486, size: 10 });
        }
        if (layout === 'spanning') sheet.drawText('This full-width bibliography line crosses the space between both cells.', { x: 130, y: 486, size: 10 });
      }
    }
    if (layout === 'date' || layout === 'table') sheet.drawText('2025.', { x: 450, y: 510, size: 10 });
    if (layout === 'table') {
      sheet.drawText('Title and subtitle.', { x: 130, y: 498, size: 10 });
      sheet.drawText('Vol. 10', { x: 444, y: 498, size: 10 });
    }
    if (layout === 'label') sheet.drawText('[Another author 1990]', { x: 130, y: 470, size: 10 });
    sheet.drawText('Another entry', { x: anchor, y: layout === 'wrapped-cells' ? 422 : 470, size: 10 });
    const task = getDocument({ data: await source.save(), useSystemFonts: true });
    try {
      const pdf = await task.promise, page = await pdf.getPage(1), text = await page.getTextContent();
      const region = pdfPeekRegion(page, [0, { name: 'XYZ' }, anchor, 520], 372, 324, text, layout === 'wrapped-cells' ? 432 : 480);
      for (const item of text.items) {
        if (!('str' in item) || !item.str.trim()) continue;
        const [x, y] = region.viewport.convertToViewportPoint(item.transform[4], item.transform[5]);
        if (item.transform[5] === (layout === 'wrapped-cells' ? 422 : 470)) assert.ok(y > region.top + region.height, layout);
        else {
          assert.ok(x >= region.left && x + item.width * region.viewport.scale <= region.left + region.width, item.str);
          assert.ok(y >= region.top && y <= region.top + region.height, item.str);
        }
      }
    } finally { await task.destroy(); }
  }
});

test('the final citation keeps hanging labels, scripts and double spacing but stops before the next block', async () => {
  for (const heading of ['appendix.A', 'section*.2', 'larger', 'gap']) {
    const source = await PDFDocument.create(), sheet = source.addPage();
    sheet.drawText('[42]', { x: 48, y: 500, size: 10 });
    sheet.drawText('First author', { x: 70, y: 500, size: 10 });
    sheet.drawText('2', { x: 125, y: 504, size: 7 });
    sheet.drawText('Continuation', { x: 70, y: 480, size: 10 });
    sheet.drawText('i', { x: 130, y: 477, size: 7 });
    sheet.drawText('End.', { x: 70, y: 460, size: 10 });
    const named = heading.includes('.');
    const y = heading === 'gap' ? 430 : 440, size = heading === 'larger' ? 14 : 10;
    const headingX = heading === 'appendix.A' ? 285 : 48;
    sheet.drawText('Proofs', { x: headingX, y, size });
    sheet.drawText('New section', { x: 48, y: y - 16, size: 10 });
    const names = [PDFString.of('cite.last'), [sheet.ref, 'XYZ', 70, 512, null]];
    if (named) names.push(PDFString.of(heading), [sheet.ref, 'XYZ', headingX, 453, null]);
    source.catalog.set(PDFName.of('Names'), source.context.obj({ Dests: { Names: names } }));
    const task = getDocument({ data: await source.save(), useSystemFonts: true });
    try {
      const pdf = await task.promise, page = await pdf.getPage(1);
      const dest = (await pdf.getDestination('cite.last'))!;
      const end = await citationEnd(pdf, page, 'cite.last', dest);
      assert.equal(end, named ? 453 : 0, heading);
      const region = pdfPeekRegion(page, dest, 340, 330, await page.getTextContent(), end);
      const point = (y: number) => region.viewport.convertToViewportPoint(48, y);
      assert.ok(region.left <= point(500)[0] && region.top <= point(511)[1], heading);
      assert.ok(region.top + region.height >= point(457)[1], heading);
      assert.ok(region.top + region.height <= point(y + size)[1], heading);
    } finally { await task.destroy(); }
  }
});

test('peek clips around destinations through rotation, UserUnit, CropBox and reader crops', async () => {
  for (const rotation of [0, 90, 180, 270]) {
    const source = await PDFDocument.load(fs.readFileSync('tests/fixtures/outline.pdf'));
    source.getPage(0).setCropBox(30, 40, 520, 680);
    source.getPage(0).setRotation(degrees(rotation));
    source.getPage(0).node.set(PDFName.of('UserUnit'), PDFNumber.of(2));
    const bytes = await source.save();
    const task = getDocument({ data: bytes, useSystemFonts: true });
    try {
      const document = await task.promise;
      cropDocument(document, () => [0.2, 0.3, 0.8, 0.9]);
      const page = await document.getPage(1);
      for (const destination of [
        [0, { name: 'XYZ' }, 200, 340, null], [0, { name: 'FitH' }, 340],
        [0, { name: 'FitBH' }, 340], [0, { name: 'FitV' }, 200],
        [0, { name: 'FitR' }, 200, 200, 400, 340], [0, { name: 'Fit' }],
        [0, { name: 'XYZ' }, null, null, null], [0, { name: 'XYZ' }, 99999, -9999, null],
      ]) {
        const region = pdfPeekRegion(page, destination, 558, 330);
        assert.equal(region.width, 558);
        assert.ok(region.height <= 330 && region.height > 0);
        assert.ok(region.top >= 0 && region.top + region.height <= region.viewport.height + 1e-6);
        assert.deepEqual(region.viewport.viewBox, fullPageViewport(page, { scale: 1 }).viewBox);
        if (destination[2] === 200 && destination[3] === 340) {
          const [, targetY] = region.viewport.convertToViewportPoint(200, 340);
          assert.ok(targetY >= region.top && targetY <= region.top + region.height, `target stays inside the preview at ${rotation} degrees`);
        }
      }
    } finally { await task.destroy(); }
  }
});

test('a centered table anchor keeps the whole local table inside a narrow preview', async () => {
  const task = getDocument({ data: new Uint8Array(fs.readFileSync('tests/fixtures/outline.pdf')), useSystemFonts: true });
  try {
    const document = await task.promise, page = await document.getPage(1);
    const text = { items: [
      { str: 'Table 1: Measured results', transform: [10, 0, 0, 10, 240, 400], width: 180, height: 10, dir: 'ltr', fontName: 'fixture', hasEOL: true },
      { str: 'Alpha', transform: [10, 0, 0, 10, 240, 380], width: 30, height: 10, dir: 'ltr', fontName: 'fixture', hasEOL: false },
      { str: '98.4', transform: [10, 0, 0, 10, 380, 380], width: 25, height: 10, dir: 'ltr', fontName: 'fixture', hasEOL: true },
    ], styles: {}, lang: null };
    const region = pdfPeekRegion(page, [0, { name: 'XYZ' }, 330, 410, null], 372, 330, text);
    const [left] = region.viewport.convertToViewportPoint(240, 400), [right] = region.viewport.convertToViewportPoint(420, 400);
    assert.ok(left >= region.left + 8, 'the caption and row labels are inside the left edge');
    assert.ok(right <= region.left + region.width - 8, 'the last column fits too');
  } finally { await task.destroy(); }
});
