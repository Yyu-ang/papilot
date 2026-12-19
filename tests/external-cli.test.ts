import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  CLI_EXIT,
  CLI_RPC_PATH,
  readCliDescriptor,
  signCliRequest,
} from '../bin/cli-protocol.mjs';
import { CLIENT_COMMANDS } from '../bin/cli-schema.mjs';
import { runClient, sendSignedRpc } from '../bin/papilot-client.mjs';
import { acquireConnectOwnershipLock } from '../src/server/connect/lock.ts';
import { CliRpcServer } from '../src/server/cli-rpc.ts';
import { createCliDispatcher, encodeAnchor } from '../src/server/cli-handlers.ts';
import { buildApp, gitQueue } from '../src/server/app.ts';
import { Changes } from '../src/server/changes.ts';
import { Manuscripts } from '../src/server/manuscript.ts';
import { Memory } from '../src/server/memory.ts';
import { PAPER_TOOLS, PaperTools, annotationContentRevision } from '../src/server/paper-tools.ts';
import { realPath } from '../src/server/real-path.ts';
import { Store } from '../src/server/store.ts';
import { Workspace } from '../src/server/workspace.ts';
import type { Annotation, CitingSentence, CitationFinding } from '../src/shared.ts';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PAPILOT_BIN = path.join(REPO_ROOT, 'bin', 'papilot.mjs');

function makeTempDir(prefix: string) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeGitPaper(files: Record<string, string> = { 'main.md': '# Paper\n\nHello world.\n' }) {
  const dir = makeTempDir('papilot-cli-paper-');
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir }).toString().trim();
  git('init', '-q');
  for (const [k, v] of [['user.name', 'Test'], ['user.email', 'test@localhost'], ['commit.gpgsign', 'false']]) git('config', k, v);
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
  }
  git('add', '.');
  git('commit', '-qm', 'Initial commit');
  return { dir, git };
}

function runClientCapture(argv: string[], opts: { cwd?: string; env?: NodeJS.ProcessEnv; readStdin?: () => string } = {}) {
  let out = '';
  let err = '';
  const promise = runClient(argv, {
    cwd: opts.cwd,
    env: opts.env,
    readStdin: opts.readStdin,
    stdout: text => { out += text; },
    stderr: text => { err += text; },
  });
  return promise.then(exitCode => ({
    exitCode,
    stdout: out,
    stderr: err,
    json: out.trim().startsWith('{') ? JSON.parse(out) : null,
  }));
}

async function createTestInstance(opts: {
  dataDir?: string;
  runtimeKind?: 'desktop' | 'server';
  publishDescriptor?: boolean;
  personalMemoryDir?: string;
  sentences?: CitingSentence[];
} = {}) {
  const dataDir = opts.dataDir ?? makeTempDir('papilot-cli-data-');
  const store = new Store(path.join(dataDir, 'papilot.sqlite'));
  const workspace = new Workspace(store);
  if (opts.personalMemoryDir) {
    workspace.memory = new Memory({ user: opts.personalMemoryDir, file: 'memory.md' });
  }
  const manuscripts = new Manuscripts();
  const changes = new Changes(path.join(dataDir, 'changes'));
  const sentenceList = opts.sentences ?? [];
  const recorded: { id: string; key: string; verdict: string; note: string }[] = [];
  const library = {
    works: async () => [
      { key: 'smith2024', title: 'Test Work', authors: 'Alice Smith', year: '2024', pdf: true, pdfHash: 'hash-v1', pages: 5, lines: async () => ({ key: 'lib-k1', lines: [{ id: 'p1.l1', page: 0, text: 'Contrastive loss improves alignment.', rect: [0.1, 0.2, 0.8, 0.24] as [number, number, number, number] }] }) },
    ],
    add: async () => ({ pages: 5 }),
    citations: async () => sentenceList,
    record: async (_projectId: string, record: { id: string; key: string; verdict: string; evidence: { start: string; end: string }[]; note: string; expectedPdfHash?: string }): Promise<CitationFinding> => {
      if (record.expectedPdfHash && record.expectedPdfHash !== 'hash-v1') {
        throw Object.assign(new Error(`The PDF of ${record.key} changed since evidence was extracted.`), { statusCode: 409, code: 'STALE_PDF' });
      }
      recorded.push({ id: record.id, key: record.key, verdict: record.verdict, note: record.note });
      return { verdict: record.verdict as CitationFinding['verdict'], evidence: [{ page: 1, quote: 'Contrastive loss improves alignment.', marks: [] }], note: record.note, pdf: 'hash-v1', checkedAt: Date.now() };
    },
  };
  const paperTools = new PaperTools(store, manuscripts, id => workspace.annotationSending(id), library, {
    memory: () => workspace.memory,
    changed: () => {},
  });
  const rpc = new CliRpcServer({
    dataDir,
    runtimeKind: opts.runtimeKind ?? 'server',
    publishDescriptor: opts.publishDescriptor,
    dispatch: createCliDispatcher({
      store,
      workspace,
      manuscripts,
      changes,
      paperTools,
      library,
      getUiOrigin: () => 'http://127.0.0.1:7274',
    }),
  });
  const started = await rpc.start();
  assert.equal(started, true, 'CLI RPC server should start cleanly');
  return {
    dataDir,
    store,
    workspace,
    manuscripts,
    changes,
    paperTools,
    rpc,
    recorded,
    async close() {
      await rpc.close();
      store.close();
    },
  };
}

test('CLI schema paperTool mappings match real PAPER_TOOLS and offline commands run without a server', async () => {
  const realNames = new Set<string>(PAPER_TOOLS.map(tool => tool.name));
  for (const cmd of CLIENT_COMMANDS) {
    if (cmd.paperTool) {
      assert.ok(realNames.has(cmd.paperTool), `CLI command ${cmd.noun} ${cmd.verb} maps to unknown PAPER_TOOL "${cmd.paperTool}"`);
    }
  }

  // Offline schema, skill, help, and typo handling via bin/papilot.mjs fast-path
  const schemaOut = execFileSync(process.execPath, [PAPILOT_BIN, '--data', '/nonexistent/path', 'schema', 'notes', 'resolve'], { encoding: 'utf8' });
  const schemaParsed = JSON.parse(schemaOut);
  assert.equal(schemaParsed.ok, true);
  assert.equal(schemaParsed.data.method, 'notes.resolve');

  const skillOut = execFileSync(process.execPath, [PAPILOT_BIN, 'skill'], { encoding: 'utf8' });
  assert.match(skillOut, /Papilot CLI Skill/);
  assert.ok(skillOut.split('\n').length <= 60, 'SKILL.md must stay concise (<= 60 lines)');

  // Unknown command must exit 2 with suggestion and never fall through to launcher
  const typo = await runClientCapture(['nots', 'list']);
  assert.equal(typo.exitCode, CLI_EXIT.USAGE);
  assert.equal(typo.json.ok, false);
  assert.equal(typo.json.error.code, 'UNKNOWN_COMMAND');
  assert.match(typo.json.error.hint, /notes/);
  assert.match(typo.stderr, /UNKNOWN_COMMAND/);
});

test('CLI RPC enforces request-level bidirectional HMAC, anti-replay, strict headers, and safe cli.json permissions', async () => {
  const inst = await createTestInstance();
  try {
    const desc = inst.rpc.descriptor;
    const url = `http://127.0.0.1:${desc.port}${CLI_RPC_PATH}`;

    // 1. Valid signed request succeeds and verifies server response signature
    const okRes = await sendSignedRpc(desc, { method: 'ping', params: {}, context: {} });
    assert.equal(okRes.statusCode, 200);
    assert.equal(okRes.body.ok, true);
    assert.equal(okRes.body.data.instanceId, desc.instanceId);

    // 2. Replayed nonce is rejected
    const rawBody = Buffer.from(JSON.stringify({ method: 'ping', params: {}, context: {} }), 'utf8');
    const signedHeaders = signCliRequest({ secret: desc.secret, instanceId: desc.instanceId, bodyBytes: rawBody });
    const first = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...signedHeaders }, body: rawBody });
    assert.equal(first.status, 200);
    const replay = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...signedHeaders }, body: rawBody });
    assert.equal(replay.status, 403);

    // 3. Tampered body fails HMAC verification
    const tamperedHeaders = signCliRequest({ secret: desc.secret, instanceId: desc.instanceId, bodyBytes: rawBody });
    const tampered = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...tamperedHeaders },
      body: JSON.stringify({ method: 'paper.list', params: {}, context: {} }),
    });
    assert.equal(tampered.status, 403);

    // 4. Forbidden browser / proxy / tunnel headers are strictly rejected
    for (const [headerName, headerValue] of [
      ['Origin', 'http://evil.example'],
      ['Cookie', 'papilot=abc'],
      ['X-Forwarded-For', '10.0.0.1'],
      ['Tailscale-User-Login', 'user@example.com'],
      ['CF-Ray', 'fake-ray'],
    ]) {
      const h = signCliRequest({ secret: desc.secret, instanceId: desc.instanceId, bodyBytes: rawBody });
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...h, [headerName]: headerValue },
        body: rawBody,
      });
      assert.equal(res.status, 403, `Expected 403 when ${headerName} is present`);
    }

    // 5. Spoofed server on reused port (missing/wrong response HMAC) is rejected by client
    const spoof = createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, data: { spoofed: true } }));
    });
    await new Promise<void>(resolve => spoof.listen(0, '127.0.0.1', resolve));
    const spoofPort = (spoof.address() as { port: number }).port;
    try {
      await assert.rejects(
        () => sendSignedRpc({ ...desc, port: spoofPort }, { method: 'ping', params: {}, context: {} }),
        (err: any) => err?.code === 'AUTH_FAILED' && err?.exitCode === CLI_EXIT.UNREACHABLE,
      );
    } finally {
      spoof.close();
    }

    // 6. POSIX permission & symlink validation on cli.json
    if (process.platform !== 'win32') {
      const badPermDir = makeTempDir('papilot-cli-perm-');
      fs.writeFileSync(path.join(badPermDir, 'cli.json'), JSON.stringify(desc), { mode: 0o644 });
      fs.chmodSync(path.join(badPermDir, 'cli.json'), 0o644);
      const readPerm = readCliDescriptor(badPermDir);
      assert.equal(readPerm.ok, false);
      assert.equal(readPerm.reason, 'insecure');

      const symlinkDir = makeTempDir('papilot-cli-symlink-');
      fs.symlinkSync(path.join(inst.dataDir, 'cli.json'), path.join(symlinkDir, 'cli.json'));
      const readSym = readCliDescriptor(symlinkDir);
      assert.equal(readSym.ok, false);
      assert.equal(readSym.reason, 'insecure');

      fs.rmSync(badPermDir, { recursive: true, force: true });
      fs.rmSync(symlinkDir, { recursive: true, force: true });
    }

    // 7. publishDescriptor: false (update probe) writes no cli.json
    const probeDir = makeTempDir('papilot-cli-probe-');
    const probeInst = await createTestInstance({ dataDir: probeDir, publishDescriptor: false });
    try {
      assert.equal(fs.existsSync(path.join(probeDir, 'cli.json')), false);
    } finally {
      await probeInst.close();
      fs.rmSync(probeDir, { recursive: true, force: true });
    }
  } finally {
    await inst.close();
    fs.rmSync(inst.dataDir, { recursive: true, force: true });
  }
});

test('Multi-instance discovery handles SERVER_NOT_RUNNING, AMBIGUOUS_SERVER, status --all, and unique paper disambiguation', async () => {
  const emptyDir = makeTempDir('papilot-cli-empty-');
  const desktopDir = makeTempDir('papilot-cli-desktop-');
  const cliDataDir = makeTempDir('papilot-cli-home-');
  const fakeHome = makeTempDir('papilot-cli-fakehome-');
  const paper = makeGitPaper();

  try {
    // 0 servers -> SERVER_NOT_RUNNING (exit 3)
    const missing = await runClientCapture(['status'], {
      cwd: paper.dir,
      env: { ...process.env, PAPILOT_DATA: emptyDir },
    });
    assert.equal(missing.exitCode, CLI_EXIT.UNREACHABLE);
    assert.equal(missing.json.error.code, 'SERVER_NOT_RUNNING');

    // Start 2 live servers: one in desktopDir (PAPILOT_DESKTOP_DATA) and one in fakeHome/.papilot
    const homeDotPapilot = path.join(fakeHome, '.papilot');
    fs.mkdirSync(homeDotPapilot, { recursive: true, mode: 0o700 });
    const instA = await createTestInstance({ dataDir: desktopDir, runtimeKind: 'desktop' });
    const instB = await createTestInstance({ dataDir: homeDotPapilot, runtimeKind: 'server' });

    try {
      const env = {
        ...process.env,
        HOME: fakeHome,
        USERPROFILE: fakeHome,
        APPDATA: path.join(fakeHome, 'AppData', 'Roaming'),
        PAPILOT_DESKTOP_DATA: desktopDir,
      };
      delete (env as Record<string, string | undefined>).PAPILOT_DATA;

      // Neither server has the paper registered -> `paper add` must return AMBIGUOUS_SERVER (exit 3)
      const ambigAdd = await runClientCapture(['paper', 'add', paper.dir], { cwd: paper.dir, env });
      assert.equal(ambigAdd.exitCode, CLI_EXIT.UNREACHABLE);
      assert.equal(ambigAdd.json.error.code, 'AMBIGUOUS_SERVER');
      assert.equal(ambigAdd.json.error.details.candidates.length, 2);

      // `status --all` returns both live instances cleanly
      const allStatus = await runClientCapture(['status', '--all'], { cwd: paper.dir, env });
      assert.equal(allStatus.exitCode, CLI_EXIT.OK);
      assert.equal(allStatus.json.data.instances.length, 2);

      // Register paper ONLY in instA via explicit --instance
      const added = await runClientCapture(['--instance', instA.rpc.instanceId, 'paper', 'add', paper.dir], { cwd: paper.dir, env });
      assert.equal(added.exitCode, CLI_EXIT.OK);
      assert.equal(added.json.data.paper.path, realPath(paper.dir));

      // Now `status` from inside paper.dir uniquely disambiguates to instA!
      const disambiguated = await runClientCapture(['status'], { cwd: paper.dir, env });
      assert.equal(disambiguated.exitCode, CLI_EXIT.OK);
      assert.equal(disambiguated.json.data.instance.instanceId, instA.rpc.instanceId);
      assert.equal(disambiguated.json.data.paper.id, added.json.data.paper.id);
    } finally {
      await instA.close();
      await instB.close();
    }
  } finally {
    for (const d of [emptyDir, desktopDir, cliDataDir, fakeHome, paper.dir]) {
      fs.rmSync(d, { recursive: true, force: true });
    }
  }
});

test('paper add rejects non-git and unborn-HEAD directories without mutating them', async () => {
  const inst = await createTestInstance();
  const nonGitDir = makeTempDir('papilot-cli-nongit-');
  const unbornDir = makeTempDir('papilot-cli-unborn-');
  try {
    fs.writeFileSync(path.join(nonGitDir, 'main.tex'), '\\documentclass{article}\\begin{document}Hi\\end{document}\n');
    execFileSync('git', ['init', '-q'], { cwd: unbornDir });
    fs.writeFileSync(path.join(unbornDir, 'main.tex'), '\\documentclass{article}\\begin{document}Hi\\end{document}\n');

    const env = { ...process.env, PAPILOT_DATA: inst.dataDir };
    const resNonGit = await runClientCapture(['paper', 'add', nonGitDir], { cwd: nonGitDir, env });
    assert.equal(resNonGit.exitCode, CLI_EXIT.USAGE);
    assert.equal(fs.existsSync(path.join(nonGitDir, '.git')), false, 'CLI paper add must NEVER run git init');

    const resUnborn = await runClientCapture(['paper', 'add', unbornDir], { cwd: unbornDir, env });
    assert.equal(resUnborn.exitCode, CLI_EXIT.USAGE);
    assert.throws(() => execFileSync('git', ['rev-parse', '--verify', 'HEAD'], { cwd: unbornDir, stdio: 'ignore' }), 'CLI paper add must NEVER create commits');
  } finally {
    await inst.close();
    for (const d of [inst.dataDir, nonGitDir, unbornDir]) fs.rmSync(d, { recursive: true, force: true });
  }
});

test('Worktree strict match blocks writes/builds and keeps --paper read-only escape hatch side-effect-free', async () => {
  const inst = await createTestInstance();
  const paper = makeGitPaper({ 'main.md': '# Title\n\nParagraph one.\n' });
  const worktreeDir = path.join(os.tmpdir(), `papilot-cli-wt-${Date.now()}`);
  try {
    paper.git('worktree', 'add', '-q', '-b', 'wt-branch', worktreeDir);
    const project = await inst.workspace.registerExistingProject(paper.dir, 'Main Paper');
    const note: Annotation = {
      id: 'n-wt-1',
      projectId: project.id,
      document: 'main.md',
      key: 'old-key',
      page: 0,
      rect: [0.1, 0.2, 0.5, 0.25],
      comment: 'Fix wording',
      quote: 'Paragraph one.',
      source: { file: 'main.md', lines: [3, 3] },
      createdAt: Date.now(),
    };
    inst.store.saveAnnotation(note);

    const env = { ...process.env, PAPILOT_DATA: inst.dataDir };

    // Spy on Manuscripts.state and Store.saveAnnotation to prove mismatch mode causes ZERO builds and ZERO DB writes
    let stateCalls = 0;
    let saveCalls = 0;
    const origState = inst.manuscripts.state.bind(inst.manuscripts);
    const origSave = inst.store.saveAnnotation.bind(inst.store);
    inst.manuscripts.state = (async (...args: Parameters<typeof origState>) => { stateCalls++; return origState(...args); }) as typeof origState;
    inst.store.saveAnnotation = ((a: Annotation) => { saveCalls++; return origSave(a); }) as typeof origSave;

    // 1. Default cwd inside unregistered worktree -> WORKTREE_NOT_REGISTERED (exit 4)
    const blocked = await runClientCapture(['notes', 'list'], { cwd: worktreeDir, env });
    assert.equal(blocked.exitCode, CLI_EXIT.CONFLICT);
    assert.equal(blocked.json.error.code, 'WORKTREE_NOT_REGISTERED');
    assert.equal(blocked.json.error.details.registeredPath, realPath(paper.dir));

    // 2. Explicit --paper on read-only notes list succeeds with checkout.mismatch=true and ZERO side effects
    const readEscape = await runClientCapture(['--paper', project.id, 'notes', 'list'], { cwd: worktreeDir, env });
    assert.equal(readEscape.exitCode, CLI_EXIT.OK);
    assert.equal(readEscape.json.data.checkout.mismatch, true);
    assert.equal(readEscape.json.data.notes.length, 1);
    assert.deepEqual(readEscape.json.data.notes[0].source, { file: 'main.md', lines: [3, 3] });
    assert.equal(stateCalls, 0, 'Mismatch read-only must NEVER trigger Manuscripts.state()');
    assert.equal(saveCalls, 0, 'Mismatch read-only must NEVER write back to SQLite');

    // 3. Explicit --paper on mutating command (notes resolve) or diff from sibling worktree is STILL blocked
    const writeBlocked = await runClientCapture(
      ['--paper', project.id, 'notes', 'resolve', note.id, '--rev', annotationContentRevision(note)],
      { cwd: worktreeDir, env },
    );
    assert.equal(writeBlocked.exitCode, CLI_EXIT.CONFLICT);
    assert.equal(writeBlocked.json.error.code, 'WORKTREE_NOT_REGISTERED');

    const diffBlocked = await runClientCapture(['--paper', project.id, 'diff', 'status'], { cwd: worktreeDir, env });
    assert.equal(diffBlocked.exitCode, CLI_EXIT.CONFLICT);
    assert.equal(diffBlocked.json.error.code, 'WORKTREE_NOT_REGISTERED');

    // 4. Library commands are excluded from mismatch escape hatch (preventing cache/DB writes)
    const libBlocked = await runClientCapture(['--paper', project.id, 'library', 'list'], { cwd: worktreeDir, env });
    assert.equal(libBlocked.exitCode, CLI_EXIT.CONFLICT);
    assert.equal(libBlocked.json.error.code, 'WORKTREE_NOT_REGISTERED');

    // 5. Nested worktree INSIDE the registered repo must NOT walk up and match the parent repo
    const nestedWt = path.join(paper.dir, '.nested-wt');
    paper.git('worktree', 'add', '-q', '-b', 'nested-wt-branch', nestedWt);
    try {
      const nestedBlocked = await runClientCapture(['notes', 'list'], { cwd: nestedWt, env });
      assert.equal(nestedBlocked.exitCode, CLI_EXIT.CONFLICT);
      assert.equal(nestedBlocked.json.error.code, 'WORKTREE_NOT_REGISTERED');
    } finally {
      try { paper.git('worktree', 'remove', '--force', nestedWt); } catch { /* ignore */ }
    }
  } finally {
    try { paper.git('worktree', 'remove', '--force', worktreeDir); } catch { /* ignore */ }
    await inst.close();
    for (const d of [inst.dataDir, paper.dir, worktreeDir]) fs.rmSync(d, { recursive: true, force: true });
  }
});

test('PR-style notes resolve/unresolve, contentRevision stability across placement shifts, and state invariants', async () => {
  const inst = await createTestInstance();
  const paper = makeGitPaper({ 'main.md': '# Title\n\nOriginal sentence.\n' });
  try {
    const project = await inst.workspace.registerExistingProject(paper.dir, 'Notes Paper');
    const openNote: Annotation = {
      id: 'n-open',
      projectId: project.id,
      document: 'main.md',
      key: 'build-k1',
      page: 0,
      rect: [0.1, 0.2, 0.5, 0.25],
      comment: 'Clarify claim',
      quote: 'Original sentence.',
      source: { file: 'main.md', lines: [3, 3] },
      createdAt: 1000,
    };
    const sentNote: Annotation = {
      ...openNote,
      id: 'n-sent',
      comment: 'Already claimed by internal task',
      taskId: 'task-123',
      createdAt: 1001,
    };
    inst.store.saveAnnotation(openNote);
    inst.store.saveAnnotation(sentNote);

    const env = { ...process.env, PAPILOT_DATA: inst.dataDir };

    // Default notes list excludes sent notes
    const listed1 = await runClientCapture(['notes', 'list'], { cwd: paper.dir, env });
    assert.equal(listed1.exitCode, CLI_EXIT.OK);
    assert.equal(listed1.json.data.notes.length, 1);
    assert.equal(listed1.json.data.notes[0].id, 'n-open');
    const revBeforeReanchor = listed1.json.data.notes[0].contentRevision;

    // Simulate reanchor updating placement (key/page/rect) while content stays untouched
    inst.store.saveAnnotation({ ...openNote, key: 'build-k2', page: 1, rect: [0.2, 0.3, 0.6, 0.35] });
    assert.equal(
      annotationContentRevision(inst.store.annotation(project.id, 'n-open')),
      revBeforeReanchor,
      'contentRevision must remain stable across placement-only reanchor updates',
    );

    // Resolve succeeds using revBeforeReanchor (no false STALE_REVISION!)
    const resolved = await runClientCapture(
      ['notes', 'resolve', 'n-open', '--rev', revBeforeReanchor, '--note', 'Clarified in sec 1', '--commit', 'abc1234'],
      { cwd: paper.dir, env },
    );
    assert.equal(resolved.exitCode, CLI_EXIT.OK);
    assert.equal(resolved.json.data.resolved, true);
    assert.equal(resolved.json.data.note.resolution.actor, 'cli');
    assert.equal(resolved.json.data.note.resolution.note, 'Clarified in sec 1');
    assert.equal(resolved.json.data.note.resolution.commit, 'abc1234');

    // Default notes list now returns 0 open notes; --resolved returns the resolved note
    const afterResolve = await runClientCapture(['notes', 'list'], { cwd: paper.dir, env });
    assert.equal(afterResolve.json.data.notes.length, 0);
    const onlyResolved = await runClientCapture(['notes', 'list', '--resolved'], { cwd: paper.dir, env });
    assert.equal(onlyResolved.json.data.notes.length, 1);
    assert.equal(onlyResolved.json.data.notes[0].id, 'n-open');

    // Stale contentRevision returns STALE_REVISION (exit 4, retryable: true)
    const stale = await runClientCapture(['notes', 'unresolve', 'n-open', '--rev', revBeforeReanchor], { cwd: paper.dir, env });
    assert.equal(stale.exitCode, CLI_EXIT.CONFLICT);
    assert.equal(stale.json.error.code, 'STALE_REVISION');
    assert.equal(stale.json.error.retryable, true);

    // Attempting to send a resolved note to a task is rejected
    await assert.rejects(
      () => inst.workspace.createTask({
        id: randomUUID(),
        projectId: project.id,
        title: 'Test',
        instructions: 'Fix',
        annotations: ['n-open'],
      }),
      /Unresolve a resolved PDF note/,
    );

    // Delete & restore preserves resolution
    inst.store.deleteAnnotation(project.id, 'n-open');
    const deletedNote = inst.store.annotation(project.id, 'n-open');
    assert.ok(deletedNote.resolution, 'Deleting a note must preserve resolution');
    inst.store.restoreAnnotation(deletedNote);
    assert.ok(inst.store.annotation(project.id, 'n-open').resolution, 'Restoring a note must preserve resolution');

    // Editing comment via UI HTTP endpoint auto-reopens (clears resolution)
    const app = await buildApp({
      listener: { kind: 'local', port: 7274, publicOrigin: '', owner: '' },
      store: inst.store,
      workspace: inst.workspace,
      manuscripts: inst.manuscripts,
      changes: inst.changes,
      csrf: 'test-csrf',
      serialGit: gitQueue(),
      dist: null,
      version: '0.18.0',
    });
    try {
      const editRes = await app.inject({
        method: 'POST',
        url: `/api/projects/${project.id}/annotations/n-open`,
        headers: { host: '127.0.0.1:7274', 'x-papilot-token': 'test-csrf' },
        payload: { comment: 'Updated author comment' },
      });
      assert.equal(editRes.statusCode, 200);
      assert.equal(inst.store.annotation(project.id, 'n-open').resolution, undefined, 'Editing comment must auto-reopen resolved note');
    } finally {
      await app.close();
    }

    // Sent note cannot be resolved via CLI
    const resolveSent = await runClientCapture(
      ['notes', 'resolve', 'n-sent', '--rev', annotationContentRevision(sentNote)],
      { cwd: paper.dir, env },
    );
    assert.equal(resolveSent.exitCode, CLI_EXIT.CONFLICT);
  } finally {
    await inst.close();
    for (const d of [inst.dataDir, paper.dir]) fs.rmSync(d, { recursive: true, force: true });
  }
});

test('memory list performs pre-read scope isolation and never reads personal memory or exposes host paths', async () => {
  const personalDir = makeTempDir('papilot-cli-personal-mem-');
  const personalFile = path.join(personalDir, 'memory.md');
  fs.writeFileSync(personalFile, '# Personal\n\n- SECRET_PERSONAL_RULE_DO_NOT_LEAK\n', 'utf8');

  const inst = await createTestInstance({ personalMemoryDir: personalDir });
  const paper = makeGitPaper({
    'main.md': '# Paper\n',
    '.papilot/memory.md': '# Shared\n\n- Use American English spelling.\n',
    '.papilot/memory.local.md': '# Local\n\n- Keep abstract under 150 words.\n',
  });
  try {
    await inst.workspace.registerExistingProject(paper.dir, 'Memory Paper');
    const env = { ...process.env, PAPILOT_DATA: inst.dataDir };

    // Make personal file unreadable on POSIX to prove it is never even opened during CLI memory list
    if (process.platform !== 'win32') fs.chmodSync(personalFile, 0o000);
    const res = await runClientCapture(['memory', 'list'], { cwd: paper.dir, env });
    assert.equal(res.exitCode, CLI_EXIT.OK);
    assert.deepEqual(res.json.data.scopes, ['paper', 'shared']);
    const textDump = JSON.stringify(res.json.data);
    assert.doesNotMatch(textDump, /SECRET_PERSONAL_RULE_DO_NOT_LEAK/);
    assert.doesNotMatch(textDump, /"path"\s*:/, 'CLI memory list must not expose host filesystem paths');
    assert.match(textDump, /Use American English spelling/);
    assert.match(textDump, /Keep abstract under 150 words/);

    // Alias check: if personal memory points directly to .papilot/memory.local.md, readScopes skips it
    const aliasedMemory = new Memory({ user: path.join(paper.dir, '.papilot'), file: 'memory.local.md' });
    const scoped = aliasedMemory.readScopes(['paper', 'shared'], paper.dir);
    assert.equal(scoped.files.some(f => f.scope === 'paper'), false, 'Aliased personal/paper memory file must be skipped');
    assert.equal(scoped.files.some(f => f.scope === 'shared'), true);
  } finally {
    if (process.platform !== 'win32') try { fs.chmodSync(personalFile, 0o600); } catch { /* ignore */ }
    await inst.close();
    for (const d of [inst.dataDir, paper.dir, personalDir]) fs.rmSync(d, { recursive: true, force: true });
  }
});

test('citations record detects drifted sentence IDs (STALE_SENTENCE), diff status reports HEAD-to-working-tree metadata, and DATA lock blocks concurrent writers', async () => {
  const sentences: CitingSentence[] = [
    { id: 'sent-1', file: 'main.md', line: 3, section: 'Intro', sentence: 'Prior work [smith2024] shows gains.', keys: ['smith2024'], findings: {} },
  ];
  const inst = await createTestInstance({ sentences });
  const paper = makeGitPaper({ 'main.tex': '\\documentclass{article}\n\\begin{document}\nPrior work \\cite{smith2024} shows gains.\n\\end{document}\n' });
  try {
    await inst.workspace.registerExistingProject(paper.dir, 'Diff & Cite Paper');
    const env = { ...process.env, PAPILOT_DATA: inst.dataDir };

    // 1. Valid citation record succeeds (via --input JSON to test shell-safe input too)
    const recOk = await runClientCapture(['citations', 'record', '--input', '-'], {
      cwd: paper.dir,
      env,
      readStdin: () => JSON.stringify({
        id: 'sent-1',
        key: 'smith2024',
        verdict: 'supported',
        note: 'Matches page 1.',
        evidence: [{ start: 'p1.l1', end: 'p1.l1' }],
      }),
    });
    assert.equal(recOk.exitCode, CLI_EXIT.OK);
    assert.equal(inst.recorded.length, 1);

    // 2. Drifted sentence ID -> STALE_SENTENCE (exit 4, retryable: true)
    const recStale = await runClientCapture([
      'citations', 'record',
      '--id', 'sent-old-drifted',
      '--key', 'smith2024',
      '--verdict', 'supported',
      '--note', 'Outdated sentence',
    ], { cwd: paper.dir, env });
    assert.equal(recStale.exitCode, CLI_EXIT.CONFLICT);
    assert.equal(recStale.json.error.code, 'STALE_SENTENCE');
    assert.equal(recStale.json.error.retryable, true);

    // 3. Edit working tree and inspect diff status (HEAD-to-working-tree explicit metadata)
    fs.writeFileSync(path.join(paper.dir, 'main.tex'), '\\documentclass{article}\n\\begin{document}\nUpdated paragraph \\cite{smith2024}.\n\\end{document}\n');
    const diffStatus = await runClientCapture(['diff', 'status'], { cwd: paper.dir, env });
    assert.equal(diffStatus.exitCode, CLI_EXIT.OK, diffStatus.stderr || diffStatus.stdout);
    assert.equal(diffStatus.json.data.scope, 'head-to-working-tree');
    assert.equal(diffStatus.json.data.base.kind, 'HEAD');
    assert.equal(diffStatus.json.data.dirty, true);
    assert.deepEqual(diffStatus.json.data.dirtyFiles, ['main.tex']);
    assert.equal(diffStatus.json.data.mergeInProgress, false);
    assert.equal(diffStatus.json.data.url, 'http://127.0.0.1:7274');

    // 3b. Citation record with mismatched --pdf-hash returns STALE_PDF (exit 4, retryable: true)
    const stalePdfCite = await runClientCapture([
      'citations', 'record',
      '--id', 'sent-1',
      '--key', 'smith2024',
      '--verdict', 'supported',
      '--note', 'Check',
      '--pdf-hash', 'hash-old-replaced',
    ], { cwd: paper.dir, env });
    assert.equal(stalePdfCite.exitCode, CLI_EXIT.CONFLICT);
    assert.equal(stalePdfCite.json.error.code, 'STALE_PDF');
    assert.equal(stalePdfCite.json.error.retryable, true);

    // 3c. Client-side --input type validation rejects bad types BEFORE server discovery (exit 2)
    const badInputType = await runClientCapture(['pdf', 'search', '--input', '{"query":123}'], {
      cwd: paper.dir,
      env: { ...process.env, PAPILOT_DATA: '/nonexistent/should-not-connect' },
    });
    assert.equal(badInputType.exitCode, CLI_EXIT.USAGE);
    assert.equal(badInputType.json.error.code, 'INVALID_ARGS');

    // 4. Real two-process DATA ownership lock exclusion (P0 lock check across OS processes)
    const lockDir = makeTempDir('papilot-cli-lock-');
    const lockModuleUrl = pathToFileURL(path.join(REPO_ROOT, 'src/server/connect/lock.ts')).href;
    const holderScript = `
      import { acquireConnectOwnershipLock } from ${JSON.stringify(lockModuleUrl)};
      const attempt = acquireConnectOwnershipLock(${JSON.stringify(lockDir)}, { kind: 'server', port: 7274 });
      if (!attempt.ok) process.exit(2);
      process.stdout.write('LOCKED\\n');
      process.stdin.resume();
      const stop = () => { attempt.lock.release(); process.exit(0); };
      process.stdin.on('end', stop);
      process.on('SIGTERM', stop);
    `;
    const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', holderScript], { stdio: ['pipe', 'pipe', 'pipe'] });
    try {
      await new Promise<void>((resolve, reject) => {
        let buf = '';
        let errBuf = '';
        child.stdout.on('data', d => { buf += d.toString(); if (buf.includes('LOCKED')) resolve(); });
        child.stderr.on('data', d => { errBuf += d.toString(); });
        child.once('exit', code => reject(new Error(`Holder exited early with ${code}: ${errBuf}`)));
      });
      const lock2 = acquireConnectOwnershipLock(lockDir, { kind: 'cli', command: 'demo' });
      assert.equal(lock2.ok, false, 'Cross-process DATA lock must block second writer');
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        const exited = new Promise<void>(resolve => child.once('exit', () => resolve()));
        child.stdin.end();
        const killTimer = setTimeout(() => { try { child.kill('SIGTERM'); } catch { /* ignore */ } }, 2000);
        await exited;
        clearTimeout(killTimer);
      }
      fs.rmSync(lockDir, { recursive: true, force: true });
    }
  } finally {
    await inst.close();
    for (const d of [inst.dataDir, paper.dir]) fs.rmSync(d, { recursive: true, force: true });
  }
});

test('pdf search/read emit opaque anchors and notes add enforces CLI provenance and requestId idempotency', async () => {
  const inst = await createTestInstance();
  const paper = makeGitPaper({ 'main.tex': '\\documentclass{article}\n\\begin{document}\nContrastive loss improves alignment.\n\\end{document}\n' });
  try {
    const project = await inst.workspace.registerExistingProject(paper.dir, 'Anchor Paper');
    // Stub snapshotFor so the test stays deterministic and independent of TeX installation
    const fakeSnapshot = {
      key: 'pdf-k1',
      lines: [
        { id: 'p1.l1', page: 0, text: 'Contrastive loss improves alignment.', rect: [0.1, 0.2, 0.8, 0.24] as [number, number, number, number] },
        { id: 'p1.l2', page: 0, text: 'Second sentence in abstract.', rect: [0.1, 0.26, 0.7, 0.3] as [number, number, number, number] },
      ],
    };
    inst.paperTools.snapshotFor = (async (_ctx, expected) => {
      if (expected !== undefined && expected !== 'pdf-k1') throw new Error('The manuscript PDF changed. Search or read it again and use the new key and anchors.');
      return { key: 'pdf-k1', document: 'main.tex', snapshot: fakeSnapshot };
    }) as typeof inst.paperTools.snapshotFor;
    inst.manuscripts.locate = (async () => ({ quote: 'Contrastive loss improves alignment.', source: { file: 'main.tex', lines: [3, 3] } })) as typeof inst.manuscripts.locate;

    const env = { ...process.env, PAPILOT_DATA: inst.dataDir };

    const searchRes = await runClientCapture(['pdf', 'search', 'contrastive loss'], { cwd: paper.dir, env });
    assert.equal(searchRes.exitCode, CLI_EXIT.OK, searchRes.stderr);
    assert.equal(searchRes.json.data.matches.length, 1);
    const anchor = searchRes.json.data.matches[0].anchor;
    assert.ok(typeof anchor === 'string' && anchor.length > 10);

    // 1. Add note using opaque anchor + requestId
    const add1 = await runClientCapture([
      'notes', 'add',
      '--anchor', anchor,
      '--request-id', 'req-cli-1',
      '--comment', 'Define loss notation first.',
      '--group', 'red',
    ], { cwd: paper.dir, env });
    assert.equal(add1.exitCode, CLI_EXIT.OK, add1.stderr);
    const noteId = add1.json.data.note.id;
    const saved = inst.store.annotation(project.id, noteId);
    assert.equal(saved.agentAnnotation?.source, 'cli');
    assert.equal(saved.agentAnnotation?.taskId, undefined);
    assert.equal(saved.taskId, undefined);

    // 2. Idempotent replay with same requestId + same content returns the same note
    const addReplay = await runClientCapture([
      'notes', 'add',
      '--anchor', anchor,
      '--request-id', 'req-cli-1',
      '--comment', 'Define loss notation first.',
      '--group', 'red',
    ], { cwd: paper.dir, env });
    assert.equal(addReplay.exitCode, CLI_EXIT.OK);
    assert.equal(addReplay.json.data.note.id, noteId);

    // 3. Reusing requestId with different comment returns REQUEST_ID_REUSED (exit 4, retryable: false)
    const addConflict = await runClientCapture([
      'notes', 'add',
      '--anchor', anchor,
      '--request-id', 'req-cli-1',
      '--comment', 'Completely different comment.',
    ], { cwd: paper.dir, env });
    assert.equal(addConflict.exitCode, CLI_EXIT.CONFLICT);
    assert.equal(addConflict.json.error.code, 'REQUEST_ID_REUSED');
    assert.equal(addConflict.json.error.retryable, false);

    // 4. Opaque anchor round-trip check
    const encoded = encodeAnchor({ document: 'main.tex', key: 'k123', start: 'p2.l4', end: 'p2.l6' });
    assert.ok(encoded.length > 10);
  } finally {
    await inst.close();
    for (const d of [inst.dataDir, paper.dir]) fs.rmSync(d, { recursive: true, force: true });
  }
});
