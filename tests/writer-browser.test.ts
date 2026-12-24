import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { validateToolArguments } from '@mariozechner/pi-ai';
import { BrowserBridgeServer } from '../desktop/browser/bridge.ts';
import { BROWSER_OPERATIONS as DESKTOP_BROWSER_OPERATIONS, type BrowserOperationResult } from '../desktop/browser/protocol.ts';
import {
  BROWSER_OPERATIONS as SERVER_BROWSER_OPERATIONS,
  desktopBrowserConfig,
  formatBrowserFailure,
  formatBrowserSuccess,
  isDesktopBrowserAvailable,
  readDesktopBrowserDownload,
  releaseDesktopBrowserTurn,
  runDesktopBrowserOperation,
} from '../src/server/writer/browser-client.ts';
import { writerTools, type ToolHost } from '../src/server/writer/tools.ts';
import { WriterAgent, toolItem } from '../src/server/writer/agent.ts';

function minimalHost(cwd: string, options: { mode?: 'paper' | 'read-only'; browser?: ToolHost['browser'] } = {}): ToolHost {
  return {
    cwd,
    mode: () => options.mode ?? 'paper',
    approve: async () => true,
    ask: async () => [],
    papilot: async () => ({ success: true, text: '' }),
    lastBuild: () => null,
    recordBuild: () => {},
    chore: () => null,
    enterChore: async () => false,
    exitChore: () => {},
    ...(options.browser ? { browser: options.browser } : {}),
  };
}

function rawHttpRequest(options: {
  port: number;
  method: string;
  path: string;
  headers?: Record<string, string>;
  body?: string;
}): Promise<{ status: number; json: any }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: options.port,
        method: options.method,
        path: options.path,
        headers: options.headers,
      },
      res => {
        const chunks: Buffer[] = [];
        res.on('data', c => chunks.push(typeof c === 'string' ? Buffer.from(c) : c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          resolve({ status: res.statusCode ?? 0, json: text ? JSON.parse(text) : null });
        });
      },
    );
    req.on('error', reject);
    if (options.body) req.write(options.body);
    req.end();
  });
}

test('desktopBrowserConfig validates loopback URL and token and degrades cleanly when absent', () => {
  assert.deepEqual([...SERVER_BROWSER_OPERATIONS], [...DESKTOP_BROWSER_OPERATIONS]);
  const clientSource = fs.readFileSync(new URL('../src/server/writer/browser-client.ts', import.meta.url), 'utf8');
  assert.doesNotMatch(clientSource, /from\s+['"][^'"]*desktop\//, 'src/server/ must not import from desktop/ at runtime');
  assert.equal(desktopBrowserConfig({}), null);
  assert.equal(isDesktopBrowserAvailable({}), false);
  assert.equal(desktopBrowserConfig({ PAPILOT_BROWSER_BRIDGE_URL: 'https://127.0.0.1:4321', PAPILOT_BROWSER_BRIDGE_TOKEN: 'abc' }), null);
  assert.equal(desktopBrowserConfig({ PAPILOT_BROWSER_BRIDGE_URL: 'http://example.com:4321', PAPILOT_BROWSER_BRIDGE_TOKEN: 'abc' }), null);
  assert.deepEqual(
    desktopBrowserConfig({ PAPILOT_BROWSER_BRIDGE_URL: 'http://127.0.0.1:4321/ignored', PAPILOT_BROWSER_BRIDGE_TOKEN: 'secret' }),
    { url: 'http://127.0.0.1:4321', token: 'secret' },
  );
});

test('writerTools omits browser when unavailable and registers unified browser tool in paper and read-only modes', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-writer-browser-tools-'));
  try {
    const withoutBrowser = writerTools(minimalHost(dir));
    assert.equal(withoutBrowser.some(t => t.name === 'browser'), false);

    const stubBrowser: ToolHost['browser'] = async () => ({
      ok: true,
      operation: 'get_state',
      data: { projectId: 'p1', activeTabId: null, tabs: [] },
    });

    const paperMode = writerTools(minimalHost(dir, { mode: 'paper', browser: stubBrowser }));
    const readOnlyMode = writerTools(minimalHost(dir, { mode: 'read-only', browser: stubBrowser }));
    const tool = paperMode.find(t => t.name === 'browser');
    assert.ok(tool);
    assert.equal(readOnlyMode.some(t => t.name === 'browser'), true);

    const validated = validateToolArguments(tool as any, {
      id: 'call-1',
      name: 'browser',
      arguments: { operation: 'navigate', url: 'https://arxiv.org/' },
    } as any);
    assert.deepEqual(validated, { operation: 'navigate', url: 'https://arxiv.org/' });

    assert.deepEqual(toolItem('call-1', 'browser', { operation: 'navigate', url: 'https://arxiv.org/' }), {
      id: 'call-1',
      type: 'toolCall',
      text: 'Browser navigate https://arxiv.org/',
      status: 'inProgress',
      kind: 'web',
      target: 'navigate https://arxiv.org/',
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('formatBrowserSuccess and formatBrowserFailure format snapshots, images, dialogs, and takeover cleanly', () => {
  const textOut = formatBrowserSuccess({
    ok: true,
    operation: 'text_snapshot',
    tabId: 'tab-1',
    data: {
      snapshotId: 'txt-1',
      url: 'https://arxiv.org/abs/1706.03762',
      title: 'Attention Is All You Need',
      scope: 'document',
      blocks: [{ id: 'b1', kind: 'heading', text: 'Abstract', part: 1, continued: false }],
      total: 1,
      nextCursor: null,
      truncated: false,
      scanTruncated: false,
    },
    pendingDialogs: [{
      dialogId: 'dlg-1',
      projectId: 'p1',
      tabId: 'tab-1',
      kind: 'confirm',
      origin: 'https://arxiv.org',
      message: 'Continue?',
      openedAt: 1,
    }],
    notices: ['File picker cancelled.'],
  });
  assert.match(textOut.text, /Attention Is All You Need/);
  assert.match(textOut.text, /\[heading\] Abstract/);
  assert.match(textOut.text, /Pending dialogs/);
  assert.match(textOut.text, /File picker cancelled/);

  const elementsOut = formatBrowserSuccess({
    ok: true,
    operation: 'elements_snapshot',
    tabId: 'tab-1',
    data: {
      snapshotId: 'el-1',
      url: 'https://openreview.net/',
      title: 'OpenReview',
      scope: 'viewport',
      elements: [{
        ref: 'e1',
        role: 'button',
        name: 'Sign In',
        inViewport: true,
        bounds: { x: 10, y: 10, width: 80, height: 30 },
      }],
      total: 1,
      nextCursor: null,
      truncated: false,
      scanTruncated: false,
    },
  });
  assert.match(elementsOut.text, /e1 \[button\] "Sign In"/);

  const visualOut = formatBrowserSuccess({
    ok: true,
    operation: 'visual_snapshot',
    tabId: 'tab-1',
    data: { snapshotId: 'vis-1', width: 800, height: 600 },
    image: { mimeType: 'image/png', data: 'iVBORw0KGgo=', width: 800, height: 600 },
  });
  assert.equal(visualOut.image?.mimeType, 'image/png');
  assert.equal(visualOut.image?.data, 'iVBORw0KGgo=');

  const errText = formatBrowserFailure({
    ok: false,
    operation: 'element_click',
    code: 'BROWSER_USER_TAKEOVER',
    message: 'User took over.',
  });
  assert.equal(errText, '[BROWSER_USER_TAKEOVER] User took over.');
});

test('BrowserBridgeServer enforces auth/origin/host/size checks and handles run + turn-end over loopback', async () => {
  const calls: Array<{ projectId: string; turnId: string; request: unknown }> = [];
  const released: string[] = [];
  const bridge = new BrowserBridgeServer({
    run: async (projectId, turnId, request) => {
      calls.push({ projectId, turnId, request });
      return {
        ok: true,
        operation: 'get_state',
        data: { projectId, activeTabId: 'tab-1', tabs: [] },
      };
    },
    releaseTurn: turnId => { released.push(turnId); },
    readDownload: (projectId, downloadId) => {
      if (projectId === 'proj-1' && downloadId === 'dl-pdf-1') {
        return {
          filename: 'Linear Logic (1987).pdf',
          url: 'https://dl.acm.org/doi/pdf/10.1145/12345',
          data: Buffer.from('%PDF-1.7\nhello institutional pdf\n%%EOF'),
        };
      }
      if (projectId === 'proj-1' && downloadId === 'dl-hostile-headers') {
        return {
          filename: `bad\uD800name_${'x'.repeat(400)}.pdf`,
          url: `data:application/pdf;base64,${'A'.repeat(25_000)}`,
          data: Buffer.from('%PDF-1.7\nsafe bytes\n%%EOF'),
        };
      }
      return null;
    },
  });

  try {
    const endpoint = await bridge.start();
    const port = Number(new URL(endpoint.url).port);

    // Reject missing auth
    const unauth = await rawHttpRequest({ port, method: 'POST', path: '/browser/run', body: '{}' });
    assert.equal(unauth.status, 401);

    // Reject cross-origin requests (including empty Origin header) even with valid token
    const crossOrigin = await rawHttpRequest({
      port,
      method: 'POST',
      path: '/browser/run',
      headers: { Authorization: `Bearer ${endpoint.token}`, Origin: 'https://evil.example' },
      body: '{}',
    });
    assert.equal(crossOrigin.status, 403);

    const emptyOrigin = await rawHttpRequest({
      port,
      method: 'POST',
      path: '/browser/run',
      headers: { Authorization: `Bearer ${endpoint.token}`, Origin: '' },
      body: '{}',
    });
    assert.equal(emptyOrigin.status, 403);

    // Reject spoofed Host header
    const badHost = await rawHttpRequest({
      port,
      method: 'POST',
      path: '/browser/run',
      headers: { Host: 'evil.example', Authorization: `Bearer ${endpoint.token}` },
      body: '{}',
    });
    assert.equal(badHost.status, 403);

    // Reject oversized request (> 256 KiB)
    const tooLarge = await rawHttpRequest({
      port,
      method: 'POST',
      path: '/browser/run',
      headers: { Authorization: `Bearer ${endpoint.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ data: 'x'.repeat(270 * 1024) }),
    });
    assert.equal(tooLarge.status, 413);

    // Valid run + turn-end via loopback client
    const res = await runDesktopBrowserOperation(endpoint, 'proj-1', 'turn-42', { operation: 'get_state' });
    assert.equal(res.ok, true);
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0], { projectId: 'proj-1', turnId: 'turn-42', request: { operation: 'get_state' } });

    await releaseDesktopBrowserTurn(endpoint, 'turn-42');
    assert.deepEqual(released, ['turn-42']);

    // Verified PDF download read over loopback bridge (project-scoped, raw binary PDF)
    const pdfRes = await readDesktopBrowserDownload(endpoint, 'proj-1', 'dl-pdf-1');
    assert.equal(pdfRes.filename, 'Linear Logic (1987).pdf');
    assert.equal(pdfRes.url, 'https://dl.acm.org/doi/pdf/10.1145/12345');
    assert.equal(Buffer.from(pdfRes.bytes).toString('utf8'), '%PDF-1.7\nhello institutional pdf\n%%EOF');

    // Oversized data: URL and lone UTF-16 surrogates in filename do not overflow headers or throw URIError
    const hostileRes = await readDesktopBrowserDownload(endpoint, 'proj-1', 'dl-hostile-headers');
    assert.equal(hostileRes.url, '');
    assert.ok(hostileRes.filename.length <= 256);
    assert.equal(Buffer.from(hostileRes.bytes).toString('utf8'), '%PDF-1.7\nsafe bytes\n%%EOF');

    // Missing fields return 400; aborted client rejects cleanly
    const missingFields = await rawHttpRequest({
      port,
      method: 'POST',
      path: '/browser/read-download',
      headers: { Authorization: `Bearer ${endpoint.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ projectId: 'proj-1' }),
    });
    assert.equal(missingFields.status, 400);

    const aborted = new AbortController();
    aborted.abort();
    await assert.rejects(
      readDesktopBrowserDownload(endpoint, 'proj-1', 'dl-pdf-1', aborted.signal),
      /aborted/,
    );

    // Wrong project or unknown downloadId returns clear 404 error
    await assert.rejects(
      readDesktopBrowserDownload(endpoint, 'other-proj', 'dl-pdf-1'),
      /No completed PDF download/,
    );
  } finally {
    bridge.close();
  }

  // Bridge without readDownload handler returns 501
  const noDownloadBridge = new BrowserBridgeServer({
    run: async () => ({ ok: true, operation: 'get_state', data: {} }),
    releaseTurn: () => {},
  });
  try {
    const ep = await noDownloadBridge.start();
    const res = await rawHttpRequest({
      port: Number(new URL(ep.url).port),
      method: 'POST',
      path: '/browser/read-download',
      headers: { Authorization: `Bearer ${ep.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ projectId: 'proj-1', downloadId: 'dl-1' }),
    });
    assert.equal(res.status, 501);
  } finally {
    noDownloadBridge.close();
  }
});

test('WriterAgent executes unified browser tool over bridge with project scoping, inline images, and turn cleanup', async () => {
  const { AuthStorage } = await import('@mariozechner/pi-coding-agent');
  const { createAssistantMessageEventStream } = await import('@mariozechner/pi-ai');

  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-writer-browser-work-'));
  const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-writer-browser-state-'));
  fs.writeFileSync(path.join(workDir, 'main.tex'), '\\documentclass{article}\n\\begin{document}Hello\\end{document}\n');

  const seenRuns: Array<{ projectId: string; turnId: string; request: unknown }> = [];
  const seenTurnEnds: string[] = [];
  const bridge = new BrowserBridgeServer({
    run: async (projectId, turnId, request): Promise<BrowserOperationResult> => {
      seenRuns.push({ projectId, turnId, request });
      return {
        ok: true,
        operation: 'visual_snapshot',
        tabId: 'tab-9',
        data: { snapshotId: 'vis-9', url: 'https://arxiv.org/', title: 'arXiv', width: 640, height: 480 },
        image: { mimeType: 'image/png', data: 'iVBORw0KGgo=', width: 640, height: 480 },
      };
    },
    releaseTurn: turnId => { seenTurnEnds.push(turnId); },
  });

  const auth = AuthStorage.inMemory();
  auth.setRuntimeApiKey('mock-browser-provider', 'test-key');
  const observedToolLists: string[][] = [];
  const observedSystemPrompts: string[] = [];
  let callIndex = 0;

  try {
    const endpoint = await bridge.start();
    const agent = new WriterAgent({
      dir: agentDir,
      auth,
      env: {
        PAPILOT_BROWSER_BRIDGE_URL: endpoint.url,
        PAPILOT_BROWSER_BRIDGE_TOKEN: endpoint.token,
      },
      setup(registry) {
        registry.registerProvider('mock-browser-provider', {
          baseUrl: 'https://mock-browser.invalid/v1',
          apiKey: 'mock-browser-provider',
          api: 'mock-browser-test',
          models: [{
            id: 'mock-vision',
            name: 'Mock Vision',
            reasoning: false,
            input: ['text', 'image'],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow: 128000,
            maxTokens: 4096,
          }],
          streamSimple(model, context) {
            observedToolLists.push((context.tools || []).map(t => t.name));
            observedSystemPrompts.push(context.systemPrompt || '');
            const stream = createAssistantMessageEventStream();
            const step = ++callIndex;
            queueMicrotask(() => {
              if (step === 1) {
                const msg = {
                  role: 'assistant' as const,
                  content: [{
                    type: 'toolCall' as const,
                    id: 'tc-browser-1',
                    name: 'browser',
                    arguments: { operation: 'visual_snapshot' },
                  }],
                  api: model.api,
                  provider: model.provider,
                  model: model.id,
                  usage: { input: 50, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: 70, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
                  stopReason: 'toolUse' as const,
                  timestamp: Date.now(),
                };
                stream.push({ type: 'done', reason: 'toolUse', message: msg });
                stream.end();
                return;
              }
              const msg = {
                role: 'assistant' as const,
                content: [{ type: 'text' as const, text: 'Checked arXiv in the built-in browser.' }],
                api: model.api,
                provider: model.provider,
                model: model.id,
                usage: { input: 80, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: 100, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
                stopReason: 'stop' as const,
                timestamp: Date.now(),
              };
              stream.push({ type: 'done', reason: 'stop', message: msg });
              stream.end();
            });
            return stream;
          },
        });
      },
    });

    await agent.start();
    agent.on('request', req => {
      agent.respond(req.id, { success: false, contentItems: [{ type: 'text', text: '' }] });
    });

    const waitTurnDone = (turnId: string) => new Promise<{ status: string; error?: string }>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Turn timed out')), 15_000);
      const onNotification = (event: { method: string; params: any }) => {
        if (event.method === 'turn/completed' && event.params?.turn?.id === turnId) {
          clearTimeout(timer);
          agent.off('notification', onNotification);
          resolve({ status: event.params.turn.status, error: event.params.turn.error?.message });
        }
      };
      agent.on('notification', onNotification);
    });

    // 1. Project-scoped thread exposes `browser`, executes tool, and releases turn on completion.
    const started = await agent.request('thread/start', {
      cwd: workDir,
      projectId: 'proj-paper-1',
      model: 'mock-browser-provider/mock-vision',
      developerInstructions: 'Inspect the open page.',
    });
    const turn = await agent.request('turn/start', {
      threadId: started.thread.id,
      input: [{ type: 'text', text: 'Look at the open browser tab.' }],
    });
    const completed = await waitTurnDone(turn.turn.id);
    assert.equal(completed.status, 'completed', completed.error);
    assert.equal(observedToolLists[0]?.includes('browser'), true);
    assert.match(observedSystemPrompts[0] || '', /Built-in browser:/);
    assert.equal(seenRuns.length, 1);
    assert.equal(seenRuns[0]?.projectId, 'proj-paper-1');
    assert.equal(seenRuns[0]?.turnId, turn.turn.id);
    assert.deepEqual(seenRuns[0]?.request, { operation: 'visual_snapshot' });
    // Wait briefly for fire-and-forget turn-end cleanup POST.
    for (let i = 0; i < 20 && !seenTurnEnds.includes(turn.turn.id); i++) {
      await new Promise(r => setTimeout(r, 25));
    }
    assert.equal(seenTurnEnds.includes(turn.turn.id), true);

    // 2. Ephemeral helper thread (e.g. commit/title naming) omits `browser` tool and prompt block.
    const ephemeral = await agent.request('thread/start', {
      cwd: workDir,
      projectId: 'proj-paper-1',
      ephemeral: true,
      model: 'mock-browser-provider/mock-vision',
      developerInstructions: 'Write a short title.',
    });
    const ephTurn = await agent.request('turn/start', {
      threadId: ephemeral.thread.id,
      input: [{ type: 'text', text: 'Name this task.' }],
    });
    const ephCompleted = await waitTurnDone(ephTurn.turn.id);
    assert.equal(ephCompleted.status, 'completed', ephCompleted.error);
    const lastTools = observedToolLists[observedToolLists.length - 1] ?? [];
    const lastPrompt = observedSystemPrompts[observedSystemPrompts.length - 1] ?? '';
    assert.equal(lastTools.includes('browser'), false);
    assert.doesNotMatch(lastPrompt, /Built-in browser:/);

    agent.close();
  } finally {
    bridge.close();
    fs.rmSync(workDir, { recursive: true, force: true });
    fs.rmSync(agentDir, { recursive: true, force: true });
  }
});
