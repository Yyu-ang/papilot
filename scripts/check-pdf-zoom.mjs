// A numeric zoom persisted by pinch (or an older build) must not reopen a
// phone-width reader on a cropped page: the zoom controls are hidden there,
// so there would be no way back to fit-width. Desktop keeps numeric zooms.
import assert from 'node:assert/strict';
import { pdfZoom } from '../engine/src/web/pdf-reader.ts';

for (const width of [360, 390, 412, 430, 760]) {
  assert.equal(pdfZoom('1', width), 'page-width', `numeric zoom restored at ${width}px`);
  assert.equal(pdfZoom('2.5', width), 'page-width', `numeric zoom restored at ${width}px`);
  assert.equal(pdfZoom('page-fit', width), 'page-fit');
  assert.equal(pdfZoom('page-width', width), 'page-width');
}
assert.equal(pdfZoom('1', 1280), '1');
assert.equal(pdfZoom('1.25', 761), '1.25');
assert.equal(pdfZoom('banana', 390), 'page-width');
assert.equal(pdfZoom('banana', 1280), 'page-width');
assert.equal(pdfZoom(null, 390), 'page-width');
assert.equal(pdfZoom(undefined), 'page-width');
console.log('check-pdf-zoom: ok');
