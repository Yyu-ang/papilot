import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { ENGINE } from './paths.ts';

type Config = typeof import('../../engine/src/core/config.ts');
const configModule = (): Promise<Config> => import(pathToFileURL(path.join(ENGINE, 'src/core/config.ts')).href);

export interface WorkspacePath {
  /** The author's own "worktrees" setting, or null while the default is used. */
  configured: string | null;
  /** Where new task worktrees are created, the setting resolved if there is one. */
  path: string;
}

/** Reads the folder a repository's tasks keep their working copies in. */
export async function readWorkspacePath(root: string): Promise<WorkspacePath> {
  const { readSettings, workspaceRoot } = await configModule();
  const configured = readSettings(root).worktrees;
  return {
    configured: typeof configured === 'string' && configured ? configured : null,
    path: workspaceRoot(root, typeof configured === 'string' ? configured : undefined),
  };
}

/** Sets that folder, or clears the setting with an empty `value`. A folder
 *  inside the repository is refused: its checkout would be committed as part
 *  of the paper. Existing tasks keep the worktrees they already have. */
export async function writeWorkspacePath(root: string, value: unknown): Promise<WorkspacePath> {
  if (value !== undefined && value !== null && typeof value !== 'string')
    throw new Error('"worktrees" must be a string.');
  const setting = (typeof value === 'string' ? value : '').trim();
  if (setting.length > 4000) throw new Error('"worktrees" must be no longer than 4000 characters.');
  const { readSettings, writeSettings, workspaceRoot } = await configModule();
  // Validate before touching the settings file, so a refused folder leaves it as it was.
  workspaceRoot(root, setting || undefined);
  const settings = readSettings(root), next = { ...settings };
  if (setting) next.worktrees = setting;
  else delete next.worktrees;
  if (JSON.stringify(next) !== JSON.stringify(settings)) writeSettings(root, next);
  return readWorkspacePath(root);
}
