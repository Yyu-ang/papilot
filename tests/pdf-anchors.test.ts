import test from 'node:test';
import assert from 'node:assert/strict';
import { migrateHtmlAnchors, readPdfAnchors, savePdfAnchors } from '../src/web/pdf-anchors.ts';
import { browserStorage } from '../src/web/storage.ts';

test('the shared anchor list keeps PDF, HTML and source-only places, and drops unusable entries', () => {
  const place = 'pdf:shared-test';
  savePdfAnchors(place, [
    { id: 'pdf', name: 'From the PDF', page: 3, left: 72, top: 144, fraction: 0.2,
      source: { file: 'main.tex', lines: [10, 12], revision: 'a'.repeat(64), quote: 'Words.' }, key: 'build-1' },
    { id: 'html', name: 'From the HTML', fraction: 0.55,
      source: { file: 'sections/intro.tex', lines: [4, 6], kind: 'para', quote: 'More words.' } },
    { id: 'fraction', name: 'Fraction only', fraction: 1.4 },
  ]);
  assert.deepEqual(readPdfAnchors(place), [
    { id: 'pdf', name: 'From the PDF', page: 3, left: 72, top: 144,
      source: { file: 'main.tex', lines: [10, 12], revision: 'a'.repeat(64), quote: 'Words.' },
      key: 'build-1', fraction: 0.2 },
    { id: 'html', name: 'From the HTML',
      source: { file: 'sections/intro.tex', lines: [4, 6], quote: 'More words.', kind: 'para' },
      fraction: 0.55 },
    { id: 'fraction', name: 'Fraction only', fraction: 1 },
  ]);

  browserStorage.setItem('papilot:pdf-anchors:' + place, JSON.stringify([
    { id: 'nowhere', name: 'No place at all' },
    { id: 'bad-source', name: 'Bad revision', fraction: 0.1,
      source: { file: 'main.tex', lines: [1, 2], revision: 'not-a-hash' } },
    { id: 'half-position', name: 'Half a position', page: 2, fraction: 0.3 },
    { id: 'half-position', name: 'Duplicate id', fraction: 0.4 },
    { id: '', name: 'No id', fraction: 0.5 },
    { id: 'unnamed', name: '  ', fraction: 0.6 },
  ]));
  assert.deepEqual(readPdfAnchors(place), [
    { id: 'bad-source', name: 'Bad revision', fraction: 0.1 },
    { id: 'half-position', name: 'Half a position', fraction: 0.3 },
  ], 'a broken source or position is stripped, not fatal to the anchor');
  savePdfAnchors(place, []);
  assert.deepEqual(readPdfAnchors(place), []);
});

test('bookmarks from the HTML-only list migrate into the shared list once, without losing any', () => {
  const place = 'pdf:migration-test:main.tex', project = 'migration-test';
  savePdfAnchors(place, [{ id: 'kept', name: 'Already shared', page: 1, left: 0, top: 0 }]);
  browserStorage.setItem('papilot:html-anchors:' + project, JSON.stringify([
    { id: 'kept', name: 'Same id as a shared anchor', fraction: 0.25 },
    { id: 'bound', name: 'Bound passage', fraction: 0.5,
      source: { file: 'main.tex', lines: [20, 24], kind: 'heading' } },
    { name: 'No id', fraction: 0.75 },
    { id: 'broken', name: 'No fraction' },
  ]));
  const migrated = migrateHtmlAnchors(place, project);
  assert.equal(migrated.length, 4, 'the shared anchor and every usable bookmark survive');
  assert.equal(migrated[0]!.name, 'Already shared', 'an id already in the shared list wins');
  assert.deepEqual(migrated.find(anchor => anchor.id === 'bound'),
    { id: 'bound', name: 'Bound passage', fraction: 0.5, source: { file: 'main.tex', lines: [20, 24], kind: 'heading' } });
  assert.equal(browserStorage.getItem('papilot:html-anchors:' + project), null, 'the old list is retired');
  assert.deepEqual(migrateHtmlAnchors(place, project), migrated, 'migration runs once');
  assert.deepEqual(readPdfAnchors(place), migrated, 'the PDF view reads the migrated list');
  savePdfAnchors(place, []);
});
