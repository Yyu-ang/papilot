import assert from 'node:assert/strict';
import test from 'node:test';
import {
  BALANCED_HTML_READING_WIDTH, DEFAULT_HTML_READING_WIDTH, HTML_READING_WIDTH_PRESETS, MAX_HTML_READING_WIDTH, MIN_HTML_READING_WIDTH,
  applyHtmlReadingWidth, htmlReadingColumnCss, htmlReadingWidthFromDrag, parseHtmlReadingWidth,
} from '../src/web/reading-width.ts';

test('HTML reading width preserves the current narrow default and safely parses persisted values', () => {
  assert.equal(DEFAULT_HTML_READING_WIDTH, 44);
  assert.deepEqual(HTML_READING_WIDTH_PRESETS.map(preset => preset.value), ['full', BALANCED_HTML_READING_WIDTH, 44]);
  assert.equal(parseHtmlReadingWidth(null), 44);
  for (const value of ['', '   ', 'invalid', 'NaN', 'Infinity', '-Infinity']) assert.equal(parseHtmlReadingWidth(value), 44);
  assert.equal(parseHtmlReadingWidth('full'), 'full');
  assert.equal(parseHtmlReadingWidth(' 64 '), 64);
  assert.equal(parseHtmlReadingWidth('63.6'), 64);
  assert.equal(parseHtmlReadingWidth('-10'), MIN_HTML_READING_WIDTH);
  assert.equal(parseHtmlReadingWidth('9999'), MAX_HTML_READING_WIDTH);
});

test('HTML reading width is a bounded maximum, not a fixed mobile width', () => {
  assert.equal(htmlReadingColumnCss(44), '44rem');
  assert.equal(htmlReadingColumnCss('full'), '100%');
  const properties = new Map<string, string>();
  const doc = { documentElement: { style: { setProperty: (key: string, value: string) => properties.set(key, value) } } } as unknown as Document;
  applyHtmlReadingWidth(doc, 64);
  assert.equal(properties.get('--papilot-column'), '64rem');
  applyHtmlReadingWidth(doc, 'full');
  assert.equal(properties.get('--papilot-column'), 'none');
});

test('both drag directions share bounded full-width and rem calculations', () => {
  // Either inward edge can enter full width; dragging its partner inward then
  // reduces that boundary into a finite maximum width.
  assert.equal(htmlReadingWidthFromDrag(704, 1200, 496, 16), 'full');
  assert.equal(htmlReadingWidthFromDrag(1200, 1200, -256, 16), 59);
  assert.equal(htmlReadingWidthFromDrag(704, 390, -1000, 16), MIN_HTML_READING_WIDTH);
  assert.equal(htmlReadingWidthFromDrag(704, 704, 0, 16), 'full');
  // Phones can narrow below the viewport width instead of being stuck at full width.
  assert.equal(htmlReadingWidthFromDrag(390, 390, -120, 16), 17);
  assert.equal(htmlReadingWidthFromDrag(704, 1200, 0, 0), DEFAULT_HTML_READING_WIDTH);
});
