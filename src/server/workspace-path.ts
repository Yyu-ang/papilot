import os from 'node:os';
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

/** The stored global choice behind PAPILOT_WORKTREES, set from Settings. */
export const WORKSPACE_DEFAULT_KEY = 'worktrees-root';
type PreferenceStore = { preference<T>(key: string): T | undefined; savePreference(key: string, value: unknown): void };

/** Control characters can never appear in a real folder path and some would
 *  break the git command lines the engine builds around them. */
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/;

function normalizeFolder(value: unknown): string {
  if (value !== undefined && value !== null && typeof value !== 'string') throw new Error('The default task worktrees folder must be a string.');
  const folder = (typeof value === 'string' ? value : '').trim();
  if (folder.length > 4000) throw new Error('The default task worktrees folder must be no longer than 4000 characters.');
  if (CONTROL_CHARACTERS.test(folder)) throw new Error('The default task worktrees folder cannot contain control characters.');
  return folder;
}

export interface WorkspaceDefault {
  /** The saved global folder, else the inherited PAPILOT_WORKTREES value; null when neither is set. */
  configured: string | null;
  /** The root every repository without its own "worktrees" setting uses. */
  path: string;
}

/** Reads the shared fallback: the stored global folder wins over an inherited
 *  PAPILOT_WORKTREES, and ~/.papilot/worktrees is used when neither is set.
 *  A relative value is kept as written; the engine resolves it against each
 *  repository's parent directory. */
export function readWorkspaceDefault(store: Pick<PreferenceStore, 'preference'>): WorkspaceDefault {
  const saved = store.preference<string>(WORKSPACE_DEFAULT_KEY);
  const inherited = typeof process.env.PAPILOT_WORKTREES === 'string' ? process.env.PAPILOT_WORKTREES.trim() : '';
  const configured = (typeof saved === 'string' && saved.trim()) || inherited || null;
  return { configured, path: configured || path.join(os.homedir(), '.papilot', 'worktrees') };
}

/** Saves the shared fallback and applies it at once, so later tasks use it
 *  without a restart. An empty value clears the stored folder and falls back
 *  to the built-in ~/.papilot/worktrees. */
export function writeWorkspaceDefault(store: PreferenceStore, value: unknown): WorkspaceDefault {
  const folder = normalizeFolder(value);
  if (folder) { store.savePreference(WORKSPACE_DEFAULT_KEY, folder); process.env.PAPILOT_WORKTREES = folder; }
  else { store.savePreference(WORKSPACE_DEFAULT_KEY, undefined); delete process.env.PAPILOT_WORKTREES; }
  return readWorkspaceDefault(store);
}

/** Applies the stored global folder when a server starts. An absent choice
 *  leaves PAPILOT_WORKTREES exactly as the environment provided it. */
export function applyWorkspaceDefault(store: Pick<PreferenceStore, 'preference'>): void {
  const saved = store.preference<string>(WORKSPACE_DEFAULT_KEY);
  if (typeof saved === 'string' && saved.trim()) process.env.PAPILOT_WORKTREES = saved.trim();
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
