import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  findSensitiveTraceData,
  safeExecutableName,
  safeSpawnFlags,
  safeText,
  sanitizeTraceForOutput,
  spawnSpanMetadata,
} from '../scripts/e2e-tracing-privacy.mjs';

const FAKE_GITHUB_TOKEN = ['ghp', 'A'.repeat(24)].join('_');
const FAKE_PASSWORD = 'fixture-password-canary';
const FAKE_WINDOWS_PATH = String.raw`C:\Users\alice\AppData\Private\paper\main.tex`;
const FAKE_WINDOWS_FORWARD_PATH = 'D:/private/workspace/secret/notes.tex';
const FAKE_UNC_PATH = String.raw`\\fileserver\private-share\secret\paper.tex`;
const FAKE_UNIX_HOME_PATH = '/home/alice/.config/papilot/private-token.txt';
const FAKE_MAC_HOME_PATH = '/Users/alice/Library/Application Support/Papilot/secret.db';
const FAKE_TILDE_PATH = '~/.ssh/id_ed25519';
const FAKE_PRIVATE_URL = 'https://internal.example.invalid/private/paper?token=query-secret-canary';

const ALL_CANARIES = [
  FAKE_GITHUB_TOKEN,
  FAKE_PASSWORD,
  FAKE_WINDOWS_PATH,
  FAKE_WINDOWS_FORWARD_PATH,
  FAKE_UNC_PATH,
  FAKE_UNIX_HOME_PATH,
  FAKE_MAC_HOME_PATH,
  FAKE_TILDE_PATH,
  FAKE_PRIVATE_URL,
  'query-secret-canary',
  'alice',
  'private-share',
];

function assertNoCanaries(value: string, label: string) {
  for (const canary of ALL_CANARIES) {
    assert.ok(!value.includes(canary), `${label} leaked ${canary}`);
  }
}

test('safeText redacts tokens, passwords, paths and private URLs', () => {
  const samples = [
    `spawn ${FAKE_WINDOWS_PATH} ENOENT`,
    `open ${FAKE_WINDOWS_FORWARD_PATH}`,
    `read ${FAKE_UNC_PATH}`,
    `load ${FAKE_UNIX_HOME_PATH}`,
    `config ${FAKE_MAC_HOME_PATH}`,
    `key ${FAKE_TILDE_PATH}`,
    `fetch ${FAKE_PRIVATE_URL}`,
    `Authorization: Bearer ${FAKE_GITHUB_TOKEN}`,
    `--token=${FAKE_GITHUB_TOKEN} --password=${FAKE_PASSWORD}`,
    `password=${FAKE_PASSWORD}`,
    `error ${FAKE_PRIVATE_URL} from ${FAKE_WINDOWS_PATH} with token ${FAKE_GITHUB_TOKEN}`,
  ];
  for (const sample of samples) {
    const cleaned = safeText(new Error(sample).message);
    assertNoCanaries(cleaned, `safeText(${sample})`);
  }
  assert.equal(safeText(`open ${FAKE_WINDOWS_PATH}`), 'open <path>');
  assert.match(safeText(`failed ${FAKE_PRIVATE_URL}`), /<url>/);
  assert.match(safeText(`password=${FAKE_PASSWORD}`), /<redacted>/);
});

test('spawn metadata records only executable basename and allow-listed flag names', () => {
  const args = [
    '-outdir=C:\\Users\\alice\\secret\\build',
    '-jobname=main',
    '--token=ghp_secret',
    '--password',
    FAKE_PASSWORD,
    '--api-key=fixture',
    '--import',
    '/home/alice/loader.mjs',
    '-C',
    '/home/alice/paper',
    '--unknown-option=secret',
    'positional-secret',
  ];
  const metadata = spawnSpanMetadata('C:\\Users\\alice\\tools\\latexmk.cmd', args);
  assert.equal(metadata.name, 'spawn:latexmk.cmd');
  assert.deepEqual(metadata.attrs.flags, ['-outdir', '-jobname', '--import', '-C']);
  assert.deepEqual(safeSpawnFlags(args), ['-outdir', '-jobname', '--import', '-C']);
  assert.equal(safeExecutableName('/home/alice/bin/git'), 'git');
  const serialized = JSON.stringify(metadata);
  assert.ok(!serialized.includes('alice'));
  assert.ok(!serialized.includes('secret'));
  assert.ok(!serialized.includes('password'));
});

test('generated JSON never contains private data, including error paths', () => {
  const spans = [
    {
      name: 'spawn:latexmk.cmd',
      start: 1,
      dur: 2,
      attrs: spawnSpanMetadata(`C:\\Users\\alice\\token-${FAKE_PASSWORD}\\latexmk.cmd`, [
        `-outdir=${FAKE_WINDOWS_PATH}`,
        `--token=${FAKE_GITHUB_TOKEN}`,
        `--import=${FAKE_UNIX_HOME_PATH}`,
      ]).attrs,
    },
    {
      name: 'spawn failed',
      start: 3,
      dur: 4,
      attrs: {
        error: safeText(new Error(`spawn ${FAKE_WINDOWS_PATH} --password ${FAKE_PASSWORD} ENOENT`)),
        code: 'ENOENT',
      },
    },
    {
      name: 'builder.compileOnce',
      start: 5,
      dur: 6,
      attrs: {
        error: safeText(new Error(`request ${FAKE_PRIVATE_URL} failed reading ${FAKE_UNC_PATH} and ${FAKE_MAC_HOME_PATH}`)),
      },
    },
  ];
  const samples = ['/data/private/paper.tex', '/home/Alice Smith/private.tex', 'Cookie: a=one; second=hidden', '192.168.1.5', '10.1.2.3', '172.16.1.2'];
  for (const sample of samples) assert.ok(findSensitiveTraceData({ reason: sample }).length);
  const result = sanitizeTraceForOutput({
    failures: samples.map(reason => ({ reason, error: reason })),
    cache: { reason: 'build-cache' },
    schema: 1,
    spans,
    scenarios: {
      http: { runs: [{ requests: [{ endpoint: '/api/info', error: safeText(`GET ${FAKE_PRIVATE_URL} failed`) }] }] },
      browser: { available: false, reason: safeText(`launch ${FAKE_WINDOWS_PATH} failed`) },
      mcp: {
        local: { available: false, reason: safeText(`load ${FAKE_UNIX_HOME_PATH} failed`) },
        remote: { available: false, reason: safeText(`connect ${FAKE_PRIVATE_URL} failed`) },
      },
    },
    notes: ['Only span names, durations, counts and cache outcomes are recorded.'],
  });
  const serialized = JSON.stringify(result, null, 2);
  assertNoCanaries(serialized, 'generated trace JSON');
  assert.deepEqual(findSensitiveTraceData(serialized), []);
  assert.match(serialized, /"error":/);
  assert.equal(result.cache.reason, 'build-cache');
  for (const item of result.failures) assert.deepEqual(item, { reason: 'operation-failed', error: 'operation-failed' });

  const out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-trace-privacy-')), 'trace.json');
  try {
    fs.writeFileSync(out, serialized);
    const reread = fs.readFileSync(out, 'utf8');
    for (const sample of samples) assert.ok(!reread.includes(sample));
    assertNoCanaries(reread, 'written trace JSON');
    assert.deepEqual(findSensitiveTraceData(reread), []);
  } finally {
    fs.rmSync(path.dirname(out), { recursive: true, force: true });
  }
});

test('checked-in tracing baseline contains no private paths, URLs or tokens', () => {
  const baseline = fs.readFileSync(path.join(process.cwd(), 'docs', 'e2e-tracing-baseline.json'), 'utf8');
  assert.deepEqual(findSensitiveTraceData(baseline), []);
});
