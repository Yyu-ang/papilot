import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import type { Store } from '../src/server/store.ts';
import type { Workspace } from '../src/server/workspace.ts';
import type { Manuscripts } from '../src/server/manuscript.ts';
import { RemoteSessionStore } from '../src/server/remote-session-store.ts';
import { RemoteMcpService, type SerialGit } from '../src/server/remote-mcp.ts';

// These run the real source writer against a real throwaway Git repository:
// the revision lock, the per-id idempotency ledger and the Git status/diff the
// remote endpoint reports. No server or LaTeX install is needed here.
const git = (root: string, args: string[]) => execFileSync('git', ['-C', root, ...args], { stdio: 'ignore' }) && undefined;
interface SourceRead { revision: string; text: string }
interface SourceWrite { revision: string; changed: [number, number] }
interface GitStatus { head: unknown; files: unknown[] }
const sourceRead = (value: unknown) => value as SourceRead;
const sourceWrite = (value: unknown) => value as SourceWrite;

function temporaryPaper(initial: string) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-remote-mcp-int-'));
  const paper = path.join(root, 'paper');
  fs.mkdirSync(path.join(paper, 'manuscript'), { recursive: true });
  fs.writeFileSync(path.join(paper, 'manuscript', 'main.tex'), initial);
  git(paper, ['init']);
  git(paper, ['add', '-A']);
  git(paper, ['-c', 'user.email=test@example.com', '-c', 'user.name=test', 'commit', '-m', 'init']);
  return { root, paper };
}

const serviceFor = (paper: string, root: string) => {
  const session = { id: 's', label: 't', projectId: 'paper-1', createdAt: Date.now(), expiresAt: Date.now() + 60_000, lastUsedAt: null };
  const service = new RemoteMcpService({
    store: {
      projects: () => [{ id: 'paper-1', name: 'Paper', path: paper }],
      project: (id: string) => { if (id !== 'paper-1') throw new Error('No such project.'); return { id, name: 'Paper', path: paper }; },
      annotations: () => [],
    } as unknown as Store,
    workspace: { exclusiveCommit: (async (_id: string, run: () => Promise<unknown>) => run()) } as unknown as Workspace,
    manuscripts: {} as Manuscripts,
    serialGit: (async (_id: string, run: () => Promise<unknown>) => run()) as unknown as SerialGit,
    sessions: new RemoteSessionStore(root),
    version: 'test',
  });
  return { session, service };
};

test('a remote source write is revision locked, idempotent and visible to Git', async () => {
  const initial = '\\documentclass{article}\n\\begin{document}\nHello Papilot.\n\\end{document}\n';
  const { root, paper } = temporaryPaper(initial);
  const { session, service } = serviceFor(paper, root);

  const first = sourceRead(await service.call(session, 'source_read', { projectId: 'paper-1', file: 'manuscript/main.tex' }));
  assert.match(first.revision, /^[0-9a-f]{64}$/);
  const replacement = initial.replace('Hello Papilot.', 'Hello Papilot integration.');

  const written = sourceWrite(await service.call(session, 'source_write', { projectId: 'paper-1', file: 'manuscript/main.tex', text: replacement, revision: first.revision, id: 'edit-1' }));
  assert.ok(Array.isArray(written.changed) && written.revision !== first.revision);

  const retried = sourceWrite(await service.call(session, 'source_write', { projectId: 'paper-1', file: 'manuscript/main.tex', text: replacement, revision: first.revision, id: 'edit-1' }));
  assert.equal(retried.revision, written.revision, 'the same id must not write again');

  await assert.rejects(
    service.call(session, 'source_write', { projectId: 'paper-1', file: 'manuscript/main.tex', text: replacement, revision: first.revision, id: 'edit-2' }),
    /source changed|draft is kept/i,
    'an edit based on an old revision must be refused',
  );

  const second = sourceRead(await service.call(session, 'source_read', { projectId: 'paper-1', file: 'manuscript/main.tex' }));
  assert.ok(second.text.includes('Hello Papilot integration.'));

  const status = (await service.call(session, 'git_status', { projectId: 'paper-1' })) as GitStatus;
  assert.ok(status.head, 'the paper repository has a commit');
  const diff = await service.call(session, 'git_diff', { projectId: 'paper-1', file: 'manuscript/main.tex' });
  assert.ok(Object.keys(diff as object).length > 0, 'the uncommitted change shows in the diff');

  const replaced = sourceWrite(await service.call(session, 'source_replace', { projectId: 'paper-1', file: 'manuscript/main.tex', start: 2, end: 3, newText: 'Hello Papilot integration replaced.', revision: second.revision, id: 'edit-3' }));
  assert.ok(Array.isArray(replaced.changed), 'source_replace reports the edited range');
  const third = sourceRead(await service.call(session, 'source_read', { projectId: 'paper-1', file: 'manuscript/main.tex' }));
  assert.ok(third.text.includes('Hello Papilot integration replaced.'), 'source_replace rewrote one line');
});

test('a session cannot reach another project', async () => {
  const { root, paper } = temporaryPaper('one\n');
  const { session, service } = serviceFor(paper, root);
  const other = { ...session, projectId: 'paper-2' };
  await assert.rejects(service.call(other, 'source_read', { projectId: 'paper-1', file: 'manuscript/main.tex' }), /limited to project paper-2/);
  await assert.rejects(service.call(session, 'source_read', { projectId: 'missing', file: 'manuscript/main.tex' }), /limited to project paper-1/);
  fs.rmSync(root, { recursive: true, force: true });
});
