import { Component, type ReactNode } from 'react';
import { t } from './i18n.ts';

// A failed lazy chunk (the PDF viewer downloads while a paper compiles) or
// any render error used to unmount the whole tree and leave a white screen,
// which on a phone over a slow link looks like the app died. The boundary
// keeps a readable fallback with a way back instead.

const CHUNK_ERROR = /Failed to fetch dynamically imported module|Importing a module script failed|Loading chunk|ChunkLoadError|error loading dynamically imported module/i;
const RELOAD_KEY = 'papilot:chunk-reload-at';

export function isChunkLoadError(error: unknown): boolean {
  return CHUNK_ERROR.test(error instanceof Error ? error.message : String(error));
}

/** Reload once for a stale or dropped chunk; a second failure shows the fallback. */
function reloadOnceForChunk(): boolean {
  try {
    const last = Number(sessionStorage.getItem(RELOAD_KEY) || 0);
    if (Date.now() - last < 60_000) return false;
    sessionStorage.setItem(RELOAD_KEY, String(Date.now()));
  } catch { return false; }
  window.location.reload();
  return true;
}

export class ErrorBoundary extends Component<
  { children: ReactNode; compact?: boolean },
  { error: Error | null; reloading: boolean }
> {
  state: { error: Error | null; reloading: boolean } = { error: null, reloading: false };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  componentDidCatch(error: Error) {
    console.error(error);
    if (isChunkLoadError(error) && reloadOnceForChunk()) this.setState({ reloading: true });
  }

  render() {
    const { error, reloading } = this.state;
    if (!error) return this.props.children;
    const chunk = isChunkLoadError(error);
    const body = <>
      <div className="placeholder-icon">{reloading || chunk ? <span className="spinner large"/> : null}</div>
      <h2>{reloading ? t('Updating Papilot…') : t('Something went wrong')}</h2>
      <p>{chunk
        ? t('Part of Papilot could not be downloaded. Check the connection, then reload.')
        : t('This view stopped working. Reloading usually fixes it; your papers and notes are saved on the server.')}</p>
      {!reloading && <div className="error-boundary-actions">
        {!chunk && <button type="button" className="button secondary" onClick={() => this.setState({ error: null })}>{t('Try again')}</button>}
        <button type="button" className="button primary" onClick={() => window.location.reload()}>{t('Reload')}</button>
      </div>}
      <details className="error-boundary-detail"><summary>{t('Error details')}</summary><pre>{error.message}</pre></details>
    </>;
    return this.props.compact
      ? <div className="review-placeholder error-boundary">{body}</div>
      : <div className="home"><div className="home-inner error-boundary">{body}</div></div>;
  }
}
