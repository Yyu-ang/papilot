import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { ENGINE } from './paths.ts';

/** The same selected document and compiler as the current manuscript, with
 * each revision's own source files. When both revisions share the exact same
 * exported source-directory tree, reuse the trusted current build for both
 * sides. Otherwise historical builds omit `-r <latexmkrc>` so comparing an
 * older commit never executes historical Perl rules or project-local helpers. */
export async function buildHistoryPair(root: string, version: string, tree: string, document?: string, signal?: AbortSignal) {
  const module = (name: string) => pathToFileURL(path.join(ENGINE, 'src/core', name)).href;
  const [{ Builder, BuildError }, { Repo }, config] = await Promise.all([
    import(module('build.ts')) as Promise<typeof import('../../engine/src/core/build.ts')>,
    import(module('git.ts')) as Promise<typeof import('../../engine/src/core/git.ts')>,
    import(module('config.ts')) as Promise<typeof import('../../engine/src/core/config.ts')>,
  ]);
  const project = config.loadProject(root, undefined, document), repo = new Repo(root);
  const entries = await repo.runAsync(['--literal-pathspecs', 'ls-tree', '-z', '--name-only', version, '--', project.main]);
  const files = new Set(entries.toString().split('\0'));
  if (!files.has(project.main)) throw new Error('The selected version does not contain the current root document.');
  const [savedSourceTree, currentSourceTree] = await Promise.all([
    repo.treeIdAsync(version, project.source_dir),
    repo.treeIdAsync(tree, project.source_dir),
  ]);
  const historical = { ...project, latexmkrc: null };
  const pair = new AbortController();
  const forwardAbort = () => pair.abort(signal!.reason);
  if (signal) {
    if (signal.aborted) pair.abort(signal.reason);
    else signal.addEventListener('abort', forwardAbort, { once: true });
  }
  async function build(saved: boolean) {
    try { return await new Builder(saved ? historical : project, repo).build(saved ? version : tree, ['full'], null, { priority: 'foreground', signal: pair.signal }); }
    catch (error) {
      if (!(error instanceof BuildError)) throw error;
      const failure = saved ? new Error('Could not compile the saved version. {reason}') : new Error('Could not compile the current draft. {reason}');
      throw Object.assign(failure, { errorValues: { reason: [error.message, ...error.details].join('\n') } });
    }
  }
  try {
    if (savedSourceTree === currentSourceTree) {
      const current = await build(false);
      return { project, old: current, current };
    }
    let firstFailure: unknown;
    let failed = false;
    const run = async (saved: boolean) => {
      try { return await build(saved); }
      catch (error) {
        if (!failed) { failed = true; firstFailure = error; pair.abort(); }
        throw error;
      }
    };
    const [oldResult, currentResult] = await Promise.allSettled([run(true), run(false)]);
    if (failed) throw firstFailure;
    if (oldResult.status === 'rejected') throw oldResult.reason;
    if (currentResult.status === 'rejected') throw currentResult.reason;
    return { project, old: oldResult.value, current: currentResult.value };
  } finally {
    signal?.removeEventListener('abort', forwardAbort);
  }
}
