// Pure-Node shared protocol, HMAC authentication, and discovery helpers for the
// Papilot external-agent CLI. Uses only Node built-ins so client startup stays fast.
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const CLI_PROTOCOL_VERSION = 1;
export const CLI_DESCRIPTOR_FILE = 'cli.json';
export const CLI_RPC_PATH = '/rpc';
export const CLI_MAX_BODY_BYTES = 256 * 1024;
export const CLI_MAX_SKEW_MS = 60_000;

export const CLI_EXIT = Object.freeze({
  OK: 0,
  RUNTIME: 1,
  USAGE: 2,
  UNREACHABLE: 3,
  CONFLICT: 4,
});

export function sha256Hex(data) {
  return createHash('sha256').update(data).digest('hex');
}

export function timingSafeHexEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const x = Buffer.from(a, 'utf8');
  const y = Buffer.from(b, 'utf8');
  return x.length === y.length && timingSafeEqual(x, y);
}

function hmacHex(secret, parts) {
  return createHmac('sha256', secret).update(parts.join('\n')).digest('hex');
}

/**
 * Signs a single CLI RPC request with direction isolation, protocol version,
 * instance ID, method, path, raw body SHA-256, timestamp, and fresh nonce.
 */
export function signCliRequest({ secret, instanceId, method = 'POST', rpcPath = CLI_RPC_PATH, bodyBytes, timestamp = Date.now(), nonce = randomBytes(16).toString('hex') }) {
  const bodyHash = sha256Hex(bodyBytes);
  const ts = String(timestamp);
  const sig = hmacHex(secret, ['req', String(CLI_PROTOCOL_VERSION), instanceId, method.toUpperCase(), rpcPath, bodyHash, ts, nonce]);
  return {
    'x-papilot-cli-version': String(CLI_PROTOCOL_VERSION),
    'x-papilot-cli-instance': instanceId,
    'x-papilot-cli-timestamp': ts,
    'x-papilot-cli-nonce': nonce,
    'x-papilot-cli-sig': sig,
  };
}

/**
 * Verifies an incoming CLI RPC request signature, timestamp skew, and anti-replay nonce.
 */
export function verifyCliRequest({ secret, instanceId, headers, method, rpcPath, bodyBytes, seenNonces, now = Date.now() }) {
  const version = String(headers['x-papilot-cli-version'] || '');
  const reqInstance = String(headers['x-papilot-cli-instance'] || '');
  const tsRaw = String(headers['x-papilot-cli-timestamp'] || '');
  const nonce = String(headers['x-papilot-cli-nonce'] || '');
  const sig = String(headers['x-papilot-cli-sig'] || '');

  if (version !== String(CLI_PROTOCOL_VERSION)) return { ok: false, error: 'Unsupported CLI protocol version.' };
  if (!timingSafeHexEqual(reqInstance, instanceId)) return { ok: false, error: 'CLI instance mismatch.' };
  if (!/^[a-f0-9]{16,128}$/i.test(nonce)) return { ok: false, error: 'Invalid CLI request nonce.' };
  const ts = Number(tsRaw);
  if (!Number.isFinite(ts) || Math.abs(now - ts) > CLI_MAX_SKEW_MS) return { ok: false, error: 'CLI request timestamp expired.' };

  if (seenNonces) {
    // Prune only strictly expired nonces; never evict live nonces (fail closed at cap).
    for (const [key, expiresAt] of seenNonces) {
      if (expiresAt < now) seenNonces.delete(key);
    }
    if (seenNonces.has(nonce)) return { ok: false, error: 'Replayed CLI request nonce.' };
    if (seenNonces.size >= 4096) return { ok: false, error: 'CLI replay cache is full; retry shortly.' };
  }

  const bodyHash = sha256Hex(bodyBytes);
  const expected = hmacHex(secret, ['req', version, instanceId, method.toUpperCase(), rpcPath, bodyHash, tsRaw, nonce]);
  if (!timingSafeHexEqual(sig, expected)) return { ok: false, error: 'Invalid CLI request signature.' };

  if (seenNonces) {
    // Hold nonce past the furthest instant this timestamp could still pass skew validation.
    seenNonces.set(nonce, Math.max(now, ts) + CLI_MAX_SKEW_MS + 1000);
  }
  return { ok: true, nonce };
}

/**
 * Signs an outgoing CLI RPC response, binding it to the request nonce and a
 * fresh server nonce so clients reject responses from spoofed/reused ports.
 */
export function signCliResponse({ secret, instanceId, statusCode, bodyBytes, requestNonce, responseNonce = randomBytes(16).toString('hex') }) {
  const bodyHash = sha256Hex(bodyBytes);
  const sig = hmacHex(secret, ['res', String(CLI_PROTOCOL_VERSION), instanceId, String(statusCode), bodyHash, requestNonce, responseNonce]);
  return {
    'x-papilot-cli-version': String(CLI_PROTOCOL_VERSION),
    'x-papilot-cli-instance': instanceId,
    'x-papilot-cli-nonce': responseNonce,
    'x-papilot-cli-sig': sig,
  };
}

/**
 * Verifies a CLI RPC response signature against the expected server instance and request nonce.
 */
export function verifyCliResponse({ secret, instanceId, statusCode, headers, bodyBytes, requestNonce }) {
  const get = name => (typeof headers.get === 'function' ? headers.get(name) : headers[name]) || '';
  const version = String(get('x-papilot-cli-version'));
  const resInstance = String(get('x-papilot-cli-instance'));
  const responseNonce = String(get('x-papilot-cli-nonce'));
  const sig = String(get('x-papilot-cli-sig'));

  if (version !== String(CLI_PROTOCOL_VERSION)) return { ok: false, error: 'Unexpected CLI response protocol version.' };
  if (!timingSafeHexEqual(resInstance, instanceId)) return { ok: false, error: 'CLI response instance mismatch.' };
  if (!/^[a-f0-9]{16,128}$/i.test(responseNonce)) return { ok: false, error: 'Invalid CLI response nonce.' };
  const bodyHash = sha256Hex(bodyBytes);
  const expected = hmacHex(secret, ['res', version, instanceId, String(statusCode), bodyHash, requestNonce, responseNonce]);
  if (!timingSafeHexEqual(sig, expected)) return { ok: false, error: 'Invalid CLI response signature.' };
  return { ok: true };
}

function runPowerShell(script, targetPath) {
  const ps = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  // Pass targetPath via environment variable instead of trailing -Command arguments:
  // Windows PowerShell 5.1 concatenates trailing -Command args into the script text rather than $args.
  return execFileSync(ps, ['-NoProfile', '-NonInteractive', '-Command', script], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 15000,
    env: { ...process.env, PAPILOT_ACL_PATH: targetPath },
  }).trim();
}

function tightenWindowsAcl(targetPath) {
  // Locale-independent SID-based ACL: disable inheritance, drop all foreign explicit ACEs,
  // and grant FullControl exclusively to the current user's SecurityIdentifier.
  const script = [
    '$ErrorActionPreference = "Stop"',
    '$p = $env:PAPILOT_ACL_PATH',
    '$sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User',
    '$acl = New-Object System.Security.AccessControl.DirectorySecurity',
    '$acl.SetOwner($sid)',
    '$acl.SetAccessRuleProtection($true, $false)',
    '$rule = New-Object System.Security.AccessControl.FileSystemAccessRule($sid, "FullControl", "ContainerInherit,ObjectInherit", "None", "Allow")',
    '$acl.SetAccessRule($rule)',
    '[System.IO.Directory]::SetAccessControl($p, $acl)',
  ].join('; ');
  runPowerShell(script, targetPath);
}

function tightenWindowsFileAcl(filePath) {
  const script = [
    '$ErrorActionPreference = "Stop"',
    '$p = $env:PAPILOT_ACL_PATH',
    '$sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User',
    '$acl = New-Object System.Security.AccessControl.FileSecurity',
    '$acl.SetOwner($sid)',
    '$acl.SetAccessRuleProtection($true, $false)',
    '$rule = New-Object System.Security.AccessControl.FileSystemAccessRule($sid, "FullControl", "None", "None", "Allow")',
    '$acl.SetAccessRule($rule)',
    '[System.IO.File]::SetAccessControl($p, $acl)',
  ].join('; ');
  runPowerShell(script, filePath);
}

function verifyWindowsFileOwner(filePath) {
  // Locale-independent SID check: verifies owner SID == current user SID, inheritance disabled,
  // and every ACE belongs exclusively to the current user SID (no domain/short-name ambiguity).
  const script = [
    '$ErrorActionPreference = "Stop"',
    '$p = $env:PAPILOT_ACL_PATH',
    '$me = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value',
    '$acl = [System.IO.File]::GetAccessControl($p)',
    '$owner = $acl.GetOwner([System.Security.Principal.SecurityIdentifier]).Value',
    'if ($owner -ne $me) { Write-Output "FAIL"; exit 0 }',
    'if (-not $acl.AreAccessRulesProtected) { Write-Output "FAIL"; exit 0 }',
    '$rules = @($acl.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier]))',
    'if ($rules.Count -eq 0) { Write-Output "FAIL"; exit 0 }',
    'foreach ($r in $rules) { if ($r.IdentityReference.Value -ne $me) { Write-Output "FAIL"; exit 0 } }',
    'Write-Output "OK"',
  ].join('; ');
  try {
    return runPowerShell(script, filePath) === 'OK';
  } catch {
    return false;
  }
}

/**
 * Atomically writes the private CLI descriptor file.
 * On POSIX, enforces owner-only directory (0o700) and file (0o600).
 * On Windows, tightens directory & empty file ACL to the current user BEFORE
 * writing the secret so the secret is never written to a broadly readable file.
 */
export function writeCliDescriptor(dataDir, descriptor) {
  const target = path.join(dataDir, CLI_DESCRIPTOR_FILE);
  const dirStat = fs.lstatSync(dataDir, { throwIfNoEntry: false });
  if (dirStat?.isSymbolicLink()) throw new Error(`Refusing to publish CLI descriptor inside symlinked data directory: ${dataDir}`);
  if (dirStat && process.platform !== 'win32') {
    if (typeof process.getuid === 'function' && dirStat.uid !== process.getuid()) {
      throw new Error(`Refusing to publish CLI descriptor in directory not owned by current user: ${dataDir}`);
    }
    if ((dirStat.mode & 0o022) !== 0) {
      fs.chmodSync(dataDir, 0o700);
    }
  }
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  if (process.platform === 'win32') {
    tightenWindowsAcl(dataDir);
  }
  const existing = fs.lstatSync(target, { throwIfNoEntry: false });
  if (existing?.isSymbolicLink()) throw new Error(`Refusing to overwrite symlinked CLI descriptor: ${target}`);

  const tmp = `${target}.${randomBytes(8).toString('hex')}.tmp`;
  const payload = JSON.stringify(descriptor, null, 2) + '\n';
  try {
    if (process.platform === 'win32') {
      // Create empty file first, restrict ACL, then write secret.
      fs.writeFileSync(tmp, '', { flag: 'wx' });
      tightenWindowsFileAcl(tmp);
      fs.writeFileSync(tmp, payload, 'utf8');
    } else {
      fs.writeFileSync(tmp, payload, { flag: 'wx', mode: 0o600 });
      fs.chmodSync(tmp, 0o600);
    }
    fs.renameSync(tmp, target);
  } catch (error) {
    fs.rmSync(tmp, { force: true });
    throw error;
  }
  return target;
}

/**
 * Safely removes cli.json only when it is a regular file belonging to instanceId.
 */
export function removeCliDescriptor(dataDir, instanceId) {
  const target = path.join(dataDir, CLI_DESCRIPTOR_FILE);
  let fd;
  try {
    const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
    fd = fs.openSync(target, flags);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) return;
    const parsed = JSON.parse(fs.readFileSync(fd, 'utf8'));
    if (parsed?.instanceId === instanceId) fs.rmSync(target, { force: true });
  } catch {
    // Already removed, symlink, or unreadable.
  } finally {
    if (fd !== undefined) try { fs.closeSync(fd); } catch { /* ignore */ }
  }
}

/**
 * Reads and validates <dataDir>/cli.json from a single file descriptor (eliminating
 * lstat->read TOCTOU), enforcing non-symlink, owner UID, and strict permissions.
 */
export function readCliDescriptor(dataDir) {
  const file = path.join(dataDir, CLI_DESCRIPTOR_FILE);
  let fd;
  let raw;
  try {
    const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
    fd = fs.openSync(file, flags);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) {
      return { ok: false, reason: 'insecure', file, error: 'CLI descriptor must be a regular file.' };
    }
    if (process.platform !== 'win32') {
      if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) {
        return { ok: false, reason: 'insecure', file, error: 'CLI descriptor is not owned by the current user.' };
      }
      if ((stat.mode & 0o077) !== 0) {
        return { ok: false, reason: 'insecure', file, error: 'CLI descriptor permissions are too permissive (expected 0600).' };
      }
    } else {
      const lstat = fs.lstatSync(file);
      if (lstat.isSymbolicLink() || !verifyWindowsFileOwner(file)) {
        return { ok: false, reason: 'insecure', file, error: 'CLI descriptor ACL must restrict access to the current Windows user.' };
      }
    }
    raw = fs.readFileSync(fd, 'utf8');
  } catch (error) {
    const code = error && error.code;
    if (code === 'ENOENT') return { ok: false, reason: 'missing', file };
    if (code === 'ELOOP') return { ok: false, reason: 'insecure', file, error: 'CLI descriptor must be a regular file, not a symbolic link.' };
    return { ok: false, reason: 'unreadable', file, error: error instanceof Error ? error.message : String(error) };
  } finally {
    if (fd !== undefined) try { fs.closeSync(fd); } catch { /* ignore */ }
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, reason: 'invalid', file, error: 'CLI descriptor is not valid JSON.' };
  }
  if (
    !parsed || typeof parsed !== 'object'
    || parsed.protocolVersion !== CLI_PROTOCOL_VERSION
    || typeof parsed.instanceId !== 'string' || !parsed.instanceId
    || typeof parsed.port !== 'number' || !Number.isInteger(parsed.port) || parsed.port < 1 || parsed.port > 65535
    || typeof parsed.pid !== 'number' || !Number.isInteger(parsed.pid) || parsed.pid < 1
    || typeof parsed.secret !== 'string' || !/^[a-f0-9]{64}$/i.test(parsed.secret)
  ) {
    return { ok: false, reason: 'invalid', file, error: 'CLI descriptor is missing required fields.' };
  }
  return {
    ok: true,
    file,
    dataDir: path.resolve(dataDir),
    descriptor: {
      protocolVersion: parsed.protocolVersion,
      instanceId: parsed.instanceId,
      runtimeKind: parsed.runtimeKind === 'desktop' ? 'desktop' : 'server',
      pid: parsed.pid,
      port: parsed.port,
      secret: parsed.secret,
      startedAt: typeof parsed.startedAt === 'string' ? parsed.startedAt : '',
    },
  };
}

/**
 * Computes candidate Papilot data directories for local server discovery.
 * Never mutates process.env. Respects platform Desktop userData, XDG_CONFIG_HOME,
 * WSL runtime data dir, and CLI default ~/.papilot.
 */
export function candidateDataDirs(env = process.env, platform = process.platform, home) {
  const resolvedHome = home || (platform === 'win32' ? env.USERPROFILE || env.HOME : env.HOME) || os.homedir();
  const dirs = [];
  const push = dir => {
    if (!dir || typeof dir !== 'string' || !dir.trim()) return;
    const resolved = path.resolve(dir.trim());
    if (!dirs.includes(resolved)) dirs.push(resolved);
  };

  if (env.PAPILOT_DESKTOP_DATA) push(env.PAPILOT_DESKTOP_DATA);
  if (platform === 'darwin') {
    push(path.join(resolvedHome, 'Library', 'Application Support', 'Papilot'));
  } else if (platform === 'win32') {
    const appData = env.APPDATA || path.join(resolvedHome, 'AppData', 'Roaming');
    push(path.join(appData, 'Papilot'));
  } else {
    const xdg = env.XDG_CONFIG_HOME || path.join(resolvedHome, '.config');
    push(path.join(xdg, 'Papilot'));
    if (env.PAPILOT_WSL_DATA) push(env.PAPILOT_WSL_DATA);
    if (env.WSL_DISTRO_NAME || env.WSL_INTEROP) {
      push(path.join(resolvedHome, '.local', 'share', 'papilot-desktop', 'data'));
    }
  }
  push(path.join(resolvedHome, '.papilot'));
  return dirs;
}
