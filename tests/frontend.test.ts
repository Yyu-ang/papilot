import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Fastify from 'fastify';
import compress from '@fastify/compress';
import { brotliCompressSync, gzipSync, gunzipSync } from 'node:zlib';
import { registerFrontend } from '../src/server/frontend.ts';

test('frontend rebuilds serve new assets without a restart and missing assets never return HTML', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-frontend-'));
  const app = Fastify();
  try {
    fs.mkdirSync(path.join(root, 'assets'));
    fs.writeFileSync(path.join(root, 'index.html'), '<html>old build</html>');
    fs.writeFileSync(path.join(root, 'assets/old.js'), 'export const version = 1;');
    app.get('/api/health', () => ({ ok: true }));
    await registerFrontend(app, root);
    await app.ready();
    fs.writeFileSync(path.join(root, 'index.html'), '<html>new build</html>');
    fs.writeFileSync(path.join(root, 'assets/new.js'), 'export const version = 2;');
    fs.unlinkSync(path.join(root, 'assets/old.js'));
    const asset = await app.inject('/assets/new.js');
    assert.equal(asset.statusCode, 200);
    assert.match(asset.headers['content-type']!, /javascript/);
    assert.match(asset.body, /version = 2/);
    for (const url of ['/assets/old.js', '/assets/missing.js?v=2', '/api/missing', '/review/missing']) {
      const missing = await app.inject(url);
      assert.equal(missing.statusCode, 404, url);
      assert.match(missing.headers['content-type']!, /json/);
    }
    assert.equal((await app.inject('/')).body, '<html>new build</html>');
    assert.equal((await app.inject('/workspace')).body, '<html>new build</html>');
    assert.deepEqual((await app.inject('/api/health')).json(), { ok: true });
  } finally { await app.close(); fs.rmSync(root, { recursive: true }); }
});

test('only static assets negotiate gzip and identity, including across rebuilds', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-gzip-'));
  const app = Fastify();
  const text = 'export const example = 1;';
  const url = '/assets/example.js';
  const headers = { 'accept-encoding': 'gzip, deflate' };
  try {
    fs.mkdirSync(path.join(root, 'assets'));
    fs.writeFileSync(path.join(root, url), text);
    fs.writeFileSync(path.join(root, url + '.gz'), gzipSync(text));
    fs.writeFileSync(path.join(root, 'index.html'), 'current');
    fs.writeFileSync(path.join(root, 'index.html.gz'), gzipSync('stale'));
    await app.register(compress);
    await registerFrontend(app, root);
    const compressed = await app.inject({ url, headers });
    assert.equal(compressed.statusCode, 200);
    assert.equal(compressed.headers['content-encoding'], 'gzip');
    assert.equal(gunzipSync(compressed.rawPayload).toString(), text);
    assert.match(compressed.headers['content-type']!, /javascript/);
    assert.match(compressed.headers['cache-control']!, /immutable/);
    assert.match(String(compressed.headers.vary), /accept-encoding/i);
    for (const value of ['identity', 'gzip;q=0', 'br']) {
      const plain = await app.inject({ url, headers: { 'accept-encoding': value } });
      assert.equal(plain.headers['content-encoding'], undefined);
      assert.equal(plain.body, text);
      assert.match(String(plain.headers.vary), /accept-encoding/i);
    }
    assert.equal((await app.inject({ url: '/index.html', headers })).body, 'current');
    const br = brotliCompressSync(text);
    fs.writeFileSync(path.join(root, url + '.br'), br);
    const preferred = await app.inject({ url, headers: { 'accept-encoding': 'gzip, deflate, br' } });
    assert.equal(preferred.headers['content-encoding'], 'br');
    assert.deepEqual(preferred.rawPayload, br);
    fs.unlinkSync(path.join(root, url + '.gz'));
    assert.equal((await app.inject({ url, headers })).body, text);
    assert.equal((await app.inject({ url: '/assets/missing.js', headers })).statusCode, 404);
  } finally { await app.close(); fs.rmSync(root, { recursive: true }); }
});
