import { version } from '../../../package.json';
import metadata from 'virtual:playground-paper';
import { browserStorage } from '../storage.ts';
import { createPlaygroundData, PlaygroundDownloadRequired } from './data.ts';
type DemoWindow = Window & { __papilotDemoApi?: typeof playgroundApi };
// Review frames share the parent transport, including its in-memory fallback
// when storage is blocked or full. Remounting a frame must not reset decisions.
const parentApi = (() => {
  try { return window.parent !== window ? (window.parent as DemoWindow).__papilotDemoApi : undefined; }
  catch { return undefined; } // The standalone Demo may itself be embedded cross-origin.
})();
const local = parentApi || createPlaygroundData(browserStorage, version, metadata.key, metadata.pages);
if (!parentApi && typeof window !== 'undefined') {
  const connection = (navigator as Navigator & { connection?: { saveData?: boolean } }).connection;
  const phone = window.matchMedia?.('(max-width: 680px)').matches;
  if (!connection?.saveData && !phone) {
    const start = () => { void local('/playground/warmup'); };
    if (typeof window.requestIdleCallback === 'function') window.requestIdleCallback(start, { timeout: 1500 });
    else window.setTimeout(start, 0);
  }
}
export async function playgroundApi<T>(route: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  try {
    const result = await local<T>(route, body, signal);
    // The static demo has no server event stream. Notify the host after local
    // writes, including decisions made by the note drawer outside the iframe.
    if (body !== undefined && !parentApi) window.dispatchEvent(new Event('papilot:playground-change'));
    return result;
  }
  catch (error) { if (error instanceof PlaygroundDownloadRequired) window.dispatchEvent(new Event('papilot:playground-download')); throw error; }
}
(window as DemoWindow).__papilotDemoApi = playgroundApi;
