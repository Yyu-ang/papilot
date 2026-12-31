#!/usr/bin/env node
// Measures how long Papilot takes from process start to its first HTTP answer.
//
//   node scripts/measure-startup.mjs                  # 5 runs, report median and P95
//   node scripts/measure-startup.mjs --runs 10        # more runs, steadier P95
//   node scripts/measure-startup.mjs --json           # machine-readable samples
//
// Every run starts a real server on a temporary data directory and a
// non-default port, asks GET /api/health until it answers, then stops the
// server and removes the directory. The script refuses the installation's own
// data directory and the ports Papilot and its tests use, so a measurement can
// never touch a running Papilot or its data. It makes no claim about a run on
// another machine.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
// A Papilot server's own ports: the default one, and the ones the test suites
// and the LAN listener use. A measurement must not land on them.
const RESERVED_PORTS = new Set([7274, 7275, 7276, 61939]);
const DEFAULT_DATA = path.join(ROOT, '.papilot');
const POLL_INTERVAL_MS = 10;

function usage(message) {
  if (message) console.error(`measure-startup: ${message}`);
  console.error('usage: node scripts/measure-startup.mjs [--runs N] [--port N] [--timeout MS] [--json]');
  process.exit(2);
}

function number(flag, value, { min, max }) {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) usage(`${flag} must be a whole number from ${min} to ${max}`);
  return parsed;
}

const options = { runs: 5, port: 0, timeoutMs: 60_000, json: false };
for (let index = 2; index < process.argv.length; index++) {
  const flag = process.argv[index], value = process.argv[index + 1];
  if (flag === '--runs') { options.runs = number(flag, value, { min: 1, max: 50 }); index++; }
  else if (flag === '--port') { options.port = number(flag, value, { min: 1, max: 65_535 }); index++; }
  else if (flag === '--timeout') { options.timeoutMs = number(flag, value, { min: 1_000, max: 15 * 60_000 }); index++; }
  else if (flag === '--json') options.json = true;
  else usage(`unknown argument ${flag}`);
}
if (RESERVED_PORTS.has(options.port)) usage(`port ${options.port} belongs to Papilot itself; leave --port out to use a free one`);

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

/** A port the operating system says is free right now. */
function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

/** One GET /api/health, without keep-alive or redirects. */
function probe(port) {
  return new Promise(resolve => {
    const request = http.get({ host: '127.0.0.1', port, path: '/api/health', agent: false, timeout: 5_000 }, response => {
      let body = '';
      response.setEncoding('utf8');
      response.on('data', chunk => { body += chunk; });
      response.on('end', () => resolve({ ok: response.statusCode === 200, status: response.statusCode, body }));
    });
    request.on('error', error => resolve({ ok: false, error }));
    request.on('timeout', () => request.destroy(new Error('probe timed out')));
  });
}

function stopServer(child) {
  return new Promise(resolve => {
    if (!child || child.exitCode !== null || child.signalCode) { resolve(); return; }
    let settled = false;
    const settle = () => { if (!settled) { settled = true; resolve(); } };
    child.once('exit', settle);
    if (process.platform === 'win32') {
      // The server starts agent CLIs; /T ends the whole tree if any is left.
      try { spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' }).on('error', () => {}); } catch { /* already gone */ }
    } else {
      try { child.kill('SIGTERM'); } catch { /* already gone */ }
    }
    setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* already gone */ }
      settle();
    }, 10_000).unref();
  });
}

/** Starts one server and returns the milliseconds until its first answer. */
async function measureRun(port, timeoutMs, index) {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), `papilot-startup-${index}-`));
  if (path.resolve(data) === path.resolve(DEFAULT_DATA)) throw new Error('refusing to measure against the real data directory');
  let child;
  try {
    const started = performance.now();
    child = spawn(process.execPath, ['--import', 'tsx', path.join(ROOT, 'src/server/main.ts')], {
      cwd: ROOT,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        // A measurement must not inherit another installation's settings.
        PAPILOT_DATA: data,
        PAPILOT_PORT: String(port),
        PAPILOT_DESKTOP: '',
        PAPILOT_SINGLE_PAPER: '',
        PAPILOT_FAST_START: '',
        PAPILOT_UPDATE_PROBE: '',
      },
    });
    let output = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', chunk => { output += chunk; });
    child.stderr.on('data', chunk => { output += chunk; });
    let exited = null;
    child.once('exit', code => { exited = `the server exited with code ${code}`; });

    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if (exited) throw new Error(`${exited}\n${output.trim()}`);
      const result = await probe(port);
      if (result.ok) {
        if (!/"ok"\s*:\s*true/.test(result.body)) throw new Error(`/api/health answered without ok: ${result.body.slice(0, 200)}`);
        return performance.now() - started;
      }
      if (Date.now() > deadline) throw new Error(`no answer on /api/health within ${timeoutMs}ms\n${output.trim()}`);
      await delay(POLL_INTERVAL_MS);
    }
  } finally {
    await stopServer(child);
    for (let attempt = 0; attempt < 20; attempt++) {
      try { fs.rmSync(data, { recursive: true, force: true, maxRetries: 2, retryDelay: 100 }); break; } catch { await delay(100); }
    }
  }
}

const median = values => {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
};
// Nearest-rank: with the default 5 runs this is the slowest run, so more runs
// are worth it before reading much into it.
const percentile = (values, fraction) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(fraction * sorted.length) - 1)];
};
const round = ms => Math.round(ms * 10) / 10;

const port = options.port || await freePort();
const samples = [];
try {
  for (let run = 1; run <= options.runs; run++) {
    const elapsed = await measureRun(port, options.timeoutMs, run);
    samples.push(elapsed);
    if (!options.json) console.log(`run ${run}/${options.runs}: ${Math.round(elapsed)} ms to the first answer`);
  }
} catch (error) {
  console.error(`measure-startup: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}

if (samples.length) {
  const summary = {
    metric: 'first HTTP answer',
    runs: samples.length,
    medianMs: round(median(samples)),
    p95Ms: round(percentile(samples, 0.95)),
    minMs: round(Math.min(...samples)),
    maxMs: round(Math.max(...samples)),
    samplesMs: samples.map(round),
    environment: `${os.platform()} ${os.arch()}, node ${process.version}, ${os.cpus().length} CPUs`,
  };
  if (options.json) console.log(JSON.stringify(summary, null, 2));
  else {
    console.log('');
    console.log(`Papilot startup (${summary.metric}, GET /api/health):`);
    console.log(`  runs      ${summary.runs}`);
    console.log(`  median    ${summary.medianMs} ms`);
    console.log(`  p95       ${summary.p95Ms} ms`);
    console.log(`  min/max   ${summary.minMs} / ${summary.maxMs} ms`);
    console.log(`  measured  ${summary.environment}`);
  }
}
