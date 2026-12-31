import test from 'node:test';
import assert from 'node:assert/strict';
import { selectQuoteCandidate, type QuoteCandidateInput } from '../src/web/html-quote-match.ts';

const candidate = (text: string, overrides: Partial<QuoteCandidateInput> = {}): QuoteCandidateInput => ({
  text, compact: text.replace(/ /g, ''), anchored: false, order: 0, gap: Infinity, ...overrides,
});
const siblings = () => false;

test('a unique passage wins without an ambiguity flag', () => {
  const picked = selectQuoteCandidate('the ring deforms under load', [
    candidate('intro text'),
    candidate('experimentally the ring deforms under load in the tunnel'),
    candidate('closing remarks'),
  ], siblings, false);
  assert.deepEqual(picked, { best: 1, ambiguous: false });
});

test('two identical passages are ambiguous instead of picking the first', () => {
  const repeated = candidate('the ring deforms under load', { order: 0 });
  const picked = selectQuoteCandidate('the ring deforms under load', [
    repeated, candidate('the ring deforms under load', { order: 1 }),
  ], siblings, false);
  assert.deepEqual(picked, { best: 0, ambiguous: true },
    'document order picks what to show, never what is the only match');
});

test('a repeated sentence stays ambiguous when surrounding words differ', () => {
  // The same quoted sentence sits in a short and a long paragraph: the
  // shorter one scores higher coverage, but both are equally faithful
  // matches and nothing tells the reader which passage is meant.
  const picked = selectQuoteCandidate('the ring deforms under load', [
    candidate('conclusion the ring deforms under load', { order: 0 }),
    candidate('in the long monitoring section the ring deforms under load and recovers after each cycle', { order: 1 }),
  ], siblings, false);
  assert.equal(picked?.ambiguous, true);
  assert.equal(picked?.best, 0, 'the fuller coverage passage is still shown for display');
});

test('source distance tells repeated passages apart', () => {
  const text = 'the ring deforms under load';
  const picked = selectQuoteCandidate('the ring deforms under load', [
    candidate(text, { gap: 120 }),
    candidate(text, { gap: 0 }),
  ], siblings, false);
  assert.deepEqual(picked, { best: 1, ambiguous: false });

  const anchored = selectQuoteCandidate('the ring deforms under load', [
    candidate(`intro ${text}`, { order: 0 }),
    candidate(`outro ${text}`, { anchored: true, gap: 0, order: 1 }),
  ], siblings, false);
  assert.deepEqual(anchored, { best: 1, ambiguous: false }, 'the passage stamped from the source lines wins');
});

test('a container and the passage inside it are one placement, not two', () => {
  const common = 'the ring deforms under load';
  const picked = selectQuoteCandidate(common, [
    candidate(`section intro ${common} and more discussion follows here`),
    candidate(common),
  ], (a, b) => a !== b, true);
  assert.deepEqual(picked, { best: 1, ambiguous: false },
    'the leaf passage beats the container quoting it');
});

test('a repeated opening without the full quote is ambiguous', () => {
  const quote = 'alpha beta gamma delta epsilon zeta eta theta';
  const picked = selectQuoteCandidate(quote, [
    candidate('alpha beta gamma delta epsilon with extra words', { order: 0 }),
    candidate('alpha beta gamma delta epsilon with extra words and yet more trailing text', { order: 1 }),
  ], siblings, false);
  assert.equal(picked?.ambiguous, true);
});

test('short quotes and passages without a match return null', () => {
  assert.equal(selectQuoteCandidate('ab', [candidate('ab')], siblings, false), null);
  assert.equal(selectQuoteCandidate('the ring deforms', [candidate('nothing alike here')], siblings, false), null);
});
