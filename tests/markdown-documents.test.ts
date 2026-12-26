import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

// Mirrors live in Papilot's data folder, which is read when the modules load.
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-markdown-data-'));
process.env.PAPILOT_DATA = data;
const { DocumentSync, documentAssetPath, documentOrigin, mirrorDocument } = await import('../src/server/documents.ts');
const { realPath } = await import('../src/server/real-path.ts');
const { openFolder } = await import('../src/server/imports.ts');
const { readSettings, writeSettings } = await import('../engine/src/core/config.ts');
const { Manuscripts, markdownHeadings, markdownLineRect } = await import('../src/server/manuscript.ts');
const { Changes } = await import('../src/server/changes.ts');
const { checkDocument, chooseDocument, noteDocumentFilter } = await import('../src/server/repository-files.ts');
const { Store } = await import('../src/server/store.ts');
const { Workspace } = await import('../src/server/workspace.ts');
const { buildApp, gitQueue } = await import('../src/server/app.ts');
const { Updates } = await import('../src/server/updates.ts');
const { Diagnostics } = await import('../src/server/diagnostics.ts');
const { revision } = await import('../src/server/manuscript-source.ts');
const { AGENT_IDS } = await import('../src/shared.ts');
const { EventEmitter } = await import('node:events');
const {
  findQuoteRange,
  isContentLineBlock,
  matchingLineBlocks,
  ownBlockRange1Based,
  passageLineBlocks,
  revealLineTarget,
  selectionLines,
  visibleRangeText,
} = await import('../src/web/document-selection.ts');
const { notesInstructions, readNotesInstructions, summarizeNotes } = await import('../src/notes.ts');
test.after(() => fs.rmSync(data, { recursive: true, force: true }));

function folder() {
  const root = realPath(fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-markdown-')));
  fs.writeFileSync(path.join(root, 'essay.md'), '# Essay\n\nFirst draft.\n');
  fs.writeFileSync(path.join(root, 'todo.txt'), 'not part of it\n');
  return { root, file: path.join(root, 'essay.md'), cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}
const project = (root: string) => ({ id: 'doc', name: 'essay.md', path: root, createdAt: 1 });

test('opening a Markdown file mirrors it with its own history and leaves its folder alone', async () => {
  const f = folder();
  try {
    const registered: string[] = [];
    const opened = await openFolder({ path: f.file }, () => undefined, async (root, name) => { registered.push(root); return { ...project(root), name }; });
    assert.ok('project' in opened);
    const root = opened.project.path;
    assert.deepEqual(fs.readdirSync(f.root).sort(), ['essay.md', 'todo.txt']);
    assert.equal(opened.project.name, 'essay.md');
    assert.equal(documentOrigin(root), f.file);
    assert.equal(readSettings(root).main, 'essay.md');
    assert.equal(fs.readFileSync(path.join(root, 'essay.md'), 'utf8'), '# Essay\n\nFirst draft.\n');
    assert.equal(execFileSync('git', ['-C', root, 'log', '--format=%s'], { encoding: 'utf8' }).trim(), 'Open essay.md in Papilot');
    // Opening it again finds the same mirror, and its history.
    assert.equal((await mirrorDocument(f.file)).root, root);
    assert.deepEqual(registered, [root]);
    // A mirror whose copy a task removed gets it back and keeps its history.
    fs.rmSync(path.join(root, 'essay.md'));
    assert.equal((await mirrorDocument(f.file)).root, root);
    assert.equal(fs.readFileSync(path.join(root, 'essay.md'), 'utf8'), '# Essay\n\nFirst draft.\n');
    assert.equal(execFileSync('git', ['-C', root, 'log', '--format=%s'], { encoding: 'utf8' }).trim(), 'Open essay.md in Papilot');
    // An ordinary paper has no origin.
    assert.equal(documentOrigin(f.root), null);
  } finally { f.cleanup(); }
});

test('the mirror and the author’s file follow each other, and the author’s file wins a conflict', async () => {
  const f = folder();
  try {
    const { root } = await mirrorDocument(f.file), mirror = path.join(root, 'essay.md');
    const changed: string[] = [];
    const sync = new DocumentSync(id => changed.push(id));
    const paper = project(root);
    // Papilot's edit reaches the author's file in place.
    const inode = fs.statSync(f.file).ino;
    fs.writeFileSync(mirror, '# Essay\n\nEdited in Papilot.\n');
    assert.equal(sync.sync(paper, mirror), false);
    assert.equal(fs.readFileSync(f.file, 'utf8'), '# Essay\n\nEdited in Papilot.\n');
    assert.equal(fs.statSync(f.file).ino, inode);
    // An editor that saves by replacing the file reaches the mirror.
    fs.writeFileSync(path.join(f.root, '.essay.tmp'), '# Essay\n\nEdited elsewhere.\n');
    fs.renameSync(path.join(f.root, '.essay.tmp'), f.file);
    assert.equal(sync.sync(paper, mirror), true);
    assert.equal(fs.readFileSync(mirror, 'utf8'), '# Essay\n\nEdited elsewhere.\n');
    assert.deepEqual(changed, ['doc']);
    // Both changed: the author's file is kept, and Papilot's text is stashed.
    fs.writeFileSync(mirror, 'Papilot\n'); fs.writeFileSync(f.file, 'Author\n');
    sync.sync(paper, mirror);
    assert.equal(fs.readFileSync(mirror, 'utf8'), 'Author\n');
    assert.equal(fs.readFileSync(f.file, 'utf8'), 'Author\n');
    assert.equal(execFileSync('git', ['-C', root, 'show', 'stash@{0}:essay.md'], { encoding: 'utf8' }), 'Papilot\n');
    // A file moved away is not recreated.
    fs.rmSync(f.file);
    fs.writeFileSync(mirror, 'Later\n');
    assert.equal(sync.sync(paper, mirror), false);
    assert.equal(fs.existsSync(f.file), false);
  } finally { f.cleanup(); }
});

test('watching waits while Papilot writes the paper itself', async () => {
  const f = folder();
  let sync: InstanceType<typeof DocumentSync> | undefined;
  try {
    const { root } = await mirrorDocument(f.file), mirror = path.join(root, 'essay.md');
    let busy = true;
    sync = new DocumentSync(() => {}, () => busy);
    fs.writeFileSync(f.file, 'Saved elsewhere while a task was applied.\n');
    sync.watch(project(root));
    assert.equal(fs.readFileSync(mirror, 'utf8'), '# Essay\n\nFirst draft.\n');
    busy = false;
    const deadline = Date.now() + 5000;
    while (fs.readFileSync(mirror, 'utf8') !== 'Saved elsewhere while a task was applied.\n' && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(fs.readFileSync(mirror, 'utf8'), 'Saved elsewhere while a task was applied.\n');
  } finally { sync?.stop(); f.cleanup(); }
});

test('only Markdown files open without a folder', async () => {
  const f = folder();
  try {
    await assert.rejects(openFolder({ path: path.join(f.root, 'todo.txt') }, () => undefined, async root => project(root)), /Select a folder containing the paper, or a Markdown file/);
  } finally { f.cleanup(); }
});

test('a document page marks each block with its source lines, without front matter or live HTML', async () => {
  const { createElement } = await import('react');
  const { renderToStaticMarkup } = await import('react-dom/server');
  const { DocumentPage } = await import('../src/web/document-page.tsx');
  const html = renderToStaticMarkup(createElement(DocumentPage, { text: '---\ntitle: Notes\n---\n# Reading speed\n\nTypesetting changed\nreading speed.\n\n- first\n- second\n\n<script>alert(1)</script>\n\n[x](javascript:alert(1)) [site](https://example.com) [api](/api/projects)\n' }));
  assert.match(html, /<h1 data-line="4-4">Reading speed<\/h1>/);
  assert.match(html, /<p data-line="6-7">Typesetting changed\nreading speed.<\/p>/);
  assert.match(html, /<li data-line="9-9">first<\/li>/);
  assert.doesNotMatch(html, /title: Notes|<script|href="javascript|href="\/api/);
  assert.match(html, /&lt;script&gt;/);
  assert.match(html, /<a href="https:\/\/example.com" target="_blank" rel="noopener noreferrer">site<\/a>/);
});

test('a document page renders local relative images through assetUrl and keeps remote images as alt text', async () => {
  const { createElement } = await import('react');
  const { renderToStaticMarkup } = await import('react-dom/server');
  const { DocumentPage, isLocalAssetPath } = await import('../src/web/document-page.tsx');
  const html = renderToStaticMarkup(createElement(DocumentPage, {
    text: '![Diagram](figures/arch.png "Arch")\n\n![Remote](https://example.com/pic.png)\n',
    assetUrl: (src: string) => isLocalAssetPath(src) ? `/api/projects/p1/manuscript/asset?path=${encodeURIComponent(src)}` : null,
  }));
  assert.match(html, /<img src="\/api\/projects\/p1\/manuscript\/asset\?path=figures%2Farch\.png" alt="Diagram" title="Arch"/);
  assert.match(html, /<span class="document-image">Remote<\/span>/);
  assert.doesNotMatch(html, /example\.com\/pic\.png/);
});

test('documentAssetPath resolves local images beside the original file and rejects traversal, symlinks and non-images', () => {
  const f = folder();
  const outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-outside-')));
  try {
    fs.mkdirSync(path.join(f.root, 'figures'), { recursive: true });
    const png = path.join(f.root, 'figures', 'chart.png');
    const svg = path.join(f.root, 'diagram.svg');
    const escaped = path.join(outside, 'secret.png');
    const secretTxt = path.join(f.root, 'secret.txt');
    fs.writeFileSync(png, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    fs.writeFileSync(svg, '<svg xmlns="http://www.w3.org/2000/svg"/>');
    fs.writeFileSync(escaped, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    fs.writeFileSync(secretTxt, 'not an image');
    fs.symlinkSync(escaped, path.join(f.root, 'escape.png'));
    fs.symlinkSync(secretTxt, path.join(f.root, 'disguised.png'));
    const paper = { path: '/nonexistent/mirror', origin: f.file };
    assert.deepEqual(documentAssetPath(paper, 'essay.md', 'figures/chart.png'), { file: png, mime: 'image/png' });
    assert.deepEqual(documentAssetPath(paper, 'essay.md', './diagram.svg?v=1#top'), { file: svg, mime: 'image/svg+xml' });
    // Reject non-image files, traversal, symlinks outside origin, symlink MIME bypass, absolute paths and URLs.
    assert.equal(documentAssetPath(paper, 'essay.md', 'todo.txt'), null);
    assert.equal(documentAssetPath(paper, 'essay.md', 'essay.md'), null);
    assert.equal(documentAssetPath(paper, 'essay.md', '../secret.png'), null);
    assert.equal(documentAssetPath(paper, 'essay.md', 'escape.png'), null);
    assert.equal(documentAssetPath(paper, 'essay.md', 'disguised.png'), null);
    assert.equal(documentAssetPath(paper, 'essay.md', png), null);
    assert.equal(documentAssetPath(paper, 'essay.md', 'https://example.com/a.png'), null);
    assert.equal(documentAssetPath(paper, 'essay.md', 'data:image/png;base64,AA=='), null);

    // Non-mirrored repo: missing document stays inside project root (never escapes to parent),
    // subdirectory document resolves beside itself, and traversal in document name is rejected.
    const repoRoot = path.join(outside, 'repo');
    const docsDir = path.join(repoRoot, 'docs');
    fs.mkdirSync(docsDir, { recursive: true });
    const repoImg = path.join(docsDir, 'sub.svg');
    fs.writeFileSync(repoImg, '<svg xmlns="http://www.w3.org/2000/svg"/>');
    const repoPaper = { path: repoRoot };
    assert.equal(documentAssetPath(repoPaper, undefined, 'secret.png'), null);
    assert.equal(documentAssetPath(repoPaper, '../outside.md', 'secret.png'), null);
    assert.deepEqual(documentAssetPath(repoPaper, 'docs/guide.md', 'sub.svg'), { file: repoImg, mime: 'image/svg+xml' });
  } finally {
    f.cleanup();
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test('Markdown notes locate, assign headings, reanchor after edits and format prompts without PDF page numbers', async () => {
  const f = folder();
  const manuscripts = new Manuscripts();
  try {
    const initial = [
      '---',
      'title: Draft',
      '---',
      '# Introduction',
      '',
      'First paragraph with a specific phrase.',
      '',
      '```bash',
      '# not a heading',
      '```',
      '',
      '## Method',
      '',
      'Second paragraph explains the model.',
    ].join('\n') + '\n';
    fs.writeFileSync(f.file, initial);
    const { root, main } = await mirrorDocument(f.file);
    writeSettings(root, { main, source_dir: '' });
    const waitReady = async () => {
      const deadline = Date.now() + 15_000;
      let state = await manuscripts.state('md-doc', root);
      while (state.build.status === 'building' && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 40));
        state = await manuscripts.state('md-doc', root);
      }
      return state;
    };
    const firstState = await waitReady();
    assert.equal(firstState.build.status, 'ready');
    const key1 = firstState.build.key!;
    const located = await manuscripts.locate('md-doc', key1, 0, [0, 0, 1, 0.001], [], 'specific phrase', [6, 6]);
    assert.equal(located.quote, 'specific phrase');
    assert.deepEqual(located.source?.lines, [6, 6]);
    assert.equal(located.source?.file, 'essay.md');
    assert.match(located.source?.excerpt ?? '', /First paragraph/);

    const note = {
      id: 'n1',
      projectId: 'md-doc',
      document: 'essay.md',
      key: key1,
      page: 0,
      rect: located.rect ?? markdownLineRect([6, 6], 14),
      comment: 'Clarify this phrase.',
      quote: located.quote,
      source: located.source,
      createdAt: Date.now(),
    };

    // Headings ignore front matter and fenced code blocks.
    const headings = markdownHeadings('essay.md', initial.split('\n'));
    assert.deepEqual(headings.map(h => [h.level, h.title]), [[1, 'Introduction'], [2, 'Method']]);
    const sections = await manuscripts.noteSections('md-doc', key1, [note]);
    assert.deepEqual(sections.contexts.n1, ['Section: Introduction']);

    // Prompts omit "Page 1" and round-trip through readNotesInstructions.
    const summary = summarizeNotes([note]);
    assert.equal(summary[0].where, 'essay.md line 6');
    const prompt = notesInstructions([{ ...note, context: sections.contexts.n1 }]);
    assert.match(prompt, /Markdown source of the marked region:/);
    assert.match(prompt, /```markdown/);
    assert.match(prompt, /Marked text: "specific phrase"/);
    assert.doesNotMatch(prompt, /Page 1|LaTeX source|SyncTeX/);
    const parsed = readNotesInstructions(prompt);
    assert.equal(parsed?.length, 1);
    assert.equal(parsed?.[0].where, 'essay.md line 6');
    assert.equal(parsed?.[0].quote, 'specific phrase');
    assert.equal(parsed?.[0].comment, 'Clarify this phrase.');
    assert.deepEqual(parsed?.[0].context, ['Section: Introduction']);

    // Inserting two lines above shifts the note's source lines on rebuild.
    const updated = initial.replace('# Introduction\n', '# Introduction\n\nAdded opening note.\n');
    fs.writeFileSync(path.join(root, 'essay.md'), updated);
    await manuscripts.written('md-doc', root);
    const secondState = await waitReady();
    assert.notEqual(secondState.build.key, key1);
    const [reanchored] = await manuscripts.reanchor('md-doc', root, [note]);
    assert.equal(reanchored.key, secondState.build.key);
    assert.deepEqual(reanchored.source?.lines, [8, 8]);

    // Rewriting the noted line completely does not silently reanchor onto unrelated text.
    const rewritten = updated.replace('First paragraph with a specific phrase.', 'Completely unrelated replacement sentence.');
    fs.writeFileSync(path.join(root, 'essay.md'), rewritten);
    await manuscripts.written('md-doc', root);
    const thirdState = await waitReady();
    assert.notEqual(thirdState.build.key, secondState.build.key);
    const [unplaced] = await manuscripts.reanchor('md-doc', root, [reanchored]);
    assert.equal(unplaced.key, secondState.build.key);

    // Uncommitted changes comparison works for Markdown without invoking PDFium.
    const changes = new Changes(path.join(data, 'changes-test'));
    const initialChanges = await changes.state('md-doc', root, 'csrf');
    let state = initialChanges;
    for (let i = 0; i < 40 && state.state === 'building'; i++) {
      await new Promise(r => setTimeout(r, 50));
      state = await changes.state('md-doc', root, 'csrf');
    }
    assert.equal(state.state, 'reviewing');
    const detail = changes.detail('md-doc', state.round!);
    assert.equal(detail.pdf, undefined);
    assert.equal(detail.markdown?.file, 'essay.md');
    assert.ok(detail.markdown?.after.includes('Completely unrelated replacement sentence.'));
    assert.throws(() => changes.pdf('md-doc', state.round!), /out of date/i);

    // Visual PDF comparison rejects Markdown documents cleanly.
    await assert.rejects(() => manuscripts.compareVersion('md-doc', root, 'HEAD', 'essay.md'), /not available for Markdown/i);

    // Literal '%' in an image filename still resolves beside the origin file.
    fs.writeFileSync(path.join(f.root, '50%.png'), Buffer.from([137, 80, 78, 71]));
    const pctAsset = documentAssetPath({ path: root, origin: f.file }, 'essay.md', '50%.png');
    assert.equal(pctAsset?.mime, 'image/png');
  } finally {
    manuscripts.forgetProject('md-doc');
    f.cleanup();
  }
});

test('a mirror without a watcher cannot discard even if its metadata becomes readable later', async () => {
  const f = folder();
  const sync = new DocumentSync(() => {});
  try {
    const { root, main } = await mirrorDocument(f.file);
    const meta = path.join(root, '..', 'origin.json');
    fs.renameSync(meta, meta + '.away');
    sync.watch(project(root));
    fs.renameSync(meta + '.away', meta);
    assert.equal(sync.canDiscard(project(root), [main], revision(fs.readFileSync(f.file))), false);
    assert.equal(sync.canDiscard(project(f.root), [main], undefined), true);
  } finally { sync.stop(); f.cleanup(); }
});

test('DocumentSync flushes pending mirror writes on stop and syncs before/after HTTP writes', async t => {
  const f = folder();
  const dist = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-md-dist-'));
  fs.writeFileSync(path.join(dist, 'index.html'), '<html></html>');
  class FakeAgent extends EventEmitter { ready = false; async request() { return {}; } respond() {} reject() {} close() {} }
  const store = new Store(':memory:');
  const review = { url: 'http://127.0.0.1:9', token: 'token', get: async () => ({}) as any, post: async () => ({}) as any };
  const agents = Object.fromEntries(AGENT_IDS.filter((id: string) => id !== 'codex').map((id: string) => [id, new FakeAgent() as any]));
  const workspace = new Workspace(store, new FakeAgent() as any, async () => review, agents);
  const updates = new Updates({ root: process.cwd(), data: dist, version: '9.9.9', port: 0, supported: false, busy: () => false, shutdown() {}, latest: async () => '9.9.9', install: async () => '' });
  const diagnostics = new Diagnostics(async () => ({ version: '9.9.9', ok: true, checks: [] }));
  const manuscripts = new Manuscripts();
  let app: Awaited<ReturnType<typeof buildApp>> | undefined;
  try {
    // 1. DocumentSync.stop() flushes pending mirror edits to origin without triggering changed().
    const { root, main } = await mirrorDocument(f.file);
    writeSettings(root, { main, source_dir: '' });
    const mirror = path.join(root, main);
    const changed: string[] = [];
    const sync = new DocumentSync(id => changed.push(id), () => true);
    sync.watch(project(root));
    fs.writeFileSync(mirror, '# Essay\n\nSaved right before exit.\n');
    sync.stop();
    assert.equal(fs.readFileSync(f.file, 'utf8'), '# Essay\n\nSaved right before exit.\n');
    assert.deepEqual(changed, []);

    // Reset both files to a clean committed state for HTTP route tests.
    const baseline = '# Essay\n\nClean baseline.\n';
    fs.writeFileSync(f.file, baseline);
    fs.writeFileSync(mirror, baseline);
    execFileSync('git', ['-C', root, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', 'add', '--', main]);
    execFileSync('git', ['-C', root, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'baseline']);
    const headBefore = execFileSync('git', ['-C', root, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    const firstCommit = execFileSync('git', ['-C', root, 'rev-list', '--max-parents=0', 'HEAD'], { encoding: 'utf8' }).trim();

    store.saveProject({ id: 'md-http', name: main, path: root, createdAt: 1 });
    let syncDocument!: (projectId: string) => void;
    app = await buildApp({
      store, workspace, updates, diagnostics,
      onCliReady: cli => { syncDocument = cli.syncDocument; },
      systemRequirements: async () => ({ platform: 'linux', checks: [] }),
      latexInstallation: async () => null,
      phitexVersion: async () => null,
      manuscripts,
      csrf: 'csrf-token',
      serialGit: gitQueue(),
      dist,
      version: '9.9.9',
      connectReview: async () => review,
      listener: { kind: 'local', port: 4321, publicOrigin: '', owner: '' },
    });
    const headers = { host: '127.0.0.1:4321', origin: 'http://127.0.0.1:4321', 'x-papilot-token': 'csrf-token', 'content-type': 'application/json' };

    // 2. Saving via HTTP flushes immediately to origin.file before the response returns.
    const savedText = '# Essay\n\nSaved via Papilot.\n';
    const saveOk = await app.inject({
      method: 'POST',
      url: '/api/projects/md-http/manuscript/source',
      headers,
      payload: { id: 'edit-1', file: main, revision: revision(Buffer.from(baseline)), text: savedText },
    });
    assert.equal(saveOk.statusCode, 200);
    assert.equal(fs.readFileSync(f.file, 'utf8'), savedText);

    // 3. External edit within the poll window causes saveSource to return 409 instead of overwriting.
    const external1 = '# Essay\n\nEdited externally right before save.\n';
    fs.writeFileSync(f.file, external1);
    const saveConflict = await app.inject({
      method: 'POST',
      url: '/api/projects/md-http/manuscript/source',
      headers,
      payload: { id: 'edit-2', file: main, revision: revision(Buffer.from(savedText)), text: '# Essay\n\nStale save.\n' },
    });
    assert.equal(saveConflict.statusCode, 409);
    assert.equal(fs.readFileSync(f.file, 'utf8'), external1);
    assert.equal(fs.readFileSync(mirror, 'utf8'), external1);

    const panel = app;
    const shownRevision = async () => {
      const response = await panel.inject({ method: 'GET', url: '/api/projects/md-http/git', headers });
      assert.equal(response.statusCode, 200);
      return response.json().files.find((file: { path: string }) => file.path === main).revision;
    };
    const discard = (revision?: string, paths = [main]) => panel.inject({
      method: 'POST', url: '/api/projects/md-http/git/discard', headers, payload: { paths, revision },
    });
    const shown = await shownRevision();
    assert.equal(shown, revision(Buffer.from(external1)));

    // 4. External edit within the poll window causes git/discard to return 409 instead of wiping it.
    const external2 = '# Essay\n\nEdited externally right before discard.\n';
    fs.writeFileSync(f.file, external2);
    const discardConflict = await app.inject({
      method: 'POST',
      url: '/api/projects/md-http/git/discard',
      headers,
      payload: { paths: [main], revision: shown },
    });
    assert.equal(discardConflict.statusCode, 409);
    assert.equal(fs.readFileSync(f.file, 'utf8'), external2);
    assert.equal(fs.readFileSync(mirror, 'utf8'), external2);

    // Finish the same sync the watcher runs before the request reaches the Git queue.
    execFileSync('git', ['-C', root, 'add', '--', main]);
    const staged = () => execFileSync('git', ['-C', root, 'show', ':' + main], { encoding: 'utf8' });
    const latest = '# Essay\n\nAn external change already copied into the mirror.\n';
    fs.writeFileSync(f.file, latest);
    syncDocument('md-http');
    assert.equal(fs.readFileSync(mirror, 'utf8'), latest);
    assert.equal((await discard(shown)).statusCode, 409);
    assert.equal((await discard()).statusCode, 409);
    const extra = path.join(root, 'scratch.md');
    fs.writeFileSync(extra, 'scratch');
    assert.equal((await discard(shown, [main, 'scratch.md'])).statusCode, 409);
    assert.equal(fs.readFileSync(extra, 'utf8'), 'scratch');
    assert.equal((await discard(undefined, ['scratch.md'])).statusCode, 200);
    assert.equal(fs.existsSync(extra), false);
    assert.equal(fs.readFileSync(f.file, 'utf8'), latest);
    assert.equal(fs.readFileSync(mirror, 'utf8'), latest);
    assert.equal(staged(), external2);
    assert.equal(shown, revision(Buffer.from(external1)));

    // A new confirmation discards only the unstaged text, preserving the index.
    const refreshed = await shownRevision();
    assert.equal(refreshed, revision(Buffer.from(latest)));
    fs.renameSync(f.file, f.file + '.away');
    try {
      assert.equal((await discard(refreshed)).statusCode, 409);
      assert.equal(fs.readFileSync(mirror, 'utf8'), latest);
    } finally { fs.renameSync(f.file + '.away', f.file); }
    // Another editor can save while Git reads status, after the initial confirmation check.
    const check = DocumentSync.prototype.canDiscard;
    for (const [side, file] of [['author', f.file], ['mirror', mirror]] as const) {
      const before = await shownRevision();
      const edited = '# Essay\n\nNew ' + side + ' edit during status.\n';
      t.mock.method(DocumentSync.prototype, 'canDiscard', function (this: InstanceType<typeof DocumentSync>, ...args: Parameters<typeof check>) {
        const valid = check.apply(this, args);
        if (valid) queueMicrotask(() => fs.writeFileSync(file, edited));
        return valid;
      }, { times: 1 });
      assert.equal((await discard(before)).statusCode, 409);
      assert.equal(fs.readFileSync(f.file, 'utf8'), edited);
      assert.equal(fs.readFileSync(mirror, 'utf8'), edited);
      assert.equal(staged(), external2);
    }
    assert.equal((await discard(await shownRevision())).statusCode, 200);
    assert.equal(fs.readFileSync(f.file, 'utf8'), external2);
    assert.equal(fs.readFileSync(mirror, 'utf8'), external2);
    assert.equal(staged(), external2);
    assert.equal(execFileSync('git', ['-C', root, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(), headBefore);

    // Cleanly commit external2 so working tree is clean, then edit externally right before git/restore.
    execFileSync('git', ['-C', root, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', 'add', '--', main]);
    execFileSync('git', ['-C', root, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'ext2']);
    const headExt2 = execFileSync('git', ['-C', root, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    assert.notEqual(headExt2, headBefore);
    const external3 = '# Essay\n\nEdited externally right before restore.\n';
    fs.writeFileSync(f.file, external3);
    const restoreConflict = await app.inject({
      method: 'POST',
      url: '/api/projects/md-http/git/restore',
      headers,
      payload: { hash: firstCommit, head: headExt2 },
    });
    assert.equal(restoreConflict.statusCode, 409);
    assert.equal(fs.readFileSync(f.file, 'utf8'), external3);

    // The last external edit queued a preview that still reads the store and the Git directory.
    const deadline = Date.now() + 30_000;
    while ((await manuscripts.state('md-http', root)).build.status === 'building') {
      assert.ok(Date.now() < deadline, 'Markdown preview did not settle');
      await new Promise(resolve => setTimeout(resolve, 40));
    }
  } finally {
    updates.close();
    if (app) await app.close();
    manuscripts.forgetProject('md-http');
    workspace.close();
    store.close();
    fs.rmSync(dist, { recursive: true, force: true });
    f.cleanup();
  }
});

test('Markdown notes created during a pending rebuild do not double-shift and recover misaligned spans', async () => {
  const f = folder();
  const manuscripts = new Manuscripts();
  try {
    const initial = [
      '# Title',
      '',
      'Opening paragraph.',
      '',
      'Target sentence to annotate.',
      '',
      'Math line $\\alpha + \\beta$ stays intact.',
      '',
      'Trailing paragraph.',
    ].join('\n') + '\n';
    fs.writeFileSync(f.file, initial);
    const { root, main } = await mirrorDocument(f.file);
    writeSettings(root, { main, source_dir: '' });
    const waitReady = async () => {
      const deadline = Date.now() + 15_000;
      let state = await manuscripts.state('md-shift', root);
      while (state.build.status === 'building' && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 40));
        state = await manuscripts.state('md-shift', root);
      }
      return state;
    };
    const state1 = await waitReady();
    assert.equal(state1.build.status, 'ready', state1.build.error);
    const key1 = state1.build.key!;

    // Edit working file (+2 lines at top) BEFORE key2 has built.
    const shifted = '# Title\n\nInserted line A.\nInserted line B.\n\nOpening paragraph.\n\nTarget sentence to annotate.\n\nMath line $\\alpha + \\beta$ stays intact.\n\nTrailing paragraph.\n';
    fs.writeFileSync(path.join(root, main), shifted);

    // Note created against key1 MUST keep key1's snapshot coordinates [5, 5], not working-tree [8, 8].
    const located = await manuscripts.locate('md-shift', key1, 0, [0, 0, 1, 0.001], [], 'Target sentence', [5, 5]);
    assert.deepEqual(located.source?.lines, [5, 5]);
    assert.match(located.source?.excerpt ?? '', /Target sentence to annotate/);

    const note = {
      id: 'n-shift',
      projectId: 'md-shift',
      document: main,
      key: key1,
      page: 0,
      rect: located.rect!,
      comment: 'Tighten wording.',
      quote: located.quote,
      source: located.source,
      createdAt: Date.now(),
    };
    const mathNote = {
      id: 'n-math',
      projectId: 'md-shift',
      document: main,
      key: key1,
      page: 0,
      rect: markdownLineRect([7, 7], 9),
      comment: 'Check symbols.',
      quote: 'Math line α + β stays intact.',
      source: { file: main, lines: [7, 7] as [number, number], excerpt: 'Math line $\\alpha + \\beta$ stays intact.' },
      createdAt: Date.now(),
    };
    // Simulate a legacy already-shifted note whose key is key1 but lines were mistakenly saved as [8, 8].
    const legacyShifted = {
      ...note,
      id: 'n-legacy',
      source: { file: main, lines: [8, 8] as [number, number], excerpt: '' },
    };

    // Now build key2 and reanchor all three notes.
    await manuscripts.written('md-shift', root);
    const state2 = await waitReady();
    assert.notEqual(state2.build.key, key1);
    const [rNormal, rMath, rLegacy] = await manuscripts.reanchor('md-shift', root, [note, mathNote, legacyShifted]);

    assert.equal(rNormal.key, state2.build.key);
    assert.deepEqual(rNormal.source?.lines, [8, 8]);
    assert.match(rNormal.source?.excerpt ?? '', /Target sentence to annotate/);

    // Untouched math line with rendered Greek quote stays anchored at its shifted line [10, 10].
    assert.equal(rMath.key, state2.build.key);
    assert.deepEqual(rMath.source?.lines, [10, 10]);

    // Legacy misaligned note recovers via unique quote fallback to [8, 8] instead of double-shifting to [11, 11].
    assert.equal(rLegacy.key, state2.build.key);
    assert.deepEqual(rLegacy.source?.lines, [8, 8]);
  } finally {
    manuscripts.forgetProject('md-shift');
    await manuscripts.stop();
    f.cleanup();
  }
});

test('checkDocument and noteDocumentFilter support compiled/current Markdown documents without leaking notes', async () => {
  const root = realPath(fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-md-routing-')));
  try {
    fs.writeFileSync(path.join(root, 'main.tex'), '\\documentclass{article}\n\\begin{document}\nHello\n\\end{document}\n');
    fs.writeFileSync(path.join(root, 'essay.md'), '# Essay\n\nBody.\n');
    fs.writeFileSync(path.join(root, 'README.md'), '# Repo readme\n');
    execFileSync('git', ['-C', root, 'init', '-q']);
    execFileSync('git', ['-C', root, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', 'add', '--all']);
    execFileSync('git', ['-C', root, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'init']);

    writeSettings(root, { main: 'essay.md', source_dir: '' });

    // 1. Current Markdown document passes checkDocument; unrelated README.md is still rejected.
    assert.equal(await checkDocument(root, 'essay.md'), 'essay.md');
    await assert.rejects(() => checkDocument(root, 'README.md'), /Choose a TeX or Typst file/);

    // 2. While essay.md is current, notes belonging to essay.md do not leak into a query for main.tex.
    const filterOnTexWhileMdCurrent = await noteDocumentFilter(root, 'main.tex');
    assert.equal(filterOnTexWhileMdCurrent({ document: 'essay.md' }), false);
    assert.equal(filterOnTexWhileMdCurrent({ document: 'main.tex' }), true);

    // 3. Switch to main.tex (which records essay.md in documents.json), then verify switching back works and notes stay isolated.
    assert.equal(await chooseDocument(root, 'main.tex'), true);
    assert.equal(await checkDocument(root, 'essay.md'), 'essay.md');
    const filterAfterSwitch = await noteDocumentFilter(root, 'main.tex');
    assert.equal(filterAfterSwitch({ document: 'essay.md' }), false);
    assert.equal(filterAfterSwitch({ document: 'main.tex' }), true);

    // 4. Once essay.md is removed from disk, its notes follow the current document.
    fs.rmSync(path.join(root, 'essay.md'));
    const filterAfterRemove = await noteDocumentFilter(root, 'main.tex');
    assert.equal(filterAfterRemove({ document: 'essay.md' }), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('document-selection skips KaTeX .katex-mathml text and handles nested list outer items', () => {
  // Minimal deterministic DOM tree implementing the exact subset used by document-selection.ts.
  class MiniNode {
    parentNode: MiniEl | null = null;
    childNodes: MiniNode[] = [];
    ownerDocument: MiniDoc;
    constructor(public nodeType: number, doc: MiniDoc) { this.ownerDocument = doc; }
    get parentElement(): MiniEl | null { return this.parentNode; }
    get firstChild(): MiniNode | null { return this.childNodes[0] ?? null; }
    get nextSibling(): MiniNode | null {
      if (!this.parentNode) return null;
      const idx = this.parentNode.childNodes.indexOf(this);
      return idx >= 0 ? this.parentNode.childNodes[idx + 1] ?? null : null;
    }
    contains(other: MiniNode | null): boolean {
      for (let cur = other; cur; cur = cur.parentNode) if (cur === this) return true;
      return false;
    }
  }
  class MiniText extends MiniNode {
    constructor(public nodeValue: string, doc: MiniDoc) { super(3, doc); }
    get length() { return this.nodeValue.length; }
  }
  class MiniEl extends MiniNode {
    attrs = new Map<string, string>();
    classes = new Set<string>();
    classList = { contains: (name: string) => this.classes.has(name) };
    constructor(public tagName: string, doc: MiniDoc, opts: { line?: string; cls?: string[] } = {}, children: MiniNode[] = []) {
      super(1, doc);
      if (opts.line) this.attrs.set('data-line', opts.line);
      for (const c of opts.cls ?? []) this.classes.add(c);
      for (const child of children) this.append(child);
    }
    append(child: MiniNode) { child.parentNode = this; this.childNodes.push(child); return child; }
    getAttribute(name: string) { return this.attrs.get(name) ?? null; }
    hasAttribute(name: string) { return this.attrs.has(name); }
    matches(selector: string): boolean {
      return selector.split(',').some(raw => {
        const part = raw.trim();
        if (part === '[data-line]') return this.hasAttribute('data-line');
        if (part.startsWith('.')) return this.classes.has(part.slice(1));
        return this.tagName === part.toUpperCase();
      });
    }
    closest(selector: string): MiniEl | null {
      for (let cur: MiniEl | null = this; cur; cur = cur.parentNode) if (cur.matches(selector)) return cur;
      return null;
    }
    querySelectorAll(selector: string): MiniEl[] {
      const out: MiniEl[] = [];
      const visit = (el: MiniEl) => {
        for (const child of el.childNodes) {
          if (child instanceof MiniEl) {
            if (child.matches(selector)) out.push(child);
            visit(child);
          }
        }
      };
      visit(this);
      return out;
    }
    querySelector(selector: string): MiniEl | null { return this.querySelectorAll(selector)[0] ?? null; }
  }
  class MiniRange {
    startContainer!: MiniNode;
    startOffset = 0;
    endContainer!: MiniNode;
    endOffset = 0;
    get collapsed() { return this.startContainer === this.endContainer && this.startOffset === this.endOffset; }
    setStart(node: MiniNode, offset: number) { this.startContainer = node; this.startOffset = offset; }
    setEnd(node: MiniNode, offset: number) { this.endContainer = node; this.endOffset = offset; }
    get commonAncestorContainer(): MiniNode {
      const ancestors = new Set<MiniNode>();
      for (let cur: MiniNode | null = this.startContainer; cur; cur = cur.parentNode) ancestors.add(cur);
      for (let cur: MiniNode | null = this.endContainer; cur; cur = cur.parentNode) if (ancestors.has(cur)) return cur;
      return this.startContainer;
    }
    intersectsNode(target: MiniNode): boolean {
      const order: MiniNode[] = [];
      const walk = (n: MiniNode) => { order.push(n); for (const c of n.childNodes) walk(c); };
      let root: MiniNode = this.commonAncestorContainer;
      while (root.parentNode) root = root.parentNode;
      walk(root);
      const a = order.indexOf(this.startContainer), b = order.indexOf(this.endContainer), t = order.indexOf(target);
      if (a < 0 || b < 0 || t < 0) return false;
      return t >= a && t <= b;
    }
  }
  class MiniDoc {
    createRange() { return new MiniRange(); }
    createTreeWalker(root: MiniNode, whatToShow: number) {
      const list: MiniNode[] = [];
      const walk = (n: MiniNode) => {
        for (const c of n.childNodes) {
          if ((c.nodeType === 1 && (whatToShow & 1)) || (c.nodeType === 3 && (whatToShow & 4))) list.push(c);
          walk(c);
        }
      };
      walk(root);
      let idx = 0;
      return { nextNode: () => list[idx++] ?? null };
    }
  }

  const doc = new MiniDoc();
  const t = (s: string) => new MiniText(s, doc);
  const el = (tag: string, opts: { line?: string; cls?: string[] }, children: MiniNode[] = []) => new MiniEl(tag, doc, opts, children);

  // 1. KaTeX inline math: `.katex-mathml` is ignored in both visibleRangeText and findQuoteRange.
  const lead = t('We show ');
  const tail = t(' holds.');
  const mathP = el('P', { line: '1-1' }, [
    lead,
    el('SPAN', { cls: ['katex'] }, [
      el('SPAN', { cls: ['katex-mathml'] }, [t('x+y'), t('x + y')]),
      el('SPAN', { cls: ['katex-html'] }, [el('SPAN', { cls: ['base'] }, [t('x'), t('+'), t('y')])]),
    ]),
    tail,
  ]);
  const mathRange = doc.createRange();
  mathRange.setStart(lead, 0);
  mathRange.setEnd(tail, tail.length);
  const quote = visibleRangeText(mathRange as unknown as Range);
  assert.equal(quote, 'We show x+y holds.');
  const found = findQuoteRange([mathP as unknown as Element], quote) as unknown as MiniRange | null;
  assert.ok(found);
  assert.equal(found!.startContainer, lead);
  assert.equal(found!.endContainer, tail);

  // 2. Tight nested list: outer `<li>` is recognized as a content block with own lines [1, 1].
  const outerText1 = t('Outer ');
  const outerStrong = t('bold');
  const innerAText = t('Inner A');
  const innerBText = t('Inner B');
  const innerLiA = el('LI', { line: '2-2' }, [innerAText]);
  const innerLiB = el('LI', { line: '3-3' }, [innerBText]);
  const innerUl = el('UL', { line: '2-3' }, [innerLiA, innerLiB]);
  const outerLi = el('LI', { line: '1-3' }, [outerText1, el('STRONG', {}, [outerStrong]), innerUl]);
  const outerUl = el('UL', { line: '1-3' }, [outerLi]);

  // Loose nested list: outer `<li>` wraps `<p>` so outer `<li>` itself is not a content block.
  const looseP = el('P', { line: '5-5' }, [t('Loose outer')]);
  const looseInnerLi = el('LI', { line: '7-7' }, [t('Loose inner')]);
  const looseOuterLi = el('LI', { line: '5-7' }, [looseP, el('UL', { line: '7-7' }, [looseInnerLi])]);
  const looseUl = el('UL', { line: '5-7' }, [looseOuterLi]);

  const article = el('ARTICLE', {}, [mathP, outerUl, looseUl]);

  assert.equal(isContentLineBlock(outerUl as unknown as Element), false);
  assert.equal(isContentLineBlock(outerLi as unknown as Element), true);
  assert.equal(isContentLineBlock(innerUl as unknown as Element), false);
  assert.equal(isContentLineBlock(innerLiA as unknown as Element), true);
  assert.equal(isContentLineBlock(looseOuterLi as unknown as Element), false);
  assert.equal(isContentLineBlock(looseP as unknown as Element), true);

  assert.deepEqual(ownBlockRange1Based(outerLi as unknown as Element), [1, 1]);
  assert.deepEqual(ownBlockRange1Based(innerLiA as unknown as Element), [2, 2]);
  assert.deepEqual(ownBlockRange1Based(innerLiB as unknown as Element), [3, 3]);

  const outerSel = doc.createRange();
  outerSel.setStart(outerText1, 0);
  outerSel.setEnd(outerStrong, outerStrong.length);
  assert.deepEqual(selectionLines(article as unknown as Element, outerSel as unknown as Range), [1, 1]);
  assert.equal(visibleRangeText(outerSel as unknown as Range), 'Outer bold');

  // Matching blocks for line 1 select outerLi; matching blocks for line 2 select ONLY innerLiA (not outerLi).
  assert.deepEqual(matchingLineBlocks(article as unknown as Element, [1, 1]), [mathP, outerLi] as unknown as Element[]);
  assert.deepEqual(matchingLineBlocks(article as unknown as Element, [2, 2]), [innerLiA] as unknown as Element[]);
  assert.equal(findQuoteRange([outerLi, innerLiA] as unknown as Element[], 'Outer bold')?.startContainer, outerText1 as unknown as Node);
  assert.equal(findQuoteRange([outerLi, innerLiA] as unknown as Element[], 'Inner A')?.startContainer, innerAText as unknown as Node);

  // revealLineTarget & passageLineBlocks target outerLi on line 0 and innerLiA on line 1.
  assert.equal(revealLineTarget(article as unknown as Element, 0), outerLi as unknown as Element);
  assert.equal(revealLineTarget(article as unknown as Element, 1), innerLiA as unknown as Element);
  assert.deepEqual(passageLineBlocks(article as unknown as Element, [0, 1]), [mathP, outerLi] as unknown as Element[]);
  assert.deepEqual(passageLineBlocks(article as unknown as Element, [1, 2]), [innerLiA] as unknown as Element[]);

  // 3. GFM table cells, <br>, and [article] fallback keep space boundaries identical in visibleRangeText & findQuoteRange.
  const thA = t('ColA');
  const thB = t('ColB');
  const tr = el('TR', { line: '10-10' }, [el('TH', {}, [thA]), el('TH', {}, [thB])]);
  const tableRange = doc.createRange();
  tableRange.setStart(thA, 0);
  tableRange.setEnd(thB, thB.length);
  const tableQuote = visibleRangeText(tableRange as unknown as Range);
  assert.equal(tableQuote, 'ColA ColB');
  const foundTable = findQuoteRange([tr as unknown as Element], tableQuote) as unknown as MiniRange | null;
  assert.ok(foundTable);
  assert.equal(foundTable!.startContainer, thA);
  assert.equal(foundTable!.endContainer, thB);

  const brA = t('Line1');
  const brB = t('Line2');
  const brP = el('P', { line: '12-13' }, [brA, el('BR', {}), brB]);
  const brRange = doc.createRange();
  brRange.setStart(brA, 0);
  brRange.setEnd(brB, brB.length);
  assert.equal(visibleRangeText(brRange as unknown as Range), 'Line1 Line2');
  const foundBr = findQuoteRange([brP as unknown as Element], 'Line1 Line2') as unknown as MiniRange | null;
  assert.ok(foundBr);
  assert.equal(foundBr!.startContainer, brA);
  assert.equal(foundBr!.endContainer, brB);

  const pOneText = t('FirstPara');
  const pTwoText = t('SecondPara');
  const multiArticle = el('ARTICLE', {}, [
    el('P', { line: '1-1' }, [pOneText]),
    el('P', { line: '3-3' }, [pTwoText]),
  ]);
  const foundAcross = findQuoteRange([multiArticle as unknown as Element], 'FirstPara SecondPara') as unknown as MiniRange | null;
  assert.ok(foundAcross);
  assert.equal(foundAcross!.startContainer, pOneText);
  assert.equal(foundAcross!.endContainer, pTwoText);

  // 4. Tight <li> with a nested fenced code block followed by trailing text preserves both head & tail lines.
  const tightHead = t('Outer head');
  const tightCode = t('code()');
  const tightTail = t('Outer tail');
  const tightPre = el('PRE', { line: '2-4' }, [el('CODE', {}, [tightCode])]);
  const tightLi = el('LI', { line: '1-5' }, [tightHead, tightPre, tightTail]);
  const tightArticle = el('ARTICLE', {}, [el('UL', { line: '1-5' }, [tightLi])]);

  const headSel = doc.createRange();
  headSel.setStart(tightHead, 0);
  headSel.setEnd(tightHead, tightHead.length);
  assert.deepEqual(selectionLines(tightArticle as unknown as Element, headSel as unknown as Range), [1, 1]);

  const tailSel = doc.createRange();
  tailSel.setStart(tightTail, 0);
  tailSel.setEnd(tightTail, tightTail.length);
  assert.deepEqual(selectionLines(tightArticle as unknown as Element, tailSel as unknown as Range), [5, 5]);

  assert.equal(revealLineTarget(tightArticle as unknown as Element, 0), tightLi as unknown as Element);
  assert.equal(revealLineTarget(tightArticle as unknown as Element, 1), tightPre as unknown as Element);
  assert.equal(revealLineTarget(tightArticle as unknown as Element, 4), tightLi as unknown as Element);
});
