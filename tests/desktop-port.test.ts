import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { portFile, readSavedPort, recordPort, validPort, writePortFile } from '../desktop/port-file.ts';

// desktop-port.json is packaging metadata: a bare JSON number that Electron
// asks the backend to bind again (PAPILOT_PORT) and that packaging scripts read
// with `cat` and paste into a URL. It is not CLI/MCP service discovery. These
// tests pin that format plus the rule that a busy port may move one launch but
// never rewrites the saved port silently.

const scratch = () => fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-desktop-port-'));
const cleanup = (data: string) => fs.rmSync(data, { recursive: true, force: true });

test('portFile keeps native and WSL desktop ports in separate files', () => {
  const data = path.join(os.tmpdir(), 'papilot');
  assert.equal(portFile(data, { kind: 'native' }), path.join(data, 'desktop-port.json'));
  assert.equal(portFile(data, { kind: 'wsl', distribution: 'Ubuntu-24.04' }),
    path.join(data, `desktop-port-wsl-${Buffer.from('Ubuntu-24.04').toString('hex')}.json`));
  // Two WSL distributions never share a saved port.
  assert.notEqual(portFile(data, { kind: 'wsl', distribution: 'Ubuntu' }), portFile(data, { kind: 'wsl', distribution: 'Debian' }));
  assert.equal(portFile(data, { kind: 'wsl' }), path.join(data, 'desktop-port-wsl-.json'));
});

test('portFile never collides with the CLI or MCP discovery files', () => {
  // cli.json (signed RPC for the CLI), tools.json (MCP tool schemas) and
  // server.json (live runtime state) are owned by the server, not this file.
  for (const environment of [{ kind: 'native' }, { kind: 'wsl', distribution: 'Ubuntu' }]) {
    const file = path.basename(portFile(path.join(os.tmpdir(), 'papilot'), environment));
    assert.ok(file.startsWith('desktop-port'), file);
    for (const other of ['cli.json', 'server.json', 'tools.json']) assert.notEqual(file, other);
  }
});

test('validPort rejects values a URL port cannot hold', () => {
  for (const value of [0, -1, 65536, 70000, 1.5, Number.NaN, '3000', null, undefined]) assert.equal(validPort(value), false);
  for (const value of [1, 7274, 65535]) assert.equal(validPort(value), true);
});

test('readSavedPort reads the bare-number file and treats damage as a first launch', () => {
  const data = scratch();
  try {
    const file = path.join(data, 'desktop-port.json');
    assert.equal(readSavedPort(file), 0, 'missing file');
    fs.writeFileSync(file, '7274');
    assert.equal(readSavedPort(file), 7274, 'bare number');
    fs.writeFileSync(file, ' 65535\n');
    assert.equal(readSavedPort(file), 65535, 'whitespace and trailing newline');
    fs.writeFileSync(file, '"6000"');
    assert.equal(readSavedPort(file), 6000, 'quoted number from an older build');
    for (const damaged of ['not json', '', '0', '65536', '-3', '1.5', '{"port":7274}']) {
      fs.writeFileSync(file, damaged);
      assert.equal(readSavedPort(file), 0, JSON.stringify(damaged));
    }
  } finally { cleanup(data); }
});

test('recordPort remembers the first port, keeps the saved one, and never overwrites on conflict', () => {
  const data = scratch();
  try {
    const file = path.join(data, 'desktop-port.json');

    // First launch: nothing saved, the backend picked a port; persist it.
    assert.deepEqual(recordPort(file, 0, 50123), { saved: 50123, written: true, conflict: false });
    assert.equal(fs.readFileSync(file, 'utf8'), '50123');
    // What packaging scripts read: the whole file is the number.
    assert.equal(Number(fs.readFileSync(file, 'utf8')), 50123);

    // Exit and relaunch on the saved port: the file already agrees, no rewrite.
    const stamp = fs.statSync(file).mtimeMs;
    assert.deepEqual(recordPort(file, 50123, 50123), { saved: 50123, written: false, conflict: false });
    assert.equal(fs.statSync(file).mtimeMs, stamp, 'matching port is not rewritten');

    // Overwrite upgrade: another process holds 50123, so the backend moved.
    // The saved port must survive for the next launch to return to that origin.
    assert.deepEqual(recordPort(file, 50123, 50999), { saved: 50123, written: false, conflict: true });
    assert.equal(fs.readFileSync(file, 'utf8'), '50123', 'a conflict keeps the saved port');
    assert.equal(fs.statSync(file).mtimeMs, stamp, 'a conflict does not rewrite the file');

    // The port is free again: the backend binds it and the origin is restored.
    assert.deepEqual(recordPort(file, 50123, 50123), { saved: 50123, written: false, conflict: false });
    assert.equal(readSavedPort(file), 50123);
  } finally { cleanup(data); }
});

test('recordPort ignores a bound value that is not a usable port', () => {
  const data = scratch();
  try {
    const file = path.join(data, 'desktop-port.json');
    fs.writeFileSync(file, '7274');
    for (const bound of [0, -1, 70000, 2.5, Number.NaN]) {
      assert.equal(recordPort(file, 7274, bound).written, false, String(bound));
      assert.equal(recordPort(file, 7274, bound).conflict, false, String(bound));
      assert.equal(readSavedPort(file), 7274);
    }
  } finally { cleanup(data); }
});

test('writePortFile writes atomically and leaves the file private', () => {
  const data = scratch();
  try {
    const file = path.join(data, 'desktop-port.json');
    writePortFile(file, 6000);
    assert.equal(fs.readFileSync(file, 'utf8'), '6000');
    assert.deepEqual(fs.readdirSync(data), ['desktop-port.json'], 'no leftover temporary file');
    if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    writePortFile(file, 6001);
    assert.equal(readSavedPort(file), 6001);
    assert.deepEqual(fs.readdirSync(data), ['desktop-port.json']);
  } finally { cleanup(data); }
});

test('the origin survives an exit and an overwrite upgrade with a busy port', () => {
  // Mirrors the desktop flow: main.ts reads the file at start-up, the backend
  // binds PAPILOT_PORT or falls back to an OS port when it is busy
  // (src/server/start.ts), and keepPort decides what to persist afterwards.
  const data = scratch();
  const file = portFile(data, { kind: 'native' });
  const launch = (portFree: boolean) => {
    const saved = readSavedPort(file);
    const bound = portFree ? (saved || 50123) : 50999;
    const recorded = recordPort(file, saved, bound);
    return { saved: recorded.saved, bound, conflict: recorded.conflict, persisted: readSavedPort(file) };
  };
  try {
    assert.deepEqual(launch(true), { saved: 50123, bound: 50123, conflict: false, persisted: 50123 });
    // Quitting writes nothing, so the next launch reads the same value.
    assert.deepEqual(launch(false), { saved: 50123, bound: 50999, conflict: true, persisted: 50123 });
    assert.deepEqual(launch(true), { saved: 50123, bound: 50123, conflict: false, persisted: 50123 });
  } finally { cleanup(data); }
});
