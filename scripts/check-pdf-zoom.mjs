// Phone-width opening is unconditionally fit-width: any persisted zoom
// (numeric pinch, page-fit/page-height/auto preset, garbage from an older
// build) must not reopen a phone reader on a cropped page, where the zoom
// controls are hidden. Desktop keeps its stored zoom.
import assert from 'node:assert/strict';
import { pdfZoom, pdfEffectiveWidth } from '../engine/src/web/pdf-reader.ts';

for (const width of [360, 390, 412, 430, 760]) {
  for (const stored of ['1', '2.5', 1, 0.85, 'page-fit', 'page-height', 'auto', 'banana', '', null, undefined]) {
    assert.equal(pdfZoom(stored, width), 'page-width', `stored ${stored} restored at ${width}px`);
  }
}
assert.equal(pdfZoom('1', 1280), '1');
assert.equal(pdfZoom(1.25, 1280), '1.25');
assert.equal(pdfZoom('page-fit', 1280), 'page-fit');
assert.equal(pdfZoom('auto', 1280), 'auto');
assert.equal(pdfZoom('banana', 1280), 'page-width');
assert.equal(pdfZoom(null, 1280), 'page-width');
// Effective width: narrowest positive measurement wins, so a container
// measured pre-layout (0 or desktop-like) cannot defeat the phone check.
assert.equal(pdfEffectiveWidth(0, 412), 412);
assert.equal(pdfEffectiveWidth(1280, 412), 412);
assert.equal(pdfEffectiveWidth(390, 412, 390), 390);
assert.equal(pdfEffectiveWidth(0, undefined, null), undefined);
assert.equal(pdfZoom('1', pdfEffectiveWidth(1280, 412)), 'page-width');
console.log('check-pdf-zoom: ok');
