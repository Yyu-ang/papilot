// pdf.js worker entry: install the legacy WebView shims in the worker's own
// global scope before the worker module runs (it calls Promise.withResolvers
// and friends unguarded, and the main thread's shims do not reach here).
import './legacy-polyfills.ts';
import 'pdfjs-dist/build/pdf.worker.min.mjs';
