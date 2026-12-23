#!/usr/bin/env node
// End-to-end latency baseline for Papilot (REQ-1948639b / issue #34 P0).
//
// Records monotonic spans with node:perf_hooks around real engine work on the
// same real paper (examples/papilot-paper): an edited task's snapshot, export,
// TeX build, PDF ready, comparison render, HTTP answer, and browser paint.
// Reuses the monkey-patch pattern of scripts/check-note-preview-performance.mjs
// and Playwright/CDP like the UI check scripts. Read-only instrumentation: it
// wraps existing methods at runtime and never changes scheduling logic.
//
// Run: node --import tsx scripts/check-e2e-tracing.mjs [--runs 5]
//        [--paper <dir>] [--out test-results/e2e-tracing-baseline.json]
//        [--compiler auto|real|stub] [--browser <exe|edge|chromium>]
//        [--only edit,http,browser,mcp]
//
// Privacy: only span names, durations, counts and cache outcomes are written.
// Paper text, tokens and private paths never enter the baseline JSON.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import childProcess from "node:child_process";
import { execFileSync } from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { performance } from "node:perf_hooks";
import { fileURLToPath, pathToFileURL } from "node:url";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(SCRIPT_DIR, "..");
const DEFAULT_PAPER = path.join(REPO, "examples", "papilot-paper");
const IMPORT = p => import(pathToFileURL(path.join(REPO, p)).href);

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) continue;
    const key = a.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith("--")) out[key] = true;
    else { out[key] = next; i++; }
  }
  return out;
}
const args = parseArgs(process.argv.slice(2));
const RUNS = Math.max(1, Number(args.runs ?? 5));
const PAPER_SRC = path.resolve(args.paper ?? DEFAULT_PAPER);
const OUT = path.resolve(args.out ?? path.join(REPO, "test-results", "e2e-tracing-baseline.json"));
const COMPILER = String(args.compiler ?? "auto");
const ONLY = args.only ? String(args.only).split(",").map(s => s.trim()).filter(Boolean) : ["edit", "http", "browser", "mcp"];
const WANT = name => ONLY.includes(name);

// ---------------------------------------------------------------------------
// Span recorder (node:perf_hooks performance.now(), monotonic milliseconds)
// ---------------------------------------------------------------------------
let spans = [];
let spanSeq = 0;
function begin(name, attrs = {}) {
  const span = { id: ++spanSeq, name, start: performance.now(), attrs };
  spans.push(span);
  return span;
}
function end(span, error, attrs) {
  if (span.end !== undefined) return;
  span.end = performance.now();
  span.dur = +(span.end - span.start).toFixed(3);
  if (attrs) Object.assign(span.attrs, attrs);
  if (error) span.attrs.error = safeText(error?.message ?? error);
}
function spanOf(name, attrs = {}, fn) {
  const span = begin(name, attrs);
  try {
    const out = fn();
    if (out && typeof out.then === "function") {
      return out.then(v => { end(span); return v; }, e => { end(span, e); throw e; });
    }
    end(span);
    return out;
  } catch (e) { end(span, e); throw e; }
}
function wrapMethod(proto, method, label, attrsOf) {
  if (!proto || typeof proto[method] !== "function") return false;
  const original = proto[method];
  proto[method] = function traced(...callArgs) {
    const attrs = attrsOf ? attrsOf(callArgs) : {};
    const span = begin(label, attrs);
    let result;
    try { result = original.apply(this, callArgs); }
    catch (e) { end(span, e); throw e; }
    if (result && typeof result.then === "function") {
      return result.then(
        value => { end(span, null, outcomeAttrs(label, value)); return value; },
        error => { end(span, error); throw error; },
      );
    }
    end(span, null, outcomeAttrs(label, result));
    return result;
  };
  return true;
}
// Only safe scalar metadata: never paper text, keys or paths.
function outcomeAttrs(label, value) {
  if (!value || typeof value !== "object") return {};
  const out = {};
  if (typeof value.key === "string") out.key = value.key.slice(0, 12);
  if (typeof value.tree === "string") out.tree = value.tree.slice(0, 12);
  if (typeof value.cached === "boolean") out.cached = value.cached;
  if (typeof value.seedRetried === "boolean") out.seedRetried = value.seedRetried;
  if (typeof value.outcome === "string") out.outcome = value.outcome;
  if (Array.isArray(value.errors)) out.errors = value.errors.length;
  if (Array.isArray(value.warnings)) out.warnings = value.warnings.length;
  if (Array.isArray(value.builds)) out.builds = value.builds.length;
  return out;
}
function safeText(value) {
  return String(value)
    .replace(/[A-Za-z]:\\[^\s'"]+/g, "<path>")
    .replace(/\/(?:Users|home|tmp|var|private)\/[^\s'"]+/g, "<path>")
    .slice(0, 240);
}

// Record every child process (latexmk, git, render worker) before the engine
// modules bind spawn: syncBuiltinESMExports updates the builtin's named export.
const rawSpawn = childProcess.spawn;
childProcess.spawn = function tracedSpawn(command, commandArgs = [], options = {}) {
  const base = path.basename(String(command));
  const flags = Array.isArray(commandArgs) ? commandArgs.filter(a => typeof a === "string" && a.startsWith("-")).slice(0, 4) : [];
  const span = begin(`spawn:${base}`, { flags });
  let child;
  try { child = rawSpawn.call(this, command, commandArgs, options); }
  catch (error) { end(span, error); throw error; }
  child.once("close", code => end(span, null, { code }));
  child.once("error", error => end(span, error));
  return child;
};
syncBuiltinESMExports();

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------
function copyPaper(base) {
  const root = path.join(base, "paper");
  fs.cpSync(PAPER_SRC, root, {
    recursive: true,
    filter: src => {
      const rel = path.relative(PAPER_SRC, src);
      if (!rel) return true;
      const first = rel.split(path.sep)[0];
      return !["preview", ".git", "build", ".papilot", "node_modules"].includes(first);
    },
  });
  const git = (...gitArgs) => execFileSync("git", gitArgs, { cwd: root, stdio: ["ignore", "ignore", "pipe"] });
  git("init", "-q");
  git("config", "user.name", "Trace");
  git("config", "user.email", "trace@localhost");
  git("add", "-A");
  git("commit", "-qm", "Paper");
  return root;
}

function pdfFixture() {
  const candidate = path.join(PAPER_SRC, "preview", "main.pdf");
  if (!fs.existsSync(candidate)) throw new Error("examples/papilot-paper/preview/main.pdf is needed for the compiler stand-in.");
  return candidate;
}

function hasRealLatexmk() {
  try {
    execFileSync("latexmk", ["--version"], { stdio: "ignore", timeout: 10000 });
    return true;
  } catch { return false; }
}

/** A compiler stand-in that copies the paper's own preview PDF, so build
 *  orchestration, export, PDF ready and comparison render are exercised on a
 *  machine without a TeX distribution. Span timings of the TeX process itself
 *  are then those of the stand-in, never reported as real TeX time. */
function installStubCompiler(base) {
  const bin = path.join(base, "bin");
  fs.mkdirSync(bin, { recursive: true });
  const pdf = pdfFixture().replaceAll("\\", "\\\\");
  const synctex = path.join(PAPER_SRC, "preview", "main.synctex.gz").replaceAll("\\", "\\\\");
  const script = `
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
if (args.includes("--version") || args.includes("-v")) { console.log("Latexmk: Version 4.84"); process.exit(0); }
const outdir = (args.find(a => a.startsWith("-outdir=")) || "-outdir=build").slice(8);
const job = (args.find(a => a.startsWith("-jobname=")) || "-jobname=main").slice(9);
const out = path.join(process.cwd(), outdir);
fs.mkdirSync(out, { recursive: true });
fs.copyFileSync(${JSON.stringify(pdf)}, path.join(out, job + ".pdf"));
if (fs.existsSync(${JSON.stringify(synctex)})) fs.copyFileSync(${JSON.stringify(synctex)}, path.join(out, job + ".synctex.gz"));
fs.writeFileSync(path.join(out, job + ".log"), "This is pdfTeX\\n");
fs.writeFileSync(path.join(out, job + ".aux"), "");
`;
  const pdflatex = `if (process.argv.includes("--version") || process.argv.includes("--help")) { console.log("pdfTeX 3.141592653-2.6-1.40.25"); process.exit(0); } console.log("pdfTeX stand-in");`;
  if (process.platform === "win32") {
    fs.writeFileSync(path.join(bin, "latexmk.js"), script);
    fs.writeFileSync(path.join(bin, "latexmk.cmd"), `@echo off\r\n"${process.execPath}" "%dp0%\\latexmk.js" %*\r\n`);
    fs.writeFileSync(path.join(bin, "pdflatex.js"), pdflatex);
    fs.writeFileSync(path.join(bin, "pdflatex.cmd"), `@echo off\r\n"${process.execPath}" "%dp0%\\pdflatex.js" %*\r\n`);
  } else {
    fs.writeFileSync(path.join(bin, "latexmk"), `#!${process.execPath}\n` + script, { mode: 0o755 });
    fs.writeFileSync(path.join(bin, "pdflatex"), `#!${process.execPath}\n` + pdflatex, { mode: 0o755 });
  }
  const previous = { PATH: process.env.PATH, Path: process.env.Path };
  const joined = bin + path.delimiter + (process.env.PATH ?? "");
  process.env.PATH = joined;
  if (process.platform === "win32" || previous.Path !== undefined) process.env.Path = joined;
  return () => {
    if (previous.PATH === undefined) delete process.env.PATH; else process.env.PATH = previous.PATH;
    if (previous.Path === undefined) delete process.env.Path; else process.env.Path = previous.Path;
  };
}

async function removeDir(dir) {
  for (let attempt = 0; attempt < 6; attempt++) {
    try { await fs.promises.rm(dir, { recursive: true, force: true }); return; }
    catch (error) {
      if (process.platform !== "win32" || !["EPERM", "EBUSY", "ENOTEMPTY"].includes(error?.code)) throw error;
      await new Promise(resolve => setTimeout(resolve, 150 * (attempt + 1)));
    }
  }
}

const SECTION_FILE = "sections/06-building.tex";
function editTaskPaper(task, token) {
  const file = path.join(task.worktree, SECTION_FILE);
  fs.appendFileSync(file, `\nTrace benchmark sentence ${token}.\n`);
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

function relativeSpans(runStart) {
  return spans
    .filter(s => s.end !== undefined)
    .map(s => ({
      name: s.name,
      start: +(s.start - runStart).toFixed(2),
      dur: s.dur,
      ...(Object.keys(s.attrs).length ? { attrs: s.attrs } : {}),
    }))
    .sort((a, b) => a.start - b.start || a.dur - b.dur);
}

function collectSummary(runs, field) {
  const names = new Set();
  for (const run of runs) for (const span of run.spans ?? []) names.add(span.name);
  const out = {};
  for (const name of names) {
    out[name] = summarize(runs.map(run => {
      const matching = (run.spans ?? []).filter(s => s.name === name);
      return matching.length ? matching.reduce((a, b) => a + b.dur, 0) : undefined;
    }));
  }
  if (field) out[field] = summarize(runs.map(r => r[field]));
  return out;
}

// ---------------------------------------------------------------------------
// Instrumented engine modules (loaded after the spawn patch)
// ---------------------------------------------------------------------------
const engine = {
  server: await IMPORT("engine/src/server.ts"),
  build: await IMPORT("engine/src/core/build.ts"),
  publish: await IMPORT("engine/src/core/publish.ts"),
  tasks: await IMPORT("engine/src/core/tasks.ts"),
  manuscript: await IMPORT("src/server/manuscript.ts"),
};
let patched = 0;
const patchCount = [];
function patch(proto, method, label, attrsOf) {
  if (wrapMethod(proto, method, label, attrsOf)) { patched++; patchCount.push(label); }
  return proto;
}
patch(engine.build.Builder.prototype, "resolve", "builder.resolve");
patch(engine.build.Builder.prototype, "cached", "builder.cached");
patch(engine.build.Builder.prototype, "build", "builder.build");
patch(engine.build.Builder.prototype, "buildSeed", "builder.buildSeed");
patch(engine.build.Builder.prototype, "compileOnce", "builder.compileOnce");
patch(engine.build.Builder.prototype, "completed", "builder.completed");
patch(engine.publish.Publisher.prototype, "submit", "publisher.submit");
patch(engine.publish.Publisher.prototype, "join", "publisher.join");
patch(engine.publish.Publisher.prototype, "work", "publisher.work");
patch(engine.publish.Publisher.prototype, "publish", "publisher.publish");
patch(engine.publish.Publisher.prototype, "insertNow", "publisher.insertNow");
patch(engine.publish.Publisher.prototype, "renderRound", "publisher.renderRound");
patch(engine.publish.Publisher.prototype, "renderComparison", "publisher.renderComparison");
patch(engine.publish.Publisher.prototype, "renderCached", "publisher.renderCached");
patch(engine.publish.Publisher.prototype, "compile", "publisher.compile");
patch(engine.publish.Publisher.prototype, "pruneCache", "publisher.pruneCache");
patch(engine.manuscript.Manuscripts?.prototype, "state", "manuscripts.state");
patch(engine.manuscript.Manuscripts?.prototype, "snapshotPdf", "manuscripts.snapshotPdf");

// ---------------------------------------------------------------------------
// Edit scenario: real task worktree edit -> publish -> round ready
// ---------------------------------------------------------------------------
async function runEditScenario(compilerInfo) {
  const runs = [];
  for (let i = 0; i < RUNS; i++) {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "papilot-e2e-"));
    let app, server;
    try {
      const root = copyPaper(base);
      app = new engine.server.App(root);
      const task = app.tasks.create("trace-edit");

      const measure = async (phase, edit) => {
        spans = [];
        const runStart = performance.now();
        const cpuStart = process.cpuUsage();
        const rssBefore = process.memoryUsage().rss;
        let rssPeak = rssBefore;
        const sampler = setInterval(() => { rssPeak = Math.max(rssPeak, process.memoryUsage().rss); }, 25);
        if (edit) editTaskPaper(task, `${phase}-${i + 1}`);
        begin("phase.publish");
        const job = app.publisher.submit(task.name);
        await app.publisher.join();
        const phaseSpan = spans.find(s => s.name === "phase.publish" && s.end === undefined);
        if (phaseSpan) end(phaseSpan);
        clearInterval(sampler);
        const cpu = process.cpuUsage(cpuStart);
        const jobRow = app.publisher.job(job.id);
        const result = jobRow.result ?? {};
        const list = relativeSpans(runStart);
        const flagsOf = s => Array.isArray(s.attrs?.flags) ? s.attrs.flags : [];
        const isLatexmk = s => s.name.startsWith("spawn:") && flagsOf(s).some(f => f.startsWith("-outdir=") || f.startsWith("-jobname="));
        const isRenderWorker = s => s.name.startsWith("spawn:") && flagsOf(s).includes("--import");
        const isGit = s => s.name.startsWith("spawn:git");
        const sumOf = predicate => +(list.filter(predicate).reduce((a, s) => a + s.dur, 0)).toFixed(2);
        const texRuns = list.filter(isLatexmk).length;
        const renderRuns = list.filter(isRenderWorker).length;
        const compiled = list.some(s => s.name === "builder.compileOnce");
        const rendered = list.some(s => s.name === "publisher.renderComparison");
        return {
          run: i + 1,
          phase,
          wallMs: +(performance.now() - runStart).toFixed(2),
          cpuMs: +((cpu.user + cpu.system) / 1000).toFixed(2),
          rssBeforeMB: +(rssBefore / 1048576).toFixed(1),
          rssPeakMB: +(rssPeak / 1048576).toFixed(1),
          phases: {
            snapshotInsertMs: sumOf(s => s.name === "publisher.insertNow"),
            compileMs: sumOf(s => s.name === "publisher.compile"),
            compileOnceMs: sumOf(s => s.name === "builder.compileOnce"),
            texProcessMs: sumOf(isLatexmk),
            renderCachedMs: sumOf(s => s.name === "publisher.renderCached"),
            renderWorkerMs: sumOf(isRenderWorker),
            gitProcessMs: sumOf(isGit),
            gitSpawns: list.filter(isGit).length,
            queueWaitMs: +(list.find(s => s.name === "publisher.work")?.start ?? 0).toFixed(2),
          },
          job: {
            status: jobRow.status,
            outcome: result.outcome ?? null,
            changes: result.changes ?? null,
            round: result.round ?? null,
            texRuns,
            renderWorkers: renderRuns,
          },
          cache: {
            reason: result.outcome === "unchanged" ? "round-unchanged"
              : !compiled ? (rendered ? "build-cache" : "result-cache")
              : result.builds && result.builds.length ? "build-miss (with seed/base)" : "build-miss",
            compiled,
            rendered,
            texRuns,
            builds: result.builds?.length ?? 0,
          },
          spans: list,
        };
      };

      const cold = await measure("cold", true);
      // Warm cache: a second edit in the same task continues from the latest
      // build (export from the nearest build folder), then an unchanged
      // republish answers from the rendered round.
      const warm = await measure("warm", true);
      const repeat = await measure("repeat", false);
      runs.push({ i: i + 1, cold, warm, repeat });
    } finally {
      try { await app?.close(); } catch { /* best effort */ }
      await removeDir(base);
    }
  }
  const flatten = phase => runs.map(r => r[phase]);
  const summaryFor = phase => {
    const list = flatten(phase);
    const spansSummary = collectSummary(list, "wallMs");
    return {
      wallMs: summarize(list.map(r => r.wallMs)),
      cpuMs: summarize(list.map(r => r.cpuMs)),
      rssPeakMB: summarize(list.map(r => r.rssPeakMB)),
      phases: spansSummary,
      phaseTotals: {
        snapshotInsertMs: summarize(list.map(r => r.phases.snapshotInsertMs)),
        compileMs: summarize(list.map(r => r.phases.compileMs)),
        compileOnceMs: summarize(list.map(r => r.phases.compileOnceMs)),
        texProcessMs: summarize(list.map(r => r.phases.texProcessMs)),
        renderCachedMs: summarize(list.map(r => r.phases.renderCachedMs)),
        renderWorkerMs: summarize(list.map(r => r.phases.renderWorkerMs)),
        gitProcessMs: summarize(list.map(r => r.phases.gitProcessMs)),
        queueWaitMs: summarize(list.map(r => r.phases.queueWaitMs)),
      },
    };
  };
  return {
    runs,
    summary: {
      cold: summaryFor("cold"),
      warm: summaryFor("warm"),
      repeat: summaryFor("repeat"),
      compiler: compilerInfo,
    },
  };
}

// ---------------------------------------------------------------------------
// HTTP + browser scenario on a published round
// ---------------------------------------------------------------------------
async function withPublishedRound(fn) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "papilot-e2e-http-"));
  let app, server;
  try {
    const root = copyPaper(base);
    app = new engine.server.App(root);
    const task = app.tasks.create("trace-review");
    editTaskPaper(task, "http");
    spans = [];
    const job = app.publisher.submit(task.name);
    await app.publisher.join();
    if (app.publisher.job(job.id).status !== "done")
      throw new Error("Publishing the trace round failed: " + safeText(app.publisher.job(job.id).result?.error));
    server = engine.server.createServer(app);
    await server.listen({ host: "127.0.0.1", port: 0 });
    const port = server.server.address().port;
    app.url = `http://127.0.0.1:${port}`;
    return await fn({ app, server, task, origin: app.url, base });
  } finally {
    try { await server?.close(); } catch { /* best effort */ }
    try { await app?.close(); } catch { /* best effort */ }
    await removeDir(base);
  }
}

function httpGetTimed(url) {
  return new Promise((resolve, reject) => {
    const t0 = performance.now();
    let firstByte = null;
    const req = http.get(url, res => {
      if (firstByte === null) firstByte = performance.now();
      let bytes = 0;
      res.on("data", chunk => { bytes += chunk.length; });
      res.on("end", () => resolve({
        status: res.statusCode,
        ttfbMs: +(firstByte - t0).toFixed(2),
        totalMs: +(performance.now() - t0).toFixed(2),
        bytes,
        encoding: res.headers["content-encoding"] ?? "identity",
      }));
    });
    req.on("error", reject);
    req.setTimeout(30000, () => req.destroy(new Error("HTTP request timed out")));
  });
}

async function runHttpScenario() {
  return await withPublishedRound(async ({ task, origin }) => {
    const endpoints = [
      ["/api/info", "/api/info"],
      ["/api/tasks/:name/state", `/api/tasks/${task.name}/state?round=1`],
      ["/api/tasks/:name/rounds/1", `/api/tasks/${task.name}/rounds/1`],
      ["/", "/"],
    ];
    const runs = [];
    for (let i = 0; i < RUNS; i++) {
      const requests = [];
      for (const [label, route] of endpoints) {
        try {
          const timed = await httpGetTimed(origin + route);
          requests.push({ endpoint: label, ...timed });
        } catch (error) {
          requests.push({ endpoint: label, error: safeText(error.message) });
        }
      }
      runs.push({ run: i + 1, requests });
    }
    const summary = {};
    for (const [label] of endpoints) {
      const list = runs.map(r => r.requests.find(x => x.endpoint === label)).filter(Boolean);
      summary[label] = {
        ttfbMs: summarize(list.map(x => x.ttfbMs)),
        totalMs: summarize(list.map(x => x.totalMs)),
        bytes: summarize(list.map(x => x.bytes)),
      };
    }
    return { runs, summary };
  });
}

function resolveBrowserExecutable() {
  const choice = args.browser ?? process.env.PAPILOT_BROWSER_EXECUTABLE ?? "auto";
  if (choice && choice !== "auto" && choice !== "edge" && choice !== "chromium") return choice;
  if (choice === "chromium") return undefined;
  const candidates = process.platform === "win32"
    ? [
        "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
        "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
        "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
      ]
    : ["/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser"];
  for (const candidate of candidates) if (fs.existsSync(candidate)) return candidate;
  return undefined;
}

async function runBrowserScenario() {
  if (!fs.existsSync(path.join(REPO, "engine", "dist", "web", "index.html")))
    return { available: false, reason: "engine/dist/web is not built (run npm --prefix engine run build)" };
  const playwright = await import(pathToFileURL(path.join(REPO, "engine", "node_modules", "@playwright", "test", "index.mjs")).href);
  const executablePath = resolveBrowserExecutable();
  let browser;
  try {
    browser = await playwright.chromium.launch({ executablePath, headless: true, args: ["--no-sandbox"] });
  } catch (error) {
    return { available: false, reason: safeText(error.message) };
  }
  try {
    return await withPublishedRound(async ({ task, origin }) => {
      const runs = [];
      for (let i = 0; i < RUNS; i++) {
        const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, locale: "en-US" });
        const page = await context.newPage();
        const cdp = await context.newCDPSession(page);
        await cdp.send("Performance.enable");
        const metricNames = ["TaskDuration", "ScriptDuration", "LayoutDuration", "RecalcStyleDuration", "JSHeapUsedSize", "Nodes", "LayoutCount", "RecalcStyleCount"];
        const metrics = async () => {
          const reply = await cdp.send("Performance.getMetrics");
          const map = Object.fromEntries(reply.metrics.map(m => [m.name, m.value]));
          return Object.fromEntries(metricNames.map(n => [n, map[n] ?? 0]));
        };
        const requests = [];
        page.on("response", response => {
          const url = new URL(response.url());
          requests.push({
            path: url.pathname,
            status: response.status(),
            type: response.request().resourceType(),
            bytes: Number(response.headers()["content-length"] ?? 0),
          });
        });
        const pageErrors = [];
        page.on("pageerror", error => pageErrors.push(safeText(error.message)));
        const before = await metrics();
        const t0 = Date.now();
        await page.goto(`${origin}/?task=${encodeURIComponent(task.name)}`, { waitUntil: "domcontentloaded", timeout: 60000 });
        let reviewReadyMs = null, visualReadyMs = null, interactiveMs = null, error = null, pageVisuals = null;
        try {
          await page.waitForSelector(".change", { state: "visible", timeout: 60000 });
          // The comparison is ready when no waiting placeholder is rendered.
          await page.waitForFunction(
            () => !document.querySelector(".comparison-pending, .comparison-waiting"),
            null,
            { timeout: 60000, polling: 50 },
          );
          reviewReadyMs = Date.now() - t0;
          const visuals = await page.evaluate(() => ({
            strips: document.querySelectorAll(".change img, .change canvas, .change .paper-page, .change .pdf-strip, .change .paper-slice").length,
            sourceOnly: Boolean(document.querySelector(".change-kind[title='Source only']")),
            svgs: document.querySelectorAll(".change svg").length,
          }));
          visualReadyMs = Date.now() - t0;
          interactiveMs = await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(Math.round(performance.now()))))));
          pageVisuals = visuals;
        } catch (failure) {
          error = safeText(failure.message);
        }
        const after = await metrics();
        const resourceTiming = await page.evaluate(() => {
          const entries = performance.getEntriesByType("resource").map(entry => ({
            path: new URL(entry.name).pathname,
            initiator: entry.initiatorType,
            ttfbMs: +(entry.responseStart - entry.startTime).toFixed(2),
            durationMs: +entry.duration.toFixed(2),
            transferBytes: entry.transferSize ?? 0,
            encodedBytes: entry.encodedBodySize ?? 0,
          }));
          const paints = Object.fromEntries(performance.getEntriesByType("paint").map(p => [p.name, +p.startTime.toFixed(2)]));
          return { entries, paints, nowMs: +performance.now().toFixed(2) };
        });
        const delta = {};
        for (const name of metricNames) delta[name] = +(after[name] - before[name]).toFixed(4);
        runs.push({
          run: i + 1,
          reviewReadyMs,
          visualReadyMs,
          interactiveMs,
          error,
          visuals: pageVisuals,
          requests: requests.length,
          requestPaths: [...new Set(requests.map(r => r.path))].slice(0, 40),
          responseBytes: requests.reduce((a, r) => a + (Number.isFinite(r.bytes) ? r.bytes : 0), 0),
          resourceTiming,
          consoleErrors: pageErrors.length,
          cdpDelta: delta,
        });
        await context.close();
      }
      const pdfjs = await measurePdfjs(browser);
      return {
        available: true,
        browser: executablePath ? path.basename(executablePath) : "bundled-chromium",
        runs,
        summary: {
          reviewReadyMs: summarize(runs.map(r => r.reviewReadyMs)),
          visualReadyMs: summarize(runs.map(r => r.visualReadyMs)),
          interactiveMs: summarize(runs.map(r => r.interactiveMs)),
          requests: summarize(runs.map(r => r.requests)),
          jsHeapMB: summarize(runs.map(r => r.cdpDelta.JSHeapUsedSize / 1048576)),
          taskDurationS: summarize(runs.map(r => r.cdpDelta.TaskDuration)),
          scriptDurationS: summarize(runs.map(r => r.cdpDelta.ScriptDuration)),
          layoutDurationS: summarize(runs.map(r => r.cdpDelta.LayoutDuration)),
          recalcStyleDurationS: summarize(runs.map(r => r.cdpDelta.RecalcStyleDuration)),
        },
        pdfjs,
      };
    });
  } finally {
    await browser.close().catch(() => undefined);
  }
}

/** PDF.js parse and first-page draw of the same real paper PDF, using the
 *  bundled pdfjs-dist build and the browser's Performance API timings. */
async function measurePdfjs(browser) {
  const pdfPath = path.join(PAPER_SRC, "preview", "main.pdf");
  const pdfjsDir = path.join(REPO, "engine", "node_modules", "pdfjs-dist", "build");
  if (!fs.existsSync(pdfPath) || !fs.existsSync(path.join(pdfjsDir, "pdf.min.mjs")))
    return { available: false, reason: "preview/main.pdf or engine pdfjs-dist build missing" };
  const server = http.createServer((request, response) => {
    const pathname = decodeURIComponent(new URL(request.url, "http://127.0.0.1").pathname);
    const send = (type, body) => { response.writeHead(200, { "Content-Type": type, "Content-Length": body.length }); response.end(body); };
    if (pathname === "/") {
      const html = `<!doctype html><meta charset="utf-8"><title>pdfjs trace</title>
<script type="module">
import * as pdfjsLib from "/pdfjs/pdf.min.mjs";
pdfjsLib.GlobalWorkerOptions.workerSrc = "/pdfjs/pdf.worker.min.mjs";
window.pdfjsLib = pdfjsLib;
window.pdfjsReady = true;
</script>`;
      send("text/html; charset=utf-8", Buffer.from(html));
    } else if (pathname === "/paper.pdf") {
      send("application/pdf", fs.readFileSync(pdfPath));
    } else if (pathname.startsWith("/pdfjs/")) {
      const file = path.join(pdfjsDir, path.basename(pathname));
      if (!fs.existsSync(file)) { response.writeHead(404); response.end(); return; }
      send("text/javascript; charset=utf-8", fs.readFileSync(file));
    } else { response.writeHead(404); response.end(); }
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  try {
    const runs = [];
    for (let i = 0; i < RUNS; i++) {
      const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
      const page = await context.newPage();
      const errors = [];
      page.on("pageerror", error => errors.push(safeText(error.message)));
      await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: "load", timeout: 60000 });
      await page.waitForFunction(() => window.pdfjsReady === true, null, { timeout: 30000 });
      const measured = await page.evaluate(async () => {
        const pdfjs = window.pdfjsLib;
        performance.mark("pdfjs:load-start");
        const t0 = performance.now();
        const doc = await pdfjs.getDocument({ url: "/paper.pdf" }).promise;
        const parseMs = performance.now() - t0;
        performance.mark("pdfjs:page-start");
        const page = await doc.getPage(1);
        const viewport = page.getViewport({ scale: 1.25 });
        const canvas = document.createElement("canvas");
        canvas.width = Math.floor(viewport.width);
        canvas.height = Math.floor(viewport.height);
        document.body.append(canvas);
        const t1 = performance.now();
        await page.render({ canvas, canvasContext: canvas.getContext("2d"), viewport }).promise;
        const drawMs = performance.now() - t1;
        const t2 = performance.now();
        await page.getTextContent();
        const textMs = performance.now() - t2;
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        const readyMs = performance.now() - t0;
        const paints = Object.fromEntries(performance.getEntriesByType("paint").map(p => [p.name, +p.startTime.toFixed(2)]));
        if (typeof doc.cleanup === "function") doc.cleanup();
        return {
          pages: doc.numPages,
          parseMs: +parseMs.toFixed(2),
          drawMs: +drawMs.toFixed(2),
          textMs: +textMs.toFixed(2),
          readyMs: +readyMs.toFixed(2),
          paints,
        };
      });
      runs.push({ run: i + 1, ...measured, errors: errors.length });
      await context.close();
    }
    return {
      available: true,
      pdf: "examples/papilot-paper/preview/main.pdf",
      runs,
      summary: {
        parseMs: summarize(runs.map(r => r.parseMs)),
        drawMs: summarize(runs.map(r => r.drawMs)),
        textMs: summarize(runs.map(r => r.textMs)),
        readyMs: summarize(runs.map(r => r.readyMs)),
      },
    };
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
}

// ---------------------------------------------------------------------------
// MCP scenario: local stdio MCP (bin/papilot-mcp.mjs -> /tools bridge) and,
// when the base has it, remote MCP (POST /mcp JSON-RPC service).
// ---------------------------------------------------------------------------
async function runMcpScenario() {
  const results = {};
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "papilot-e2e-mcp-"));
  let store, bridge;
  try {
    const root = copyPaper(base);
    const { Store } = await IMPORT("src/server/store.ts");
    const { AgentToolBridge } = await IMPORT("src/server/agent-tool-bridge.ts");
    const { PAPER_TOOLS, PaperTools } = await IMPORT("src/server/paper-tools.ts");
    const { Manuscripts } = await IMPORT("src/server/manuscript.ts");
    fs.mkdirSync(path.join(base, "data"), { recursive: true });
    store = new Store(path.join(base, "data", "store.sqlite3"));
    const project = { id: "trace-paper", name: "trace", path: root, createdAt: Date.now() };
    store.saveProject(project);
    const task = {
      id: "trace-task", projectId: project.id, name: "trace-task", title: "Trace", instructions: "",
      status: "idle", createdAt: Date.now(), updatedAt: Date.now(), document: "main.tex",
    };
    store.saveTask(task);
    const manuscripts = new Manuscripts({ watch: false });
    const toolSession = { active: true };
    let serverToolMs = 0, serverToolCalls = 0;
    const tools = new PaperTools(store, manuscripts, () => true, undefined, undefined);
    bridge = new AgentToolBridge(PAPER_TOOLS);
    const sessionFile = await bridge.open(
      task.id,
      () => toolSession.active,
      async (tool, input) => {
        serverToolCalls++;
        const t = performance.now();
        try { return await tools.call(task, tool, input, () => toolSession.active); }
        finally { serverToolMs += performance.now() - t; }
      },
    );
    const mcpPath = path.join(REPO, "bin", "papilot-mcp.mjs");
    const child = rawSpawn(process.execPath, [mcpPath, sessionFile], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    const pending = new Map();
    let seq = 0, buffer = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", chunk => {
      buffer += chunk;
      for (;;) {
        const nl = buffer.indexOf("\n");
        if (nl < 0) break;
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (!line) continue;
        const message = JSON.parse(line);
        const waiter = pending.get(message.id);
        if (waiter) { pending.delete(message.id); waiter(message); }
      }
    });
    const rpc = (method, params) => new Promise((resolve, reject) => {
      const id = ++seq;
      const timer = setTimeout(() => { pending.delete(id); reject(new Error(`MCP ${method} timed out`)); }, 30000);
      pending.set(id, message => { clearTimeout(timer); resolve(message); });
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
    const localCalls = [];
    const initStart = performance.now();
    await rpc("initialize", { protocolVersion: "2025-06-18" });
    const initializeMs = +(performance.now() - initStart).toFixed(2);
    const listStart = performance.now();
    const listed = await rpc("tools/list", {});
    const toolsListMs = +(performance.now() - listStart).toFixed(2);
    const iterations = Math.max(RUNS, 10);
    for (let i = 0; i < iterations; i++) {
      serverToolMs = 0; serverToolCalls = 0;
      const t0 = performance.now();
      const reply = await rpc("tools/call", { name: "annotations_list", arguments: {} });
      const totalMs = +(performance.now() - t0).toFixed(2);
      const isError = Boolean(reply.result?.isError);
      localCalls.push({
        run: i + 1,
        totalMs,
        serverToolMs: +serverToolMs.toFixed(2),
        serverToolCalls,
        mcpOverheadMs: +(totalMs - serverToolMs).toFixed(2),
        isError,
        ...(isError ? { error: safeText(reply.result?.content?.[0]?.text ?? "tool error") } : {}),
      });
    }
    toolSession.active = false;
    child.stdin.end();
    const childExit = await new Promise(resolve => {
      const timer = setTimeout(() => { child.kill(); resolve("timeout"); }, 5000);
      child.once("close", () => { clearTimeout(timer); resolve("closed"); });
    });
    results.local = {
      available: true,
      transport: "stdio JSON-RPC (bin/papilot-mcp.mjs) -> localhost HTTP /tools bridge -> PaperTools",
      tool: "annotations_list",
      toolsCount: listed.result?.tools?.length ?? null,
      initializeMs,
      toolsListMs,
      iterations,
      calls: localCalls,
      summary: {
        totalMs: summarize(localCalls.map(c => c.totalMs)),
        firstCallMs: localCalls[0]?.totalMs ?? null,
        steadyTotalMs: summarize(localCalls.slice(1).map(c => c.totalMs)),
        serverToolMs: summarize(localCalls.map(c => c.serverToolMs)),
        steadyServerToolMs: summarize(localCalls.slice(1).map(c => c.serverToolMs)),
        mcpOverheadMs: summarize(localCalls.map(c => c.mcpOverheadMs)),
        steadyOverheadMs: summarize(localCalls.slice(1).map(c => c.mcpOverheadMs)),
      },
      childExit,
    };
  } catch (error) {
    results.local = { available: false, reason: safeText(error?.message ?? error) };
  } finally {
    try { bridge?.close(); } catch { /* best effort */ }
    try { store?.close(); } catch { /* best effort */ }
    await removeDir(base);
  }

  // Remote MCP: present on beta.yu.17 (issue #34's build), absent on main.
  try {
    let RemoteModule = null;
    try { RemoteModule = await IMPORT("src/server/remote-mcp.ts"); } catch { RemoteModule = null; }
    if (!RemoteModule?.RemoteMcpService) {
      results.remote = { available: false, reason: "remote MCP service (src/server/remote-mcp.ts) is not present on this base (beta.yu.17 feature)" };
    } else {
      results.remote = await runRemoteMcp(RemoteModule);
    }
  } catch (error) {
    results.remote = { available: false, reason: safeText(error?.message ?? error) };
  }
  return results;
}

async function runRemoteMcp(RemoteModule) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "papilot-e2e-rmcp-"));
  let store, service;
  try {
    const root = copyPaper(base);
    const { Store } = await IMPORT("src/server/store.ts");
    const { Manuscripts } = await IMPORT("src/server/manuscript.ts");
    fs.mkdirSync(path.join(base, "data"), { recursive: true });
    store = new Store(path.join(base, "data", "store.sqlite3"));
    const project = { id: "trace-paper", name: "trace", path: root, createdAt: Date.now() };
    store.saveProject(project);
    const manuscripts = new Manuscripts({ watch: false });
    service = new RemoteModule.RemoteMcpService({
      store,
      workspace: {},
      manuscripts,
      serialGit: async (_projectId, run) => await run(),
      version: "trace",
      readOnly: false,
    });
    const session = { id: "trace-session", label: "trace", projectIds: [project.id], scopes: ["*"] };
    const initialize = await timedHandle(service, session, { jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
    const listed = await timedHandle(service, session, { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
    // Serve the same handler over a loopback HTTP POST /mcp endpoint so the
    // remote MCP numbers include JSON-RPC HTTP transport, not only handler time.
    let handleMs = 0;
    const httpServer = http.createServer((request, response) => {
      if (request.method !== "POST" || request.url !== "/mcp") { response.writeHead(405); response.end(); return; }
      const chunks = [];
      request.on("data", chunk => chunks.push(chunk));
      request.on("end", async () => {
        try {
          const message = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          const t = performance.now();
          const reply = await service.handle(session, message);
          handleMs += performance.now() - t;
          const body = JSON.stringify(reply?.body ?? {});
          response.writeHead(reply?.status ?? 200, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) });
          response.end(body);
        } catch (error) {
          response.writeHead(400); response.end(JSON.stringify({ error: safeText(error?.message ?? error) }));
        }
      });
    });
    await new Promise(resolve => httpServer.listen(0, "127.0.0.1", resolve));
    const endpoint = `http://127.0.0.1:${httpServer.address().port}/mcp`;
    const iterations = Math.max(RUNS, 10);
    const calls = [];
    try {
      for (let i = 0; i < iterations; i++) {
        handleMs = 0;
        const t0 = performance.now();
        const response = await fetch(endpoint, {
          method: "POST",
          headers: { "Content-Type": "application/json", Accept: "application/json" },
          body: JSON.stringify({
            jsonrpc: "2.0", id: 100 + i, method: "tools/call",
            params: { name: "annotations_list", arguments: { projectId: project.id } },
          }),
        });
        const body = await response.json();
        const httpMs = +(performance.now() - t0).toFixed(2);
        const isError = Boolean(body?.result?.isError);
        calls.push({
          run: i + 1,
          httpMs,
          handlerMs: +handleMs.toFixed(2),
          transportMs: +(httpMs - handleMs).toFixed(2),
          status: response.status,
          isError,
          ...(isError ? { error: safeText(body?.result?.content?.[0]?.text ?? "tool error") } : {}),
        });
      }
    } finally {
      await new Promise(resolve => httpServer.close(resolve));
    }
    return {
      available: true,
      transport: "loopback HTTP POST /mcp JSON-RPC -> RemoteMcpService.handle (per-call handler time reported separately)",
      tool: "annotations_list",
      initializeMs: initialize.durationMs,
      toolsListMs: listed.durationMs,
      toolsCount: listed.body?.result?.tools?.length ?? null,
      iterations,
      calls,
      summary: {
        httpMs: summarize(calls.map(c => c.httpMs)),
        firstCallMs: calls[0]?.httpMs ?? null,
        steadyHttpMs: summarize(calls.slice(1).map(c => c.httpMs)),
        handlerMs: summarize(calls.map(c => c.handlerMs)),
        steadyHandlerMs: summarize(calls.slice(1).map(c => c.handlerMs)),
      },
    };
  } catch (error) {
    return { available: false, reason: safeText(error?.message ?? error) };
  } finally {
    try { service?.dropAll?.(); } catch { /* best effort */ }
    try { service?.close?.(); } catch { /* best effort */ }
    try { store?.close(); } catch { /* best effort */ }
    await removeDir(base);
  }
}

async function timedHandle(service, session, message) {
  const t0 = performance.now();
  const reply = await service.handle(session, message);
  return { durationMs: +(performance.now() - t0).toFixed(2), status: reply?.status ?? null, body: reply?.body };
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------
const startedAt = new Date();
let compilerInfo;
if (COMPILER === "stub" || (COMPILER === "auto" && !hasRealLatexmk())) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "papilot-e2e-bin-"));
  const restore = installStubCompiler(base);
  compilerInfo = { kind: "stub", detail: "no latexmk on PATH; stand-in copies the example paper's preview PDF. TeX process spans are stand-in time, not real TeX." };
  process.once("exit", () => { restore(); try { fs.rmSync(base, { recursive: true, force: true }); } catch { /* ignore */ } });
} else if (COMPILER === "real" && !hasRealLatexmk()) {
  throw new Error("--compiler real requested but latexmk is not on PATH.");
} else {
  compilerInfo = { kind: "real", detail: "system latexmk" };
}

const result = {
  schema: 1,
  task: "REQ-1948639b / Yyu-ang/papilot#34 P0",
  generatedAt: startedAt.toISOString(),
  environment: {
    platform: process.platform,
    arch: process.arch,
    node: process.version,
    cpus: os.cpus().length,
    totalMemMB: Math.round(os.totalmem() / 1048576),
    paper: "examples/papilot-paper",
    runs: RUNS,
    compiler: compilerInfo,
    git: (() => { try { return execFileSync("git", ["rev-parse", "--short", "HEAD"], { cwd: REPO, encoding: "utf8" }).trim(); } catch { return null; } })(),
    instrumented: [...new Set(patchCount)].sort(),
  },
  scenarios: {},
  notes: [
    "Spans are monotonic performance.now() milliseconds from node:perf_hooks; nested spans overlap and are not summed across parallel phases.",
    "Model thinking time is excluded: agent edits are applied directly to the task worktree and MCP spans cover transport plus tool execution only.",
    "Only span names, durations, counts and cache outcomes are recorded; paper text, tokens and private paths are redacted.",
  ],
};

if (WANT("edit")) result.scenarios.edit = await runEditScenario(compilerInfo);
if (WANT("http")) result.scenarios.http = await runHttpScenario();
if (WANT("browser")) result.scenarios.browser = await runBrowserScenario();
if (WANT("mcp")) result.scenarios.mcp = await runMcpScenario();

result.elapsedMs = +performance.now().toFixed(0);
fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.writeFileSync(OUT, JSON.stringify(result, null, 2));

const line = (label, s) => `${label}: median ${s?.median ?? "-"} ms, p95 ${s?.p95 ?? "-"}, range ${s?.min ?? "-"}-${s?.max ?? "-"} (n=${s?.n ?? 0})`;
console.log(`E2E tracing baseline written to ${path.relative(REPO, OUT)}`);
console.log(`compiler: ${compilerInfo.kind}`);
if (result.scenarios.edit) {
  for (const phase of ["cold", "warm", "repeat"])
    console.log(`edit/${phase} wall ` + line("", result.scenarios.edit.summary[phase].wallMs));
}
if (result.scenarios.http)
  for (const [endpoint, summary] of Object.entries(result.scenarios.http.summary))
    console.log(`http ${endpoint} ttfb ` + line("", summary.ttfbMs));
if (result.scenarios.browser) {
  if (!result.scenarios.browser.available) console.log("browser: unavailable -", result.scenarios.browser.reason);
  else {
    for (const key of ["reviewReadyMs", "visualReadyMs", "interactiveMs"])
      console.log(`browser ${key} ` + line("", result.scenarios.browser.summary[key]));
    if (result.scenarios.browser.pdfjs?.available)
      for (const key of ["parseMs", "drawMs", "textMs", "readyMs"])
        console.log(`pdfjs ${key} ` + line("", result.scenarios.browser.pdfjs.summary[key]));
  }
}
if (result.scenarios.mcp) {
  const { local, remote } = result.scenarios.mcp;
  if (local?.available) console.log("mcp local total " + line("", local.summary.totalMs) + `; steady(2+) ${line("", local.summary.steadyTotalMs)}`);
  else console.log("mcp local: unavailable -", local?.reason);
  if (remote?.available) console.log("mcp remote http " + line("", remote.summary.httpMs) + `; steady(2+) ${line("", remote.summary.steadyHttpMs)}`);
  else console.log("mcp remote: unavailable -", remote?.reason);
}
