import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { scopePdfViewerStyles } from '../src/web/pdf-viewer-styles.ts';

test('pdf.js styles are contained by selector prefix, never @scope', () => {
  const scoped = scopePdfViewerStyles(`
:root { --x: light-dark(#000, #fff); color-scheme: light dark; }
.pdfViewer .page { position: relative; &:hover { outline: none; } }
.secondaryButton, .primaryButton > span { color: red; }
@media (prefers-color-scheme: dark) { :root { --x: #fff; } .dialog { color: #fff; } }
.textLayer :is(span, br) { position: absolute; }
`);
  assert.ok(!scoped.includes('@scope'));
  assert.ok(!scoped.includes('color-scheme: light dark'));
  assert.match(scoped, /\.pdf-view\s*\{ --x:/);
  assert.match(scoped, /\.pdf-view \.pdfViewer \.page\s*\{ position: relative; &:hover/);
  assert.match(scoped, /\.pdf-view \.secondaryButton, \.pdf-view \.primaryButton > span/);
  assert.match(scoped, /@media \(prefers-color-scheme: dark\) \{ \.pdf-view\s*\{ --x: #fff; \} \.pdf-view \.dialog\s*\{/);
  assert.match(scoped, /\.pdf-view \.textLayer :is\(span, br\)/);
});

test('the shipped pdf.js stylesheet scopes cleanly and keeps page geometry', () => {
  const css = fs.readFileSync(new URL('../node_modules/pdfjs-dist/legacy/web/pdf_viewer.css', import.meta.url), 'utf8');
  const scoped = scopePdfViewerStyles(css);
  assert.ok(!scoped.includes('@scope'));
  // The rule the note layer's positioning depends on must survive, prefixed.
  assert.match(scoped, /\.pdf-view \.pdfViewer \.page\s*\{[^}]*position: relative/);
  assert.match(scoped, /\.pdf-view \.textLayer\s*\{/);
});
