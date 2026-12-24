import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnCommand } from '../../bin/agent-paths.mjs';
import type { LatexInstallation, TypstInstallation } from '../shared.ts';

type Probe = (file: string, args: string[], env: NodeJS.ProcessEnv) => Promise<string | null>;
const command: Probe = (file, args, env) => new Promise(resolve => {
  const child = spawnCommand(file, args, { env, cwd: os.homedir(), timeout: 5000, killSignal: 'SIGKILL' });
  let stdout = '';
  child.stdout?.on('data', (data) => { stdout += data; });
  child.on('error', () => resolve(null));
  child.on('close', code => resolve(code === 0 ? stdout.trim() : null));
  child.stdin?.end();
});
// Typst compilation and preview spawn `typst` directly without a shell, so
// probing must match direct process execution and never accept .cmd/.bat shims.
const directCommand: Probe = (file, args, env) => new Promise(resolve => {
  const child = spawn(file, args, { env, cwd: os.homedir(), timeout: 5000, killSignal: 'SIGKILL', stdio: ['ignore', 'pipe', 'ignore'] });
  let stdout = '';
  child.stdout?.on('data', (data) => { stdout += data; });
  child.on('error', () => resolve(null));
  child.on('close', code => resolve(code === 0 ? stdout.trim() : null));
});

// MiKTeX and TeX Live install here on Windows, often without being on PATH.
function texDirectories(env: NodeJS.ProcessEnv) {
  const home = env.HOME || os.homedir();
  const localAppData = env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
  const programFiles = env.ProgramFiles || 'C:\\Program Files';
  const programFilesX86 = env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
  return [path.join(programFiles, 'MiKTeX', 'bin', 'x64'), path.join(programFilesX86, 'MiKTeX', 'bin'),
    path.join(localAppData, 'Programs', 'MiKTeX', 'bin', 'x64'), path.join(programFiles, 'texlive')];
}

// PhiTeX's version, when it is on the server's PATH: "phitex 1.0.4".
export async function detectPhitex(env: NodeJS.ProcessEnv = process.env, platform = process.platform, probe: Probe = command): Promise<string | null> {
  const extensions = platform === 'win32' ? ['', ...(env.PATHEXT || '.EXE;.CMD;.BAT;.COM').split(';')] : [''];
  const file = (env.PATH || '').split(path.delimiter).filter(Boolean).flatMap(directory => extensions.map(extension => path.resolve(directory, 'phitex' + extension))).find(candidate => {
    try { fs.accessSync(candidate, platform === 'win32' ? fs.constants.F_OK : fs.constants.X_OK); return fs.statSync(candidate).isFile(); } catch { return false; }
  });
  const banner = file ? await probe(file, ['--version'], env) : null;
  return banner?.match(/^phitex (\S+)/m)?.[1] ?? null;
}

// Typst's version and resolved executable path when `typst` is directly runnable on PATH.
export async function detectTypst(env: NodeJS.ProcessEnv = process.env, platform = process.platform, probe: Probe = directCommand): Promise<TypstInstallation | null> {
  const isWin = platform === 'win32';
  const pathEntries = isWin
    ? Object.keys(env).filter(key => key.toLowerCase() === 'path').flatMap(key => (env[key] || '').split(';'))
    : (env.PATH || '').split(path.delimiter);
  const directories = pathEntries.map(dir => (isWin ? dir.trim().replace(/^"|"$/g, '') : dir)).filter(Boolean);
  // Typst preview spawns `typst` directly without a shell; on Windows libuv
  // ignores PATHEXT and checks .com before .exe, never executing batch shims.
  const extensions = isWin ? ['.com', '.exe'] : [''];
  let file: string | null = null;
  for (const directory of directories) {
    for (const extension of extensions) {
      const candidate = path.resolve(directory, 'typst' + extension);
      try {
        if (!fs.statSync(candidate).isFile()) continue;
        fs.accessSync(candidate, isWin ? fs.constants.F_OK : fs.constants.X_OK);
        file = candidate;
        break;
      } catch { /* try next */ }
    }
    if (file) break;
  }
  if (!file) return null;
  const banner = await probe(file, ['--version'], env);
  if (banner === null) return null;
  const version = banner.match(/^typst\s+(\S+)/im)?.[1] ?? null;
  let resolved = file;
  try { resolved = fs.realpathSync(file); } catch { /* keep candidate path */ }
  return { version, path: resolved };
}

// Identify the installation actually found on the server's PATH. In particular,
// a MacTeX receipt elsewhere on the machine must not relabel another TeX Live.
export async function detectLatex(env: NodeJS.ProcessEnv = process.env, platform = process.platform, probe: Probe = command): Promise<LatexInstallation | null> {
  const suffix = platform === 'win32' ? '.exe' : '';
  const executable = (name: string) => {
    const extensions = platform === 'win32' ? ['', ...(env.PATHEXT || '.EXE;.CMD;.BAT;.COM').split(';')] : [''];
    const directories = [...(env.PATH || '').split(path.delimiter).filter(Boolean), ...(platform === 'win32' ? texDirectories(env) : [])];
    return directories.flatMap(directory => extensions.map(extension => path.resolve(directory, name + extension))).find(candidate => {
      try { fs.accessSync(candidate, platform === 'win32' ? fs.constants.F_OK : fs.constants.X_OK); return fs.statSync(candidate).isFile(); } catch { return false; }
    });
  };
  let found = false;
  for (const engine of ['pdflatex', 'xelatex', 'lualatex']) {
    const file = executable(engine);
    if (!file) continue;
    found = true;
    const banner = await probe(file, ['--version'], env);
    if (!banner) continue;
    const texlive = banner.match(/\bTeX Live (\d{4})\b/i);
    const miktex = banner.match(/\bMiKTeX[ \t]+([\d.]+)/i);
    let distribution: LatexInstallation['distribution'] = texlive ? 'TeX Live' : /\bMiKTeX\b/i.test(banner) ? 'MiKTeX' : null;
    const resolved = fs.realpathSync(file);
    const root = await probe(path.join(path.dirname(file), 'kpsewhich' + suffix), ['-var-value=TEXMFROOT'], env);
    const location = root && path.isAbsolute(root) && !/[\r\n]/.test(root) ? root : path.dirname(resolved);
    if (platform === 'darwin' && texlive) {
      const receipt = await probe('/usr/sbin/pkgutil', ['--file-info', resolved], env);
      const ids = [...(receipt || '').matchAll(/^pkgid:\s*(\S+)/gm)].map(match => match[1]);
      if (ids.some(id => /^org\.tug\.mactex\.basictex\d*$/i.test(id))) distribution = 'BasicTeX';
      else if (ids.some(id => /^org\.tug\.mactex\.texlive\d*$/i.test(id))) distribution = 'MacTeX';
    }
    return { distribution, version: texlive?.[1] || miktex?.[1] || null, path: location };
  }
  if (found) throw new Error('Could not read the LaTeX installation.');
  return null;
}
