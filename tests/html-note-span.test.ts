import test from 'node:test';
import assert from 'node:assert/strict';
import { buildNormalized, locateSpan, locateSpanMatch, piecesForSpan, spanFromCaret, spanFromSelection } from '../src/web/html-note-span.ts';
import { readTextSpan } from '../src/shared.ts';

const segments = (...texts: string[]) => texts.map(text => ({ text }));

test('normalized text collapses whitespace and maps back to segments', () => {
  const normalized = buildNormalized(segments('  The  segment ', '\n lining\tbehaves  '));
  assert.equal(normalized.text, 'The segment lining behaves');
  assert.equal(normalized.text.slice(4, 17), 'segment linin');
  assert.deepEqual(piecesForSpan(normalized, 4, 17), [
    { segment: 0, from: 7, to: 15 },
    { segment: 1, from: 2, to: 7 },
  ]);
});

test('selection offsets carry 32 characters of context each side', () => {
  const normalized = buildNormalized(segments(
    'one two three four five six alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu'));
  const start = normalized.text.indexOf('epsilon');
  const span = spanFromSelection(normalized, 0, start, 0, start + 'epsilon'.length);
  assert.equal(span?.start, start);
  assert.equal(span?.end, start + 7);
  assert.equal(span?.before?.length, 32);
  assert.ok(span?.before?.endsWith('delta '));
  assert.equal(span?.after?.length, 32);
  assert.ok(span?.after?.startsWith(' zeta'));
});

test('a selection across inline elements splits into per-node pieces', () => {
  // "the <em>segment</em> lining" as three text nodes.
  const normalized = buildNormalized(segments('the ', 'segment', ' lining cracks'));
  const span = spanFromSelection(normalized, 0, 2, 2, 7);
  assert.equal(normalized.text.slice(span!.start, span!.end), 'e segment lining');
  assert.deepEqual(piecesForSpan(normalized, span!.start, span!.end), [
    { segment: 0, from: 2, to: 4 },
    { segment: 1, from: 0, to: 7 },
    { segment: 2, from: 0, to: 7 },
  ]);
});

test('boundary whitespace is trimmed from the span', () => {
  const normalized = buildNormalized(segments('one   two   three'));
  const span = spanFromSelection(normalized, 0, 3, 0, 11);
  assert.equal(normalized.text.slice(span!.start, span!.end), 'two');
});

test('a caret span is the neighbouring word', () => {
  const normalized = buildNormalized(segments('the segment lining'));
  const inside = spanFromCaret(normalized, 0, 6);
  assert.equal(normalized.text.slice(inside!.start, inside!.end), 'segment');
  const between = spanFromCaret(normalized, 0, 3);
  assert.equal(normalized.text.slice(between!.start, between!.end), 'the');
  const atEnd = spanFromCaret(normalized, 0, 18);
  assert.equal(normalized.text.slice(atEnd!.start, atEnd!.end), 'lining');
});

test('stored offsets win when they still validate', () => {
  const text = 'the ring and the ring again';
  const span = { start: 17, end: 21, before: 'the ring and the ', after: ' again' };
  assert.deepEqual(locateSpan(text, 'ring', span), [17, 21]);
  assert.deepEqual(locateSpanMatch(text, 'ring', span), { span: [17, 21], precision: 'exact' });
});

test('drifted offsets re-anchor by quote and context, not first match', () => {
  const text = 'the ring and the ring again';
  // Offsets now point at "and " after an edit, but context names the
  // second ring.
  const span = { start: 9, end: 13, before: 'the ring and the ', after: ' again' };
  assert.deepEqual(locateSpan(text, 'ring', span), [17, 21]);
  assert.deepEqual(locateSpanMatch(text, 'ring', span), { span: [17, 21], precision: 'exact' });
});

test('large repeated passages keep ambiguity and proximity checks within the call stack', () => {
  const text = 'xy '.repeat(150_000);
  assert.deepEqual(locateSpanMatch(text, 'xy'), { span: null, precision: 'ambiguous' });
  const drifted = { start: text.length, end: text.length + 2, before: '', after: '' };
  assert.deepEqual(locateSpanMatch(text, 'xy', drifted), {
    span: [text.length - 3, text.length - 1], precision: 'approximate',
  });
});

test('repeated quotes without context are ambiguous, never the first match', () => {
  const text = 'load and load and load';
  assert.deepEqual(locateSpanMatch(text, 'load'), { span: null, precision: 'ambiguous' });
  assert.equal(locateSpan(text, 'load'), null, 'an ambiguous quote is not silently placed on the first copy');
  const span = { start: 0, end: 4, before: 'load and ', after: ' and load' };
  // Offsets validate against the quote, so they stand; with the offsets
  // invalidated by a longer element, context picks the middle load.
  assert.deepEqual(locateSpanMatch(text, 'load', span), { span: [0, 4], precision: 'exact' });
  const drifted = { ...span, start: 900, end: 904 };
  assert.deepEqual(locateSpanMatch(text, 'load', drifted), { span: [9, 13], precision: 'exact' });
});

test('a repeated sentence across paragraphs stays ambiguous until context or reflowed offsets disambiguate it', () => {
  const repeated = 'The segment joints govern the longitudinal stiffness of the ring.';
  const text = `Intro paragraph. ${repeated} Middle paragraph. ${repeated}`;
  assert.deepEqual(locateSpanMatch(text, repeated), { span: null, precision: 'ambiguous' },
    'two identical paragraphs are not resolved by document order');
  const at = text.lastIndexOf(repeated);
  const second = {
    start: at, end: at + repeated.length,
    before: text.slice(Math.max(0, at - 32), at),
    after: text.slice(at + repeated.length, at + repeated.length + 32),
  };
  assert.deepEqual(locateSpanMatch(text, repeated, second),
    { span: [at, at + repeated.length], precision: 'exact' });
  // After a recompile reflows the passage and shifts the stored offsets,
  // the stored context still picks the second copy instead of the first.
  const shifted = { ...second, start: 0, end: repeated.length };
  assert.deepEqual(locateSpanMatch(text, repeated, shifted),
    { span: [at, at + repeated.length], precision: 'exact' });
});

test('folded matching survives PDF hyphenation, accents and case', () => {
  const text = 'The Café lining deforms under load.';
  const found = locateSpan(text, 'cafe lining');
  assert.equal(text.slice(found![0], found![1]), 'Café lining');
  assert.equal(locateSpanMatch(text, 'cafe lining').precision, 'approximate');
  const hyphen = locateSpan('segmental lining behaviour', 'segmen- tal lining');
  assert.ok(hyphen, 'a hyphenated quote still lands');
  assert.equal(locateSpanMatch('segmental lining behaviour', 'segmen- tal lining').precision, 'approximate');
  // A folded quote repeated without context is ambiguous too.
  assert.equal(locateSpanMatch('Café lining and café lining', 'cafe lining').precision, 'ambiguous');
});

test('a long quote matches on its opening when the tail differs', () => {
  const text = 'alpha beta gamma delta epsilon zeta eta theta';
  const found = locateSpan(text, 'alpha beta gamma delta epsilon zeta eta theta iota kappa');
  assert.ok(found);
  assert.equal(found![0], 0);
  assert.equal(locateSpanMatch(text, 'alpha beta gamma delta epsilon zeta eta theta iota kappa').precision, 'approximate',
    'a prefix match is reported as approximate');
});

test('a point quote highlights the word after the marker', () => {
  const text = 'the segment lining cracks here';
  const found = locateSpan(text, 'the segment ‸ lining cracks');
  assert.equal(text.slice(found![0], found![1]), 'lining');
  const stored = locateSpan(text, 'the segment ‸ lining cracks',
    { start: 12, end: 18, before: 'the segment ', after: ' cracks here' });
  assert.deepEqual(stored, [12, 18]);
  assert.equal(locateSpanMatch(text, 'the segment ‸ lining cracks').precision, 'exact');
});

test('a repeated point quote without context is ambiguous', () => {
  const text = 'the segment ‸ lining cracks here and the segment ‸ lining cracks there';
  const match = locateSpanMatch(text, 'the segment ‸ lining cracks');
  assert.equal(match.precision, 'ambiguous');
  assert.equal(match.span, null);
});

test('a bibliography quote drops its citation key', () => {
  const text = 'Doe, J. Segmental lining behaviour. Tunnelling Journal.';
  const found = locateSpan(text, '[@doe2020] Doe, J. Segmental lining');
  assert.equal(found![0], 0);
});

test('unlocatable quotes return null for element-level display', () => {
  assert.equal(locateSpan('nothing alike here', 'completely different words'), null);
  assert.equal(locateSpanMatch('nothing alike here', 'completely different words').precision, 'unplaced');
  assert.equal(locateSpan('', 'word'), null);
  assert.equal(locateSpan('short', ''), null);
});

test('readTextSpan keeps well-formed spans and drops the rest', () => {
  assert.deepEqual(readTextSpan({ start: 3, end: 9, before: 'ab ', after: ' cd' }),
    { start: 3, end: 9, before: 'ab ', after: ' cd' });
  assert.deepEqual(readTextSpan({ start: 0, end: 4 }), { start: 0, end: 4 });
  for (const bad of [undefined, null, 'span', { start: -1, end: 4 }, { start: 4, end: 4 },
    { start: 1.5, end: 4 }, { start: 0, end: 2_000_000 }, { start: '0', end: 4 }])
    assert.equal(readTextSpan(bad), undefined, JSON.stringify(bad));
  // Oversized context is dropped, the offsets stand.
  assert.deepEqual(readTextSpan({ start: 0, end: 4, before: 'x'.repeat(65) }), { start: 0, end: 4 });
});
