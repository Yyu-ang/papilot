import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Manuscripts } from '../src/server/manuscript.ts';
import { Store } from '../src/server/store.ts';
import { Workspace } from '../src/server/workspace.ts';
import { buildApp, gitQueue } from '../src/server/app.ts';
import type { ManuscriptBuild } from '../src/shared.ts';

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const tex = (marker: string, body: string) => `% stub:${marker}\n\\documentclass{article}\n\\begin{document}\n${body}\n\\end{document}\n`;

/** A compiler stand-in whose "slow" tree waits for a gate file, so the
 *  compile is held open while the old version is read and annotated. */
function compilerStub(base: string, gate: string) {
  const bin = path.join(base, 'bin'), calls = path.join(base, 'calls');
  fs.mkdirSync(bin, { recursive: true });
  const fixturePdf = path.join(process.cwd(), 'tests/fixtures/outline.pdf');
  const script = `
const fs = require("node:fs");
const source = fs.readFileSync("main.tex", "utf8");
const marked = /^% stub:([\\w-]+)/m.exec(source);
const label = marked ? marked[1] : "fast";
fs.appendFileSync(${JSON.stringify(calls)}, label + "\\n");
fs.mkdirSync("build", { recursive: true });
fs.copyFileSync(${JSON.stringify(fixturePdf)}, "build/main.pdf");
fs.writeFileSync("build/main.log", "");
fs.writeFileSync("build/main.aux", "");
if (label === "slow") {
  const wait = () => fs.existsSync(${JSON.stringify(gate)}) ? process.exit(0) : setTimeout(wait, 20);
  wait();
}
`;
  fs.writeFileSync(path.join(bin, 'latexmk.js'), script);
  fs.writeFileSync(path.join(bin, 'pdflatex.js'), 'console.log("pdfTeX stub");\n');
  if (process.platform === 'win32') {
    fs.writeFileSync(path.join(bin, 'latexmk.cmd'), `@echo off\r\n"${process.execPath}" "%dp0%\\latexmk.js" %*\r\n`);
    fs.writeFileSync(path.join(bin, 'pdflatex.cmd'), `@echo off\r\n"${process.execPath}" "%dp0%\\pdflatex.js" %*\r\n`);
  } else {
    fs.writeFileSync(path.join(bin, 'latexmk'), `#!${process.execPath}\n` + script, { mode: 0o755 });
    fs.writeFileSync(path.join(bin, 'pdflatex'), '#!/bin/sh\necho "pdfTeX stub"\n', { mode: 0o755 });
  }
  return { bin, calls };
}

test('a slow recompile keeps the old version readable and annotatable until the new one is ready', { timeout: 60000 }, async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-version-state-'));
  const root = path.join(base, 'paper'), data = path.join(base, 'data'), gate = path.join(base, 'release');
  fs.mkdirSync(root, { recursive: true }); fs.mkdirSync(data, { recursive: true });
  fs.writeFileSync(path.join(root, 'main.tex'), tex('fast', 'First version.'));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  git('init', '-q'); git('add', '-A'); git('-c', 'user.name=Test', '-c', 'user.email=test@localhost', 'commit', '-qm', 'Initial paper');
  const stub = compilerStub(base, gate);
  const previousData = process.env.PAPILOT_DATA, previousPath = process.env.PATH, previousPathKey = process.env.Path;
  process.env.PAPILOT_DATA = data;
  process.env.PATH = stub.bin + path.delimiter + (previousPath ?? '');
  if (process.platform === 'win32' || previousPathKey !== undefined) process.env.Path = process.env.PATH;
  const store = new Store(path.join(base, 'store.sqlite')), workspace = new Workspace(store), manuscripts = new Manuscripts({ watch: false });
  let app: Awaited<ReturnType<typeof buildApp>> | undefined, projectId = 'paper';
  try {
    app = await buildApp({ store, workspace, manuscripts, csrf: 'test', serialGit: gitQueue(), dist: null, version: 'test', listener: { kind: 'local', port: 7274, publicOrigin: '', owner: '' } });
    const headers = { host: 'localhost:7274', 'x-papilot-token': 'test' };
    async function api<T = any>(url: string, payload?: unknown): Promise<T> {
      const response = await app!.inject({ method: payload === undefined ? 'GET' : 'POST', url, headers, ...(payload === undefined ? {} : { payload: payload as any }) });
      assert.equal(response.statusCode, 200, `${url} ${response.body}`);
      return response.json();
    }
    async function raw(url: string, payload?: unknown) {
      return app!.inject({ method: payload === undefined ? 'GET' : 'POST', url, headers, ...(payload === undefined ? {} : { payload: payload as any }) });
    }
    const registered = await api('/api/projects/register', { path: root });
    projectId = registered.project.id;
    const baseUrl = `/api/projects/${projectId}`;
    const wait = async (until: (build: ManuscriptBuild) => boolean, timeout = 30000) => {
      const deadline = Date.now() + timeout;
      let last: any;
      while (Date.now() < deadline) {
        const state = await api(baseUrl + '/manuscript');
        last = state;
        if (state.build.status !== 'building' && until(state.build)) return state;
        await sleep(25);
      }
      throw new Error('Compilation did not finish; last state: ' + JSON.stringify(last?.build).slice(0, 500));
    };
    const first = await wait(build => build.status === 'ready');
    assert.equal(first.build.version, 'current');
    assert.equal(first.build.quality, 'final');
    const oldKey = first.build.key;
    assert.ok(oldKey, 'the initial complete build has a preview key');
    fs.writeFileSync(path.join(root, 'main.tex'), tex('slow', 'Second version.'));
    const started = Date.now();
    const during = await api(baseUrl + '/manuscript', {});
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 5000, `the state request returned immediately during slow compile (${elapsed}ms)`);
    assert.equal(during.build.status, 'building');
    assert.equal(during.build.key, oldKey, 'the old complete PDF is still the shown version');
    assert.equal(during.build.version, 'old');
    assert.equal(during.build.quality, 'final');
    for (let attempt = 0; attempt < 200 && !(fs.existsSync(stub.calls) && fs.readFileSync(stub.calls, 'utf8').includes('slow')); attempt++) await sleep(25);
    assert.ok(fs.existsSync(stub.calls) && fs.readFileSync(stub.calls, 'utf8').includes('slow'), 'the slow compiler is running');
    assert.equal((await api(baseUrl + '/manuscript')).build.status, 'building', 'the build stays open while the gate is closed');
    assert.ok(fs.existsSync(manuscripts.pdf(projectId, oldKey)));
    assert.equal((await raw(`${baseUrl}/manuscript.pdf?key=${oldKey}`)).statusCode, 200);
    assert.equal((await raw(`${baseUrl}/manuscript.pdf?key=${oldKey}&download=1`)).statusCode, 200, 'the old complete PDF remains exportable');
    const note = await raw(`${baseUrl}/annotations`, { key: oldKey, page: 0, rect: [0.1, 0.1, 0.5, 0.2], rects: [[0.1, 0.1, 0.5, 0.2]], quote: 'Stub passage.', comment: 'Note on the old complete version.' });
    assert.equal(note.statusCode, 200, note.body);
    fs.writeFileSync(gate, 'go');
    const done = await wait(build => build.status === 'ready' && build.key !== oldKey);
    assert.equal(done.build.version, 'current');
    assert.notEqual(done.build.key, oldKey);
    assert.equal((await raw(`${baseUrl}/manuscript.pdf?key=${oldKey}`)).statusCode, 200, 'the old version stays readable after the switch');
    const after = await api(baseUrl + '/manuscript');
    const kept = after.annotations.find((item: any) => item.comment === 'Note on the old complete version.');
    assert.ok(kept, 'the note made on the old complete version survives the switch');
    assert.ok(kept.key === oldKey || kept.key === done.build.key, 'the note keeps its version context');
  } finally {
    if (app) await app.close();
    workspace.close(); store.close();
    manuscripts.forgetProject(projectId);
    if (previousData === undefined) delete process.env.PAPILOT_DATA; else process.env.PAPILOT_DATA = previousData;
    if (previousPath === undefined) delete process.env.PATH; else process.env.PATH = previousPath;
    if (previousPathKey === undefined) delete process.env.Path; else process.env.Path = previousPathKey;
    fs.rmSync(base, { recursive: true, force: true });
  }
});
