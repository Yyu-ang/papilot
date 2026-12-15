import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/server/store.ts';
import { Workspace } from '../src/server/workspace.ts';
import { Manuscripts } from '../src/server/manuscript.ts';
import { buildApp, gitQueue, type AppOptions } from '../src/server/app.ts';
import { Updates } from '../src/server/updates.ts';
import { Diagnostics } from '../src/server/diagnostics.ts';
import { OverleafService } from '../src/server/overleaf/service.ts';
import { applyWorkspaceDefault, readWorkspacePath, writeWorkspacePath } from '../src/server/workspace-path.ts';
import { loadProject, settingsFile } from '../engine/src/core/config.ts';
import type { SystemRequirements } from '../src/shared.ts';
import type { Codex } from '../src/server/codex.ts';
import type { ReviewClient } from '../src/server/review.ts';
import { AGENT_IDS } from '../src/shared.ts';

const LOCAL = { host: '127.0.0.1:7274' };

function repository(base: string) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(base, 'paper-')));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
  fs.writeFileSync(path.join(root, 'main.tex'), '\\documentclass{article}\n\\begin{document}\nAn example.\n\\end{document}\n');
  git('init', '-q');
  git('add', 'main.tex');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-qm', 'Add paper');
  return root;
}

test('the task workspace folder defaults to a stable folder outside the repository', async () => {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-workspace-default-')));
  const original = process.env.PAPILOT_WORKTREES;
  process.env.PAPILOT_WORKTREES = path.join(base, 'elsewhere');
  try {
    const root = repository(base);
    const workspace = await readWorkspacePath(root);
    assert.equal(workspace.configured, null);
    assert.equal(workspace.path, loadProject(root).worktrees);
    assert.equal(path.dirname(workspace.path), process.env.PAPILOT_WORKTREES);
    assert.match(path.basename(workspace.path), /^paper-.+-[a-f0-9]{16}$/, 'the folder names the repository and its path suffix');
    assert.equal(fs.existsSync(settingsFile(root)), false, 'reading writes no settings');
  } finally {
    if (original === undefined) delete process.env.PAPILOT_WORKTREES;
    else process.env.PAPILOT_WORKTREES = original;
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('a saved task workspace folder is stored in the paper settings and cleared again', async () => {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-workspace-save-')));
  try {
    const root = repository(base), tasks = path.join(base, 'tasks');
    const saved = await writeWorkspacePath(root, '../tasks');
    assert.equal(saved.configured, '../tasks');
    assert.equal(saved.path, tasks);
    assert.equal(loadProject(root).worktrees, tasks);
    assert.deepEqual(JSON.parse(fs.readFileSync(settingsFile(root), 'utf8')).worktrees, '../tasks');

    const cleared = await writeWorkspacePath(root, '');
    assert.equal(cleared.configured, null);
    assert.equal(cleared.path, loadProject(root).worktrees);
    assert.equal(JSON.parse(fs.readFileSync(settingsFile(root), 'utf8')).worktrees, undefined);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('a task workspace folder inside the repository is refused and changes nothing', async () => {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-workspace-refuse-')));
  const original = process.env.PAPILOT_WORKTREES;
  delete process.env.PAPILOT_WORKTREES;
  try {
    const root = repository(base);
    const settings = settingsFile(root);
    fs.mkdirSync(path.dirname(settings), { recursive: true });
    fs.writeFileSync(settings, JSON.stringify({ main: 'main.tex' }));
    await assert.rejects(writeWorkspacePath(root, './tasks'), /outside the repository/);
    await assert.rejects(writeWorkspacePath(root, '.'), /outside the repository/);
    assert.equal(fs.readFileSync(settings, 'utf8'), JSON.stringify({ main: 'main.tex' }));
    // A refusal must not leave the paper unable to compile with its settings.
    assert.equal(loadProject(root).main, 'main.tex');
  } finally {
    if (original === undefined) delete process.env.PAPILOT_WORKTREES;
    else process.env.PAPILOT_WORKTREES = original;
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('the workspace folder routes read, set and clear the setting over HTTP', async () => {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-workspace-http-')));
  const original = process.env.PAPILOT_WORKTREES;
  process.env.PAPILOT_WORKTREES = path.join(base, 'default');
  class FakeAgent extends EventEmitter { ready = false; async request() { return {}; } respond() {} reject() {} close() {} }
  const store = new Store(':memory:'), dist = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-app-'));
  fs.writeFileSync(path.join(dist, 'index.html'), '<html>app</html>');
  const review: ReviewClient = { url: 'http://127.0.0.1:9', token: 'review-token', get: async () => ({}) as any, post: async () => ({}) as any };
  const agents = Object.fromEntries(AGENT_IDS.filter(id => id !== 'codex').map(id => [id, new FakeAgent()]));
  const workspace = new Workspace(store, new FakeAgent() as unknown as Codex, async () => review, agents as any);
  const root = repository(base);
  store.saveProject({ id: 'paper', name: 'Paper', path: root, createdAt: 1 });
  const updates = new Updates({ root: process.cwd(), data: dist, version: '9.9.9', port: 7274, supported: true, busy: () => true, shutdown() {}, latest: async () => '10.0.0', install: async () => '/fixture-update' });
  const diagnostics = new Diagnostics(async () => ({ version: '9.9.9', ok: false, checks: [] }));
  const systemRequirements = async (): Promise<SystemRequirements> => ({ platform: 'linux', checks: [{ id: 'git', ok: true }] });
  const shared = { store, workspace, updates, diagnostics, systemRequirements, latexInstallation: async () => ({ distribution: 'MacTeX', version: '2025', path: '/usr/local/texlive/2025' }), phitexVersion: async () => '1.0.4', manuscripts: new Manuscripts(), csrf: 'local-csrf', serialGit: gitQueue(), dist, version: '9.9.9', connectReview: async () => review };
  const listener = { kind: 'local' as const, port: 7274, publicOrigin: 'https://mini.example.ts.net:8443', owner: 'owner@example' };
  const app = await buildApp({ ...shared, listener } as AppOptions);
  const state = (await app.inject({ url: '/api/state', headers: LOCAL })).json();
  const as = { ...LOCAL, origin: 'http://127.0.0.1:7274', 'x-papilot-token': state.csrf };
  try {
    const read = async () => (await app.inject({ url: '/api/projects/paper/workspace', headers: as })).json();
    const initial = await read();
    assert.equal(initial.configured, null);
    assert.equal(path.dirname(initial.path), process.env.PAPILOT_WORKTREES);

    const tasks = path.join(base, 'my-tasks');
    const saved = (await app.inject({ url: '/api/projects/paper/workspace', method: 'POST', headers: as, payload: { worktrees: tasks } })).json();
    assert.equal(saved.configured, tasks);
    assert.equal(saved.path, tasks);
    assert.equal((await read()).path, tasks);
    assert.equal(loadProject(root).worktrees, tasks);

    const inside = (await app.inject({ url: '/api/projects/paper/workspace', method: 'POST', headers: as, payload: { worktrees: 'inside' } }));
    assert.equal(inside.statusCode, 400);
    assert.match(inside.json().error, /outside the repository/);
    assert.equal((await read()).path, tasks, 'a refused folder keeps the previous setting');

    // A folder in another paper's repository is refused too: its checkout would
    // be committed into that paper instead of this one.
    const other = repository(base);
    store.saveProject({ id: 'other', name: 'Other paper', path: other, createdAt: 2 });
    const inOther = await app.inject({ url: '/api/projects/paper/workspace', method: 'POST', headers: as, payload: { worktrees: `../${path.basename(other)}/tasks` } });
    assert.equal(inOther.statusCode, 400);
    assert.match(inOther.json().error, /outside the repository/);
    assert.equal((await read()).path, tasks, 'a refused folder in another paper changes nothing');

    // A folder stored before this check existed is reported instead of failing
    // the read, so the editor can still show and clear it.
    const settings = settingsFile(root);
    fs.mkdirSync(path.dirname(settings), { recursive: true });
    fs.writeFileSync(settings, JSON.stringify({ main: 'main.tex', worktrees: 'tasks' }));
    const unusable = await read();
    assert.equal(unusable.configured, 'tasks');
    assert.equal(unusable.path, null, 'no folder is offered while the setting cannot be used');
    assert.match(unusable.error, /outside the repository/);
    assert.equal(loadProject(root).main, 'main.tex', 'the paper still loads');

    const cleared = (await app.inject({ url: '/api/projects/paper/workspace', method: 'POST', headers: as, payload: { worktrees: '' } })).json();
    assert.equal(cleared.configured, null);
    assert.equal(cleared.error, undefined);
    assert.equal((await read()).path, initial.path);
  } finally {
    updates.close(); await app.close(); workspace.close(); store.close();
    fs.rmSync(dist, { recursive: true, force: true });
    fs.rmSync(base, { recursive: true, force: true });
    if (original === undefined) delete process.env.PAPILOT_WORKTREES;
    else process.env.PAPILOT_WORKTREES = original;
  }
});

test('the shared default task worktrees folder applies to documents without their own setting', async () => {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-workspace-global-')));
  const original = process.env.PAPILOT_WORKTREES;
  process.env.PAPILOT_WORKTREES = path.join(base, 'inherited');
  class FakeAgent extends EventEmitter { ready = false; async request() { return {}; } respond() {} reject() {} close() {} }
  const store = new Store(':memory:'), dist = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-app-'));
  fs.writeFileSync(path.join(dist, 'index.html'), '<html>app</html>');
  const review: ReviewClient = { url: 'http://127.0.0.1:9', token: 'review-token', get: async () => ({}) as any, post: async () => ({}) as any };
  const agents = Object.fromEntries(AGENT_IDS.filter(id => id !== 'codex').map(id => [id, new FakeAgent()]));
  const workspace = new Workspace(store, new FakeAgent() as unknown as Codex, async () => review, agents as any);
  const root = repository(base);
  store.saveProject({ id: 'paper', name: 'Paper', path: root, createdAt: 1 });
  const updates = new Updates({ root: process.cwd(), data: dist, version: '9.9.9', port: 7274, supported: true, busy: () => true, shutdown() {}, latest: async () => '10.0.0', install: async () => '/fixture-update' });
  const diagnostics = new Diagnostics(async () => ({ version: '9.9.9', ok: false, checks: [] }));
  const systemRequirements = async (): Promise<SystemRequirements> => ({ platform: 'linux', checks: [{ id: 'git', ok: true }] });
  const shared = { store, workspace, updates, diagnostics, systemRequirements, latexInstallation: async () => ({ distribution: 'MacTeX', version: '2025', path: '/usr/local/texlive/2025' }), phitexVersion: async () => '1.0.4', manuscripts: new Manuscripts(), csrf: 'local-csrf', serialGit: gitQueue(), dist, version: '9.9.9', connectReview: async () => review };
  const listener = { kind: 'local' as const, port: 7274, publicOrigin: 'https://mini.example.ts.net:8443', owner: 'owner@example' };
  const app = await buildApp({ ...shared, listener } as AppOptions);
  const state = (await app.inject({ url: '/api/state', headers: LOCAL })).json();
  const as = { ...LOCAL, origin: 'http://127.0.0.1:7274', 'x-papilot-token': state.csrf };
  try {
    const readDefault = async () => (await app.inject({ url: '/api/workspace-default', headers: as })).json();
    const initial = await readDefault();
    assert.equal(initial.configured, path.join(base, 'inherited'), 'an inherited PAPILOT_WORKTREES is shown as the current default');
    assert.equal(initial.path, path.join(base, 'inherited'));

    // A stored choice is applied at once, so later tasks use it without a restart.
    const chosen = path.join(base, 'global-tasks');
    const saved = (await app.inject({ url: '/api/workspace-default', method: 'POST', headers: as, payload: { path: chosen } })).json();
    assert.equal(saved.configured, chosen);
    assert.equal(process.env.PAPILOT_WORKTREES, chosen);

    // The document follows the shared default while it has no setting of its own...
    const project = (await app.inject({ url: '/api/projects/paper/workspace', headers: as })).json();
    assert.equal(project.configured, null);
    assert.ok(project.path.startsWith(chosen + path.sep), `the document uses the shared default: ${project.path}`);
    // ...and a document's own setting wins over it.
    const local = path.join(base, 'repo-tasks');
    await app.inject({ url: '/api/projects/paper/workspace', method: 'POST', headers: as, payload: { worktrees: local } });
    assert.equal((await app.inject({ url: '/api/projects/paper/workspace', headers: as })).json().path, local);

    // A server that starts with the stored choice applies it again.
    process.env.PAPILOT_WORKTREES = '';
    applyWorkspaceDefault(store);
    assert.equal(process.env.PAPILOT_WORKTREES, chosen);

    const refused = await app.inject({ url: '/api/workspace-default', method: 'POST', headers: as, payload: { path: 5 } });
    assert.equal(refused.statusCode, 400);
    assert.match(refused.json().error, /must be a string/);
    assert.equal(process.env.PAPILOT_WORKTREES, chosen, 'a refused value leaves the default alone');

    const controlled = await app.inject({ url: '/api/workspace-default', method: 'POST', headers: as, payload: { path: 'bad\u0001' } });
    assert.equal(controlled.statusCode, 400);
    assert.match(controlled.json().error, /control characters/);

    // A relative value like "tasks" resolves inside this paper's repository, so
    // it is refused here instead of closing every paper that later resolves it.
    const inside = await app.inject({ url: '/api/workspace-default', method: 'POST', headers: as, payload: { path: 'tasks' } });
    assert.equal(inside.statusCode, 400);
    assert.match(inside.json().error, /outside the repository/);
    assert.equal(process.env.PAPILOT_WORKTREES, chosen, 'a refused folder leaves the default alone');

    const cleared = (await app.inject({ url: '/api/workspace-default', method: 'POST', headers: as, payload: { path: '' } })).json();
    assert.equal(cleared.configured, null);
    assert.equal(cleared.path, path.join(os.homedir(), '.papilot', 'worktrees'));
    assert.equal(process.env.PAPILOT_WORKTREES, undefined, 'clearing restores the built-in default');
  } finally {
    updates.close(); await app.close(); workspace.close(); store.close();
    fs.rmSync(dist, { recursive: true, force: true });
    fs.rmSync(base, { recursive: true, force: true });
    if (original === undefined) delete process.env.PAPILOT_WORKTREES;
    else process.env.PAPILOT_WORKTREES = original;
  }
});

test('a relative shared task folder resolves beside each repository', async () => {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-workspace-relative-')));
  const original = process.env.PAPILOT_WORKTREES;
  process.env.PAPILOT_WORKTREES = '../papilot-tasks';
  try {
    const first = await readWorkspacePath(repository(base));
    assert.equal(first.configured, null);
    assert.ok(first.path, 'the default folder resolves');
    assert.equal(path.dirname(first.path), path.join(base, 'papilot-tasks'));
    assert.match(path.basename(first.path), /^paper-.+-[a-f0-9]{16}$/);

    // One relative value follows every repository: each gets its own subfolder
    // beside that repository, never inside it.
    const second = await readWorkspacePath(repository(base));
    assert.ok(second.path);
    assert.equal(path.dirname(second.path), path.join(base, 'papilot-tasks'));
    assert.notEqual(second.path, first.path);
  } finally {
    if (original === undefined) delete process.env.PAPILOT_WORKTREES;
    else process.env.PAPILOT_WORKTREES = original;
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('a stored shared folder inside a repository still opens the paper', async () => {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-workspace-bad-default-')));
  const original = process.env.PAPILOT_WORKTREES, store = new Store(':memory:');
  const warn = console.warn, warnings: string[] = [];
  console.warn = (...args: unknown[]) => { warnings.push(args.join(' ')); };
  try {
    const root = repository(base);
    // A value like "tasks" is resolved from every repository, so it points at a
    // folder inside each one. It must not keep the paper from loading.
    store.savePreference('worktrees-root', 'tasks');
    applyWorkspaceDefault(store);
    assert.equal(process.env.PAPILOT_WORKTREES, 'tasks');

    const project = loadProject(root);
    assert.equal(project.main, 'main.tex');
    assert.equal(path.dirname(project.worktrees), path.dirname(root), 'the folder falls back beside the repository');
    assert.ok(warnings.some(line => /PAPILOT_WORKTREES/.test(line)), 'the ignored default is reported');

    const workspace = await readWorkspacePath(root);
    assert.equal(workspace.configured, null);
    assert.equal(workspace.path, project.worktrees);
  } finally {
    console.warn = warn;
    store.close();
    if (original === undefined) delete process.env.PAPILOT_WORKTREES;
    else process.env.PAPILOT_WORKTREES = original;
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('a stored folder that cannot be used is reported and cleared from the editor', async () => {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-workspace-bad-setting-')));
  const original = process.env.PAPILOT_WORKTREES, warn = console.warn;
  delete process.env.PAPILOT_WORKTREES;
  console.warn = () => {};
  try {
    const root = repository(base), settings = settingsFile(root);
    fs.mkdirSync(path.dirname(settings), { recursive: true });
    fs.writeFileSync(settings, JSON.stringify({ worktrees: 'tasks' }));

    // Reading reports the setting instead of failing, so the field stays usable.
    const workspace = await readWorkspacePath(root);
    assert.equal(workspace.configured, 'tasks');
    assert.equal(workspace.path, null);
    assert.ok(workspace.error, 'the refusal is reported');
    assert.match(workspace.error, /outside the repository/);
    const loaded = loadProject(root);
    assert.ok(loaded.worktrees, 'the paper still resolves a folder');
    assert.equal(path.dirname(loaded.worktrees), path.dirname(root), 'the folder falls back beside the repository');

    const cleared = await writeWorkspacePath(root, '');
    assert.equal(cleared.configured, null);
    assert.equal(cleared.error, undefined);
    assert.ok(cleared.path);
    assert.equal(path.dirname(cleared.path), path.join(os.homedir(), '.papilot', 'worktrees'), 'clearing returns to the built-in default');
    assert.equal(JSON.parse(fs.readFileSync(settings, 'utf8')).worktrees, undefined);
  } finally {
    console.warn = warn;
    if (original === undefined) delete process.env.PAPILOT_WORKTREES;
    else process.env.PAPILOT_WORKTREES = original;
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('a task workspace folder with control characters or inside another paper is refused', async () => {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-workspace-refuse-more-')));
  const original = process.env.PAPILOT_WORKTREES;
  delete process.env.PAPILOT_WORKTREES;
  try {
    const root = repository(base), other = repository(base), settings = settingsFile(root);
    fs.mkdirSync(path.dirname(settings), { recursive: true });
    const before = JSON.stringify({ main: 'main.tex' });
    fs.writeFileSync(settings, before);

    // Control characters would break the git command the checkout is built from.
    await assert.rejects(writeWorkspacePath(root, 'bad\u0001'), /control characters/);
    await assert.rejects(writeWorkspacePath(root, 'bad\nfolder'), /control characters/);
    // Another paper's repository would commit this paper's tasks into it.
    await assert.rejects(writeWorkspacePath(root, `../${path.basename(other)}`, [root, other]), /outside the repository/);
    await assert.rejects(writeWorkspacePath(root, `../${path.basename(other)}`), /must not be another Git repository/);
    assert.equal(fs.readFileSync(settings, 'utf8'), before, 'a refused folder leaves the settings as they were');
  } finally {
    if (original === undefined) delete process.env.PAPILOT_WORKTREES;
    else process.env.PAPILOT_WORKTREES = original;
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('a ~ folder names the home directory, as adding a repository does', async () => {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-workspace-home-')));
  const original = process.env.PAPILOT_WORKTREES;
  delete process.env.PAPILOT_WORKTREES;
  try {
    const root = repository(base), home = path.join(os.homedir(), 'papilot-tasks');
    const saved = await writeWorkspacePath(root, '~/papilot-tasks');
    assert.equal(saved.configured, '~/papilot-tasks');
    assert.equal(saved.path, home);
    assert.equal(loadProject(root).worktrees, home);
  } finally {
    if (original === undefined) delete process.env.PAPILOT_WORKTREES;
    else process.env.PAPILOT_WORKTREES = original;
    fs.rmSync(base, { recursive: true, force: true });
  }
});
