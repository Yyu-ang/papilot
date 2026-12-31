import fs from 'node:fs';
import path from 'node:path';

// desktop-port.json remembers the local HTTP listener port the desktop backend
// held, which is also the Local MCP endpoint port (`http://127.0.0.1:<port>/mcp`).
// Electron asks for the same localhost origin on the next launch (PAPILOT_PORT).
// Drafts and preferences are keyed by origin, so the saved port stays authoritative.
//
// It is a bare JSON number: packaging scripts read it with `cat` and paste the
// value into a URL. It is not service discovery and is unrelated to the LAN
// proxy port (`lan.json`, default 7275) or the ephemeral loopback CLI RPC port:
// the CLI talks to the running server through the temporary signed `cli.json`
// descriptor, the MCP bridge uses the server's live listener.port, and
// `server.json` holds runtime state.

const MIN_PORT = 1;
const MAX_PORT = 65535;

export type PortHost = { kind: string; distribution?: string };

export type SavedPort =
  | { state: 'saved'; port: number }
  | { state: 'missing' }
  | { state: 'invalid' }
  | { state: 'unreadable'; code: string };

export function portFile(data: string, environment: PortHost): string {
  return path.join(data, environment.kind === 'wsl'
    ? `desktop-port-wsl-${Buffer.from(environment.distribution || '').toString('hex')}.json`
    : 'desktop-port.json');
}

export function validPort(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= MIN_PORT && value <= MAX_PORT;
}

const readText = (file: string) => fs.readFileSync(file, 'utf8');

// Missing means ENOENT only. A read that fails for any other reason (EBUSY,
// EACCES, ...) says nothing about the file's contents and is never a first launch.
export function readSavedPort(file: string, read: (file: string) => string = readText): SavedPort {
  let text: string;
  try { text = read(file); }
  catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code || 'UNKNOWN';
    return code === 'ENOENT' ? { state: 'missing' } : { state: 'unreadable', code };
  }
  try {
    const saved: unknown = JSON.parse(text);
    if (validPort(saved)) return { state: 'saved', port: saved };
    if (typeof saved === 'string' && /^\d+$/.test(saved) && validPort(Number(saved))) return { state: 'saved', port: Number(saved) };
  } catch { /* unparsable */ }
  return { state: 'invalid' };
}

export function writePortFile(file: string, port: number): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(temporary, JSON.stringify(port), { mode: 0o600 });
    fs.renameSync(temporary, file);
  } catch (error) {
    fs.rmSync(temporary, { force: true });
    throw error;
  }
}

export interface RecordedPort {
  // Port kept in the file for the next launch, or 0 when there is none.
  saved: number;
  written: boolean;
  conflict: boolean;
  error?: string;
}

// `read` is the state read before this launch and `bound` the port the backend
// actually listened on. The saved port stays authoritative:
//   - saved: never rewrite; a different `bound` is a reported conflict
//   - missing or invalid: first usable launch, persist `bound`
//   - unreadable: leave the file alone; a failed read is not proof it is absent
// Write failures are returned instead of thrown so both callers stay safe.
export function recordPort(file: string, read: SavedPort, bound: number): RecordedPort {
  if (!validPort(bound)) return { saved: read.state === 'saved' ? read.port : 0, written: false, conflict: false };
  if (read.state === 'saved') return { saved: read.port, written: false, conflict: read.port !== bound };
  if (read.state === 'unreadable') return { saved: 0, written: false, conflict: false, error: read.code };
  try { writePortFile(file, bound); }
  catch (error) { return { saved: 0, written: false, conflict: false, error: (error as NodeJS.ErrnoException)?.code || 'UNKNOWN' }; }
  return { saved: bound, written: true, conflict: false };
}
