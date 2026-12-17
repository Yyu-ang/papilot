// pdf.js worker entry: install the legacy WebView shims in the worker's own
// global scope before the worker module runs (it calls Promise.withResolvers
// and friends unguarded, and the main thread's shims do not reach here).
// The legacy build is used everywhere pdf.js is loaded: it is transpiled for
// older browsers and bundles core-js shims (URL.parse included), which the
// modern build lacks — an old Android WebView failed to open PDFs with
// "URL.parse is not a function" on the modern build.
import './legacy-polyfills.ts';
import 'pdfjs-dist/legacy/build/pdf.worker.min.mjs';
