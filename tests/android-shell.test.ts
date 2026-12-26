import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import Fastify from 'fastify';
import { guard } from '../src/server/access.ts';

test('health probe CORS is limited to the Android launcher origin', async () => {
  const app = Fastify();
  guard(app, {
    listener: { kind: 'local', port: 7274, publicOrigin: 'https://mini.example.ts.net:8443', owner: 'owner@example' },
    csrf: 'local-csrf',
  });
  app.get('/api/health', () => ({ ok: true, name: 'Papilot', version: '1.0.0' }));
  app.get('/api/state', () => ({ ok: true }));
  try {
    const launcher = await app.inject({
      url: '/api/health',
      headers: { host: '127.0.0.1:7274', origin: 'https://localhost' },
    });
    assert.equal(launcher.statusCode, 200);
    assert.equal(launcher.headers['access-control-allow-origin'], 'https://localhost');
    assert.equal(launcher.headers.vary, 'Origin');

    const otherOrigin = await app.inject({
      url: '/api/health',
      headers: { host: '127.0.0.1:7274', origin: 'https://evil.example' },
    });
    assert.equal(otherOrigin.statusCode, 403);
    assert.equal(otherOrigin.headers['access-control-allow-origin'], undefined);

    const otherApi = await app.inject({
      url: '/api/state',
      headers: { host: '127.0.0.1:7274', origin: 'https://localhost' },
    });
    assert.equal(otherApi.statusCode, 403);
    assert.equal(otherApi.headers['access-control-allow-origin'], undefined);

    const noOrigin = await app.inject({ url: '/api/health', headers: { host: '127.0.0.1:7274' } });
    assert.equal(noOrigin.statusCode, 200);
    assert.equal(noOrigin.headers['access-control-allow-origin'], undefined);
  } finally {
    await app.close();
  }
});

test('launcher renders health results with textContent and syncs the native whitelist', () => {
  const html = fs.readFileSync('android-shell/www/index.html', 'utf8');
  assert.match(html, /function showResult\(/);
  assert.match(html, /strong\.textContent = title/);
  assert.match(html, /span\.textContent = detail/);
  assert.doesNotMatch(html, /resultEl\.innerHTML\s*=\s*ICONS/);
  assert.match(html, /type:\s*'syncServers'/);
  assert.match(html, /PapilotShell\.postMessage/);
  assert.doesNotMatch(html, /registerServer/);
  assert.doesNotMatch(html, /192\.168\.1\.20/);
});

test('Android workflow uses Node 24 and runs on pull requests', () => {
  const workflow = fs.readFileSync('.github/workflows/android.yml', 'utf8');
  assert.match(workflow, /node-version:\s*24/);
  assert.match(workflow, /pull_request:/);
  assert.match(workflow, /testDebugUnitTest assembleDebug/);
});