import { createHash } from 'node:crypto';

/** Placeholder `public/sw.js` carries until a build stamps it. */
export const SERVICE_WORKER_VERSION_TOKEN = '__PAPILOT_BUILD__';

/**
 * Cache version for the service worker: the package version plus a digest of the
 * emitted index.html.
 *
 * The digest is what makes every build its own cache. A rebuild that changes the
 * hashed assets (or the version) produces a new name, so `activate` deletes the
 * previous cache instead of leaving older hashed assets behind, and the changed
 * file is also what lets the browser tell that a new service worker exists.
 */
export function serviceWorkerVersion(version: string, indexHtml: string): string {
  const digest = createHash('sha256').update(indexHtml).digest('hex').slice(0, 12);
  return `${version}-${digest}`;
}

/** Writes the build stamp into the service worker source. */
export function stampServiceWorker(source: string, stamp: string): string {
  return source.includes(SERVICE_WORKER_VERSION_TOKEN)
    ? source.split(SERVICE_WORKER_VERSION_TOKEN).join(stamp)
    : source;
}
