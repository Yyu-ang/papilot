import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { crc32, deflateSync, inflateSync } from 'node:zlib';
import { execFileSync } from 'node:child_process';
import { PDFDocument, rgb } from 'pdf-lib';
import type { Store } from '../src/server/store.ts';
import type { Workspace } from '../src/server/workspace.ts';
import { Manuscripts } from '../src/server/manuscript.ts';
import { RemoteMcpService, type SerialGit } from '../src/server/remote-mcp.ts';
import { EdgeLink, type EdgeLinkSocket } from '../src/server/edge-link.ts';

// 2x2 orange JPEG.
const TINY_JPEG = Buffer.from('/9j/4AAQSkZJRgABAQEAYABgAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAACAAIDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwDraKKK/KD7Q//Z', 'base64');

function makePng(width: number, height: number, [r, g, b]: [number, number, number]) {
  const chunk = (name: string, data: Buffer) => {
    const out = Buffer.allocUnsafe(12 + data.length);
    out.writeUInt32BE(data.length);
    out.write(name, 4, 'ascii');
    data.copy(out, 8);
    out.writeUInt32BE(crc32(out.subarray(4, -4)), out.length - 4);
    return out;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 2;
  const row = Buffer.alloc(1 + width * 3);
  for (let x = 0; x < width; x += 1) { row[1 + x * 3] = r; row[2 + x * 3] = g; row[3 + x * 3] = b; }
  const body = Buffer.concat(Array.from({ length: height }, () => row));
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header), chunk('IDAT', deflateSync(body)), chunk('IEND', Buffer.alloc(0))]);
}

function pngPixel(base64: string, width: number, x: number, y: number) {
  const png = Buffer.from(base64, 'base64');
  const idat: Buffer[] = [];
  for (let offset = 8; offset + 8 <= png.length;) {
    const length = png.readUInt32BE(offset), type = png.toString('ascii', offset + 4, offset + 8);
    if (type === 'IDAT') idat.push(png.subarray(offset + 8, offset + 8 + length));
    offset += 12 + length;
  }
  const raw = inflateSync(Buffer.concat(idat));
  const at = y * (width * 3 + 1) + 1 + x * 3;
  return [raw[at], raw[at + 1], raw[at + 2]];
}

async function twoPagePdf(file: string) {
  const document = await PDFDocument.create();
  const first = document.addPage([200, 100]);
  first.drawRectangle({ x: 0, y: 0, width: 200, height: 100, color: rgb(1, 0, 0) });
  const second = document.addPage([200, 100]);
  second.drawRectangle({ x: 0, y: 0, width: 200, height: 100, color: rgb(0, 1, 0) });
  second.drawRectangle({ x: 100, y: 0, width: 100, height: 100, color: rgb(1, 1, 1) });
  const bytes = await document.save();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, bytes);
}

async function largePagePdf(file: string) {
  const document = await PDFDocument.create();
  const page = document.addPage([800, 600]);
  page.drawRectangle({ x: 0, y: 0, width: 800, height: 600, color: rgb(0.2, 0.4, 0.8) });
  fs.writeFileSync(file, await document.save());
}

function temporaryProject() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-figure-'));
  const project = path.join(root, 'paper');
  fs.mkdirSync(project, { recursive: true });
  return { root, project };
}

const sessionFor = (projectIds: string[]) => ({
  id: 's', label: 't', projectIds, createdAt: Date.now(), expiresAt: Date.now() + 60_000, lastUsedAt: null,
});

function serviceFor(projectPath: string, manuscripts: Manuscripts = {} as Manuscripts) {
  const store = {
    projects: () => [{ id: 'paper-1', name: 'Paper', path: projectPath }],
    project: (id: string) => { if (id !== 'paper-1') throw new Error('No such project.'); return { id, name: 'Paper', path: projectPath }; },
    annotations: () => [],
  } as unknown as Store;
  const workspace = { exclusiveCommit: (async (_id: string, run: () => Promise<unknown>) => run()) } as unknown as Workspace;
  return new RemoteMcpService({
    store, workspace, manuscripts,
    serialGit: (async (_id: string, run: () => Promise<unknown>) => run()) as unknown as SerialGit,
    version: 'test',
  });
}

const imageOf = (result: any) => result.content.find((item: any) => item.type === 'image');

test('figure_preview renders the requested PDF page, crops it and downsamples large renders', async () => {
  const { root, project } = temporaryProject();
  try {
    const file = path.join(project, '图 件', '图 1 曲线.pdf');
    await twoPagePdf(file);
    await largePagePdf(path.join(project, 'large.pdf'));
    const service = serviceFor(project), session = sessionFor(['paper-1']);

    const first: any = await service.call(session, 'figure_preview', { projectId: 'paper-1', file: '图 件/图 1 曲线.pdf', page: 1, dpi: 72 });
    assert.equal(first.structuredContent.mimeType, 'image/png');
    assert.equal(first.structuredContent.source, 'file');
    assert.equal(first.structuredContent.file, '图 件/图 1 曲线.pdf');
    assert.equal(first.structuredContent.page, 1);
    assert.deepEqual(JSON.parse(first.content[0].text), first.structuredContent);
    const firstImage = imageOf(first);
    assert.equal(firstImage.mimeType, 'image/png');
    assert.equal(firstImage.data, first.content[1].data);
    const firstMeta = JSON.parse(first.content[0].text);
    assert.equal(firstMeta.width, 200);
    assert.equal(firstMeta.height, 100);
    assert.deepEqual(pngPixel(firstImage.data, 200, 10, 10), [255, 0, 0]);

    const second: any = await service.call(session, 'figure_preview', { projectId: 'paper-1', file: '图 件/图 1 曲线.pdf', page: 2, dpi: 72 });
    const secondMeta = second.structuredContent;
    assert.equal(secondMeta.page, 2);
    assert.deepEqual(pngPixel(imageOf(second).data, secondMeta.width, 10, 10), [0, 255, 0]);
    assert.deepEqual(pngPixel(imageOf(second).data, secondMeta.width, 190, 10), [255, 255, 255]);

    const cropped: any = await service.call(session, 'figure_preview', { projectId: 'paper-1', file: '图 件/图 1 曲线.pdf', page: 2, dpi: 72, crop: [0, 0, 0.5, 1] });
    assert.deepEqual(cropped.structuredContent.crop, [0, 0, 0.5, 1]);
    assert.equal(cropped.structuredContent.width, 100);
    assert.equal(cropped.structuredContent.height, 100);
    assert.deepEqual(pngPixel(imageOf(cropped).data, 100, 5, 5), [0, 255, 0]);

    const downsampled: any = await service.call(session, 'figure_preview', { projectId: 'paper-1', file: 'large.pdf', dpi: 300 });
    assert.equal(downsampled.structuredContent.downsampled, true);
    assert.equal(downsampled.structuredContent.width, 2048);
    assert.equal(downsampled.structuredContent.height, 1536);
    assert.ok(downsampled.structuredContent.dpi < 300);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('figure_preview reports PDF page, dpi and crop errors with a cause and next step', async () => {
  const { root, project } = temporaryProject();
  try {
    await twoPagePdf(path.join(project, 'two.pdf'));
    const service = serviceFor(project), session = sessionFor(['paper-1']);
    const outOfRange = await service.handle(session, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'figure_preview', arguments: { projectId: 'paper-1', file: 'two.pdf', page: 3 } } });
    const outText = (outOfRange.body as any).result.content[0].text;
    assert.equal((outOfRange.body as any).result.isError, true);
    assert.match(outText, /could not complete figure_preview at step "preview figure": Page 3 is not in the PDF; it has 2 pages\./);
    assert.match(outText, /Next: Pass page from 1 to 2\./);
    const badDpi = await service.handle(session, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'figure_preview', arguments: { projectId: 'paper-1', file: 'two.pdf', dpi: 500 } } });
    assert.match((badDpi.body as any).result.content[0].text, /dpi must be a number from 36 to 300/);
    const badCrop = await service.handle(session, { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'figure_preview', arguments: { projectId: 'paper-1', file: 'two.pdf', crop: [0.8, 0, 0.2, 1] } } });
    assert.match((badCrop.body as any).result.content[0].text, /crop must satisfy left < right and top < bottom/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('figure_preview returns PNG, JPEG and SVG image content and enforces size limits', async () => {
  const { root, project } = temporaryProject();
  try {
    fs.writeFileSync(path.join(project, '图 1 曲线.png'), makePng(6, 4, [30, 64, 175]));
    fs.mkdirSync(path.join(project, 'figures'));
    fs.writeFileSync(path.join(project, 'figures', 'photo.jpg'), TINY_JPEG);
    fs.writeFileSync(path.join(project, 'figures', 'diagram.svg'), '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="80" viewBox="0 0 120 80"><rect width="120" height="80" fill="#1d4ed8"/><circle cx="60" cy="40" r="20" fill="#f59e0b"/></svg>');
    const service = serviceFor(project), session = sessionFor(['paper-1']);

    const png: any = await service.call(session, 'figure_preview', { projectId: 'paper-1', file: '图 1 曲线.png' });
    assert.equal(png.structuredContent.mimeType, 'image/png');
    assert.equal(png.structuredContent.width, 6);
    assert.equal(png.structuredContent.height, 4);
    assert.deepEqual(pngPixel(imageOf(png).data, 6, 1, 1), [30, 64, 175]);
    assert.equal(imageOf(png).mimeType, 'image/png');

    const jpeg: any = await service.call(session, 'figure_preview', { projectId: 'paper-1', file: 'figures/photo.jpg' });
    assert.equal(jpeg.structuredContent.mimeType, 'image/jpeg');
    assert.equal(jpeg.structuredContent.width, 2);
    assert.equal(jpeg.structuredContent.height, 2);
    assert.equal(imageOf(jpeg).mimeType, 'image/jpeg');
    assert.equal(imageOf(jpeg).data, TINY_JPEG.toString('base64'));

    const svg: any = await service.call(session, 'figure_preview', { projectId: 'paper-1', file: 'figures/diagram.svg' });
    assert.equal(svg.structuredContent.mimeType, 'image/svg+xml');
    assert.equal(svg.structuredContent.width, 120);
    assert.equal(svg.structuredContent.height, 80);
    assert.match(svg.structuredContent.note, /image\/svg\+xml/);
    assert.equal(imageOf(svg).mimeType, 'image/svg+xml');
    assert.match(Buffer.from(imageOf(svg).data, 'base64').toString('utf8'), /<circle cx="60" cy="40" r="20"/);

    const pngOptions = await service.handle(session, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'figure_preview', arguments: { projectId: 'paper-1', file: '图 1 曲线.png', crop: [0, 0, 0.5, 0.5] } } });
    assert.match((pngOptions.body as any).result.content[0].text, /page, dpi and crop apply only to PDF files/);

    fs.writeFileSync(path.join(project, 'wide.png'), makePng(2049, 2, [10, 20, 30]));
    const wide = await service.handle(session, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'figure_preview', arguments: { projectId: 'paper-1', file: 'wide.png' } } });
    assert.match((wide.body as any).result.content[0].text, /2049×2 pixels, above the 2048-pixel limit/);
    assert.match((wide.body as any).result.content[0].text, /Next: Resize the image to at most 2048 pixels/);

    fs.writeFileSync(path.join(project, 'huge.svg'), `<svg xmlns="http://www.w3.org/2000/svg">${' '.repeat(3_600_000)}</svg>`);
    const huge = await service.handle(session, { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'figure_preview', arguments: { projectId: 'paper-1', file: 'huge.svg' } } });
    assert.match((huge.body as any).result.content[0].text, /above the 3\.5 MB limit/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('figure_preview rejects paths outside the project, missing files and symlink escapes', async () => {
  const { root, project } = temporaryProject();
  try {
    fs.writeFileSync(path.join(root, 'outside.png'), makePng(2, 2, [1, 2, 3]));
    fs.mkdirSync(path.join(root, 'outside-dir'));
    fs.writeFileSync(path.join(root, 'outside-dir', 'secret.png'), makePng(2, 2, [4, 5, 6]));
    fs.symlinkSync(path.join(root, 'outside-dir'), path.join(project, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
    const service = serviceFor(project), session = sessionFor(['paper-1']);

    const traverse = await service.handle(session, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'figure_preview', arguments: { projectId: 'paper-1', file: '../outside.png' } } });
    assert.match((traverse.body as any).result.content[0].text, /Path escapes the project root: \.\.\/outside\.png/);
    assert.match((traverse.body as any).result.content[0].text, /Next: Pass a path relative to the project root that stays inside the project\./);

    const absolute = await service.handle(session, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'figure_preview', arguments: { projectId: 'paper-1', file: path.join(root, 'outside.png') } } });
    assert.match((absolute.body as any).result.content[0].text, /Absolute paths are not allowed/);

    const symlink = await service.handle(session, { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'figure_preview', arguments: { projectId: 'paper-1', file: 'linked/secret.png' } } });
    assert.match((symlink.body as any).result.content[0].text, /Path escapes the project root through a symlink: linked\/secret\.png/);
    assert.ok(!(symlink.body as any).result.content[0].text.includes(root), 'the error does not expose an absolute path');

    const missing = await service.handle(session, { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'figure_preview', arguments: { projectId: 'paper-1', file: 'missing.png' } } });
    assert.match((missing.body as any).result.content[0].text, /Path does not exist: missing\.png/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('figure_preview locates the compiled manuscript PDF and selects the requested page', async () => {
  const { root, project } = temporaryProject();
  try {
    const pdf = path.join(root, 'compiled.pdf');
    await twoPagePdf(pdf);
    const seen: { session?: string; root?: string; rebuild?: boolean; key?: string } = {};
    const manuscripts = {
      session: (projectId: string, document?: string) => { seen.session = `${projectId}:${document ?? 'default'}`; return seen.session; },
      state: async (sessionId: string, projectRoot: string, rebuild: boolean) => {
        seen.root = projectRoot; seen.rebuild = rebuild;
        return { git: {}, build: { key: sessionId.includes(':paper.tex') ? 'build-key-1' : null, status: 'ready' } };
      },
      pdf: (projectId: string, key: string) => { seen.key = key; return pdf; },
    } as unknown as Manuscripts;
    const service = serviceFor(project, manuscripts), session = sessionFor(['paper-1']);

    const page: any = await service.call(session, 'figure_preview', { projectId: 'paper-1', document: 'paper.tex', page: 2, dpi: 72 });
    assert.equal(page.structuredContent.source, 'compiled');
    assert.equal(page.structuredContent.buildKey, 'build-key-1');
    assert.equal(page.structuredContent.document, 'paper.tex');
    assert.equal(page.structuredContent.page, 2);
    assert.equal(page.structuredContent.file, undefined);
    assert.equal(seen.session, 'paper-1:paper.tex');
    assert.equal(seen.root, project);
    assert.equal(seen.rebuild, false);
    assert.equal(seen.key, 'build-key-1');
    assert.deepEqual(pngPixel(imageOf(page).data, page.structuredContent.width, 10, 10), [0, 255, 0]);

    const uncompiled = await service.handle(session, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'figure_preview', arguments: { projectId: 'paper-1' } } });
    const text = (uncompiled.body as any).result.content[0].text;
    assert.match(text, /at step "preview figure": The paper has no compiled PDF yet\./);
    assert.match(text, /Next: Run compile first, then call figure_preview again\./);

    const both = await service.handle(session, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'figure_preview', arguments: { projectId: 'paper-1', file: 'x.pdf', document: 'paper.tex' } } });
    assert.match((both.body as any).result.content[0].text, /Pass either file or document, not both/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

const hasLatex = (() => {
  try { execFileSync('pdflatex', ['--version'], { stdio: 'ignore' }); execFileSync('latexmk', ['--version'], { stdio: 'ignore' }); return true; } catch { return false; }
})();

test('figure_preview previews a page of a real compiled manuscript', { skip: !hasLatex && 'needs TeX and latexmk', timeout: 120_000 }, async () => {
  const { root, project } = temporaryProject();
  const manuscripts = new Manuscripts();
  try {
    fs.writeFileSync(path.join(project, 'main.tex'), '\\documentclass{article}\n\\begin{document}\nFirst page.\n\\newpage\nSecond page.\n\\end{document}\n');
    const git = (...args: string[]) => execFileSync('git', ['-C', project, ...args], { stdio: 'ignore' });
    git('init', '-q'); git('add', '.'); git('-c', 'user.name=Test', '-c', 'user.email=test@localhost', 'commit', '-qm', 'Paper');
    let build: any;
    for (let attempt = 0; attempt < 400; attempt += 1) {
      ({ build } = await manuscripts.state('paper-1', project, false));
      if (build.status === 'ready' && build.key) break;
      if (attempt === 0) await manuscripts.state('paper-1', project, true);
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.equal(build?.status, 'ready', build?.error);
    assert.ok(build?.key, 'the paper compiled');
    const service = serviceFor(project, manuscripts), session = sessionFor(['paper-1']);
    const result: any = await service.call(session, 'figure_preview', { projectId: 'paper-1', page: 2, dpi: 72 });
    assert.equal(result.structuredContent.source, 'compiled');
    assert.equal(result.structuredContent.buildKey, build.key);
    assert.equal(result.structuredContent.page, 2);
    assert.equal(result.structuredContent.mimeType, 'image/png');
    assert.ok(result.structuredContent.width > 0 && result.structuredContent.height > 0);
    assert.ok(imageOf(result).data.length > 100);
  } finally {
    manuscripts.forgetProject('paper-1');
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('figure_preview image content passes through local handle() and the Edge link', async () => {
  const { root, project } = temporaryProject();
  try {
    fs.writeFileSync(path.join(project, '图 1 曲线.png'), makePng(5, 3, [220, 38, 38]));
    const service = serviceFor(project), session = sessionFor(['paper-1']);

    const listed = await service.handle(session, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
    const tool = (listed.body as any).result.tools.find((item: any) => item.name === 'figure_preview');
    assert.ok(tool, 'tools/list exposes figure_preview');
    assert.match(tool.description, /normalized 0-1 fractions/);
    assert.match(tool.description, /1-based/);
    assert.deepEqual(tool.inputSchema.required, ['projectId']);

    const handled = await service.handle(session, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'figure_preview', arguments: { projectId: 'paper-1', file: '图 1 曲线.png' } } });
    const result = (handled.body as any).result;
    assert.equal(result.isError, false);
    assert.ok(Array.isArray(result.content));
    assert.equal(result.content[0].type, 'text');
    const image = result.content.find((item: any) => item.type === 'image');
    assert.equal(image.mimeType, 'image/png');
    assert.equal(image.data, makePng(5, 3, [220, 38, 38]).toString('base64'));
    assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent);

    const sent: any[] = [];
    const listeners = new Map<string, (event: never) => void>();
    const socket: EdgeLinkSocket = {
      send: data => sent.push(JSON.parse(data)),
      close: () => listeners.get('close')?.({ code: 1000 } as never),
      addEventListener: (type, listener) => { listeners.set(type, listener); },
    };
    const identity = {
      version: 1 as const, edgeOrigin: 'https://edge.example', deviceId: 'dev_1', workstationId: 'dev_1',
      credentialId: 'cred_1', deviceSecret: 'devsec_test', publicKey: 'x', publicKeyFingerprint: 'y',
      privateKeyPem: '', publicKeyBound: true, name: 'office', enrolledAt: 1,
    };
    const link = new EdgeLink({
      identity: () => identity,
      workspaceRootIds: () => ['paper-1'],
      service: { call: (s, tool, args) => service.call(s, tool, args), tools: () => service.tools() },
      version: 'test',
      socketFactory: () => socket,
      heartbeatMs: 60_000,
    });
    link.start();
    listeners.get('open')?.({} as never);
    listeners.get('message')?.({ data: JSON.stringify({ protocol_version: 1, kind: 'tool_request', request_id: 'r1', operation: 'figure_preview', arguments: { projectId: 'paper-1', file: '图 1 曲线.png' }, connector_id: 'conn_1' }) } as never);
    for (let attempt = 0; attempt < 100 && !sent.some(frame => frame.kind === 'tool_result'); attempt += 1) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    link.stop();
    const frame = sent.find(item => item.kind === 'tool_result');
    assert.ok(frame, 'the Edge link sends a tool_result');
    assert.equal(frame.request_id, 'r1');
    assert.ok(Array.isArray(frame.result.content));
    const edgeImage = frame.result.content.find((item: any) => item.type === 'image');
    assert.equal(edgeImage.mimeType, 'image/png');
    assert.equal(edgeImage.data, image.data);
    assert.deepEqual(frame.result.structuredContent, result.structuredContent);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
