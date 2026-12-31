import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { portFile, readSavedPort, recordPort, validPort, writePortFile } from '../desktop/port-file.ts';

// desktop-port.json is the desktop local HTTP listener's saved origin port, which
// is also the Local MCP endpoint port: a bare JSON number that packaging scripts
// read with `cat`. It is neither LAN discovery (lan.json, default 7275) nor CLI
// RPC discovery (cli.json). These tests pin the format, the "never overwrite on
// conflict" rule, and the rule that a transient read failure is not a first launch.

const scratch = () => fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-desktop-port-'));
const cleanup = (data: string) => fs.rmSync(data, { recursive: true, force: true });
const failure = (code: string) => Object.assign(new Error(code), { code });

test('portFile keeps native and WSL desktop ports in separate files', () => {
  const data = path.join(os.tmpdir(), 'papilot');
  assert.equal(portFile(data, { kind: 'native' }), path.join(data, 'desktop-port.json'));
  assert.equal(portFile(data, { kind: 'wsl', distribution: 'Ubuntu-24.04' }),
    path.join(data, `desktop-port-wsl-${Buffer.from('Ubuntu-24.04').toString('hex')}.json`));
  assert.notEqual(portFile(data, { kind: 'wsl', distribution: 'Ubuntu' }), portFile(data, { kind: 'wsl', distribution: 'Debian' }));
});

test('portFile never collides with the CLI or MCP files', () => {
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

test('readSavedPort separates missing, saved and invalid values', () => {
  const data = scratch();
  try {
    const file = path.join(data, 'desktop-port.json');
    assert.deepEqual(readSavedPort(file), { state: 'missing' });
    fs.writeFileSync(file, '7274');
    assert.deepEqual(readSavedPort(file), { state: 'saved', port: 7274 });
    fs.writeFileSync(file, ' 65535\n');
    assert.deepEqual(readSavedPort(file), { state: 'saved', port: 65535 });
    fs.writeFileSync(file, '"6000"');
    assert.deepEqual(readSavedPort(file), { state: 'saved', port: 6000 }, 'quoted number from an older build');
    for (const damaged of ['not json', '', '0', '65536', '-3', '1.5', '{"port":7274}']) {
      fs.writeFileSync(file, damaged);
      assert.deepEqual(readSavedPort(file), { state: 'invalid' }, JSON.stringify(damaged));
    }
  } finally { cleanup(data); }
});

test('readSavedPort reports EBUSY and EACCES as unreadable, not missing', () => {
  for (const code of ['EBUSY', 'EACCES', 'EPERM', 'EISDIR']) {
    const saved = readSavedPort('ignored', () => { throw failure(code); });
    assert.deepEqual(saved, { state: 'unreadable', code }, code);
  }
  const unknown = readSavedPort('ignored', () => { throw new Error('no code'); });
  assert.deepEqual(unknown, { state: 'unreadable', code: 'UNKNOWN' });
  assert.deepEqual(readSavedPort('ignored', () => { throw failure('ENOENT'); }), { state: 'missing' });
});

test('a transient read failure with a writable directory never rewrites the saved port', () => {
  const data = scratch();
  try {
    const file = path.join(data, 'desktop-port.json');
    fs.writeFileSync(file, '7274');
    const stamp = fs.statSync(file).mtimeMs;

    for (const code of ['EBUSY', 'EACCES']) {
      const saved = readSavedPort(file, () => { throw failure(code); });
      assert.deepEqual(saved, { state: 'unreadable', code });
      // The data directory is still writable: that is not evidence the file is absent.
      fs.writeFileSync(path.join(data, `probe-${code}`), 'writable');
      const recorded = recordPort(file, saved, 55555);
      assert.deepEqual(recorded, { saved: 0, written: false, conflict: false, error: code });
      assert.equal(fs.readFileSync(file, 'utf8'), '7274', `saved port survives ${code}`);
      assert.equal(fs.statSync(file).mtimeMs, stamp, `no rewrite on ${code}`);
    }
    assert.ok(!fs.readdirSync(data).some(name => name.includes('.tmp')), 'no temporary file left');
  } finally { cleanup(data); }
});

test('an unreadable file on the real filesystem is left untouched', () => {
  const data = scratch();
  try {
    const file = path.join(data, 'desktop-port.json');
    // A directory where the port file belongs cannot be read as text.
    fs.mkdirSync(file);
    const saved = readSavedPort(file);
    assert.equal(saved.state, 'unreadable');
    const recorded = recordPort(file, saved, 50123);
    assert.equal(recorded.written, false);
    assert.equal(recorded.error, saved.state === 'unreadable' ? saved.code : undefined);
    assert.ok(fs.statSync(file).isDirectory(), 'left the entry alone');
    assert.ok(!fs.readdirSync(data).some(name => name.includes('.tmp')));

    if (process.platform !== 'win32' && (process.getuid?.() ?? 0) !== 0) {
      // POSIX: a readable directory holding a 000-mode file.
      const locked = path.join(data, 'locked.json');
      fs.writeFileSync(locked, '7274', { mode: 0o600 });
      fs.chmodSync(locked, 0o000);
      try {
        const denied = readSavedPort(locked);
        assert.deepEqual(denied, { state: 'unreadable', code: 'EACCES' });
        assert.equal(recordPort(locked, denied, 55555).written, false);
        fs.chmodSync(locked, 0o600);
        assert.equal(fs.readFileSync(locked, 'utf8'), '7274');
      } finally { fs.chmodSync(locked, 0o600); }
    }
  } finally { cleanup(data); }
});

test('recordPort remembers the first port, keeps the saved one, and never overwrites on conflict', () => {
  const data = scratch();
  try {
    const file = path.join(data, 'desktop-port.json');

    assert.deepEqual(recordPort(file, { state: 'missing' }, 50123), { saved: 50123, written: true, conflict: false });
    assert.equal(fs.readFileSync(file, 'utf8'), '50123');
    assert.equal(Number(fs.readFileSync(file, 'utf8')), 50123);

    const stamp = fs.statSync(file).mtimeMs;
    assert.deepEqual(recordPort(file, { state: 'saved', port: 50123 }, 50123), { saved: 50123, written: false, conflict: false });
    assert.equal(fs.statSync(file).mtimeMs, stamp, 'matching port is not rewritten');

    assert.deepEqual(recordPort(file, { state: 'saved', port: 50123 }, 50999), { saved: 50123, written: false, conflict: true });
    assert.equal(fs.readFileSync(file, 'utf8'), '50123', 'a conflict keeps the saved port');
    assert.equal(fs.statSync(file).mtimeMs, stamp, 'a conflict does not rewrite the file');

    // A readable but unusable file is repaired on the next launch.
    fs.writeFileSync(file, 'not json');
    assert.deepEqual(readSavedPort(file), { state: 'invalid' });
    assert.deepEqual(recordPort(file, { state: 'invalid' }, 50123), { saved: 50123, written: true, conflict: false });
    assert.deepEqual(readSavedPort(file), { state: 'saved', port: 50123 });
  } finally { cleanup(data); }
});

test('a quoted legacy port survives reloads and migration without being reset', () => {
  const data = scratch();
  try {
    const file = path.join(data, 'desktop-port.json');
    fs.writeFileSync(file, '"61939"');
    assert.deepEqual(readSavedPort(file), { state: 'saved', port: 61939 });
    // An upgrade may replace optional files around the data directory; the port
    // value itself stays authoritative and is never rewritten when it matches.
    fs.writeFileSync(path.join(data, 'environment.json'), '{}');
    assert.deepEqual(recordPort(file, readSavedPort(file), 61939), { saved: 61939, written: false, conflict: false });
    assert.equal(fs.readFileSync(file, 'utf8'), '"61939"');
    assert.deepEqual(readSavedPort(file), { state: 'saved', port: 61939 });
  } finally { cleanup(data); }
});

test('recordPort ignores an unusable bound port and returns write failures', () => {
  const data = scratch();
  try {
    const file = path.join(data, 'desktop-port.json');
    fs.writeFileSync(file, '7274');
    for (const bound of [0, -1, 70000, 2.5, Number.NaN]) {
      assert.deepEqual(recordPort(file, { state: 'saved', port: 7274 }, bound), { saved: 7274, written: false, conflict: false }, String(bound));
    }
    // A path whose parent is a regular file cannot be written: report, do not throw.
    const blocked = path.join(data, 'blocked');
    fs.writeFileSync(blocked, 'x');
    const recorded = recordPort(path.join(blocked, 'desktop-port.json'), { state: 'missing' }, 51000);
    assert.equal(recorded.written, false);
    assert.ok(recorded.error);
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
    assert.deepEqual(readSavedPort(file), { state: 'saved', port: 6001 });
    assert.deepEqual(fs.readdirSync(data), ['desktop-port.json']);
  } finally { cleanup(data); }
});

test('the origin survives an exit and an overwrite upgrade with a busy port', () => {
  // Mirrors desktop/main.ts: readSavedPort at start-up, the backend binds
  // PAPILOT_PORT or falls back to an OS port when it is busy
  // (src/server/start.ts), and keepPort persists through recordPort.
  const data = scratch();
  const file = portFile(data, { kind: 'native' });
  let saved = readSavedPort(file);
  const launch = (portFree: boolean) => {
    const bound = portFree ? (saved.state === 'saved' ? saved.port : 50123) : 50999;
    const recorded = recordPort(file, saved, bound);
    if (recorded.written) saved = { state: 'saved', port: bound };
    return { bound, conflict: recorded.conflict, persisted: readSavedPort(file) };
  };
  try {
    assert.deepEqual(launch(true), { bound: 50123, conflict: false, persisted: { state: 'saved', port: 50123 } });
    // Quitting writes nothing, so the next launch reads the same value.
    assert.deepEqual(launch(false), { bound: 50999, conflict: true, persisted: { state: 'saved', port: 50123 } });
    assert.deepEqual(launch(true), { bound: 50123, conflict: false, persisted: { state: 'saved', port: 50123 } });
  } finally { cleanup(data); }
});
