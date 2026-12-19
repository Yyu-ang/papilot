import test from 'node:test';
import assert from 'node:assert/strict';
import { diffSegments, readableSource } from '../src/web/html-change-cards.ts';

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
