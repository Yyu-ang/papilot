import test from 'node:test';
import assert from 'node:assert/strict';
import { findInSegments, type FindSegment } from '../src/web/html-find.ts';

const seg = (text: string, breakBefore = false): FindSegment => ({ text, breakBefore });

test('find reads across inline elements and into formulas as one stream', () => {
  // "The desktop workspace offers three views, <em>Review</em>, …" with an
  // inline formula whose operator name is its own MathML text node.
  const segments = [
    seg('The desktop workspace offers three views, '), seg('Review'), seg(', and the spread '),
    seg('Var'), seg('('), seg('\u03b5'), seg('k'), seg(')'), seg(' grows.'),
    seg('A second paragraph mentions Var in prose.', true),
  ];
  assert.deepEqual(findInSegments(segments, 'views, Review'),
    [{ startSegment: 0, startOffset: 35, endSegment: 1, endOffset: 6 }],
    'a phrase split by emphasis still matches');
  assert.equal(findInSegments(segments, 'Var').length, 2,
    'the formula operator and the prose word both count');
  assert.deepEqual(findInSegments(segments, 'spread Var'),
    [{ startSegment: 2, startOffset: 10, endSegment: 3, endOffset: 3 }],
    'a phrase running into a formula matches');
  assert.equal(findInSegments(segments, 'grows. A second').length, 1,
    'query whitespace matches a block break');
  assert.equal(findInSegments(segments, 'grows.A').length, 0,
    'a block break is not silently glued together');
});

test('find folds the renderings\' character differences', () => {
  const segments = [
    seg('The \ufb01rst result\u00a0holds for x \u2212 y and f\u2061(x) with the author\u2019s note.'),
  ];
  assert.equal(findInSegments(segments, 'first').length, 1, 'ligatures expand');
  assert.equal(findInSegments(segments, 'result holds').length, 1, 'a non-breaking space is a space');
  assert.equal(findInSegments(segments, 'x - y').length, 1, 'the printed minus answers to a hyphen');
  assert.equal(findInSegments(segments, 'f(x)').length, 1, 'invisible math operators vanish');
  assert.equal(findInSegments(segments, "author's").length, 1, 'curly quotes fold');
  assert.deepEqual(findInSegments(segments, 'first'),
    [{ startSegment: 0, startOffset: 4, endSegment: 0, endOffset: 8 }],
    'offsets stay in the original text');
  assert.equal(findInSegments(segments, '  ').length, 0);
  assert.equal(findInSegments(segments, 'absent').length, 0);
});
