import test from 'node:test';
import assert from 'node:assert/strict';
import { diffSegments, needsSourceDiff, rawDiffSegments, readableSource } from '../src/web/html-change-cards.ts';

test('word diff marks removed and added words in one passage', () => {
  const segments = diffSegments('The performance is good.', 'The error drops by 12 percent.');
  assert.ok(segments.some(segment => segment.removed && segment.text.includes('performance')));
  assert.ok(segments.some(segment => segment.added && segment.text.includes('error')));
  assert.equal(segments.filter(segment => !segment.removed).map(segment => segment.text).join(''), 'The error drops by 12 percent.');
  assert.deepEqual(diffSegments('', 'New paragraph.'), [{ text: 'New paragraph.', added: true }]);
  assert.deepEqual(diffSegments('Old paragraph.', ''), [{ text: 'Old paragraph.', removed: true }]);
});

test('readable source drops command names and comments', () => {
  assert.equal(readableSource('See \\textbf{Figure 1} % note\nand $x^2$.'), 'See Figure 1 and x^2.');
});

test('changes that readable prose hides are marked for a raw source diff', () => {
  assert.equal(needsSourceDiff('\\alpha', '\\beta'), true, 'a command rename cannot disappear behind prose');
  assert.equal(needsSourceDiff('\\textbf{Result}', '\\textit{Result}'), true);
  assert.equal(needsSourceDiff('The value is $x^2$.', 'The value is $x^3$.'), true, 'formulas keep their source diff');
  assert.equal(needsSourceDiff('Text % old note', 'Text % new note'), true, 'comment edits are not hidden');
  assert.equal(needsSourceDiff('One paragraph.', 'One paragraph.', { truncated: true }), true);
  assert.equal(needsSourceDiff('', '', { kind: 'binary' }), true);
  assert.equal(needsSourceDiff('Same text.', 'Same text.'), false);
  assert.equal(needsSourceDiff('The method is good.', 'The method is fast.'), false);
});

test('raw source diff keeps command names and whitespace changes', () => {
  const segments = rawDiffSegments('\\alpha + 1\\n', '\\beta + 1\\n');
  const removed = segments.filter(segment => segment.removed).map(segment => segment.text).join('');
  const added = segments.filter(segment => segment.added).map(segment => segment.text).join('');
  assert.match(removed, /\\alpha/);
  assert.match(added, /\\beta/);
  assert.deepEqual(rawDiffSegments('same', 'same'), []);
});
