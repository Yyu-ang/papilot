import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  asBrowserBounds,
  asBrowserFavicon,
  BROWSER_DOWNLOADS_MAX,
  isValidBrowserKey,
  scaleBrowserBounds,
} from '../desktop/browser/types.ts';
import { isAllowedBrowserUrl, isRestorableBrowserUrl, normalizeBrowserAddress } from '../desktop/browser/url.ts';
import { chromeVersionFromUserAgent, rewriteBrowserHeaders, stripElectronUserAgent } from '../desktop/browser/user-agent.ts';
import { BrowserDownloadStore, BrowserSessionStore } from '../desktop/browser/store.ts';
import { readSafeDownloadPdf, reserveDownloadPath, resolveSafeDownloadPath } from '../desktop/browser/downloads.ts';
import { BrowserProtocolError, validateBrowserOperation } from '../desktop/browser/protocol.ts';
import { BrowserControlTracker } from '../desktop/browser/control.ts';
import { BrowserDialogStore } from '../desktop/browser/dialog-store.ts';
import { buildBrowserContextMenuTemplate } from '../desktop/browser/context-menu.ts';
import { buildInteractivePickerScript, buildPointCaptureScript } from '../desktop/browser/picker-script.ts';

test('URL validation and normalization allows HTTP(S) and blocks unsafe schemes', () => {
  assert.equal(isAllowedBrowserUrl('https://arxiv.org/abs/2401.00001'), true);
  assert.equal(isAllowedBrowserUrl('http://127.0.0.1:8080/paper'), true);
  assert.equal(isAllowedBrowserUrl('file:///etc/passwd'), false);
  assert.equal(isAllowedBrowserUrl('javascript:alert(1)'), false);
  assert.equal(isAllowedBrowserUrl('papilot://new?template=ieee'), false);
  assert.equal(isAllowedBrowserUrl(''), false);

  assert.equal(isRestorableBrowserUrl(''), true);
  assert.equal(isRestorableBrowserUrl('https://ieeexplore.ieee.org/'), true);
  assert.equal(isRestorableBrowserUrl('file:///tmp/a.pdf'), false);

  assert.equal(normalizeBrowserAddress('arxiv.org/abs/2401.00001'), 'https://arxiv.org/abs/2401.00001');
  assert.equal(normalizeBrowserAddress('localhost:3000/test'), 'http://localhost:3000/test');
  assert.equal(normalizeBrowserAddress('https://openreview.net/forum?id=abc'), 'https://openreview.net/forum?id=abc');
  assert.equal(
    normalizeBrowserAddress('attention is all you need'),
    'https://www.google.com/search?q=attention%20is%20all%20you%20need',
  );
  assert.equal(
    normalizeBrowserAddress('Transformer: Attention Is All You Need'),
    'https://www.google.com/search?q=Transformer%3A%20Attention%20Is%20All%20You%20Need',
  );
  assert.throws(() => normalizeBrowserAddress('javascript:alert(1)'), /Unsupported URL scheme/);
  assert.throws(() => normalizeBrowserAddress('file:///etc/passwd'), /Unsupported URL scheme/);
  assert.throws(() => normalizeBrowserAddress('papilot://new?template=ieee'), /Unsupported URL scheme/);
  assert.throws(() => normalizeBrowserAddress('   '), /Enter a web address/);
});

test('User-Agent and Client Hints strip Electron and Papilot tokens', () => {
  const raw = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Papilot/0.16.0 Chrome/136.0.7103.48 Electron/45.3.4 Safari/537.36';
  const clean = stripElectronUserAgent(raw);
  assert.equal(clean, 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.7103.48 Safari/537.36');
  assert.equal(chromeVersionFromUserAgent(clean), '136.0.7103.48');

  const rewritten = rewriteBrowserHeaders({
    'User-Agent': raw,
    'sec-ch-ua': '"Electron";v="45", "Chromium";v="136"',
    'Sec-CH-UA-Full-Version-List': '"Papilot";v="0.16.0", "Chromium";v="136.0.7103.48"',
    Accept: 'text/html',
  }, raw);
  assert.ok(rewritten);
  assert.equal(rewritten['User-Agent'], clean);
  assert.doesNotMatch(rewritten['sec-ch-ua'], /Electron|Papilot/i);
  assert.match(rewritten['sec-ch-ua'], /"Chromium";v="136"/);
  assert.doesNotMatch(rewritten['Sec-CH-UA-Full-Version-List'], /Electron|Papilot/i);
  assert.match(rewritten['Sec-CH-UA-Full-Version-List'], /136\.0\.7103\.48/);
  assert.equal(rewritten.Accept, 'text/html');

  assert.equal(rewriteBrowserHeaders({ 'User-Agent': clean, 'sec-ch-ua': '"Chromium";v="136"' }, raw), null);
});

test('Bounds scaling, keys, and favicon validation enforce invariants', () => {
  assert.deepEqual(asBrowserBounds({ x: 10.4, y: 20.6, width: 400.2, height: 600.8 }), { x: 10, y: 21, width: 400, height: 601 });
  assert.equal(asBrowserBounds({ x: 0, y: 0, width: -1, height: 100 }), null);
  assert.deepEqual(scaleBrowserBounds({ x: 100, y: 50, width: 400, height: 600 }, 1.25), { x: 125, y: 62, width: 500, height: 751 });
  assert.deepEqual(scaleBrowserBounds({ x: 100, y: 50, width: 400, height: 600 }, 1), { x: 100, y: 50, width: 400, height: 600 });

  assert.equal(isValidBrowserKey('paper-1'), true);
  assert.equal(isValidBrowserKey('__proto__'), false);
  assert.equal(isValidBrowserKey('constructor'), false);
  assert.equal(isValidBrowserKey(''), false);
  assert.equal(isValidBrowserKey('bad\nid'), false);

  assert.equal(asBrowserFavicon('https://arxiv.org/favicon.ico'), 'https://arxiv.org/favicon.ico');
  assert.equal(asBrowserFavicon('data:image/png;base64,AAAA'), 'data:image/png;base64,AAAA');
  assert.equal(asBrowserFavicon('javascript:alert(1)'), undefined);
});

test('BrowserSessionStore isolates tabs per project and recovers from corrupt files', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-browser-store-'));
  const file = path.join(dir, 'browser-sessions.json');
  try {
    const store = new BrowserSessionStore(file);
    store.saveProjectLayout('proj-a', { tabIds: ['tab-1', 'tab-2'], activeTabId: 'tab-2' });
    store.saveProjectLayout('proj-b', { tabIds: ['tab-3'], activeTabId: 'tab-3' });
    store.savePage('tab-1', { url: 'https://arxiv.org/', title: 'arXiv', zoomFactor: 1 });
    store.savePage('tab-2', { url: 'https://openreview.net/', title: 'OpenReview', zoomFactor: 1.25, favicon: 'https://openreview.net/favicon.ico' });
    store.savePage('tab-3', { url: 'https://dl.acm.org/', title: 'ACM DL', zoomFactor: 1 });
    store.flush();

    const reloaded = new BrowserSessionStore(file);
    assert.deepEqual(reloaded.listProjectIds().sort(), ['proj-a', 'proj-b']);
    assert.deepEqual(reloaded.getProjectLayout('proj-a'), { tabIds: ['tab-1', 'tab-2'], activeTabId: 'tab-2' });
    assert.deepEqual(reloaded.getProjectLayout('proj-b'), { tabIds: ['tab-3'], activeTabId: 'tab-3' });
    assert.equal(reloaded.getPage('tab-2')?.url, 'https://openreview.net/');
    assert.equal(reloaded.getPage('tab-2')?.zoomFactor, 1.25);

    reloaded.deleteTab('proj-a', 'tab-2');
    reloaded.flush();
    const afterDelete = new BrowserSessionStore(file);
    assert.deepEqual(afterDelete.getProjectLayout('proj-a'), { tabIds: ['tab-1'], activeTabId: 'tab-1' });
    assert.equal(afterDelete.getPage('tab-2'), undefined);
    assert.deepEqual(afterDelete.getProjectLayout('proj-b'), { tabIds: ['tab-3'], activeTabId: 'tab-3' });

    // Corrupt JSON is preserved separately instead of throwing.
    fs.writeFileSync(file, '{not-valid-json');
    const recovered = new BrowserSessionStore(file);
    assert.deepEqual(recovered.listProjectIds(), []);
    assert.ok(fs.readdirSync(dir).some(name => name.startsWith('browser-sessions.json.invalid-')));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('BrowserDownloadStore tracks downloads per project, caps history, and marks stale active downloads interrupted', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-browser-downloads-'));
  const file = path.join(dir, 'browser-downloads.json');
  try {
    const store = new BrowserDownloadStore(file);
    store.upsert({
      id: 'dl-1', projectId: 'proj-a', tabId: 'tab-1', url: 'https://arxiv.org/pdf/1.pdf',
      filename: '1.pdf', mimeType: 'application/pdf', savePath: '/tmp/1.pdf',
      status: 'completed', receivedBytes: 1024, totalBytes: 1024, startedAt: 100, finishedAt: 150,
    });
    store.upsert({
      id: 'dl-2', projectId: 'proj-b', tabId: 'tab-2', url: 'https://arxiv.org/pdf/2.pdf',
      filename: '2.pdf', mimeType: 'application/pdf', savePath: '/tmp/2.pdf',
      status: 'progressing', receivedBytes: 512, totalBytes: 2048, startedAt: 200,
    });
    store.flush();

    const reloaded = new BrowserDownloadStore(file);
    assert.equal(reloaded.list().length, 2);
    assert.equal(reloaded.list('proj-a').length, 1);
    assert.equal(reloaded.list('proj-b')[0]?.status, 'interrupted');

    for (let i = 0; i < BROWSER_DOWNLOADS_MAX + 20; i += 1) {
      reloaded.upsert({
        id: `dl-extra-${i}`, projectId: 'proj-a', tabId: 'tab-1', url: `https://example.com/${i}.pdf`,
        filename: `${i}.pdf`, mimeType: 'application/pdf', savePath: `/tmp/${i}.pdf`,
        status: 'completed', receivedBytes: 10, totalBytes: 10, startedAt: 1000 + i, finishedAt: 1001 + i,
      });
    }
    assert.equal(reloaded.list().length, BROWSER_DOWNLOADS_MAX);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('reserveDownloadPath creates unique files and only releases empty reserved placeholders', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-download-reserve-'));
  try {
    const first = reserveDownloadPath(dir, '../evil/paper.pdf');
    assert.equal(path.dirname(first.savePath), dir);
    assert.equal(path.basename(first.savePath), 'paper.pdf');

    const second = reserveDownloadPath(dir, 'paper.pdf');
    assert.equal(path.basename(second.savePath), 'paper (1).pdf');

    // Releasing an untouched empty reservation removes it.
    second.release();
    assert.equal(fs.existsSync(second.savePath), false);

    // Writing real content prevents release() from deleting it.
    fs.writeFileSync(first.savePath, '%PDF-1.7\n');
    first.release();
    assert.equal(fs.existsSync(first.savePath), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('validateBrowserOperation accepts valid unified requests and returns self-correcting errors', () => {
  assert.deepEqual(validateBrowserOperation({ operation: 'get_state' }), { operation: 'get_state' });
  assert.deepEqual(validateBrowserOperation({ operation: 'create_tab', url: 'https://arxiv.org/', background: true }), {
    operation: 'create_tab',
    url: 'https://arxiv.org/',
    background: true,
  });
  assert.deepEqual(validateBrowserOperation({ operation: 'element_click', snapshotId: 'el-1', ref: 'e3', clickCount: 2 }), {
    operation: 'element_click',
    snapshotId: 'el-1',
    ref: 'e3',
    clickCount: 2,
  });
  assert.deepEqual(validateBrowserOperation({ operation: 'wait_for', kind: 'text', text: 'Abstract' }), {
    operation: 'wait_for',
    kind: 'text',
    text: 'Abstract',
    match: 'contains',
    state: 'present',
  });
  assert.deepEqual(validateBrowserOperation({ operation: 'dialog_respond', dialogId: 'dlg-1', accept: true, text: 'hello' }), {
    operation: 'dialog_respond',
    dialogId: 'dlg-1',
    accept: true,
    text: 'hello',
  });

  // Missing/unknown operation lists valid operations.
  assert.throws(
    () => validateBrowserOperation({ operation: 'bogus_op' }),
    (err: unknown) => err instanceof BrowserProtocolError && err.code === 'INVALID_REQUEST' && /Valid operations:/.test(err.message),
  );
  // Unexpected fields name the valid signature.
  assert.throws(
    () => validateBrowserOperation({ operation: 'get_state', protocol: 'v1' }),
    (err: unknown) => err instanceof BrowserProtocolError && /Unexpected parameter\(s\) for "get_state": protocol/.test(err.message),
  );
  // Missing required field provides self-correcting usage hint.
  assert.throws(
    () => validateBrowserOperation({ operation: 'navigate' }),
    (err: unknown) => err instanceof BrowserProtocolError && /Missing or invalid "url"/.test(err.message) && /Expected: \{ operation: "navigate"/.test(err.message),
  );
  // Element scope text_snapshot requires snapshotId + ref.
  assert.throws(
    () => validateBrowserOperation({ operation: 'text_snapshot', scope: 'element' }),
    (err: unknown) => err instanceof BrowserProtocolError && /requires both "snapshotId" and "ref"/.test(err.message),
  );
  // Invalid tabId rejected.
  assert.throws(
    () => validateBrowserOperation({ operation: 'switch_tab', tabId: '__proto__' }),
    (err: unknown) => err instanceof BrowserProtocolError && /tabId/.test(err.message),
  );
  // Malicious/non-canonical element ref rejected to prevent JS injection.
  assert.throws(
    () => validateBrowserOperation({ operation: 'element_click', snapshotId: 'el-1', ref: "'+document.cookie+'" }),
    (err: unknown) => err instanceof BrowserProtocolError && /ref/.test(err.message),
  );
});

test('readSafeDownloadPdf and resolveSafeDownloadPath block symlinks, traversal, and non-PDF payloads', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-safe-dl-'));
  const downloadsDir = path.join(root, 'downloads');
  const outsideFile = path.join(root, 'secret.pdf');
  fs.mkdirSync(downloadsDir, { recursive: true });
  fs.writeFileSync(outsideFile, '%PDF-1.7\nsecret\n');
  try {
    const validPdf = path.join(downloadsDir, 'paper.pdf');
    fs.writeFileSync(validPdf, '%PDF-1.7\nhello\n%%EOF\n');
    const notPdf = path.join(downloadsDir, 'fake.pdf');
    fs.writeFileSync(notPdf, '<html>not a pdf</html>');
    const symlinkPdf = path.join(downloadsDir, 'link.pdf');
    fs.symlinkSync(outsideFile, symlinkPdf);

    assert.equal(resolveSafeDownloadPath(downloadsDir, validPdf), fs.realpathSync(validPdf));
    assert.equal(resolveSafeDownloadPath(downloadsDir, outsideFile), null);
    assert.equal(resolveSafeDownloadPath(downloadsDir, symlinkPdf), null);
    assert.equal(resolveSafeDownloadPath(downloadsDir, 'relative/paper.pdf'), null);

    const bytes = readSafeDownloadPdf(downloadsDir, validPdf, 1024 * 1024);
    assert.ok(bytes && Buffer.from(bytes).toString('utf8').startsWith('%PDF-1.7'));
    assert.equal(readSafeDownloadPdf(downloadsDir, notPdf, 1024 * 1024), null);
    assert.equal(readSafeDownloadPdf(downloadsDir, symlinkPdf, 1024 * 1024), null);
    assert.equal(readSafeDownloadPdf(downloadsDir, outsideFile, 1024 * 1024), null);
    assert.equal(readSafeDownloadPdf(downloadsDir, validPdf, 5), null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('BrowserControlTracker enforces instant user takeover and releases cleanly per turn', () => {
  const tracker = new BrowserControlTracker();
  const snapshots: Array<{ projectId: string; count: number; activity?: string }> = [];
  tracker.onChange(snap => {
    snapshots.push({ projectId: snap.projectId, count: snap.tabs.length, activity: snap.tabs[0]?.activity });
  });

  tracker.beginOperation('proj-a', 'tab-1', 'turn-1', 'navigating');
  assert.equal(tracker.isTabControlled('tab-1'), true);
  assert.equal(tracker.snapshot('proj-a').tabs.length, 1);
  assert.equal(tracker.snapshot('proj-a').tabs[0]?.activity, 'navigating');

  tracker.finishOperation('tab-1', 'turn-1');
  assert.equal(tracker.isTabControlled('tab-1'), true);
  assert.equal(tracker.snapshot('proj-a').tabs[0]?.activity, 'browsing');

  // Concurrent second turn touching the same tab is also blocked on Take Over.
  tracker.beginOperation('proj-a', 'tab-1', 'turn-concurrent', 'reading');
  assert.equal(tracker.takeOver('proj-a', 'tab-1'), true);
  assert.equal(tracker.isTabControlled('tab-1'), false);
  assert.equal(tracker.isTurnTakenOver('turn-1'), true);
  assert.equal(tracker.isTurnTakenOver('turn-concurrent'), true);
  assert.equal(tracker.snapshot('proj-a').tabs.length, 0);
  assert.throws(
    () => tracker.beginOperation('proj-a', 'tab-1', 'turn-1', 'clicking'),
    (err: unknown) => err instanceof BrowserProtocolError && err.code === 'BROWSER_USER_TAKEOVER',
  );

  // A new turn can control the tab again, and releasing turn-1 clears its takeover marker.
  tracker.releaseTurn('turn-1');
  tracker.releaseTurn('turn-concurrent');
  assert.equal(tracker.isTurnTakenOver('turn-1'), false);
  tracker.beginOperation('proj-a', 'tab-1', 'turn-2', 'reading');
  assert.equal(tracker.isTabControlled('tab-1'), true);

  // Closing the tab releases control.
  tracker.handleTabClosed('tab-1');
  assert.equal(tracker.isTabControlled('tab-1'), false);
  assert.ok(snapshots.length >= 4);
});

test('BrowserDialogStore queues non-blocking dialogs, answers prompts, and drains notices', async () => {
  const store = new BrowserDialogStore();
  let received: { accept: boolean; text?: string } | null | undefined;

  const dlg = store.open({
    projectId: 'proj-a',
    tabId: 'tab-1',
    kind: 'prompt',
    origin: 'https://openreview.net',
    message: 'Enter verification code',
    defaultValue: '0000',
    timeoutMs: 60_000,
    onRespond: answer => { received = answer; },
  });

  assert.equal(store.hasBlocking('tab-1'), true);
  assert.equal(store.list('proj-a').length, 1);
  assert.equal(store.list('proj-b').length, 0);

  // Wrong project cannot answer another project's dialog.
  assert.equal(await store.respond('proj-b', dlg.dialogId, { accept: true, text: '1234' }), null);
  assert.equal(store.list('proj-a').length, 1);

  // Correct project answers cleanly.
  const answered = await store.respond('proj-a', dlg.dialogId, { accept: true, text: '4242' });
  assert.equal(answered?.dialogId, dlg.dialogId);
  assert.deepEqual(received, { accept: true, text: '4242' });
  assert.equal(store.hasBlocking('tab-1'), false);
  assert.equal(store.list('proj-a').length, 0);

  // Discarding a tab cancels open dialogs cleanly; beforeunload counts as blocking.
  let cancelled: unknown = 'unset';
  store.open({
    projectId: 'proj-a',
    tabId: 'tab-2',
    kind: 'beforeunload',
    origin: 'https://arxiv.org',
    message: 'Leave?',
    onRespond: answer => { cancelled = answer; },
  });
  assert.equal(store.hasBlocking('tab-2'), true);
  store.discardForTab('tab-2');
  assert.equal(cancelled, null);
  assert.equal(store.hasBlocking('tab-2'), false);

  // Notices drain once per project.
  store.pushNotice('proj-a', 'File picker cancelled.');
  assert.deepEqual(store.drainNotices('proj-a'), ['File picker cancelled.']);
  assert.deepEqual(store.drainNotices('proj-a'), []);
  store.dispose();
});

test('buildBrowserContextMenuTemplate builds link/image/selection/editable items and rejects unsafe URLs', () => {
  const linkAndSelection = buildBrowserContextMenuTemplate(
    {
      x: 100,
      y: 200,
      pageURL: 'https://arxiv.org/abs/2401.12345',
      linkURL: 'https://arxiv.org/pdf/2401.12345',
      srcURL: '',
      mediaType: 'none',
      selectionText: 'Sparse & Fast Routing',
      isEditable: false,
    },
    { canGoBack: true, canGoForward: false, isPackaged: true, canCaptureToPaper: true },
  );
  const ids = linkAndSelection.map(i => ('type' in i ? 'sep' : i.id));
  assert.ok(ids.includes('open-link-tab'));
  assert.ok(ids.includes('copy-link'));
  assert.ok(ids.includes('send-element-to-paper'));
  assert.ok(ids.includes('pick-element-for-paper'));
  assert.ok(ids.includes('copy'));
  assert.ok(ids.includes('search-scholar'));
  assert.ok(ids.includes('back'));
  assert.ok(ids.includes('copy-page-url'));
  assert.ok(ids.includes('open-external'));
  assert.equal(ids.includes('inspect'), false);
  const copyItem = linkAndSelection.find(i => !('type' in i) && i.id === 'copy');
  assert.equal(copyItem && !('type' in copyItem) ? copyItem.action.kind : null, 'copy');
  const scholarItem = linkAndSelection.find(i => !('type' in i) && i.id === 'search-scholar');
  assert.match(scholarItem && !('type' in scholarItem) ? scholarItem.label : '', /Sparse && Fast Routing/);
  const backItem = linkAndSelection.find(i => !('type' in i) && i.id === 'back');
  const fwdItem = linkAndSelection.find(i => !('type' in i) && i.id === 'forward');
  assert.equal(backItem && !('type' in backItem) ? backItem.enabled : null, true);
  assert.equal(fwdItem && !('type' in fwdItem) ? fwdItem.enabled : null, false);

  // Image context menu offers direct "Send Image to Paper" + picker when canCaptureToPaper is enabled.
  const imageMenu = buildBrowserContextMenuTemplate(
    {
      x: 42,
      y: 84,
      pageURL: 'https://arxiv.org/html/2401.12345',
      linkURL: '',
      srcURL: 'https://arxiv.org/html/2401.12345/fig1.png',
      mediaType: 'image',
      selectionText: '',
      isEditable: false,
    },
    { canGoBack: false, canGoForward: false, isPackaged: true, canCaptureToPaper: true },
  );
  const imageIds = imageMenu.map(i => ('type' in i ? 'sep' : i.id));
  assert.ok(imageIds.includes('send-image-to-paper'));
  assert.ok(imageIds.includes('pick-element-for-paper'));
  assert.equal(imageIds.includes('send-element-to-paper'), false);

  // Unsafe javascript: / file: links and pages are never offered to open or capture.
  const hostile = buildBrowserContextMenuTemplate(
    {
      x: 10,
      y: 20,
      pageURL: 'file:///etc/passwd',
      linkURL: 'javascript:alert(1)',
      srcURL: 'javascript:void(0)',
      mediaType: 'image',
      selectionText: '',
      isEditable: true,
      misspelledWord: 'atention',
      dictionarySuggestions: ['attention'],
      editFlags: { canUndo: true, canPaste: true },
    },
    { canGoBack: false, canGoForward: false, isPackaged: false, canCaptureToPaper: true },
  );
  const hostileIds = hostile.map(i => ('type' in i ? 'sep' : i.id));
  assert.ok(hostileIds.includes('spell-0'));
  assert.ok(hostileIds.includes('paste'));
  assert.ok(hostileIds.includes('copy-image'));
  assert.ok(hostileIds.includes('inspect'));
  assert.equal(hostileIds.includes('send-image-to-paper'), false);
  assert.equal(hostileIds.includes('send-element-to-paper'), false);
  assert.equal(hostileIds.includes('pick-element-for-paper'), false);
  assert.equal(hostileIds.includes('open-link-tab'), false);
  assert.equal(hostileIds.includes('open-image-tab'), false);
  assert.equal(hostileIds.includes('copy-page-url'), false);
  assert.equal(hostileIds.includes('open-external'), false);
});

test('browser element & region picker isolated-world scripts compile cleanly with closed Shadow DOM and sensitive guards', () => {
  const interactive = buildInteractivePickerScript();
  const point = buildPointCaptureScript(120, 240, true);
  assert.doesNotThrow(() => new Function(interactive));
  assert.doesNotThrow(() => new Function(point));
  assert.match(interactive, /attachShadow\(\{ mode: 'closed' \}\)/);
  assert.match(interactive, /__papilotPickerCancel/);
  assert.match(interactive, /dragstart/);
  assert.match(interactive, /auxclick/);
  assert.match(interactive, /pointercancel/);
  assert.match(interactive, /containsVisibleSensitive/);
  assert.match(interactive, /rectIntersectsSensitive/);
  assert.match(interactive, /Number\(style\.opacity\) === 0/);
  assert.match(interactive, /current-password/);
  assert.match(point, /elementFromPoint/);
  assert.match(point, /containsVisibleSensitive/);
});
