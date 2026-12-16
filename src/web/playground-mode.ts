// Build-time boundary: the regular app never imports the example data adapter.
export const isPlayground = import.meta.env?.MODE === 'playground';
export function requestPlaygroundDownload() { window.dispatchEvent(new Event('papilot:playground-download')); }

export type DemoDownloadProgress = { phase: 'init' | 'download'; percent?: number } | null;
const pdfs = new Map<string, string>();
let logUrl = '';
let downloadProgress: DemoDownloadProgress = null;
export function demoDownloadProgress() { return downloadProgress; }
export function setDemoDownloadProgress(next: DemoDownloadProgress) {
  if (downloadProgress?.phase === next?.phase && downloadProgress?.percent === next?.percent) return;
  downloadProgress = next;
  globalThis.dispatchEvent?.(new Event('papilot:playground-compiler'));
}
export function registerPdf(key: string, pdf: Blob) {
  if (pdfs.has(key)) return;
  // The viewer keeps showing the previous document while PDF.js opens the next.
  pdfs.set(key, URL.createObjectURL(pdf));
  if (pdfs.size > 3) {
    const [old, url] = pdfs.entries().next().value!;
    URL.revokeObjectURL(url);
    pdfs.delete(old);
  }
}
export function setBuildLog(log: string) {
  if (logUrl) URL.revokeObjectURL(logUrl);
  logUrl = log ? URL.createObjectURL(new Blob([log], { type: 'text/plain;charset=utf-8' })) : '';
}
export function clearBuildAssets() {
  for (const url of pdfs.values()) URL.revokeObjectURL(url);
  pdfs.clear();
  setBuildLog('');
  setDemoDownloadProgress(null);
}
export function playgroundLogUrl() { return logUrl; }
export function pdfAsset(url: string) {
  if (!isPlayground) return url;
  const task = url.match(/^\/api\/tasks\/(example-[a-z-]+)\/pdf/);
  if (task) return `${import.meta.env.BASE_URL}fixtures/${task[1]}/revised.pdf`;
  const key = new URL(url, location.href).searchParams.get('key');
  return (key && pdfs.get(key)) || `${import.meta.env.BASE_URL}example.pdf`;
}
export function wordAsset(url: string) { return isPlayground ? undefined : url; }
