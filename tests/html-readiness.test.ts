import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyHtmlIssue, classifyRequestError, keepsChecking, queryHtmlReadiness } from '../src/web/html-readiness.ts';
import type { HtmlReadingState } from '../src/shared.ts';

// The reading view must keep five situations apart instead of collapsing them
// into "the preview failed" (#50): a pending conversion, output older than
// the sources, a request that never reached the server, access that was
// revoked, and the converter's own terminal verdict. These tests pin each
// classification and the one bounded recheck before a terminal answer.

const state = (partial: Partial<HtmlReadingState> & Pick<HtmlReadingState, 'status'>): HtmlReadingState => partial;

const httpError = (status: number) => Object.assign(new Error(`HTTP ${status}`), { status });

test('a failed request is transport or revoked access, never a conversion verdict', () => {
  assert.equal(classifyRequestError(Object.assign(new TypeError('fetch failed'), { status: 0 })).kind, 'transport');
  assert.equal(classifyRequestError(new TypeError('Failed to fetch')).kind, 'transport');
  assert.equal(classifyRequestError(httpError(500)).kind, 'transport');
  assert.equal(classifyRequestError(httpError(503)).kind, 'transport');
  assert.equal(classifyRequestError(new Error('socket hang up')).kind, 'transport');
  assert.equal(classifyRequestError({ status: 404, message: 'gone' }).kind, 'access');
  for (const status of [401, 403, 404]) {
    const failure = classifyRequestError(httpError(status));
    assert.equal(failure.kind, 'access', `${status} means the paper is no longer available`);
    assert.equal(failure.message, `HTTP ${status}`);
  }
  const transport = classifyRequestError(Object.assign(new TypeError('fetch failed'), { status: 0 }));
  assert.equal(transport.message, 'fetch failed', 'the failure keeps the reason it failed');
});

test('the issue view keeps transport, access and the terminal verdict apart', () => {
  const usable = state({ status: 'ready', key: 'k1' });
  const input = { state: usable, failure: null, shownKey: 'k1', compiling: false };

  assert.equal(classifyHtmlIssue(input), null, 'a ready view has no issue');

  // Revoked access replaces what is on screen; a transport failure keeps it
  // and only says why it is not refreshing.
  assert.deepEqual(classifyHtmlIssue({ ...input, failure: { kind: 'access', message: 'HTTP 404' } }),
    { kind: 'access', message: 'HTTP 404' });
  assert.equal(classifyHtmlIssue({ ...input, failure: { kind: 'transport', message: 'fetch failed' } }), null,
    'a stale copy stays on screen while the server is unreachable');
  assert.deepEqual(classifyHtmlIssue({ ...input, failure: { kind: 'transport', message: 'fetch failed' }, shownKey: '' }),
    { kind: 'transport', message: 'fetch failed' }, 'with nothing to show, transport is the issue');

  // The converter's verdict on the current sources, with a #72-shaped report.
  const failed = classifyHtmlIssue({ ...input, state: state({ status: 'failed', reason: 'conversion-failed', document: 'main.tex', error: 'latexml exploded: boom details' }) });
  assert.equal(failed?.kind, 'terminal');
  assert.equal(failed?.kind === 'terminal' && failed.report?.step, 'HTML conversion');
  assert.equal(failed?.kind === 'terminal' && failed.report?.file, 'main.tex');
  assert.equal(classifyHtmlIssue({ ...input, state: state({ status: 'failed', reason: 'conversion-failed', error: 'boom' }), compiling: true }),
    null, 'a running compile may still fix it, so no failure flashes');

  // Unsupported splits into "never here" and "not yet", by the server's reason.
  const noDocument = classifyHtmlIssue({ ...input, state: state({ status: 'unsupported', reason: 'no-document', error: 'no root document' }) });
  assert.equal(noDocument?.kind, 'unsupported');
  assert.equal(noDocument?.kind === 'unsupported' && noDocument.retryable, true, 'a root document may still appear');
  const notLatex = classifyHtmlIssue({ ...input, state: state({ status: 'unsupported', reason: 'not-latex', error: 'not latex' }) });
  assert.equal(notLatex?.kind === 'unsupported' && notLatex.retryable, false, 'a Typst paper never converts here');
  const converterMissing = classifyHtmlIssue({ ...input, state: state({ status: 'unavailable', reason: 'converter-missing', error: 'install the converter' }) });
  assert.equal(converterMissing?.kind, 'unsupported');
  assert.equal(converterMissing?.kind === 'unsupported' && converterMissing.retryable, true, 'installing the converter changes the answer');

  assert.equal(classifyHtmlIssue({ ...input, state: state({ status: 'building' }) }), null, 'pending is not an issue');
  assert.equal(classifyHtmlIssue({ state: null, failure: null, shownKey: '', compiling: false }), null);
});

test('the view keeps checking only while asking again can change the answer', () => {
  assert.equal(keepsChecking(null), false);
  assert.equal(keepsChecking(state({ status: 'ready', key: 'k' })), false);
  assert.equal(keepsChecking(state({ status: 'building' })), false, 'the poll loop already waits on pending work');
  assert.equal(keepsChecking(state({ status: 'failed', reason: 'conversion-failed', error: 'boom' })), false,
    'the converter’s verdict on the current sources is settled by one recheck');
  assert.equal(keepsChecking(state({ status: 'failed', reason: 'missing-source', document: 'gone.tex' })), true,
    'a deleted root document may be restored');
  assert.equal(keepsChecking(state({ status: 'unavailable', reason: 'converter-missing' })), true,
    'the converter may be installed later');
  assert.equal(keepsChecking(state({ status: 'unsupported', reason: 'no-document' })), true,
    'the root document may be uploaded later');
  assert.equal(keepsChecking(state({ status: 'unsupported', reason: 'not-latex' })), false);
});

test('a terminal verdict is confirmed by exactly one fresh recheck (#50)', async () => {
  const seen: Array<{ retry: boolean; signal: AbortSignal }> = [];
  const sequence = [state({ status: 'failed', reason: 'conversion-failed', error: 'boom' }), state({ status: 'ready', key: 'k2' })];
  const load = async (retry: boolean, signal: AbortSignal) => { seen.push({ retry, signal }); return sequence.shift()!; };
  const signal = new AbortController().signal;

  // A conversion that started in between replaces the failure instead of
  // becoming the view's terminal error.
  const recovered = await queryHtmlReadiness(load, true, signal);
  assert.equal(recovered.state.status, 'ready');
  assert.equal(recovered.rechecked, true);
  assert.equal(seen.length, 2, 'one initial query and one recheck');
  assert.equal(seen[0].retry, true, 'the first query may bypass the failure cache');
  assert.equal(seen[1].retry, false, 'the recheck is an ordinary freshness query');
  assert.equal(seen[1].signal, signal, 'the recheck shares the request’s cancellation');

  // A failure the recheck confirms is reported as it was — never hidden, and
  // never asked a third time.
  seen.length = 0;
  const sequence2 = [state({ status: 'failed', reason: 'conversion-failed', error: 'boom' }), state({ status: 'failed', reason: 'conversion-failed', error: 'boom again' })];
  const confirmed = await queryHtmlReadiness(async (retry, s) => { seen.push({ retry, signal: s }); return sequence2.shift()!; }, false, signal);
  assert.equal(confirmed.state.status, 'failed');
  assert.equal(confirmed.state.error, 'boom again', 'the confirmed verdict is the recheck’s, not the first answer’s');
  assert.equal(confirmed.rechecked, true);
  assert.equal(seen.length, 2, 'the recheck is bounded to one extra query');
});

test('pending, ready and a document that never converts need no recheck', async () => {
  let calls = 0;
  const load = async () => { calls++; return state({ status: 'building', document: 'main.tex' }); };
  const pending = await queryHtmlReadiness(load, false, new AbortController().signal);
  assert.equal(pending.state.status, 'building');
  assert.equal(pending.rechecked, false);
  assert.equal(calls, 1, 'a pending conversion is not a verdict to confirm');

  calls = 0;
  const ready = await queryHtmlReadiness(async () => { calls++; return state({ status: 'ready', key: 'k' }); }, false, new AbortController().signal);
  assert.equal(ready.rechecked, false);
  assert.equal(calls, 1);

  calls = 0;
  const notLatex = await queryHtmlReadiness(async () => { calls++; return state({ status: 'unsupported', reason: 'not-latex', document: 'paper.md' }); }, false, new AbortController().signal);
  assert.equal(notLatex.state.reason, 'not-latex');
  assert.equal(notLatex.rechecked, false, 'a document that can never convert here is not a conversion verdict');
  assert.equal(calls, 1);

  calls = 0;
  const noDocument = await queryHtmlReadiness(async () => { calls++; return calls === 1 ? state({ status: 'unsupported', reason: 'no-document' }) : state({ status: 'building', document: 'main.tex' }); }, false, new AbortController().signal);
  assert.equal(noDocument.state.status, 'building', 'a root document that appeared replaces the empty verdict');
  assert.equal(noDocument.rechecked, true);
  assert.equal(calls, 2);
});

test('a request that never reached the server propagates instead of becoming a verdict', async () => {
  let calls = 0;
  await assert.rejects(queryHtmlReadiness(async () => { calls++; throw Object.assign(new TypeError('fetch failed'), { status: 0 }); }, true, new AbortController().signal),
    /fetch failed/);
  assert.equal(calls, 1, 'a transport failure is not rechecked as a conversion verdict');
});
