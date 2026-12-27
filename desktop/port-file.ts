import fs from 'node:fs';
import path from 'node:path';

// The desktop server keeps one localhost origin across launches because drafts,
// preferences and window state are keyed by origin. `desktop-port.json`
// remembers the port the desktop backend held, so Electron can ask for it again
// on the next launch through PAPILOT_PORT.
//
// This file is packaging metadata only:
//   - it is a bare JSON number (no object, no quoting), because packaging
//     scripts read it with `cat` and paste the value into a URL
//   - it is not service discovery. The CLI reads `cli.json` (signed RPC), the
//     MCP bridge uses its own session file and `tools.json`, and the server
//     writes live runtime state to `server.json`. None of those belong here.

const MIN_PORT = 1;
const MAX_PORT = 65535;

export type PortHost = { kind: string; distribution?: string };

export function portFile(data: string, environment: PortHost): string {
  return path.join(data, environment.kind === 'wsl'
    ? `desktop-port-wsl-${Buffer.from(environment.distribution || '').toString('hex')}.json`
    : 'desktop-port.json');
}

export function validPort(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= MIN_PORT && value <= MAX_PORT;
}

// Returns the persisted port, or 0 when the file is missing or unusable. A
// damaged file is treated like a first launch instead of crashing the app.
export function readSavedPort(file: string): number {
  try {
    const saved: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (validPort(saved)) return saved;
    // Tolerate a quoted number written by an older build.
    if (typeof saved === 'string' && /^\d+$/.test(saved)) {
      const parsed = Number(saved);
      if (validPort(parsed)) return parsed;
    }
  } catch { /* missing or malformed */ }
  return 0;
}

export function writePortFile(file: string, port: number): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  // Write then rename so an interrupted write never leaves half a number.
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
  // The port the file keeps for the next launch.
  saved: number;
  // True only when the file was created or repaired with `bound`.
  written: boolean;
  // True when the backend had to move off the saved port; the file is untouched.
  conflict: boolean;
}

// `saved` is the port read before this launch and `bound` is the port the
// backend actually listened on. The saved port stays authoritative:
//   - first launch (no usable saved port): remember the port the server chose
//   - the backend bound the saved port: nothing to persist
//   - the saved port was busy so the server moved: leave the file alone, so the
//     next launch retries the original port instead of permanently switching
//     origins. The caller reports the conflict; it is never overwritten silently.
export function recordPort(file: string, saved: number, bound: number): RecordedPort {
  if (!validPort(bound)) return { saved, written: false, conflict: false };
  if (validPort(saved)) return { saved, written: false, conflict: saved !== bound };
  writePortFile(file, bound);
  return { saved: bound, written: true, conflict: false };
}
