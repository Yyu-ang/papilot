import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Manuscripts, workingTree } from '../src/server/manuscript.ts';
import { Store } from '../src/server/store.ts';
import { Workspace } from '../src/server/workspace.ts';
import { buildApp, gitQueue } from '../src/server/app.ts';
import {
  buildVersionState,
  htmlVersionState,
  previewState,
  previewStatusText,
  VersionStatus,
  PreviewStatusBanner,
} from '../src/web/preview-mode.tsx';
import type { HtmlReadingState, ManuscriptBuild } from '../src/shared.ts';

const tex = (() => {
  try { for (const command of ['latexmk', 'pdflatex']) execFileSync(command, ['--version'], { stdio: 'ignore' }); return true; }
  catch { return false; }
})();

// A one-page paper with an included figure drawn by TeX itself; graphicx's
// draft option turns the figure into a placeholder box, and the page text
// tells the two PDFs apart.
const FIGURE = '\\setlength{\\unitlength}{1cm}\\begin{picture}(2,1)\\put(0,0){\\line(1,0){2}}\\put(1,0.5){\\makebox(0,0){FIGMARK}}\\end{picture}';
const paperText = (title: string, body = 'Paper body text.') => `\\documentclass[11pt]{article}
\\usepackage{graphicx}
\\begin{document}
\\title{${title}}\\author{Test}\\maketitle
${body}
\\begin{figure}[h]\\centering
\\includegraphics[width=4cm]{figure}
\\caption{Figure one.}
\\end{figure}
\\end{document}
`;
const figureTex = `\\documentclass{article}
\\pagestyle{empty}
\\begin{document}
\\noindent${FIGURE}
\\end{document}
`;

async function fixture() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-preview-mode-'));
  const root = path.join(base, 'paper'), data = path.join(base, 'data');
  fs.mkdirSync(root, { recursive: true }); fs.mkdirSync(data, { recursive: true });
  fs.writeFileSync(path.join(root, 'main.tex'), paperText('Original Title'));
  fs.writeFileSync(path.join(root, 'figure.tex'), figureTex);
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  git('init', '-q');
  // The included figure is a PDF drawn by TeX itself: in the final build its
  // text is placeable, while graphicx's draft option replaces it.
  const out = path.join(base, 'figure-out'); fs.mkdirSync(out, { recursive: true });
  execFileSync('pdflatex', ['-interaction=batchmode', '-halt-on-error', `-output-directory=${out}`, 'figure.tex'], { cwd: root, stdio: 'ignore' });
  fs.copyFileSync(path.join(out, 'figure.pdf'), path.join(root, 'figure.pdf'));
  git('add', '-A'); git('-c', 'user.name=Test', '-c', 'user.email=test@localhost', 'commit', '-qm', 'Initial paper');
  const previousData = process.env.PAPILOT_DATA;
  process.env.PAPILOT_DATA = data;
  const store = new Store(path.join(base, 'store.sqlite'));
  const workspace = new Workspace(store);
  const manuscripts = new Manuscripts();
  const app = await buildApp({ store, workspace, manuscripts, csrf: 'test', serialGit: gitQueue(), dist: null, version: 'test', listener: { kind: 'local', port: 7274, publicOrigin: '', owner: '' } });
  const headers = { host: 'localhost:7274', 'x-papilot-token': 'test' };
  async function api<T = any>(url: string, payload?: unknown): Promise<T> {
    const response = await app.inject({ method: payload === undefined ? 'GET' : 'POST', url, headers, ...(payload === undefined ? {} : { payload: payload as any }) });
    assert.equal(response.statusCode, 200, `${url} ${response.body}`);
    return response.json();
  }
  async function raw(url: string, payload?: unknown, extra?: Record<string, string>) {
    return app.inject({ method: payload === undefined ? 'GET' : 'POST', url, headers: { ...headers, ...extra }, ...(payload === undefined ? {} : { payload: payload as any }) });
  }
  const { project } = await api('/api/projects/register', { path: root });
  const baseUrl = `/api/projects/${project.id}`;
  const wait = async (until: (build: ManuscriptBuild, state: any) => boolean, timeout = 90000): Promise<any> => {
    const deadline = Date.now() + timeout;
    let last: any;
    while (Date.now() < deadline) {
      const state = await api(baseUrl + '/manuscript');
      last = state;
      if (state.build.status !== 'building' && until(state.build, state)) return state;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    throw new Error('Compilation did not finish; last state: ' + JSON.stringify(last?.build).slice(0, 500));
  };
  return {
    base, root, data, git, project, manuscripts, store, workspace, app, api, raw, baseUrl, wait,
    async close() {
      // Leave this process's engine usable for the file's next test: closing
      // the app stops the server, but Manuscripts.stop() is final for the
      // engine's process module (engine/src/core/process.ts, "stopAll() is
      // final for the process"), so only drop this project's builds.
      workspace.close(); await app.close(); store.close();
      manuscripts.forgetProject(project.id);
      if (previousData === undefined) delete process.env.PAPILOT_DATA; else process.env.PAPILOT_DATA = previousData;
      fs.rmSync(base, { recursive: true, force: true });
    },
  };
}

test('Standard, Fast Preview and Adaptive compile the same paper in different qualities and caches', { skip: !tex, timeout: 180000 }, async () => {
  const f = await fixture();
  try {
    const before = await workingTree(f.root);
    const source = fs.readFileSync(path.join(f.root, 'main.tex'), 'utf8');
    // Standard is the default and compiles the full-quality PDF.
    assert.equal((await f.api('/api/state')).previewMode, 'standard');
    const standard = await f.wait(build => build.status === 'ready');
    assert.equal(standard.build.quality, 'final');
    assert.equal(standard.build.mode, 'standard');
    const standardPdf = f.manuscripts.pdf(f.project.id, standard.build.key);
    const standardBytes = fs.readFileSync(standardPdf);
    const standardInline = await f.raw(`${f.baseUrl}/manuscript.pdf?key=${standard.build.key}`);
    assert.equal(standardInline.statusCode, 200);
    assert.equal(standardInline.headers['x-preview-quality'], 'final');

    // Fast Preview: a temporary graphicx-draft PDF with its own key and cache.
    assert.deepEqual(await f.api('/api/runtime/preview-mode', { mode: 'fast', projectId: f.project.id }), { mode: 'fast' });
    const fast = await f.wait(build => build.quality === 'draft');
    assert.equal(fast.build.quality, 'draft');
    assert.equal(fast.build.mode, 'fast');
    assert.equal(fast.build.finalStatus, undefined);
    assert.notEqual(fast.build.key, standard.build.key, 'preview and final builds are isolated by key');
    const draftPdf = f.manuscripts.pdf(f.project.id, fast.build.key);
    assert.notEqual(draftPdf, standardPdf);
    assert.deepEqual(fs.readFileSync(standardPdf), standardBytes, 'the final PDF is not replaced by the draft');
    assert.equal(fs.readFileSync(path.join(f.root, 'main.tex'), 'utf8'), source, 'the user source is never modified');
    const draftInline = await f.raw(`${f.baseUrl}/manuscript.pdf?key=${fast.build.key}`);
    assert.equal(draftInline.statusCode, 200);
    assert.equal(draftInline.headers['x-preview-quality'], 'draft');
    // Exporting or exporting with notes a draft is refused; the reader still displays it.
    const draftDownload = await f.raw(`${f.baseUrl}/manuscript.pdf?key=${fast.build.key}&download=1`);
    assert.equal(draftDownload.statusCode, 409);
    assert.equal(draftDownload.json().code, 'PREVIEW_DRAFT');
    const annotated = await f.raw(`${f.baseUrl}/manuscript/annotated.pdf?key=${fast.build.key}`);
    assert.equal(annotated.statusCode, 409);
    assert.equal(annotated.json().code, 'PREVIEW_DRAFT');
    // A precise note on the draft is refused, with a clear reason.
    const note = await f.raw(`${f.baseUrl}/annotations`, { key: fast.build.key, page: 0, rect: [0.1, 0.1, 0.5, 0.2], rects: [[0.1, 0.1, 0.5, 0.2]], quote: 'Paper body text.', comment: 'Too early.' });
    assert.equal(note.statusCode, 409, note.body);
    assert.match(note.json().error, /Fast Preview draft/);
    // Switching back to Standard compiles the final PDF again; the same tree
    // reuses the final cache and shows the final PDF.
    await f.api('/api/runtime/preview-mode', { mode: 'standard', projectId: f.project.id });
    const back = await f.wait(build => build.quality === 'final');
    assert.equal(back.build.mode, 'standard');
    assert.equal(back.build.key, standard.build.key);
    assert.equal(back.build.quality, 'final');
    assert.equal(f.manuscripts.pdf(f.project.id, back.build.key), standardPdf);

    // Adaptive: the draft preview is shown first, then the full-quality build
    // replaces it automatically. With both caches already present for this
    // tree (middle-build mode), the preview key's PDF is the cached fast
    // draft (shown as a draft) while the full-quality build answers from the
    // final cache, ending on the final PDF.
    const middleMode = new Manuscripts();
    await middleMode.setPreviewMode('adaptive');
    await middleMode.state('paper', f.root);
    let middleSettled: any = null;
    for (let attempt = 0; attempt < 2400; attempt++) {
      const state = await middleMode.state('paper', f.root);
      if (state.build.status !== 'building' && state.build.finalStatus === undefined && state.build.quality === 'final') { middleSettled = state.build; break; }
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.ok(middleSettled, 'the middle build ends on the final PDF');
    assert.equal(middleSettled.key, standard.build.key);
    assert.equal(f.manuscripts.isDraftPreview(f.project.id, middleSettled.key!), false);
    // Not stop(): in this test process the engine's stop flag is final, so a
    // later test in the same file would never start another compiler.
    middleMode.forgetProject('paper');

    // Adaptive through the server with a forced recompilation (Recompile):
    // the draft is shown first, then the full-quality build replaces it.
    await f.api('/api/runtime/preview-mode', { mode: 'adaptive', projectId: f.project.id });
    await f.api(f.baseUrl + '/manuscript', {});
    await f.api(f.baseUrl + '/manuscript', {});
    const adaptive = await f.wait(build => build.quality === 'draft' || build.quality === 'final');
    if (adaptive.build.quality === 'draft') {
      assert.equal(adaptive.build.mode, 'adaptive');
      assert.equal(f.manuscripts.isDraftPreview(f.project.id, adaptive.build.key), true);
      const finalState = await f.wait(build => build.quality === 'final');
      assert.equal(finalState.build.mode, 'standard');
      assert.equal(finalState.build.quality, 'final');
      assert.equal(finalState.build.finalStatus, undefined);
      assert.equal(finalState.build.key, standard.build.key, 'the adaptive final is the final PDF');
    } else {
      // The final cache of this tree answered at once, so the adaptive build
      // shows the final PDF directly (never a draft key labelled final).
      assert.equal(adaptive.build.key, standard.build.key);
    }
    // A note and an export on the final PDF are accepted.
    const finalKey = (await f.wait(build => build.quality === 'final')).build.key;
    const okNote = await f.raw(`${f.baseUrl}/annotations`, { key: finalKey, page: 0, rect: [0.1, 0.1, 0.5, 0.2], rects: [[0.1, 0.1, 0.5, 0.2]], quote: 'Paper body text.', comment: 'Final note.' });
    assert.equal(okNote.statusCode, 200, okNote.body);
    const finalDownload = await f.raw(`${f.baseUrl}/manuscript.pdf?key=${finalKey}&download=1`);
    assert.equal(finalDownload.statusCode, 200);
    assert.equal(finalDownload.headers['x-preview-quality'], 'final');
    assert.equal(await workingTree(f.root), before, 'building in any mode never touches the source tree');
    assert.equal(f.git('status', '--porcelain'), '');
  } finally { await f.close(); }
});

test('preview mode persists per installation and rejects unknown modes', { skip: !tex, timeout: 60000 }, async () => {
  const f = await fixture();
  try {
    assert.equal((await f.api('/api/runtime/preview-mode')).mode, 'standard');
    assert.deepEqual(await f.api('/api/runtime/preview-mode', { mode: 'fast' }), { mode: 'fast' });
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(f.data, 'preview-mode.json'), 'utf8')), { mode: 'fast' });
    const bad = await f.raw('/api/runtime/preview-mode', { mode: 'turbo' });
    assert.equal(bad.statusCode, 400);
    assert.match(bad.json().error, /Choose Standard, Fast Preview or Adaptive/);
    assert.equal((await f.api('/api/state')).previewMode, 'fast');
    // A server restart reads the saved mode back.
    const restarted = new Manuscripts();
    assert.equal(restarted.previewModeValue(), 'fast');
    assert.equal(restarted.previewModeState().mode, 'fast');
    await f.api('/api/runtime/preview-mode', { mode: 'standard' });
  } finally { await f.close(); }
});

test('an adaptive full build of an older tree never replaces the newer tree', { skip: !tex, timeout: 180000 }, async () => {
  const f = await fixture();
  try {
    // A first tree compiles in Standard and is the previous final result.
    const firstFinal = await f.wait(build => build.quality === 'final' && build.status === 'ready');
    const oldTree = firstFinal.build.tree;
    const oldKey = firstFinal.build.key;
    // Adaptive on. The edit arrives while the old tree's adaptive build runs
    // (its draft is already shown); the newer tree's build must win, and the
    // old tree's draft and final results must never replace it.
    await f.api('/api/runtime/preview-mode', { mode: 'adaptive', projectId: f.project.id });
    await f.api(f.baseUrl + '/manuscript', {});
    await f.api(f.baseUrl + '/manuscript', {});
    fs.writeFileSync(path.join(f.root, 'main.tex'), paperText('Newer Version', 'Newer body text.'));
    const newerDraft = await f.wait((build, state) => build.tree !== oldTree && state.build.status === 'ready');
    assert.notEqual(newerDraft.build.tree, oldTree);
    if (newerDraft.build.quality === 'draft') {
      assert.equal(f.manuscripts.isDraftPreview(f.project.id, newerDraft.build.key), true, 'the newer tree shows its own draft, never the old draft');
      assert.notEqual(newerDraft.build.key, oldKey);
    }
    const newer = await f.wait(build => build.tree !== oldTree && build.quality === 'final' && build.status === 'ready');
    assert.equal(newer.build.quality, 'final');
    assert.equal(newer.build.mode, 'standard');
    assert.equal(newer.build.tree, newerDraft.build.tree);
    assert.notEqual(newer.build.key, oldKey);
    assert.equal(f.manuscripts.isDraftPreview(f.project.id, newer.build.key), false);
    // The settled state stays on the newer tree (nothing from the old tree
    // arrives late): its tree and final key are stable.
    const settledAgain = await f.wait(build => build.tree !== oldTree && build.quality === 'final' && build.status === 'ready');
    assert.equal(settledAgain.build.tree, newer.build.tree);
    assert.equal(settledAgain.build.key, newer.build.key);
    await f.api('/api/runtime/preview-mode', { mode: 'standard' });
  } finally { await f.close(); }
});

test('adaptive shows the draft preview first, replaces it with the final PDF, and never overwrites the previous final', { skip: !tex, timeout: 180000 }, async () => {
  const f = await fixture();
  try {
    // A first successful final build gives the previous final result.
    const previous = await f.wait(build => build.quality === 'final' && build.status === 'ready');
    const previousKey = previous.build.key;
    const previousPdf = f.manuscripts.pdf(f.project.id, previousKey);
    const previousBytes = fs.readFileSync(previousPdf);
    // Adaptive on, with an edit whose TeX fails only with real figures:
    // \includegraphics of a missing file is non-fatal with graphicx's draft
    // option but an error in the full-quality build.
    await f.api('/api/runtime/preview-mode', { mode: 'adaptive', projectId: f.project.id });
    await f.api(f.baseUrl + '/manuscript', {});
    fs.writeFileSync(path.join(f.root, 'main.tex'), paperText('Broken Final', 'Body before the missing figure.\n\\includegraphics[width=3cm]{missing-figure}.'));
    // In adaptive mode the draft compiles first: it is shown as a draft
    // (with its own key, not the previous final key), and the full-quality
    // build of the same tree follows it.
    const changedTree = await workingTree(f.root);
    const adaptiveDraft = await f.wait(build => build.quality === 'draft' && build.tree === changedTree);
    assert.equal(adaptiveDraft.build.mode, 'adaptive');
    assert.notEqual(adaptiveDraft.build.key, previousKey);
    assert.equal(f.manuscripts.isDraftPreview(f.project.id, adaptiveDraft.build.key), true);
    assert.equal((await f.raw(`${f.baseUrl}/manuscript.pdf?key=${adaptiveDraft.build.key}&download=1`)).statusCode, 409);
    // The full-quality build follows in the same job and ends on the final PDF
    // of this tree. (In this paper, a missing figure is reported as a problem
    // but the final PDF still builds, with graphicx's own box.)
    const final = await f.wait(build => build.tree === adaptiveDraft.build.tree && build.quality === 'final' && build.status === 'ready');
    assert.equal(final.build.mode, 'standard');
    assert.equal(final.build.quality, 'final');
    assert.equal(final.build.finalStatus, undefined);
    assert.equal(f.manuscripts.isDraftPreview(f.project.id, final.build.key), false);
    assert.ok(final.build.key !== previousKey, 'a different tree compiles to a different final PDF');
    // The previous final PDF is untouched: the draft and its replacement never
    // modify the earlier final result.
    assert.deepEqual(fs.readFileSync(previousPdf), previousBytes);
    // The same sources in Standard mode compile the same tree to its final PDF
    // (again, from the cache); switching back never resurrects the older key.
    await f.api('/api/runtime/preview-mode', { mode: 'standard', projectId: f.project.id });
    const standardAgain = await f.wait(build => build.quality === 'final' && build.status === 'ready');
    assert.equal(standardAgain.build.mode, 'standard');
    assert.equal(standardAgain.build.key, final.build.key);
    // Fix the source: a new final build succeeds and is marked final.
    fs.writeFileSync(path.join(f.root, 'main.tex'), paperText('Fixed Final', 'Fixed body text.'));
    const fixed = await f.wait(build => build.status === 'ready' && build.quality === 'final' && build.key !== previousKey && build.key !== final.build.key);
    assert.equal(fixed.build.mode, 'standard');
    assert.equal(fixed.build.status, 'ready');
  } finally { await f.close(); }
});

// The interface's version state is derived from the build/HTML state and the
// same labels appear in PDF, HTML, phone and Android layouts.
test('version UI labels current, old and draft builds and HTML states', () => {
  const build = (patch: Partial<ManuscriptBuild>): ManuscriptBuild => ({ status: 'ready', key: 'k', current: true, version: 'current', ...patch });
  const html = (patch: Partial<HtmlReadingState>): HtmlReadingState => ({ status: 'ready', key: 'h', version: 'current', ...patch });
  assert.deepEqual(previewState(undefined), { draft: false, finalizing: false, finalFailed: false });
  assert.deepEqual(previewState(build({ mode: 'standard', quality: 'final' })), { draft: false, finalizing: false, finalFailed: false });
  assert.deepEqual(previewState(build({ mode: 'fast', quality: 'draft', version: 'draft' })), { draft: true, finalizing: false, finalFailed: false });
  assert.deepEqual(previewState(build({ mode: 'adaptive', quality: 'draft', finalStatus: 'building', version: 'draft' })), { draft: true, finalizing: true, finalFailed: false });
  assert.deepEqual(previewState(build({ mode: 'adaptive', quality: 'draft', finalStatus: 'failed', version: 'draft' })), { draft: true, finalizing: false, finalFailed: true });
  // A failed build keeps the previous PDF's quality, so it is not a draft.
  assert.deepEqual(previewState(build({ status: 'failed', mode: 'fast', quality: 'final', version: 'old' })), { draft: false, finalizing: false, finalFailed: false });
  assert.equal(buildVersionState(undefined), undefined);
  assert.equal(buildVersionState({ status: 'building', current: false }), undefined);
  assert.equal(buildVersionState(build({ status: 'ready', quality: 'final' })), 'current');
  assert.equal(buildVersionState(build({ status: 'building', quality: 'final', current: false, version: 'old' })), 'old');
  assert.equal(buildVersionState(build({ status: 'failed', quality: 'final', current: false, version: 'old' })), 'old');
  assert.equal(buildVersionState(build({ mode: 'fast', quality: 'draft', version: 'draft' })), 'draft');
  // Fallback for fixtures without the server's version field.
  assert.equal(buildVersionState({ status: 'ready', key: 'k', current: true }), 'current');
  assert.equal(buildVersionState({ status: 'building', key: 'k', current: false, quality: 'final' }), 'old');
  assert.equal(htmlVersionState(undefined), undefined);
  assert.equal(htmlVersionState({ status: 'building', document: 'main.tex' }), undefined);
  assert.equal(htmlVersionState(html({})), 'current');
  assert.equal(htmlVersionState(html({ status: 'building', stale: true, key: 'old', version: 'old' })), 'old');
  assert.equal(htmlVersionState(html({ status: 'failed', stale: true, key: 'old', version: 'old' })), 'old');
  assert.equal(htmlVersionState(html({ status: 'ready', stale: true, key: 'old', version: 'old' })), 'old');
  assert.equal(previewStatusText(build({ mode: 'fast', quality: 'draft', version: 'draft' })), 'Draft preview');
  assert.equal(previewStatusText(build({ mode: 'adaptive', quality: 'draft', finalStatus: 'building', version: 'draft' })), 'Draft preview · final compiling');
  assert.equal(previewStatusText(build({ mode: 'adaptive', quality: 'draft', finalStatus: 'failed', version: 'draft' })), 'Draft preview · final failed');
  assert.equal(previewStatusText(build({ version: 'current' })), 'Current version');
  assert.equal(previewStatusText(build({ version: 'old', status: 'building', current: false })), 'Old version');
  const current = JSON.stringify(VersionStatus({ state: 'current', build: build({}) }));
  const old = JSON.stringify(VersionStatus({ state: 'old', build: build({ version: 'old', status: 'building', current: false }) }));
  const draft = JSON.stringify(VersionStatus({ state: 'draft', build: build({ mode: 'adaptive', quality: 'draft', finalStatus: 'failed', version: 'draft' }) }));
  assert.ok(current.includes('"data-version-state":"current"') && current.includes('Current version'));
  assert.ok(old.includes('"data-version-state":"old"') && old.includes('Old version'));
  assert.ok(draft.includes('"data-version-state":"draft"') && draft.includes('"data-preview-quality":"failed"'));
  // The same component renders every state: PDF, HTML, phone and Android use it.
  assert.ok(JSON.stringify(VersionStatus({ state: 'old' })).includes('Old version'));
  assert.ok(JSON.stringify(PreviewStatusBanner({ build: build({ mode: 'fast', quality: 'draft', version: 'draft' }) })).includes('preview-status'));
  assert.ok(JSON.stringify(PreviewStatusBanner({ build: build({ status: 'building', current: false, version: 'old' }) })).includes('"data-version-state":"old"'));
  assert.equal(JSON.stringify(PreviewStatusBanner({ build: build({ quality: 'final' }) })) ?? 'null', 'null');
  assert.equal(JSON.stringify(PreviewStatusBanner({ build: build({ status: 'failed', quality: 'final', version: 'old' }) })) ?? 'null', 'null');
});
