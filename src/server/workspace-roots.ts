import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// workspace_roots, following whshang/herdr-mcp: the folders a remote session
// may reach (here: paper project IDs whose folders are the roots). The
// whitelist is an optional restriction: by default every paper is a root
// ("all papers"), and only an explicit subset selection limits the session.
// It never falls back to the working directory or HOME. In subset mode any
// invalid entry fails the whole list
// closed: HOME itself or an ancestor of HOME, secret/credential path
// components, macOS TCC-protected folders (~/Documents, ~/Desktop,
// ~/Downloads), relative paths, `..` segments and missing directories are all
// refused, checked on both the spelled path and its canonical real path so a
// symlink cannot smuggle a refused folder in.

const DENIED_SECRET_DIRECTORIES = ['.ssh', '.aws', '.gnupg', '.kube', '.docker', '.azure', '.password-store'];
const DENIED_CONFIG_DIRECTORIES = ['gcloud', 'gh'];

const segmentsOf = (value: string) => value.replace(/\\/g, '/').split('/').filter(Boolean).map(part => part.toLowerCase());

function deniedSecretSegment(segment: string): boolean {
  if (segment === '.git') return false;
  return DENIED_SECRET_DIRECTORIES.includes(segment)
    || segment === '.env' || segment.startsWith('.env.') || segment.endsWith('.env')
    || segment.startsWith('id_rsa') || segment.startsWith('id_dsa')
    || segment.startsWith('id_ecdsa') || segment.startsWith('id_ed25519')
    || segment.includes('secret') || segment.includes('token') || segment.includes('credential')
    || segment.endsWith('.pem') || segment.endsWith('.key')
    || segment.endsWith('.p12') || segment.endsWith('.pfx');
}

export function deniedSecretPath(value: string): boolean {
  const segments = segmentsOf(value);
  if (segments.some(deniedSecretSegment)) return true;
  return segments.some((segment, index) => segment === '.config' && DENIED_CONFIG_DIRECTORIES.includes(segments[index + 1] ?? ''));
}

export interface WorkspaceRootOptions {
  home?: string;
  platform?: NodeJS.Platform;
}

/** Validates one paper folder as a workspace root; returns its real path. */
export function validateWorkspaceRoot(raw: string, options: WorkspaceRootOptions = {}): string {
  const home = options.home ?? os.homedir();
  const platform = options.platform ?? process.platform;
  if (!raw || /[\u0000-\u001f\u007f]/.test(raw)) throw new Error(`Invalid workspace root '${raw}': must be non-empty and free of control characters.`);
  if (!path.isAbsolute(raw)) throw new Error(`Invalid workspace root '${raw}': must be an absolute directory path.`);
  if (raw.replace(/\\/g, '/').split('/').includes('..')) throw new Error(`Invalid workspace root '${raw}': must not contain '..'.`);
  if (!home) throw new Error('Unsafe workspace roots: HOME directory is not set; cannot verify HOME ancestry or protected-path safety.');
  if (deniedSecretPath(raw)) throw new Error(`Unsafe workspace root '${raw}': secret/credential paths are denied.`);
  const tccProtected = (candidate: string) => platform === 'darwin'
    && ['Documents', 'Desktop', 'Downloads'].some(name => {
      const folder = path.join(home, name);
      return candidate === folder || candidate.startsWith(folder + path.sep);
    });
  if (tccProtected(path.resolve(raw))) {
    throw new Error(`Unsafe workspace root '${raw}': macOS TCC-protected folders (Documents/Desktop/Downloads) are not allowed in workspace_roots.`);
  }
  let real: string;
  try {
    real = fs.realpathSync(raw);
  } catch {
    throw new Error(`Invalid workspace root '${raw}': directory does not exist.`);
  }
  if (!fs.statSync(real).isDirectory()) throw new Error(`Invalid workspace root '${raw}': '${real}' must be an existing directory.`);
  if (deniedSecretPath(real)) throw new Error(`Unsafe workspace root '${raw}': resolved path '${real}' is a denied secret/credential path.`);
  let realHome = home;
  try { realHome = fs.realpathSync(home); } catch { /* keep the spelled HOME */ }
  for (const homePath of new Set([path.resolve(home), realHome])) {
    if (real === homePath || homePath.startsWith(real + path.sep)) {
      throw new Error(`Unsafe workspace root '${raw}': resolved path '${real}' is HOME or an ancestor of HOME.`);
    }
  }
  if (tccProtected(real)) {
    throw new Error(`Unsafe workspace root '${raw}': resolved path '${real}' is inside a macOS TCC-protected folder.`);
  }
  return real;
}

export interface WorkspaceRootProject { id: string; name: string; path: string }

export interface WorkspaceRootsResolution { ids: string[]; error: string | null; allPapers: boolean }

/**
 * Resolves the configured workspace roots to the paper IDs a session may
 * reach. Unset, an empty legacy list, or `{ all: true }` means all papers
 * (the default): every paper whose folder passes validation is a root, and
 * papers with unsafe folders are excluded with a warning rather than
 * emptying the whole list. A non-empty legacy array or
 * `{ all: false, ids }` is an explicit subset restriction, matching
 * herdr-mcp: unknown IDs and invalid folders fail the whole list closed.
 */
export function resolveWorkspaceRootIds(
  configured: unknown,
  projects: WorkspaceRootProject[],
  options: WorkspaceRootOptions = {},
): WorkspaceRootsResolution {
  const subset = Array.isArray(configured)
    ? (configured.length ? configured : null)
    : (configured && typeof configured === 'object' && (configured as { all?: unknown }).all === false
      ? ((configured as { ids?: unknown }).ids ?? [])
      : null);
  if (subset === null) {
    const ids: string[] = [];
    const excluded: string[] = [];
    for (const project of projects) {
      try {
        validateWorkspaceRoot(project.path, options);
        ids.push(project.id);
      } catch {
        excluded.push(project.name);
      }
    }
    return {
      ids,
      allPapers: true,
      error: excluded.length
        ? `Excluded from all-papers workspace roots (unsafe folder): ${excluded.join(', ')}.`
        : null,
    };
  }
  if (!Array.isArray(subset)) return { ids: [], error: 'Workspace roots must be paper project IDs.', allPapers: false };
  const byId = new Map(projects.map(project => [project.id, project]));
  const ids: string[] = [];
  for (const entry of subset) {
    if (typeof entry !== 'string' || !entry) return { ids: [], error: 'Workspace roots must be paper project IDs.', allPapers: false };
    const project = byId.get(entry);
    if (!project) return { ids: [], error: `Workspace root '${entry}' is not a paper in Papilot.`, allPapers: false };
    try {
      validateWorkspaceRoot(project.path, options);
    } catch (error) {
      return { ids: [], error: error instanceof Error ? error.message : String(error), allPapers: false };
    }
    if (!ids.includes(entry)) ids.push(entry);
  }
  return { ids, error: null, allPapers: false };
}
