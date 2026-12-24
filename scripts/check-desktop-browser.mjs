import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { expect } from './playwright.mjs';

function startFixtureServer() {
  let lastHeaders = {};
  const server = http.createServer((request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1');
    if (url.pathname === '/headers') {
      lastHeaders = { ...request.headers };
      response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      response.end(`<!doctype html><title>Headers Check</title><pre id="headers">${JSON.stringify(request.headers)}</pre>`);
      return;
    }
    if (url.pathname === '/login') {
      response.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Set-Cookie': 'papilot_academic_sso=verified-token; Path=/; Max-Age=3600; HttpOnly',
      });
      response.end(`<!doctype html><title>Academic SSO</title>
        <body style="font-family:system-ui;padding:24px;background:#f7f9fc;color:#111">
          <h1>Academic Portal</h1>
          <p id="status">SIGNED_IN</p>
          <p>Ticks: <span id="ticks">0</span></p>
          <script>
            window.__ticks = 0;
            setInterval(() => {
              window.__ticks += 1;
              document.getElementById('ticks').textContent = String(window.__ticks);
            }, 40);
          </script>
        </body>`);
      return;
    }
    if (url.pathname === '/protected') {
      const cookie = String(request.headers.cookie || '');
      const ok = cookie.includes('papilot_academic_sso=verified-token');
      response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      response.end(`<!doctype html><title>Protected Paper</title><div id="auth">${ok ? 'AUTH_OK' : 'AUTH_MISSING'}</div>`);
      return;
    }
    if (url.pathname === '/paper.pdf') {
      const pdf = Buffer.from('%PDF-1.7\n% Papilot built-in browser download fixture\n%%EOF\n');
      response.writeHead(200, {
        'Content-Type': 'application/pdf',
        'Content-Disposition': 'attachment; filename="academic-sample.pdf"',
        'Content-Length': String(pdf.length),
      });
      response.end(pdf);
      return;
    }
    response.writeHead(404).end('Not found');
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        origin: `http://127.0.0.1:${port}`,
        getLastHeaders: () => lastHeaders,
        close: () => new Promise(done => server.close(() => done())),
      });
    });
  });
}

async function evalTab(application, urlPrefix, code) {
  return application.evaluate(async ({ webContents }, { prefix, script }) => {
    const target = webContents.getAllWebContents().find(wc => !wc.isDestroyed() && wc.getURL().startsWith(prefix));
    if (!target) return null;
    return target.executeJavaScript(script);
  }, { prefix: urlPrefix, script: code });
}

async function countHostViews(application) {
  return application.evaluate(({ BrowserWindow }) => {
    const main = BrowserWindow.getAllWindows().find(win => win.webContents.getURL().startsWith('http://127.0.0.1:'));
    return main ? main.contentView.children.length : -1;
  });
}

export async function checkDesktopBrowser(application, page, dataDir, screenshotPath) {
  const fixture = await startFixtureServer();
  const downloadsDir = path.join(dataDir, 'test-downloads');
  fs.mkdirSync(downloadsDir, { recursive: true });
  await application.evaluate(({ app }, dir) => app.setPath('downloads', dir), downloadsDir);

  const projectA = 'browser-test-project-a';
  const projectB = 'browser-test-project-b';

  // 1. Verify User-Agent and Client Hints strip Electron/Papilot tokens.
  const headersTab = await page.evaluate(
    ({ projectId, url }) => window.papilotDesktop.browser.createTab(projectId, { url }),
    { projectId: projectA, url: `${fixture.origin}/headers` },
  );
  await expect.poll(() => evalTab(application, `${fixture.origin}/headers`, 'document.getElementById("headers")?.textContent || ""')).toContain('user-agent');
  const headers = fixture.getLastHeaders();
  assert.doesNotMatch(String(headers['user-agent'] || ''), /Electron|Papilot/i, 'Built-in browser User-Agent omits Electron/Papilot');
  assert.doesNotMatch(String(headers['sec-ch-ua'] || ''), /Electron|Papilot/i, 'Built-in browser Sec-CH-UA omits Electron/Papilot');
  await page.evaluate(({ projectId, tabId }) => window.papilotDesktop.browser.closeTab(projectId, tabId), { projectId: projectA, tabId: headersTab.tabId });

  // 2. Project A logs in and sets a persistent global cookie.
  const tabA = await page.evaluate(
    ({ projectId, url }) => window.papilotDesktop.browser.createTab(projectId, { url }),
    { projectId: projectA, url: `${fixture.origin}/login` },
  );
  await expect.poll(() => evalTab(application, `${fixture.origin}/login`, 'document.getElementById("status")?.textContent')).toBe('SIGNED_IN');

  // 3. Project B has isolated tabs, yet shares the global persistent login cookie.
  const tabB = await page.evaluate(
    ({ projectId, url }) => window.papilotDesktop.browser.createTab(projectId, { url }),
    { projectId: projectB, url: `${fixture.origin}/protected` },
  );
  await expect.poll(() => evalTab(application, `${fixture.origin}/protected`, 'document.getElementById("auth")?.textContent')).toBe('AUTH_OK');

  const listA = await page.evaluate(id => window.papilotDesktop.browser.list(id), projectA);
  const listB = await page.evaluate(id => window.papilotDesktop.browser.list(id), projectB);
  assert.deepEqual(listA.tabs.map(t => t.tabId), [tabA.tabId], 'Project A only sees its own tabs');
  assert.deepEqual(listB.tabs.map(t => t.tabId), [tabB.tabId], 'Project B only sees its own tabs');

  // Cross-project tab selection must fail.
  const crossRejected = await page.evaluate(async ({ projectId, tabId }) => {
    try { await window.papilotDesktop.browser.selectTab(projectId, tabId); return false; }
    catch { return true; }
  }, { projectId: projectA, tabId: tabB.tabId });
  assert.equal(crossRejected, true, 'Cross-project tab access is rejected');

  // 4. Mount Project A tab visibly in the side panel region and verify attachment & bounds.
  await page.evaluate(({ projectId, tabId }) => window.papilotDesktop.browser.setLayout({
    projectId, tabId, visible: true, occluded: false, bounds: { x: 860, y: 64, width: 480, height: 600 },
  }), { projectId: projectA, tabId: tabA.tabId });
  await expect.poll(() => countHostViews(application)).toBe(1);
  const mountedBounds = await application.evaluate(({ BrowserWindow }) => {
    const main = BrowserWindow.getAllWindows().find(win => win.webContents.getURL().startsWith('http://127.0.0.1:'));
    return main?.contentView.children[0]?.getBounds() ?? null;
  });
  assert.deepEqual(mountedBounds, { x: 860, y: 64, width: 480, height: 600 }, 'Mounted WebContentsView matches requested bounds');
  const visibleListA = await page.evaluate(id => window.papilotDesktop.browser.list(id), projectA);
  assert.equal(visibleListA.tabs[0].visible, true, 'Mounted tab reports visible=true');

  if (screenshotPath) {
    const png = await application.evaluate(async ({ webContents }, prefix) => {
      const target = webContents.getAllWebContents().find(wc => !wc.isDestroyed() && wc.getURL().startsWith(prefix));
      if (!target) return '';
      return (await target.capturePage()).toPNG().toString('base64');
    }, `${fixture.origin}/login`);
    assert.ok(png.length > 100, 'Mounted browser tab captures non-empty PNG');
    fs.writeFileSync(screenshotPath, Buffer.from(png, 'base64'));
  }

  // 5. Occlusion temporarily parks the view while keeping it alive.
  await page.evaluate(({ projectId, tabId }) => window.papilotDesktop.browser.setLayout({
    projectId, tabId, visible: true, occluded: true, bounds: { x: 860, y: 64, width: 480, height: 600 },
  }), { projectId: projectA, tabId: tabA.tabId });
  await expect.poll(() => countHostViews(application)).toBe(0);

  // 6. Collapsing the side panel keeps the page active and readable in background.
  await page.evaluate(({ projectId, tabId }) => window.papilotDesktop.browser.setLayout({
    projectId, tabId, visible: false, occluded: false, bounds: { x: 0, y: 0, width: 0, height: 0 },
  }), { projectId: projectA, tabId: tabA.tabId });
  await expect.poll(() => countHostViews(application)).toBe(0);

  const ticksBefore = await evalTab(application, `${fixture.origin}/login`, 'window.__ticks');
  assert.ok(typeof ticksBefore === 'number' && ticksBefore >= 0);
  await expect.poll(() => evalTab(application, `${fixture.origin}/login`, 'window.__ticks'), {
    timeout: 5000,
    message: 'Collapsed browser tab continues executing timers in the background',
  }).toBeGreaterThan(ticksBefore + 2);

  // Background visual capture succeeds while collapsed.
  const bgShotSize = await application.evaluate(async ({ webContents }, prefix) => {
    const target = webContents.getAllWebContents().find(wc => !wc.isDestroyed() && wc.getURL().startsWith(prefix));
    if (!target) return 0;
    const image = await target.capturePage();
    return image.toPNG().length;
  }, `${fixture.origin}/login`);
  assert.ok(bgShotSize > 100, 'Collapsed tab remains capturable in background');

  // 7. Automatic PDF download is tracked and attributed to Project B.
  const dlTab = await page.evaluate(
    ({ projectId, url }) => window.papilotDesktop.browser.createTab(projectId, { url, background: true }),
    { projectId: projectB, url: `${fixture.origin}/paper.pdf` },
  );
  await expect.poll(async () => {
    const downloads = await page.evaluate(id => window.papilotDesktop.browser.downloads(id), projectB);
    return downloads.find(item => item.status === 'completed')?.savePath ?? null;
  }, { timeout: 15000, message: 'PDF download completes and is attributed to Project B' }).toBeTruthy();

  const downloadsB = await page.evaluate(id => window.papilotDesktop.browser.downloads(id), projectB);
  const completed = downloadsB.find(item => item.status === 'completed');
  assert.equal(completed.projectId, projectB);
  assert.equal(completed.tabId, dlTab.tabId);
  assert.match(fs.readFileSync(completed.savePath, 'utf8'), /^%PDF-1\.7/);
  const pdfPayload = await page.evaluate(
    ({ projectId, id }) => window.papilotDesktop.browser.readDownload(projectId, id),
    { projectId: projectB, id: completed.id },
  );
  assert.ok(pdfPayload && pdfPayload.data && pdfPayload.data.length > 10, 'readDownload returns PDF bytes for owning project');
  const crossPdf = await page.evaluate(
    ({ projectId, id }) => window.papilotDesktop.browser.readDownload(projectId, id),
    { projectId: projectA, id: completed.id },
  );
  assert.equal(crossPdf, null, 'readDownload rejects cross-project download IDs');
  await page.evaluate(({ projectId, tabId }) => window.papilotDesktop.browser.closeTab(projectId, tabId), { projectId: projectB, tabId: dlTab.tabId });

  return { fixture, projectA, projectB, tabAId: tabA.tabId, tabBId: tabB.tabId };
}

export async function checkDesktopBrowserRestart(application, page, ctx) {
  try {
    const listA = await page.evaluate(id => window.papilotDesktop.browser.list(id), ctx.projectA);
    const listB = await page.evaluate(id => window.papilotDesktop.browser.list(id), ctx.projectB);
    assert.deepEqual(listA.tabs.map(t => t.tabId), [ctx.tabAId], 'Project A tabs persist across desktop restart');
    assert.deepEqual(listB.tabs.map(t => t.tabId), [ctx.tabBId], 'Project B tabs persist across desktop restart');
    assert.equal(listA.tabs[0].url, `${ctx.fixture.origin}/login`);
    assert.equal(listB.tabs[0].url, `${ctx.fixture.origin}/protected`);

    // Re-open Project B's tab after restart and verify the global login cookie persisted.
    await page.evaluate(
      ({ projectId, tabId, url }) => window.papilotDesktop.browser.navigate(projectId, tabId, url),
      { projectId: ctx.projectB, tabId: ctx.tabBId, url: `${ctx.fixture.origin}/protected` },
    );
    await expect.poll(() => evalTab(application, `${ctx.fixture.origin}/protected`, 'document.getElementById("auth")?.textContent'), {
      timeout: 15000,
      message: 'Global login cookie survives a desktop restart',
    }).toBe('AUTH_OK');

    // Clean up test tabs.
    await page.evaluate(({ projectId, tabId }) => window.papilotDesktop.browser.closeTab(projectId, tabId), { projectId: ctx.projectA, tabId: ctx.tabAId });
    await page.evaluate(({ projectId, tabId }) => window.papilotDesktop.browser.closeTab(projectId, tabId), { projectId: ctx.projectB, tabId: ctx.tabBId });
  } finally {
    await ctx.fixture.close();
  }
}
