#!/usr/bin/env node
// Four-mode reading/opening measurement baseline for issue #54 subtask A.
//
// Measures four reading modes (PDF reading, HTML reading, PDF comparison,
// HTML comparison) at three time points (UI appears, content readable,
// interactive) across cold open, warm open, mode switch, update after edit
// and concurrent opens. Reuses the monotonic span/spawn instrumentation and
// privacy helpers from scripts/check-e2e-tracing.mjs (#34/#42) and the
// three-time-point / placeholder-vs-real methodology from #46.
//
// Usage (from repository root after `npm run build` in root and engine):
//   node --import tsx scripts/check-four-mode-opening.mjs --runs 5 --out test-results/four-mode-opening.json
//
// The HTML modes need latexml-oxide (PAPILOT_LATEXML_OXIDE or PATH). The PDF
// build uses the same stand-in latexmk pattern as #34 when a TeX distribution
// is not installed; the configured compiler (`latexmk`) is still invoked and
// its invocation is recorded from a marker file, compileOnce spans, the
// compile-time child-process spans and the produced PDF bytes.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { performance } from "node:perf_hooks";
import { EventEmitter } from "node:events";
import { safeExecutableName, safeSpawnFlags, safeText, sanitizeTraceForOutput, findSensitiveTraceData } from "./e2e-tracing-privacy.mjs";

const REPO = process.cwd();
const args = process.argv.slice(2);
function argValue(name, fallback) {
  const index = args.indexOf(name);
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback;
}
const RUNS = Math.max(1, Number.parseInt(argValue("--runs", "5"), 10) || 5);
const OUT = path.resolve(argValue("--out", "test-results/four-mode-opening.json"));
const COLD_TIMEOUT_MS = Number.parseInt(argValue("--cold-timeout", "60000"), 10) || 60000;
const WARM_TIMEOUT_MS = Number.parseInt(argValue("--warm-timeout", "30000"), 10) || 30000;
const UPDATE_TIMEOUT_MS = Number.parseInt(argValue("--update-timeout", "60000"), 10) || 45000;
const SWITCH_TIMEOUT_MS = Number.parseInt(argValue("--switch-timeout", "30000"), 10) || 30000;
const DONE_TIMEOUT_PAD_MS = 2500;

if (!fs.existsSync(path.join(REPO, "dist", "index.html"))) {
  console.error("Missing dist/index.html. Run `npm run build` (root) and `npm --prefix engine run build` first.");
  process.exit(2);
}

const scriptTemp = fs.mkdtempSync(path.join(os.tmpdir(), "papilot-modes-"));
process.env.PAPILOT_DATA = path.join(scriptTemp, "data");
delete process.env.PAPILOT_DESKTOP;
fs.mkdirSync(process.env.PAPILOT_DATA, { recursive: true });

// ---------------------------------------------------------------------------
// Minimal monotonic span recorder and spawn wrapper (same approach as #34).
// ---------------------------------------------------------------------------
const spans = [];
let spanSequence = 0;
function closeSpan(span) {
  if (span.end !== undefined) return;
  span.end = performance.now();
  span.dur = +(span.end - span.start).toFixed(2);
  delete span._seq;
}
function wrapMethod(proto, name, spanName, attrFn) {
  const original = proto?.[name];
  if (typeof original !== "function" || original.__papilotWrapped) return false;
  function wrapped(...methodArgs) {
    const span = { name: spanName || name, start: performance.now(), attrs: {}, _seq: ++spanSequence };
    try { Object.assign(span.attrs, attrFn ? attrFn(methodArgs, this) || {} : {}); } catch { /* metadata is optional */ }
    spans.push(span);
    try {
      const value = original.apply(this, methodArgs);
      if (value && typeof value.then === "function") {
        return value.then(
          resolved => { closeSpan(span); return resolved; },
          error => { span.attrs.failed = true; closeSpan(span); throw error; },
        );
      }
      closeSpan(span);
      return value;
    } catch (error) {
      span.attrs.failed = true;
      closeSpan(span);
      throw error;
    }
  }
  wrapped.__papilotWrapped = true;
  proto[name] = wrapped;
  return true;
}
function wrapSpawn() {
  const original = childProcess.spawn;
  if (typeof original !== "function" || original.__papilotWrapped) return;
  function wrapped(command, commandArgs, options) {
    let childArgs = commandArgs;
    let childOptions = options;
    if (!Array.isArray(childArgs)) { childOptions = childArgs; childArgs = []; }
    const span = {
      name: `spawn:${safeExecutableName(command)}`,
      start: performance.now(),
      attrs: { flags: safeSpawnFlags(childArgs) },
      _seq: ++spanSequence,
    };
    spans.push(span);
    let child;
    try {
      child = original.call(this, command, childArgs, childOptions);
    } catch (error) {
      span.attrs.spawnFailed = true;
      closeSpan(span);
      throw error;
    }
    child.once("exit", (code, signal) => {
      span.attrs.exitCode = typeof code === "number" ? code : -1;
      if (signal) span.attrs.signal = true;
      closeSpan(span);
    });
    child.once("error", () => {
      span.attrs.spawnError = true;
      closeSpan(span);
    });
    return child;
  }
  wrapped.__papilotWrapped = true;
  childProcess.spawn = wrapped;
  try { syncBuiltinESMExports(); } catch { /* best effort for named imports */ }
}
wrapSpawn();

// ---------------------------------------------------------------------------
// Stand-in latexmk compiler (reused from scripts/check-e2e-tracing.mjs).
// It copies the checked-in preview PDF and records every invocation in a
// marker file so compiler invocation is evidence, not an assumption.
// ---------------------------------------------------------------------------
const previewPdf = path.join(REPO, "examples", "papilot-paper", "preview", "main.pdf");
const previewSynctex = path.join(REPO, "examples", "papilot-paper", "preview", "main.synctex.gz");
const previewPdfBytes = fs.existsSync(previewPdf) ? fs.statSync(previewPdf).size : 0;
const stubDir = path.join(scriptTemp, "compiler-bin");
const compilerMarker = path.join(scriptTemp, "compiler-invocations.log");
fs.mkdirSync(stubDir, { recursive: true });
fs.writeFileSync(compilerMarker, "");
const stubScript = `
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
if (args.includes("--version") || args.includes("-v")) { console.log("Latexmk: Version 4.84"); process.exit(0); }
const outdir = (args.find(a => a.startsWith("-outdir=")) || "-outdir=build").slice(8);
const job = (args.find(a => a.startsWith("-jobname=")) || "-jobname=main").slice(9);
const out = path.join(process.cwd(), outdir);
fs.mkdirSync(out, { recursive: true });
fs.appendFileSync(${JSON.stringify(compilerMarker)}, "latexmk\\n");
const pdf = ${JSON.stringify(previewPdf)};
if (fs.existsSync(pdf)) fs.copyFileSync(pdf, path.join(out, job + ".pdf"));
const synctex = ${JSON.stringify(previewSynctex)};
if (fs.existsSync(synctex)) fs.copyFileSync(synctex, path.join(out, job + ".synctex.gz"));
fs.writeFileSync(path.join(out, job + ".log"), "This is pdfTeX\\n");
fs.writeFileSync(path.join(out, job + ".aux"), "");
`;
const pdflatexStub = `if (process.argv.includes("--version") || process.argv.includes("--help")) { console.log("pdfTeX 3.141592653-2.6-1.40.25"); process.exit(0); } console.log("pdfTeX stand-in");`;
fs.writeFileSync(path.join(stubDir, "latexmk.js"), stubScript);
fs.writeFileSync(path.join(stubDir, "latexmk.cmd"), `@echo off\r\n"${process.execPath}" "%dp0%\\latexmk.js" %*\r\n`);
fs.writeFileSync(path.join(stubDir, "pdflatex.js"), pdflatexStub);
fs.writeFileSync(path.join(stubDir, "pdflatex.cmd"), `@echo off\r\n"${process.execPath}" "%dp0%\\pdflatex.js" %*\r\n`);

function findOnPath(names) {
  const dirs = (process.env.PATH || process.env.Path || "").split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    for (const name of names) {
      try { if (fs.existsSync(path.join(dir, name))) return true; } catch { /* ignore */ }
    }
  }
  return false;
}
const realCompilerAvailable = findOnPath(process.platform === "win32"
  ? ["latexmk.exe", "latexmk.cmd", "latexmk.bat", "xelatex.exe", "pdflatex.exe"]
  : ["latexmk", "xelatex", "pdflatex"]);
process.env.PATH = stubDir + path.delimiter + (process.env.PATH || "");
if (process.platform === "win32") process.env.Path = process.env.PATH;

// Load instrumented engine modules after PATH/spawn setup.
const engineServer = await import("../engine/src/server.ts");
const configModule = await import("../engine/src/core/config.ts");
const buildModule = await import("../engine/src/core/build.ts");
const publishModule = await import("../engine/src/core/publish.ts");
const manuscriptModule = await import("../src/server/manuscript.ts");
const appModule = await import("../src/server/app.ts");
const htmlReadingModule = await import("../src/server/html-reading.ts");
const storeModule = await import("../src/server/store.ts");
const workspaceModule = await import("../src/server/workspace.ts");
const updatesModule = await import("../src/server/updates.ts");
const sharedModule = await import("../src/shared.ts");
const { chromium } = await import("../engine/node_modules/@playwright/test/index.mjs");

const { App, createServer } = engineServer;
const { readCompiler } = configModule;
const { Store } = storeModule;
const { Workspace } = workspaceModule;
const { Manuscripts } = manuscriptModule;
const { buildApp, gitQueue } = appModule;
const { Updates } = updatesModule;
const { AGENT_IDS } = sharedModule;
const { HtmlReading, resolveConverter } = htmlReadingModule;

const configuredCompiler = readCompiler();
let converterResolution = null;
try { converterResolution = resolveConverter(process.env); } catch (error) { converterResolution = { error: safeText(error?.message || "converter resolution failed", 180) }; }
const converterAvailable = Boolean(converterResolution && converterResolution.converter && converterResolution.converter.command);
let converterVersion = null;
if (converterAvailable) {
  try {
    const out = childProcess.execFileSync(converterResolution.converter.command, ["--version"], { timeout: 10000, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    converterVersion = safeText(String(out).trim().split(/\r?\n/)[0] || "", 120);
  } catch { converterVersion = "unknown"; }
}

// Instrument engine/manuscript methods with monotonic spans.
let patchedCount = 0;
const patch = (...args) => { if (wrapMethod(...args)) patchedCount++; };
patch(buildModule.Builder.prototype, "resolve", "builder.resolve");
patch(buildModule.Builder.prototype, "cached", "builder.cached");
patch(buildModule.Builder.prototype, "build", "builder.build");
patch(buildModule.Builder.prototype, "buildSeed", "builder.buildSeed");
patch(buildModule.Builder.prototype, "compileOnce", "builder.compileOnce");
patch(buildModule.Builder.prototype, "completed", "builder.completed");
for (const method of ["renderComparison", "renderCached", "renderRound", "submit", "join", "nextRound"]) {
  patch(publishModule.Publisher.prototype, method, `publisher.${method}`);
}
for (const method of ["state", "runBuild", "cachedBuild", "isBuildCurrent", "reanchor", "document", "refresh", "predict", "documentOf"]) {
  patch(Manuscripts.prototype, method, `manuscripts.${method}`);
}
for (const method of ["state", "prewarm", "content", "waitForBuild", "documentOf", "asset"]) {
  patch(HtmlReading.prototype, method, `htmlReading.${method}`);
}
try {
  const changesProto = appModule.Changes?.prototype;
  for (const method of ["state", "detail", "forDocument", "pdf", "decide", "undo"]) {
    if (changesProto) patch(changesProto, method, `changes.${method}`);
  }
} catch { /* Changes export is optional for span naming */ }

const changesModule = await import("../src/server/changes.ts").catch(() => null);
if (changesModule?.Changes) {
  for (const method of ["state", "detail", "forDocument", "pdf", "decide", "undo"]) {
    patch(changesModule.Changes.prototype, method, `changes.${method}`);
  }
}

// ---------------------------------------------------------------------------
// Document fixture and privacy-safe helpers
// ---------------------------------------------------------------------------
function execGit(cwd, ...gitArgs) {
  return childProcess.execFileSync("git", gitArgs, { cwd, stdio: ["ignore", "pipe", "pipe"] }).toString().trim();
}
function prepareMeasurementVariant(dir) {
  // latexml-oxide 0.8.0 on this host does not resolve TikZ, pgfplots,
  // algorithm/algpseudocode or cleveref. Strip those constructs so the HTML
  // modes measure a readable conversion; PDF modes use the same sources via
  // the stand-in compiler, which still serves the repository preview PDF.
  const walk = folder => {
    for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
      const full = path.join(folder, entry.name);
      if (entry.isDirectory()) { walk(full); continue; }
      if (!/\.tex$/.test(entry.name)) continue;
      let source = fs.readFileSync(full, "utf8");
      source = source.replace(/^\\usepackage(\[[^\]]*\])?\{(?:algorithm|algpseudocode|tikz|pgfplots|cleveref)\}\s*$/gm, "");
      source = source.replace(/^\\usetikzlibrary\{[^}]*\}\s*$/gm, "");
      source = source.replace(/^\\pgfplotsset\{[^}]*\}\s*$/gm, "");
      source = source.replace(/^\\crefname\{[^}]*\}\{[^}]*\}\{[^}]*\}\s*$/gm, "");
      source = source.replace(/\\begin\{tikzpicture\}[\s\S]*?\\end\{tikzpicture\}/g, "");
      source = source.replace(/\\begin\{algorithm\}[\s\S]*?\\end\{algorithm\}/g, "");
      source = source.replace(/\\Cref\{/g, "\\ref{");
      source = source.replace(/\\cref\{/g, "\\ref{");
      fs.writeFileSync(full, source);
    }
  };
  walk(dir);
}
function copyPaper(base) {
  const root = path.join(base, "paper");
  const example = path.join(REPO, "examples", "papilot-paper");
  fs.cpSync(example, root, {
    recursive: true,
    filter: source => {
      const relative = path.relative(example, source);
      if (!relative) return true;
      return !["preview", ".git", "build", ".papilot", "node_modules"].includes(relative.split(path.sep)[0]);
    },
  });
  prepareMeasurementVariant(root);
  execGit(root, "init", "-q");
  execGit(root, "config", "user.name", "Measure");
  execGit(root, "config", "user.email", "measure@example.invalid");
  execGit(root, "add", "-A");
  execGit(root, "commit", "-qm", "Paper");
  fs.appendFileSync(path.join(root, "sections", "06-building.tex"), "\nInitial uncommitted sentence for comparison.\n");
  return root;
}
function summarize(list) {
  const values = list.filter(v => typeof v === "number" && Number.isFinite(v)).sort((a, b) => a - b);
  if (!values.length) return { n: 0 };
  const rank = p => values[Math.min(values.length - 1, Math.max(0, Math.ceil(p * values.length) - 1))];
  const mean = values.reduce((a, b) => a + b, 0) / values.length;
  return {
    n: values.length,
    min: +values[0].toFixed(2),
    median: +rank(0.5).toFixed(2),
    p95: +rank(0.95).toFixed(2),
    max: +values[values.length - 1].toFixed(2),
    mean: +mean.toFixed(2),
  };
}
function relativeSpans(spanStart, runStart) {
  return spans.slice(spanStart).filter(span => span.end !== undefined).map(span => ({
    name: span.name,
    start: +(span.start - runStart).toFixed(2),
    dur: span.dur,
    ...(Object.keys(span.attrs || {}).length ? { attrs: { ...span.attrs } } : {}),
  })).sort((a, b) => a.start - b.start || a.dur - b.dur);
}
function collectStageSummary(runs) {
  const names = new Set();
  for (const run of runs) for (const span of run.spans || []) names.add(span.name);
  const out = {};
  for (const name of names) {
    out[name] = summarize(runs.map(run => {
      const matching = (run.spans || []).filter(span => span.name === name);
      return matching.length ? matching.reduce((sum, span) => sum + span.dur, 0) : undefined;
    }));
  }
  return out;
}
function collectResourceSummary(runs) {
  const names = new Set();
  for (const run of runs) for (const res of run.resources || []) names.add(res.path);
  const out = {};
  for (const name of names) {
    const matching = runs.flatMap(run => (run.resources || []).filter(res => res.path === name));
    out[name] = {
      requests: matching.length,
      duration: summarize(matching.map(res => res.duration)),
      ttfb: summarize(matching.map(res => res.ttfb ?? undefined)),
      transferBytes: summarize(matching.map(res => res.transferBytes || undefined)),
    };
  }
  return out;
}
function readMarkerInvocations() {
  try { return fs.readFileSync(compilerMarker, "utf8").split(/\r?\n/).filter(Boolean).length; } catch { return 0; }
}
function resolveBrowserExecutable() {
  const envEdge = process.env.PAPILOT_MEASURE_BROWSER;
  const candidates = [
    envEdge,
    ...(process.platform === "win32" ? [
      "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
      "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
      "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    ] : [
      "/usr/bin/google-chrome",
      "/usr/bin/chromium",
      "/usr/bin/chromium-browser",
    ]),
  ].filter(Boolean);
  for (const candidate of candidates) {
    try { if (fs.existsSync(candidate)) return candidate; } catch { /* ignore */ }
  }
  return undefined;
}

class InertAgent extends EventEmitter {
  ready = false;
  close() {}
}

async function createFixture() {
  const base = fs.mkdtempSync(path.join(scriptTemp, "fixture-"));
  const dataDir = path.join(base, "data");
  fs.mkdirSync(dataDir, { recursive: true });
  const root = copyPaper(base);
  const engine = new App(root);
  const reviewServer = createServer(engine);
  await reviewServer.listen({ host: "127.0.0.1", port: 0 });
  engine.url = `http://127.0.0.1:${reviewServer.server.address().port}`;
  const call = async (route, body) => {
    const response = await fetch(engine.url + route, {
      method: body === undefined ? "GET" : "POST",
      headers: { "Content-Type": "application/json", "X-Review-Token": engine.csrf },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || response.statusText);
    return result;
  };
  const review = { url: engine.url, token: engine.csrf, get: route => call(route), post: (route, body = {}) => call(route, body) };
  const store = new Store(path.join(dataDir, "state.sqlite3"));
  const manuscripts = new Manuscripts();
  const workspace = new Workspace(store, new InertAgent(), async () => review, Object.fromEntries(AGENT_IDS.filter(id => id !== "codex").map(id => [id, new InertAgent()])));
  store.saveProject({ id: "paper", name: "Measurement paper", path: root, createdAt: Date.now() });
  const listener = { kind: "local", port: 0, publicOrigin: "", owner: "" };
  const version = JSON.parse(fs.readFileSync(path.join(REPO, "package.json"), "utf8")).version || "0.0.0";
  const updates = new Updates({ root: REPO, data: dataDir, version, port: 0, supported: false, busy: () => false, shutdown() {}, latest: async () => version });
  const htmlReading = new HtmlReading({
    cacheRoot: path.join(dataDir, "html-reading"),
    env: process.env,
    ...(converterAvailable ? { converter: converterResolution.converter } : {}),
  });
  const server = await buildApp({ precompileIdleMs: 600_000,
    store, workspace, manuscripts, listener, csrf: "measure", serialGit: gitQueue(),
    dist: path.resolve(REPO, "dist"), version, connectReview: async () => review, updates, htmlReading,
  });
  await server.listen({ host: "127.0.0.1", port: 0 });
  listener.port = server.server.address().port;
  const origin = `http://127.0.0.1:${listener.port}`;
  let closed = false;
  return {
    base, dataDir, root, engine, reviewServer, store, manuscripts, workspace, htmlReading, listener, server, origin,
    async close() {
      if (closed) return;
      closed = true;
      try { htmlReading.forgetProject("paper"); } catch { /* ignore */ }
      // Do not call manuscripts.stop() here: it sets the engine process-wide
      // stop flag and would prevent later fixtures from compiling.
      try { manuscripts.forgetProject("paper"); } catch { /* ignore */ }
      try { await server.close(); } catch { /* ignore */ }
      try { await reviewServer.close(); } catch { /* ignore */ }
      try { await engine.close?.(); } catch { /* ignore */ }
      try { fs.rmSync(base, { recursive: true, force: true }); } catch { /* ignore */ }
    },
  };
}

// ---------------------------------------------------------------------------
// Browser-side observer: classifies each animation frame as placeholder, stale
// content or real content, records the three time points, and returns only
// counts/booleans/lengths (never document text or local paths).
// ---------------------------------------------------------------------------
function measureInit(config) {
  const MODE_ARIA = { pdf: "PDF", html: "HTML", changes: "PDF comparison", "html-changes": "HTML comparison" };
  const round2 = value => Math.round(value * 100) / 100;
  if (config && config.presetMode) {
    try {
      localStorage.setItem("papilot:project", config.projectId || "paper");
      localStorage.setItem("papilot:language", "en");
      localStorage.setItem("papilot:places", JSON.stringify({ [`mode:${config.projectId || "paper"}`]: config.presetMode }));
    } catch { /* storage unavailable */ }
  }
  const known = { expectedPdfKey: null, loadedPdfKey: null, expectedHtmlKey: null };
  function freshState() {
    return {
      active: false, done: false, config: {}, mode: null, scenario: null, timeoutMs: 30000,
      t0: null, startedAt: null, uiMs: null, contentMs: null, interactiveMs: null, error: null,
      counts: { placeholder: 0, stale: 0, real: 0, total: 0 },
      kindMs: { placeholder: 0, stale: 0, real: 0 },
      lastNow: null, lastKind: null, stable: 0, info: null, initial: null,
      expected: { ...known },
    };
  }
  let state = freshState();
  let rafId = 0;

  function isVisible(el) {
    if (!el || !el.isConnected) return false;
    const rect = el.getBoundingClientRect();
    const style = getComputedStyle(el);
    return rect.width > 0 && rect.height > 0 && style.display !== "none" && style.visibility !== "hidden" && style.opacity !== "0";
  }
  function keyOfSrc(src) {
    if (!src) return null;
    try { return new URL(src, location.href).searchParams.get("key"); } catch { return null; }
  }
  function activeView() {
    return document.querySelector('.manuscript-view[data-active="true"]');
  }
  function uiVisible(mode) {
    const aria = MODE_ARIA[mode];
    const view = activeView();
    if (!view || !aria) return false;
    const button = view.querySelector(`.pdf-modes button[aria-label="${aria}"]`);
    if (!isVisible(button) || button.getAttribute("aria-pressed") !== "true") return false;
    if (mode === "pdf") return Boolean(view.querySelector(".pdf-view, .pdf-toolbar, .review-placeholder, .manuscript-note"));
    if (mode === "html" || mode === "html-changes") return Boolean(view.querySelector(".html-reading"));
    return Boolean(view.querySelector(".review-viewport, .review-placeholder, .manuscript-note"));
  }
  function inspectState(st) {
    const mode = st.mode;
    const cfg = st.config || {};
    const view = activeView();
    const ui = uiVisible(mode);
    const initial = st.initial || {};
    const expectedPdfKey = st.expected.expectedPdfKey;
    const loadedPdfKey = st.expected.loadedPdfKey;
    const expectedHtmlKey = st.expected.expectedHtmlKey;
    let kind = "placeholder";
    let readable = false;
    let interactive = false;
    const info = {
      uiVisible: ui,
      mode,
      expectedPdfKeyPrefix: expectedPdfKey ? expectedPdfKey.slice(0, 12) : null,
      loadedPdfKeyPrefix: loadedPdfKey ? loadedPdfKey.slice(0, 12) : null,
      expectedHtmlKeyPrefix: expectedHtmlKey ? expectedHtmlKey.slice(0, 12) : null,
      initialPdfKeyPrefix: initial.pdfKey ? initial.pdfKey.slice(0, 12) : null,
      initialHtmlKeyPrefix: initial.htmlKey ? initial.htmlKey.slice(0, 12) : null,
      initialChangeCount: typeof initial.changeCount === "number" ? initial.changeCount : null,
    };

    if (mode === "pdf") {
      const root = view?.querySelector(".pdf-view");
      let pdf = null;
      if (root) {
        const textSpans = root.querySelectorAll(".textLayer span").length;
        const pages = root.querySelectorAll(".page").length;
        const canvases = [...root.querySelectorAll("canvas")].filter(canvas => canvas.width > 0).length;
        const loading = isVisible(root.querySelector(".review-loading"));
        const hasContent = textSpans > 0 && canvases > 0;
        pdf = { hasContent, textSpans, pages, canvases, loading, visible: isVisible(root) };
      }
      const hasContent = Boolean(pdf && pdf.hasContent);
      const stale = hasContent && (
        (cfg.requireChange && initial.pdfKey && loadedPdfKey === initial.pdfKey) ||
        (Boolean(expectedPdfKey) && Boolean(loadedPdfKey) && loadedPdfKey !== expectedPdfKey)
      );
      kind = !hasContent ? "placeholder" : stale ? "stale" : "real";
      readable = hasContent && !pdf.loading && pdf.visible && kind === "real" &&
        (!cfg.requireChange || !initial.pdfKey || loadedPdfKey !== initial.pdfKey);
      interactive = readable && root.querySelector("button:not([disabled])") !== null && root.querySelector(".pdfViewer") !== null;
      info.pdf = pdf ? { ...pdf, keyPrefix: loadedPdfKey ? loadedPdfKey.slice(0, 12) : null } : null;
    } else if (mode === "html" || mode === "html-changes") {
      const root = view?.querySelector(".html-reading");
      const compare = mode === "html-changes";
      let html = null;
      if (root) {
        const iframe = root.querySelector("iframe.html-reading-frame") || root.querySelector("iframe");
        const src = iframe?.getAttribute("src") || "";
        const key = keyOfSrc(src);
        let bodyTextLen = 0;
        let changedMarks = 0;
        let tokenFound = false;
        let docReady = false;
        try {
          const doc = iframe?.contentDocument;
          if (doc?.body) {
            docReady = doc.readyState !== "loading";
            const text = doc.body.innerText || "";
            bodyTextLen = text.trim().length;
            changedMarks = doc.querySelectorAll("mark.papilot-changed, .papilot-changed").length;
            if (cfg.expectText) tokenFound = text.includes(cfg.expectText);
          }
        } catch { /* cross-document access can fail during navigation */ }
        const banner = root.querySelector(".html-reading-banner");
        const bannerVisible = isVisible(banner);
        const revisionBar = root.querySelector(".html-revision-bar");
        const revisionBarVisible = isVisible(revisionBar);
        const revisionsButton = revisionBar?.querySelector(".html-revision-actions button[aria-expanded]");
        const placeholderVisible = isVisible(root.querySelector(".review-placeholder"));
        const iframeVisible = isVisible(iframe);
        const hasContent = Boolean(iframe && src && bodyTextLen > 50 && iframeVisible);
        html = {
          hasContent, bodyTextLen, changedMarks, key, bannerVisible, placeholderVisible, iframeVisible, docReady, tokenFound,
          revisionBar: revisionBar ? { visible: revisionBarVisible, buttons: revisionBar.querySelectorAll("button:not([disabled])").length, revisionsButton: Boolean(revisionsButton) } : null,
        };
      }
      const hasContent = Boolean(html && html.hasContent);
      const stale = hasContent && (
        (cfg.requireChange && initial.htmlKey && html.key === initial.htmlKey) ||
        (Boolean(expectedHtmlKey) && Boolean(html.key) && html.key !== expectedHtmlKey) ||
        Boolean(html.bannerVisible)
      );
      kind = !hasContent ? "placeholder" : stale ? "stale" : "real";
      const updated = !cfg.requireChange || !initial.htmlKey || html.key !== initial.htmlKey;
      const tokenOk = !cfg.expectText || Boolean(html && html.tokenFound);
      readable = hasContent && html.bodyTextLen > 100 && kind === "real" && updated && tokenOk &&
        (!compare || (html.changedMarks > 0));
      if (compare) {
        interactive = readable && html.revisionBar !== null && html.revisionBar.visible && html.revisionBar.buttons > 0 && html.revisionBar.revisionsButton;
      } else {
        interactive = readable && html.docReady && root.querySelector("button:not([disabled])") !== null;
      }
      info.html = html ? {
        hasContent: html.hasContent, bodyTextLen: html.bodyTextLen, changedMarks: html.changedMarks,
        keyPrefix: html.key ? html.key.slice(0, 12) : null, bannerVisible: html.bannerVisible,
        placeholderVisible: html.placeholderVisible, iframeVisible: html.iframeVisible, docReady: html.docReady,
        tokenFound: html.tokenFound, revisionBar: html.revisionBar,
      } : null;
    } else {
      const root = view?.querySelector(".review-viewport");
      let changes = null;
      if (root) {
        const iframe = root.querySelector("iframe");
        let changeCount = 0;
        let visuals = 0;
        let carried = 0;
        let framePending = 0;
        let frameTextLen = 0;
        let fileFound = !cfg.expectFile;
        let frameButtons = 0;
        try {
          const doc = iframe?.contentDocument;
          if (doc) {
            changeCount = doc.querySelectorAll(".change").length;
            visuals = doc.querySelectorAll(".change img, .change canvas, .change .paper-page, .change .pdf-strip, .change .paper-slice, .change .page").length;
            carried = doc.querySelectorAll(".change-carried").length;
            framePending = doc.querySelectorAll(".comparison-pending, .comparison-waiting, .compare-pairing").length;
            const text = doc.body?.innerText || "";
            frameTextLen = text.trim().length;
            if (cfg.expectFile) fileFound = text.includes(cfg.expectFile);
            frameButtons = doc.querySelectorAll("button:not([disabled])").length;
          }
        } catch { /* iframe may not be ready */ }
        const pendingWrapper = root.classList.contains("review-pending");
        const loadingVisible = isVisible(root.querySelector(".review-loading"));
        const hasContent = changeCount > 0 && frameTextLen > 20;
        changes = { hasContent, changeCount, visuals, carried, framePending, pendingWrapper, loadingVisible, frameTextLen, fileFound, frameButtons, visible: isVisible(root) };
      }
      const hasContent = Boolean(changes && changes.hasContent);
      const stale = hasContent && (
        changes.carried > 0 ||
        (cfg.requireChange && typeof initial.changeCount === "number" && changes.changeCount <= initial.changeCount)
      );
      const pending = Boolean(changes && (changes.pendingWrapper || changes.loadingVisible || changes.framePending > 0));
      kind = !hasContent ? "placeholder" : stale ? "stale" : pending ? "placeholder" : "real";
      readable = hasContent && !pending && !stale && changes.visible && changes.fileFound &&
        (!cfg.requireChange || typeof initial.changeCount !== "number" || changes.changeCount > initial.changeCount);
      interactive = readable && changes.frameButtons > 0;
      info.changes = changes ? {
        hasContent: changes.hasContent, changeCount: changes.changeCount, visuals: changes.visuals,
        carried: changes.carried, framePending: changes.framePending, pendingWrapper: changes.pendingWrapper,
        loadingVisible: changes.loadingVisible, frameTextLen: changes.frameTextLen, fileFound: changes.fileFound,
        frameButtons: changes.frameButtons, visible: changes.visible,
      } : null;
    }
    info.candidate = kind;
    info.readable = readable;
    info.interactive = interactive;
    return { kind, ui, readable, interactive, info };
  }
  function captureInitial(mode) {
    const result = { pdfKey: known.loadedPdfKey || null, htmlKey: null, changeCount: null };
    const view = activeView();
    if (mode === "html" || mode === "html-changes") {
      const iframe = view?.querySelector(".html-reading iframe");
      result.htmlKey = keyOfSrc(iframe?.getAttribute("src"));
    }
    if (mode === "changes") {
      try {
        const doc = view?.querySelector(".review-viewport iframe")?.contentDocument;
        result.changeCount = doc ? doc.querySelectorAll(".change").length : 0;
      } catch { result.changeCount = 0; }
    }
    return result;
  }
  function reset(configValue) {
    const cfg = configValue || {};
    state = freshState();
    state.config = cfg;
    state.mode = cfg.mode;
    state.scenario = cfg.scenario || null;
    state.timeoutMs = Number.isFinite(cfg.timeoutMs) ? cfg.timeoutMs : 30000;
    state.expected = { ...known };
    if (cfg.requireChange) state.initial = captureInitial(cfg.mode);
    return state;
  }
  function schedule() {
    if (!rafId) rafId = requestAnimationFrame(tick);
  }
  function tick(now) {
    rafId = 0;
    if (!state.active) return;
    if (state.t0 === null || state.t0 === undefined) { schedule(); return; }
    const snap = inspectState(state);
    const elapsed = Math.max(0, now - state.t0);
    const dt = state.lastNow === null ? 0 : Math.max(0, now - state.lastNow);
    state.counts[snap.kind] += 1;
    state.counts.total += 1;
    state.kindMs[snap.kind] += dt;
    state.lastNow = now;
    state.lastKind = snap.kind;
    state.info = snap.info;
    if (snap.ui && state.uiMs === null) state.uiMs = round2(elapsed);
    if (snap.readable && state.contentMs === null) state.contentMs = round2(elapsed);
    if (snap.readable && snap.interactive) {
      state.stable += 1;
      if (state.stable >= 2) {
        if (state.interactiveMs === null) state.interactiveMs = round2(elapsed);
        state.done = true;
        state.active = false;
      }
    } else {
      state.stable = 0;
    }
    if (!state.done && elapsed >= state.timeoutMs) {
      state.error = "timeout";
      state.done = true;
      state.active = false;
    }
    if (state.active) schedule();
  }
  function begin(cfg) {
    if (rafId) { cancelAnimationFrame(rafId); rafId = 0; }
    reset(cfg);
    state.active = true;
    state.done = false;
    state.t0 = null;
    state.startedAt = null;
    return true;
  }
  function start(cfg) {
    if (rafId) { cancelAnimationFrame(rafId); rafId = 0; }
    reset(cfg);
    state.active = true;
    state.done = false;
    state.t0 = cfg.t0 === null || cfg.t0 === undefined ? 0 : cfg.t0;
    state.startedAt = state.t0;
    if (cfg.uiAlreadyVisible && uiVisible(state.mode)) state.uiMs = 0;
    schedule();
    return state.t0;
  }
  function markStart(value) {
    state.t0 = typeof value === "number" ? value : performance.now();
    state.startedAt = state.t0;
    state.lastNow = null;
    state.lastKind = null;
    state.stable = 0;
    if (state.config.uiAlreadyVisible && uiVisible(state.mode)) state.uiMs = 0;
    schedule();
    return state.t0;
  }
  function setExpected(patch) {
    if (!patch || typeof patch !== "object") return;
    for (const key of ["expectedPdfKey", "loadedPdfKey", "expectedHtmlKey"]) {
      if (patch[key]) {
        known[key] = patch[key];
        if (state.expected) state.expected[key] = patch[key];
      }
    }
  }
  function result() {
    const initial = state.initial;
    return {
      scenario: state.scenario,
      mode: state.mode,
      done: state.done,
      failure: state.done ? state.error : null,
      uiMs: state.uiMs,
      contentMs: state.contentMs,
      interactiveMs: state.interactiveMs,
      frames: { ...state.counts },
      kindMs: {
        placeholder: round2(state.kindMs.placeholder),
        stale: round2(state.kindMs.stale),
        real: round2(state.kindMs.real),
      },
      elapsedMs: state.startedAt === null || state.startedAt === undefined ? null : round2(Math.max(0, performance.now() - state.startedAt)),
      startedAt: state.startedAt,
      timeoutMs: state.timeoutMs,
      expected: {
        expectedPdfKeyPrefix: state.expected.expectedPdfKey ? state.expected.expectedPdfKey.slice(0, 12) : null,
        loadedPdfKeyPrefix: state.expected.loadedPdfKey ? state.expected.loadedPdfKey.slice(0, 12) : null,
        expectedHtmlKeyPrefix: state.expected.expectedHtmlKey ? state.expected.expectedHtmlKey.slice(0, 12) : null,
      },
      initial: initial ? {
        pdfKeyPrefix: initial.pdfKey ? initial.pdfKey.slice(0, 12) : null,
        htmlKeyPrefix: initial.htmlKey ? initial.htmlKey.slice(0, 12) : null,
        changeCount: typeof initial.changeCount === "number" ? initial.changeCount : null,
      } : null,
      info: state.info,
    };
  }
  function forceStop(reason) {
    if (!state.done) {
      state.error = reason || "timeout";
      state.done = true;
      state.active = false;
    }
    return result();
  }
  window.__papilotMeasure = {
    begin, start, markStart, setExpected, result, forceStop,
    isDone: () => state.done,
    identity: () => ({ ...known }),
    snapshot: () => inspectState(state).info,
  };
  if (config && config.autoStart) start({ ...config, t0: config.t0 === undefined ? 0 : config.t0 });
}

// ---------------------------------------------------------------------------
// Playwright session helpers and Node-side response tracking
// ---------------------------------------------------------------------------
const MODES = [
  { key: "pdf", label: "pdf-reading" },
  { key: "html", label: "html-reading" },
  { key: "changes", label: "pdf-comparison" },
  { key: "html-changes", label: "html-comparison" },
];
const MODE_LABEL = Object.fromEntries(MODES.map(({ key, label }) => [key, label]));
function runBrief(run) {
  return JSON.stringify({
    scenario: run.scenario, mode: run.mode, failure: run.failure,
    uiMs: run.uiMs, contentMs: run.contentMs, interactiveMs: run.interactiveMs,
    frames: run.frames, info: run.info,
  });
}
const evidenceState = {
  pdfArtifacts: [],
  htmlReadyKeys: new Set(),
  htmlContentResponses: new Set(),
  htmlConverterSpawns: 0,
  latexmkSpawns: 0,
};
function recordTrackerEvidence(tracker) {
  if (!tracker) return;
  for (const entry of tracker.htmlReady || []) {
    if (entry.keyPrefix) evidenceState.htmlReadyKeys.add(entry.keyPrefix);
  }
  for (const entry of tracker.htmlContent || []) {
    if (entry.keyPrefix) evidenceState.htmlContentResponses.add(`${entry.keyPrefix}:${entry.contentLength ?? 0}`);
  }
}
function attachPageEvents(page, origin, tracker, errors, httpErrors) {
  const originUrl = new URL(origin);
  page.on("pageerror", error => {
    errors.push({ kind: "pageerror", message: safeText(error?.message || "page error", 160) });
  });
  page.on("console", message => {
    if (message.type() === "error") errors.push({ kind: "console", message: safeText(message.text(), 160) });
  });
  page.on("response", response => {
    try {
      const url = new URL(response.url());
      if (url.protocol !== "http:" && url.protocol !== "https:") return;
      const pathname = url.pathname;
      const status = response.status();
      const measured = pathname.startsWith("/api/") || pathname.startsWith("/review/") || pathname.startsWith("/manuscript");
      if (measured && status >= 400) {
        const entry = { path: pathname, status };
        httpErrors.push(entry);
        response.text().then(text => { entry.body = safeText(text, 200); }).catch(() => {});
      }
      if (url.origin !== originUrl.origin) return;
      if (pathname === "/api/projects/paper/manuscript" && status < 400) {
        response.json().then(data => {
          const key = data?.build?.key;
          if (typeof key !== "string") return;
          tracker.expectedPdfKey = key;
          page.evaluate(k => window.__papilotMeasure?.setExpected({ expectedPdfKey: k }), key).catch(() => {});
        }).catch(() => {});
        return;
      }
      if (pathname === "/api/projects/paper/manuscript.pdf") {
        const key = url.searchParams.get("key");
        if (!key || (status !== 200 && status !== 206)) return;
        const markLoaded = () => {
          tracker.loadedPdfKey = key;
          tracker.pdfResponses.push({ status, keyPrefix: key.slice(0, 12), contentLength: Number(response.headers()["content-length"]) || null });
          page.evaluate(k => window.__papilotMeasure?.setExpected({ loadedPdfKey: k }), key).catch(() => {});
        };
        if (typeof response.finished === "function") {
          response.finished().then(markLoaded).catch(() => {});
        } else {
          markLoaded();
        }
        return;
      }
      if (pathname === "/api/projects/paper/manuscript/html" && status < 400) {
        response.json().then(data => {
          if (data?.status !== "ready" || typeof data?.key !== "string") return;
          tracker.expectedHtmlKey = data.key;
          tracker.htmlReady.push({ keyPrefix: data.key.slice(0, 12) });
          page.evaluate(k => window.__papilotMeasure?.setExpected({ expectedHtmlKey: k }), data.key).catch(() => {});
        }).catch(() => {});
        return;
      }
      if (pathname === "/api/projects/paper/manuscript/html/content" && status === 200) {
        const key = url.searchParams.get("key");
        if (key) tracker.htmlContent.push({ keyPrefix: key.slice(0, 12), contentLength: Number(response.headers()["content-length"]) || null });
      }
    } catch { /* ignore malformed response URLs */ }
  });
}
async function readResources(page, since) {
  try {
    return await page.evaluate(cutoff => {
      const out = [];
      let entries = [];
      try { entries = performance.getEntriesByType("resource") || []; } catch { entries = []; }
      for (const entry of entries) {
        if (entry.startTime < (cutoff || 0)) continue;
        let pathname = "";
        try { pathname = new URL(entry.name).pathname; } catch { continue; }
        if (!(pathname.startsWith("/api/") || pathname.startsWith("/review/") || pathname.startsWith("/manuscript"))) continue;
        out.push({
          path: pathname,
          at: Math.round((entry.startTime - (cutoff || 0)) * 100) / 100,
          duration: Math.round(entry.duration * 100) / 100,
          ttfb: entry.responseStart > 0 ? Math.round((entry.responseStart - entry.startTime) * 100) / 100 : null,
          transferBytes: entry.transferSize || null,
          encodedBytes: entry.encodedBodySize || null,
        });
      }
      return out.sort((a, b) => a.at - b.at);
    }, since || 0);
  } catch { return []; }
}
function emptyResult(scenario, mode, failure) {
  return {
    scenario, mode, done: false, failure: failure || "observer-missing",
    uiMs: null, contentMs: null, interactiveMs: null, elapsedMs: null,
    frames: { placeholder: 0, stale: 0, real: 0, total: 0 },
    kindMs: { placeholder: 0, stale: 0, real: 0 },
    expected: { expectedPdfKeyPrefix: null, loadedPdfKeyPrefix: null, expectedHtmlKeyPrefix: null },
    initial: null, info: null,
  };
}
function buildRun({ scenario, mode, result, errors, httpErrors, spanStart, runStart, resources, tracker }) {
  const effective = result || emptyResult(scenario, mode, "observer-missing");
  const errorList = errors || [];
  const httpList = httpErrors || [];
  const pageErrors = errorList.filter(e => e.kind === "pageerror").length;
  const failure = effective.failure || (pageErrors ? "page-error" : httpList.length ? "http-error" : null);
  const spanList = relativeSpans(spanStart, runStart);
  return {
    scenario,
    mode,
    done: Boolean(effective.done),
    failure,
    uiMs: effective.uiMs,
    contentMs: effective.contentMs,
    interactiveMs: effective.interactiveMs,
    elapsedMs: effective.elapsedMs,
    frames: effective.frames,
    kindMs: effective.kindMs,
    expected: effective.expected,
    initial: effective.initial,
    info: effective.info,
    pageErrors: errorList.filter(e => e.kind === "pageerror").length,
    consoleErrors: errorList.filter(e => e.kind === "console").length,
    errorMessages: errorList.slice(0, 5).map(e => ({ kind: e.kind, message: safeText(e.message, 160) })),
    httpErrors: httpList.slice(0, 10),
    compilerInvocations: spanList.filter(s => s.name === "spawn:latexmk").length,
    htmlConverterInvocations: spanList.filter(s => s.name.startsWith("spawn:latexml")).length,
    spans: spanList,
    resources: resources || [],
  };
}
async function waitObserverDone(page, timeoutMs) {
  try {
    await page.waitForFunction(() => window.__papilotMeasure && window.__papilotMeasure.isDone(), null, {
      timeout: timeoutMs + DONE_TIMEOUT_PAD_MS,
      polling: 50,
    });
    return await page.evaluate(() => window.__papilotMeasure.result());
  } catch {
    try {
      return await page.evaluate(() => window.__papilotMeasure.forceStop("timeout"));
    } catch { return null; }
  }
}
function makeProtocol() {
  return { errors: [], httpErrors: [] };
}
async function openPageSession(fixture, mode, scenario, timeoutMs) {
  const context = await browser.newContext({ locale: "en-US", viewport: { width: 1440, height: 1000 } });
  const page = await context.newPage();
  const protocol = makeProtocol();
  const tracker = { expectedPdfKey: null, loadedPdfKey: null, expectedHtmlKey: null, pdfResponses: [], htmlReady: [], htmlContent: [] };
  attachPageEvents(page, fixture.origin, tracker, protocol.errors, protocol.httpErrors);
  const config = { autoStart: true, scenario, mode, timeoutMs, projectId: "paper", presetMode: mode, t0: 0 };
  await page.addInitScript(measureInit, config);
  const spanStart = spans.length;
  const runStart = performance.now();
  let navigationFailure = null;
  try {
    await page.goto(fixture.origin, { waitUntil: "domcontentloaded", timeout: Math.min(timeoutMs, 60000) });
  } catch (error) {
    navigationFailure = safeText(error?.message || "navigation failed", 140);
  }
  const result = await waitObserverDone(page, timeoutMs);
  const resources = await readResources(page, 0);
  recordTrackerEvidence(tracker);
  const run = buildRun({
    scenario, mode: MODE_LABEL[mode], result,
    errors: protocol.errors, httpErrors: protocol.httpErrors,
    spanStart, runStart, resources, tracker,
  });
  if (navigationFailure && !run.failure) run.failure = "navigation-error";
  return { context, page, protocol, tracker, result, run };
}
async function measureUpdateOnSession(session, fixture, mode, runIndex) {
  const token = `MeasureToken${runIndex + 1}${mode.replace(/[^a-zA-Z0-9]/g, "")}`;
  const config = {
    autoStart: false, scenario: "updateAfterEdit", mode, timeoutMs: UPDATE_TIMEOUT_MS,
    requireChange: true, expectText: token, expectFile: "07-geometry.tex", uiAlreadyVisible: true,
  };
  await session.page.evaluate(cfg => window.__papilotMeasure.begin(cfg), config);
  const errorStart = session.protocol.errors.length;
  const httpStart = session.protocol.httpErrors.length;
  const spanStart = spans.length;
  const runStart = performance.now();
  let editFailure = null;
  let started = null;
  try {
    started = await session.page.evaluate(() => {
      const t = performance.now();
      window.__papilotMeasure.markStart(t);
      return t;
    });
    fs.appendFileSync(path.join(fixture.root, "sections", "07-geometry.tex"), `\n\n${token}\n`);
  } catch (error) {
    editFailure = safeText(error?.message || "edit failed", 140);
  }
  const result = await waitObserverDone(session.page, UPDATE_TIMEOUT_MS);
  const resources = await readResources(session.page, result?.startedAt ?? started ?? 0);
  recordTrackerEvidence(session.tracker);
  const run = buildRun({
    scenario: "updateAfterEdit", mode: MODE_LABEL[mode], result,
    errors: session.protocol.errors.slice(errorStart),
    httpErrors: session.protocol.httpErrors.slice(httpStart),
    spanStart, runStart, resources, tracker: session.tracker,
  });
  if (editFailure && !run.failure) run.failure = "edit-error";
  return run;
}
async function measureSwitchTo(page, protocol, mode, timeoutMs) {
  const config = { autoStart: false, scenario: "modeSwitch", mode, timeoutMs };
  await page.evaluate(cfg => window.__papilotMeasure.begin(cfg), config);
  const errorStart = protocol.errors.length;
  const httpStart = protocol.httpErrors.length;
  const spanStart = spans.length;
  const runStart = performance.now();
  let clicked = false;
  let started = null;
  try {
    const click = await page.evaluate(targetMode => {
      const aria = { pdf: "PDF", html: "HTML", changes: "PDF comparison", "html-changes": "HTML comparison" }[targetMode];
      const view = document.querySelector('.manuscript-view[data-active="true"]');
      const button = view?.querySelector(`.pdf-modes button[aria-label="${aria}"]`) || null;
      const t = performance.now();
      window.__papilotMeasure.markStart(t);
      if (button) button.click();
      return { t, clicked: Boolean(button) };
    }, mode);
    started = click.t;
    clicked = click.clicked;
  } catch { /* reported as control-not-found below */ }
  const result = await waitObserverDone(page, timeoutMs);
  const resources = await readResources(page, result?.startedAt ?? started ?? 0);
  const run = buildRun({
    scenario: "modeSwitch", mode: MODE_LABEL[mode], result,
    errors: protocol.errors.slice(errorStart), httpErrors: protocol.httpErrors.slice(httpStart),
    spanStart, runStart, resources, tracker: null,
  });
  if (!clicked && !run.failure) run.failure = "control-not-found";
  return run;
}
async function measureSwitchSession(fixture) {
  const context = await browser.newContext({ locale: "en-US", viewport: { width: 1440, height: 1000 } });
  const page = await context.newPage();
  const protocol = makeProtocol();
  const tracker = { expectedPdfKey: null, loadedPdfKey: null, expectedHtmlKey: null, pdfResponses: [], htmlReady: [], htmlContent: [] };
  attachPageEvents(page, fixture.origin, tracker, protocol.errors, protocol.httpErrors);
  await page.addInitScript(measureInit, { autoStart: true, scenario: "warmupModeSwitch", mode: "pdf", timeoutMs: COLD_TIMEOUT_MS, projectId: "paper", presetMode: "pdf", t0: 0 });
  await page.goto(fixture.origin, { waitUntil: "domcontentloaded", timeout: 60000 });
  await waitObserverDone(page, COLD_TIMEOUT_MS);
  recordTrackerEvidence(tracker);
  const order = ["html", "changes", "html-changes", "pdf"];
  for (const mode of order) {
    if (!converterAvailable && (mode === "html" || mode === "html-changes")) continue;
    const warmRun = await measureSwitchTo(page, protocol, mode, SWITCH_TIMEOUT_MS);
    console.error("  warmup switch:", runBrief(warmRun));
  }
  const runs = [];
  for (const mode of order) {
    if (!converterAvailable && (mode === "html" || mode === "html-changes")) continue;
    const run = await measureSwitchTo(page, protocol, mode, SWITCH_TIMEOUT_MS);
    console.error("  measured switch:", runBrief(run));
    runs.push(run);
  }
  recordTrackerEvidence(tracker);
  await context.close();
  return runs;
}

function summarizeCell(scenario, label, runs) {
  const failed = runs.filter(run => run.failure !== null);
  const failureCauses = {};
  for (const run of failed) failureCauses[run.failure] = (failureCauses[run.failure] || 0) + 1;
  const sumField = (field) => runs.reduce((sum, run) => sum + (Number.isFinite(run[field]) ? run[field] : 0), 0);
  const sumFrames = (kind) => runs.reduce((sum, run) => sum + (run.frames?.[kind] || 0), 0);
  const sumKindMs = (kind) => runs.reduce((sum, run) => sum + (run.kindMs?.[kind] || 0), 0);
  return {
    scenario,
    mode: label,
    n: runs.length,
    successful: runs.length - failed.length,
    failures: failed.length,
    errorRate: runs.length ? +((failed.length / runs.length).toFixed(4)) : 0,
    failureCauses,
    uiMs: summarize(runs.map(run => run.uiMs ?? undefined)),
    contentMs: summarize(runs.map(run => run.contentMs ?? undefined)),
    interactiveMs: summarize(runs.map(run => run.interactiveMs ?? undefined)),
    frames: {
      placeholder: summarize(runs.map(run => run.frames?.placeholder)),
      stale: summarize(runs.map(run => run.frames?.stale)),
      real: summarize(runs.map(run => run.frames?.real)),
      total: summarize(runs.map(run => run.frames?.total)),
    },
    frameTotals: {
      placeholder: sumFrames("placeholder"),
      stale: sumFrames("stale"),
      real: sumFrames("real"),
      total: sumFrames("total"),
    },
    kindMs: {
      placeholder: summarize(runs.map(run => run.kindMs?.placeholder)),
      stale: summarize(runs.map(run => run.kindMs?.stale)),
      real: summarize(runs.map(run => run.kindMs?.real)),
    },
    kindMsTotals: {
      placeholder: +sumKindMs("placeholder").toFixed(2),
      stale: +sumKindMs("stale").toFixed(2),
      real: +sumKindMs("real").toFixed(2),
    },
    elapsedMs: summarize(runs.map(run => run.elapsedMs ?? undefined)),
    stageSummary: collectStageSummary(runs),
    resourceSummary: collectResourceSummary(runs),
    runs,
  };
}

const browserExecutable = resolveBrowserExecutable();
const browser = await chromium.launch({
  ...(browserExecutable ? { executablePath: browserExecutable } : {}),
  headless: true,
  args: ["--no-sandbox"],
});
const browserLabel = browserExecutable ? safeExecutableName(browserExecutable) : "bundled-chromium";
const cellRuns = {};
function addRun(scenario, label, run) {
  if (!cellRuns[scenario]) cellRuns[scenario] = {};
  if (!cellRuns[scenario][label]) cellRuns[scenario][label] = [];
  cellRuns[scenario][label].push(run);
}
const activeModes = MODES.filter(item => converterAvailable || !(item.key === "html" || item.key === "html-changes"));

let exitCode = 0;
try {
  for (let runIndex = 0; runIndex < RUNS; runIndex++) {
    for (const { key, label } of activeModes) {
      console.error(`[${runIndex + 1}/${RUNS}] ${label}: cold open, warm open, update after edit`);
      const fixture = await createFixture();
      try {
        const cold = await openPageSession(fixture, key, "coldOpen", COLD_TIMEOUT_MS);
        addRun("coldOpen", label, cold.run);
        console.error("  cold:", runBrief(cold.run));
        if (key === "pdf") {
          try {
            const state = await (await fetch(`${fixture.origin}/api/projects/paper/manuscript`)).json();
            const buildKey = state?.build?.key;
            if (typeof buildKey === "string" && buildKey) {
              const response = await fetch(`${fixture.origin}/api/projects/paper/manuscript.pdf?key=${buildKey}`);
              const bytes = Buffer.from(await response.arrayBuffer());
              evidenceState.pdfArtifacts.push({
                keyPrefix: buildKey.slice(0, 12),
                bytes: bytes.length,
                equalsPreviewBytes: previewPdfBytes > 0 && bytes.length === previewPdfBytes,
              });
            }
          } catch { /* evidence fetch is best effort */ }
        }
        await cold.context.close();

        const warm = await openPageSession(fixture, key, "warmOpen", WARM_TIMEOUT_MS);
        addRun("warmOpen", label, warm.run);
        console.error("  warm:", runBrief(warm.run));
        const update = await measureUpdateOnSession(warm, fixture, key, runIndex);
        addRun("updateAfterEdit", label, update);
        console.error("  update:", runBrief(update));
        await warm.context.close();
      } finally {
        await fixture.close();
      }
      console.error(`  done ${label} run ${runIndex + 1}/${RUNS}`);
    }

    console.error(`[${runIndex + 1}/${RUNS}] modeSwitch`);
    const switchFixture = await createFixture();
    try {
      const switchRuns = await measureSwitchSession(switchFixture);
      for (const run of switchRuns) {
        addRun("modeSwitch", run.mode, run);
        console.error("  switch:", runBrief(run));
      }
    } finally {
      await switchFixture.close();
    }

    console.error(`[${runIndex + 1}/${RUNS}] concurrentOpen`);
    const concurrentFixture = await createFixture();
    try {
      const sessions = await Promise.all(activeModes.map(item => openPageSession(concurrentFixture, item.key, "concurrentOpen", COLD_TIMEOUT_MS)));
      for (const session of sessions) {
        addRun("concurrentOpen", session.run.mode, session.run);
        console.error("  concurrent:", runBrief(session.run));
      }
      await Promise.all(sessions.map(session => session.context.close()));
    } finally {
      await concurrentFixture.close();
    }
  }
} catch (error) {
  exitCode = 1;
  console.error("measurement failed:", safeText(error?.stack || error?.message || String(error), 400));
}

const scenarioSummaries = {};
for (const [scenario, byMode] of Object.entries(cellRuns)) {
  scenarioSummaries[scenario] = {};
  for (const [label, runs] of Object.entries(byMode)) {
    scenarioSummaries[scenario][label] = summarizeCell(scenario, label, runs);
  }
}

const markerInvocations = readMarkerInvocations();
const compileOnceSpans = spans.filter(span => span.name === "builder.compileOnce").length;
const converterSpawns = spans.filter(span => span.name.startsWith("spawn:latexml")).length;
let branch = "";
let head = "";
let dirty = false;
try {
  branch = execGit(REPO, "rev-parse", "--abbrev-ref", "HEAD");
  head = execGit(REPO, "rev-parse", "--short", "HEAD");
  dirty = execGit(REPO, "status", "--porcelain").length > 0;
} catch { /* git metadata is optional */ }

const notMeasured = [
  {
    cell: "real TeX compilation (latexmk/xelatex/pdflatex)",
    detail: realCompilerAvailable
      ? "A TeX executable exists on PATH, but this harness intentionally uses the reproducible stand-in latexmk described in the evidence block."
      : "No TeX distribution is installed on the measuring host; the configured latexmk is exercised through the stand-in latexmk that copies the repository preview PDF.",
  },
];
if (!converterAvailable) {
  notMeasured.push({
    cell: "html-reading and html-comparison cells",
    detail: "latexml-oxide converter was not available: " + safeText(converterResolution?.error || "not found", 180),
  });
} else {
  notMeasured.push({
    cell: "html-reading and html-comparison on the unmodified examples/papilot-paper",
    detail: "latexml-oxide 0.8.0 on this host reports errors for TikZ, pgfplots, algorithm/algpseudocode and cleveref constructs; HTML baseline uses the documented measurement variant with those constructs stripped.",
  });
}

const output = {
  schema: 1,
  task: "Yyu-ang/papilot#54 subtask A: four-mode reading measurement baseline",
  generatedAt: new Date().toISOString(),
  environment: {
    platform: process.platform,
    arch: process.arch,
    osRelease: safeText(os.release(), 80),
    cpus: os.cpus().length,
    totalMemMB: Math.round(os.totalmem() / (1024 * 1024)),
    node: process.version,
    browser: browserLabel,
    headless: true,
    viewport: "1440x1000",
    runs: RUNS,
    document: {
      source: "examples/papilot-paper",
      variant: "measurement variant: TikZ, pgfplots, algorithm/algpseudocode and cleveref constructs stripped for latexml-oxide 0.8.0",
      initialDirtyEdit: "appended one sentence in sections/06-building.tex before measurement",
      updateEdit: "appended one marker paragraph in sections/07-geometry.tex per update measurement",
    },
    git: { branch, head, dirty },
    compiler: {
      configured: configuredCompiler,
      execution: "stand-in-latexmk",
      realCompilerAvailableOnPath: realCompilerAvailable,
      evidence: {
        markerInvocations,
        compileOnceSpans,
        pdfArtifactsAttempted: evidenceState.pdfArtifacts.length,
        pdfArtifactsMatchPreviewBytes: evidenceState.pdfArtifacts.filter(a => a.equalsPreviewBytes).length,
        sampleArtifact: evidenceState.pdfArtifacts[0] || null,
        invoked: markerInvocations > 0 && compileOnceSpans > 0 && evidenceState.pdfArtifacts.length > 0,
      },
    },
    htmlConverter: {
      configured: converterAvailable ? "latexml-oxide" : null,
      version: converterVersion,
      available: converterAvailable,
      resolution: converterAvailable
        ? "resolved via PAPILOT_LATEXML_OXIDE or PATH"
        : safeText(converterResolution?.error || "not found", 200),
      evidence: {
        spawnSpans: converterSpawns,
        readyStateKeys: evidenceState.htmlReadyKeys.size,
        contentResponses: evidenceState.htmlContentResponses.size,
        invoked: converterSpawns > 0 && evidenceState.htmlReadyKeys.size > 0 && evidenceState.htmlContentResponses.size > 0,
      },
    },
    definitions: {
      timePoints: {
        uiMs: "first animation frame where the target mode's UI (mode switch pressed and target view container) is visible",
        contentMs: "first animation frame where readable content of the correct version is visible",
        interactiveMs: "first animation frame where the correct content is readable and the mode's review controls are usable; requires two consecutive frames",
      },
      frames: {
        placeholder: "no readable content yet (loading placeholder or empty target view)",
        stale: "older/earlier version visibly displayed while a newer version is expected or being built, or product stale/carried marker visible",
        real: "current version content visibly displayed",
      },
      timingOrigin: "browser performance.now relative to navigation start for opens, or to the measured mode-switch click/edit start for mode switch and update",
    },
    notes: [
      realCompilerAvailable
        ? "PDF modes use a deliberate stand-in latexmk that copies the repository preview PDF so results stay comparable with the 2026-12-28 baseline. A TeX executable exists on PATH but this harness does not invoke it; PDF build timings are the stand-in's process time, not real typesetting. The configured compiler is latexmk and the stand-in was actually invoked (marker file and spawn spans, plus PDF bytes matching the preview)."
        : "PDF modes use a stand-in latexmk that copies the repository preview PDF because no TeX distribution is installed on the measuring host. The configured compiler is latexmk and the stand-in was actually invoked (marker file and spawn spans, plus PDF bytes matching the preview).",
      "HTML modes use latexml-oxide 0.8.0 on the measurement variant of examples/papilot-paper with TikZ, pgfplots, algorithm/algpseudocode and cleveref constructs stripped. The unmodified paper exercises those constructs and the converter on this host reported errors for them; HTML measurements of the unmodified paper are recorded as not measured with reason.",
      "Cold open uses a fresh fixture/server/data directory and a fresh browser context; warm open uses a fresh browser context against the same fixture/server/build and HTML caches.",
      "Mode switch measures hot switches after all four views were visited once in the same page; the warm-up cycle is discarded. First-visit behavior is covered by cold/warm open.",
      "Update after edit starts at the observer start immediately before appending the marker paragraph to sections/07-geometry.tex and waits for the new version to become readable and interactive.",
      "Concurrent open launches the four modes simultaneously in four separate browser contexts against one fresh fixture per trial.",
      "Frame counts are requestAnimationFrame samples classified from measurement start until interactive-ready or timeout. Counts and milliseconds are reported separately for placeholders, stale content and real content.",
      "Summary fields report n = number of finite measured values; cell.n is runs attempted and cell.errorRate counts runs with a failure or runtime/HTTP error.",
    ],
    notMeasured,
  },
  scenarios: scenarioSummaries,
};
const sanitized = sanitizeTraceForOutput(output);
const sensitiveFindings = findSensitiveTraceData(sanitized);
if (sensitiveFindings.length) {
  console.error("privacy check failed:", sensitiveFindings.join(", "));
  exitCode = 1;
} else if (Object.keys(cellRuns).length) {
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(sanitized, null, 2) + "\n");
  console.error("wrote sanitized baseline:", OUT);
} else {
  console.error("no measurements collected");
  exitCode = 1;
}
try { await browser.close(); } catch { /* ignore */ }
try { fs.rmSync(scriptTemp, { recursive: true, force: true }); } catch { /* ignore */ }
process.exit(exitCode);
