import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { ENGINE } from './paths.ts';

type Config = typeof import('../../engine/src/core/config.ts');
const configModule = (): Promise<Config> => import(pathToFileURL(path.join(ENGINE, 'src/core/config.ts')).href);

export interface WorkspacePath {
  /** The author's own "worktrees" setting, or null while the default is used. */
  configured: string | null;
  /** Where new task worktrees are created, the setting resolved if there is
   *  one. Null while the stored setting cannot be used, so the field stays
   *  editable and the author can correct or clear it. */
  path: string | null;
  /** Why the stored setting cannot be used, shown beside the field. */
  error?: string;
}

/** The stored global choice behind PAPILOT_WORKTREES, set from Settings. */
export const WORKSPACE_DEFAULT_KEY = 'worktrees-root';
type PreferenceStore = { preference<T>(key: string): T | undefined; savePreference(key: string, value: unknown): void };
/** A store that can also name the papers a shared folder must stay out of. */
type ProjectStore = PreferenceStore & { projects(): { path: string }[] };

/** Control characters can never appear in a real folder path and some would
 *  break the git command lines the engine builds around them. */
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/;

/** The two folder fields an author can set, which word their refusals apart:
 *  a paper's own "worktrees" setting and the shared default in Settings. */
type FolderField = 'setting' | 'default';

/** The folder an author typed, trimmed and refused when it could never be a
 *  folder at all. */
function normalizeFolder(value: unknown, field: FolderField): string {
  const global = field === 'default';
  if (value !== undefined && value !== null && typeof value !== 'string')
    throw new Error(global ? 'The default task worktrees folder must be a string.' : '"worktrees" must be a string.');
  const folder = (typeof value === 'string' ? value : '').trim();
  if (folder.length > 4000)
    throw new Error(global ? 'The default task worktrees folder must be no longer than 4000 characters.' : '"worktrees" must be no longer than 4000 characters.');
  if (CONTROL_CHARACTERS.test(folder))
    throw new Error(global ? 'The default task worktrees folder cannot contain control characters.' : '"worktrees" cannot contain control characters.');
  return folder;
}

/** Refuses a folder that would put a paper's task worktrees in a repository,
 *  where its checkouts would be committed into that paper. Reading a stored
 *  folder turns this refusal into the field's error instead of failing the
 *  request, so the author can still correct or clear the value. */
function requireFolder(engine: Config, root: string, folder: string, field: FolderField, repositories: readonly string[] = []): void {
  const reason = engine.worktreesConflict(root, folder, repositories), global = field === 'default';
  if (!reason) return;
  if (reason === 'inside')
    throw new Error(global ? 'The default task worktrees folder must be outside the repository of every document.' : '"worktrees" must be outside the repository.');
  throw new Error(global ? 'The default task worktrees folder must not be another Git repository.' : '"worktrees" must not be another Git repository.');
}

export interface WorkspaceDefault {
  /** The saved global folder, else the inherited PAPILOT_WORKTREES value; null when neither is set. */
  configured: string | null;
  /** The folder in effect as written: absolute, or relative to each paper's
   *  own repository folder, and ~/.papilot/worktrees while none is set. */
  path: string;
}

/** Reads the shared fallback: the stored global folder wins over an inherited
 *  PAPILOT_WORKTREES, and ~/.papilot/worktrees is used when neither is set.
 *  A relative value stays as written; the engine resolves it from each
 *  repository's own folder, so ../tasks sits beside every paper. */
export function readWorkspaceDefault(store: Pick<PreferenceStore, 'preference'>): WorkspaceDefault {
  const saved = store.preference<string>(WORKSPACE_DEFAULT_KEY);
  const inherited = typeof process.env.PAPILOT_WORKTREES === 'string' ? process.env.PAPILOT_WORKTREES.trim() : '';
  const configured = (typeof saved === 'string' && saved.trim()) || inherited || null;
  return { configured, path: configured || path.join(os.homedir(), '.papilot', 'worktrees') };
}

/** Saves the shared fallback and applies it at once, so later tasks use it
 *  without a restart. An empty value clears the stored folder and falls back
 *  to the built-in ~/.papilot/worktrees. Every paper on this installation
 *  resolves the value from its own repository, so a folder that lands inside
 *  even one of them is refused: its checkout would be committed there. */
export async function writeWorkspaceDefault(store: ProjectStore, value: unknown): Promise<WorkspaceDefault> {
  const folder = normalizeFolder(value, 'default');
  if (folder) {
    const engine = await configModule(), repositories = store.projects().map(project => project.path);
    // Each paper resolves the value from its own folder, so it must stay out
    // of every one of them: a checkout inside any paper would be committed
    // there instead of staying a separate tree.
    for (const root of repositories) requireFolder(engine, root, folder, 'default', repositories);
  }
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

/** Reads the folder a repository's tasks keep their working copies in. A
 *  stored value that can no longer be used is reported instead of thrown, so
 *  the author can correct or clear it in the editor. */
export async function readWorkspacePath(root: string, repositories: readonly string[] = []): Promise<WorkspacePath> {
  const engine = await configModule();
  const stored = engine.readSettings(root).worktrees;
  const setting = (typeof stored === 'string' ? stored.trim() : '') || null;
  if (!setting) return { configured: null, path: engine.workspaceRoot(root) };
  try { requireFolder(engine, root, setting, 'setting', repositories); }
  catch (error) { return { configured: setting, path: null, error: (error as Error).message }; }
  return { configured: setting, path: engine.workspaceRoot(root, setting) };
}

/** Sets that folder, or clears the setting with an empty `value`. A folder
 *  that would land inside a paper's repository is refused: its checkout would
 *  be committed as part of that paper. Existing tasks keep the worktrees they
 *  already have. */
export async function writeWorkspacePath(root: string, value: unknown, repositories: readonly string[] = []): Promise<WorkspacePath> {
  const setting = normalizeFolder(value, 'setting');
  const engine = await configModule();
  // Validate before touching the settings file, so a refused folder leaves it as it was.
  if (setting) requireFolder(engine, root, setting, 'setting', repositories);
  const settings = engine.readSettings(root), next = { ...settings };
  if (setting) next.worktrees = setting;
  else delete next.worktrees;
  if (JSON.stringify(next) !== JSON.stringify(settings)) engine.writeSettings(root, next);
  return readWorkspacePath(root, repositories);
}
