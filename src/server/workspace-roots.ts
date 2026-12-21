import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// workspace_roots, following whshang/herdr-mcp: the owner explicitly lists the
// folders a remote session may reach (here: paper project IDs whose folders
// are the roots). An empty list is an empty topology — it never falls back to
// the working directory or HOME. Any invalid entry fails the whole list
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

/**
 * Resolves configured workspace-root project IDs to the IDs a session may
 * reach. Unknown IDs and invalid folders fail the whole list closed (an
 * empty result), matching herdr-mcp: one bad entry never silently widens or
 * partially applies the whitelist.
 */
export function resolveWorkspaceRootIds(
  configured: unknown,
  projects: WorkspaceRootProject[],
  options: WorkspaceRootOptions = {},
): { ids: string[]; error: string | null } {
  if (!Array.isArray(configured) || configured.length === 0) return { ids: [], error: null };
  const byId = new Map(projects.map(project => [project.id, project]));
  const ids: string[] = [];
  for (const entry of configured) {
    if (typeof entry !== 'string' || !entry) return { ids: [], error: 'Workspace roots must be paper project IDs.' };
    const project = byId.get(entry);
    if (!project) return { ids: [], error: `Workspace root '${entry}' is not a paper in Papilot.` };
    try {
      validateWorkspaceRoot(project.path, options);
    } catch (error) {
      return { ids: [], error: error instanceof Error ? error.message : String(error) };
    }
    if (!ids.includes(entry)) ids.push(entry);
  }
  return { ids, error: null };
}
