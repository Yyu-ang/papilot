import type { ErrorReport, HtmlReadingState } from '../shared.ts';
import { buildErrorReport } from '../../engine/src/core/error-report.ts';

// Readiness of the HTML reading view (#50). The view must keep five
// situations apart instead of collapsing them into "the preview failed":
// a conversion that is still pending, output older than the sources, a
// request that never reached the server, access that was revoked, and the
// converter's own terminal verdict. This module holds the classification and
// the recheck so the component only renders what it says.

/** A state request that did not return a state. `access` means the paper is
 *  no longer available to this reader (401/403/404); anything else — no
 *  status at all, because the server could not be reached — is `transport`
 *  and stays retryable. Neither says anything about the conversion. */
export type HtmlRequestFailure = { kind: 'access' | 'transport'; message: string };

export type HtmlIssue =
  | { kind: 'transport'; message: string }
  | { kind: 'access'; message: string }
  | { kind: 'terminal'; message: string; report?: ErrorReport }
  | { kind: 'unsupported'; message: string; report?: ErrorReport; retryable: boolean };

export function classifyRequestError(error: unknown): HtmlRequestFailure {
  const status = (error as { status?: number } | null | undefined)?.status ?? 0;
  const message = error instanceof Error ? error.message : String(error);
  return [401, 403, 404].includes(status) ? { kind: 'access', message } : { kind: 'transport', message };
}

/** The #72-shaped report a terminal conversion verdict carries, built from
 *  the server's message when the server sent no report of its own. A
 *  transport or access failure never gets one: it is not a conversion. */
function reportOf(state: HtmlReadingState): ErrorReport | undefined {
  if (state.errorReport) return state.errorReport;
  if (!state.error) return undefined;
  return buildErrorReport({ operation: 'HTML conversion failed', message: state.error, file: state.document, step: 'HTML conversion' });
}

/** What the view should show, or null while it still has something usable to
 *  show. `shownKey` is the conversion currently loaded in the frame:
 *  a transport failure keeps it on screen, a revoked access replaces it. */
export function classifyHtmlIssue(input: { state: HtmlReadingState | null; failure: HtmlRequestFailure | null; shownKey: string; compiling: boolean }): HtmlIssue | null {
  const { state, failure, shownKey, compiling } = input;
  if (failure?.kind === 'access') return { kind: 'access', message: failure.message };
  if (failure) return shownKey ? null : { kind: 'transport', message: failure.message };
  if (!state) return null;
  switch (state.status) {
    case 'ready':
    case 'building':
      return null;
    case 'failed':
      // A PDF build still running may yet change what this view reads;
      // its finished build rechecks the state instead of flashing a failure.
      if (compiling) return null;
      return { kind: 'terminal', message: state.error ?? '', report: reportOf(state) };
    case 'unavailable':
      return { kind: 'unsupported', message: state.error ?? '', report: reportOf(state), retryable: true };
    case 'unsupported':
      // No root document yet: the paper may still resolve one, so the reader
      // can ask again. A non-LaTeX document never converts here.
      return { kind: 'unsupported', message: state.error ?? '', report: reportOf(state), retryable: state.reason === 'no-document' };
  }
}

/** True while asking again can change a terminal answer, so the view keeps
 *  rechecking instead of sitting on it: a converter may be installed, a root
 *  document or a missing source may appear. A document that can never be
 *  converted here and the converter's verdict on the current sources are
 *  settled by one recheck each (below), not by polling. */
export function keepsChecking(state: HtmlReadingState | null): boolean {
  if (!state) return false;
  if (state.status === 'unavailable') return true;
  if (state.status === 'unsupported') return state.reason === 'no-document';
  return state.status === 'failed' && state.reason === 'missing-source';
}

/** One readiness query. A verdict about the paper itself — a failed
 *  conversion, or no root document found yet — is taken only after one fresh
 *  recheck (#50): a conversion that started in between, sources that moved
 *  on, or a root document that appeared replace it instead of becoming the
 *  view's terminal error. The recheck is bounded to a single extra query and
 *  never hides anything: a failure the recheck confirms is reported as it
 *  was. A document that can never be converted here is not a conversion
 *  verdict and needs no second look. */
export async function queryHtmlReadiness(
  load: (retry: boolean, signal: AbortSignal) => Promise<HtmlReadingState>,
  retry: boolean,
  signal: AbortSignal,
): Promise<{ state: HtmlReadingState; rechecked: boolean }> {
  const state = await load(retry, signal);
  if (state.status !== 'failed' && !(state.status === 'unsupported' && state.reason === 'no-document')) return { state, rechecked: false };
  return { state: await load(false, signal), rechecked: true };
}
