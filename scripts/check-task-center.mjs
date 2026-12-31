import { readyRequirements } from './required-tools-fixture.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import Fastify from 'fastify';
import staticFiles from '@fastify/static';
import { chromium, expect } from './playwright.mjs';

fs.mkdirSync('test-results', { recursive: true });
const server = Fastify();
await server.register(staticFiles, { root: path.resolve('dist') });
await server.listen({ host: '127.0.0.1', port: 0 });
const browser = await chromium.launch({ channel: process.env.PAPILOT_BROWSER_CHANNEL || 'chrome', headless: true });
const runtime = { connected: true, authenticated: true, models: [] };
const errors = [];

async function fixture(options = {}) {
  const context = await browser.newContext({ locale: 'en-US', viewport: { width: 1280, height: 850 }, ...options });
  await context.addInitScript(() => {
    localStorage.setItem('papilot:project', 'paper');
    localStorage.setItem('papilot:setup-seen', '1');
  });
  const page = await context.newPage();
  page.on('pageerror', error => errors.push(error.message));
  const now = Date.now();
  const tasks = [
    { id: 'run-1', projectId: 'paper', document: 'main.tex', type: 'compile', status: 'running', stage: 'tex', startedAt: now - 15000, progress: { step: 'tex', pass: 2, pages: 3, total: 10 }, logs: [] },
    { id: 'fail-1', projectId: 'paper', document: 'main.tex', type: 'compile', status: 'failed', stage: 'failed', startedAt: now - 30000, finishedAt: now - 20000, durationMs: 10000, error: 'Undefined control sequence in main.tex', errorReport: { kind: 'compile_failed', operation: 'Compilation failed', message: 'Undefined control sequence in {file}', file: 'main.tex', step: 'Compile', next: 'Fix the undefined command in {file}, then recompile.', details: '! Undefined control sequence.\nl.12 \\foo' }, logs: [] },
    { id: 'fail-2', projectId: 'other', document: 'paper.tex', type: 'convert', status: 'failed', stage: 'failed', startedAt: now - 50000, finishedAt: now - 40000, durationMs: 10000, error: 'HTML conversion could not finish.', errorReport: { kind: 'converter_failed', operation: 'HTML conversion failed', message: 'HTML conversion could not finish.', file: 'paper.tex', step: 'HTML conversion', next: 'Check that the document builds as PDF, then retry the conversion.', details: 'Converter exited with code 1' }, logs: [] },
    { id: 'done-1', projectId: 'paper', document: 'done.tex', type: 'compile', status: 'succeeded', stage: 'done', startedAt: now - 60000, finishedAt: now - 59000, durationMs: 1000, logs: [] },
    { id: 'bg-done-1', projectId: 'paper', document: 'Manuscript_ZH.tex', type: 'compile', status: 'succeeded', stage: 'done', background: true, startedAt: now - 40000, finishedAt: now - 19000, durationMs: 21000, logs: [] },
  ];
  const snapshot = () => ({ tasks: tasks.map(task => ({ ...task })), active: tasks.filter(task => task.status === 'queued' || task.status === 'running').length });
  const state = {
    version: 'test', csrf: 'fixture',
    projects: [{ id: 'paper', name: 'Attention Mechanics', path: '/tmp/paper' }, { id: 'other', name: 'Other paper', path: '/tmp/other' }],
    tasks: [], requests: [], runtime, runtimes: { codex: runtime },
  };
  const requests = [];
  const manuscriptState = { git: { files: [] }, annotations: [], build: { status: 'building', current: false } };
  await page.route('**/api/**', async route => {
    const url = new URL(route.request().url()), json = data => route.fulfill({ json: data }), method = route.request().method();
    if (url.pathname === '/api/runtime/requirements') return json(readyRequirements);
    if (url.pathname === '/api/state') return json(state);
    if (url.pathname === '/api/task-center') return json(snapshot());
    if (url.pathname === '/api/task-center/clear-failed' && method === 'POST') {
      const before = tasks.length;
      for (let index = tasks.length - 1; index >= 0; index--) if (tasks[index].status === 'failed') tasks.splice(index, 1);
      const cleared = before - tasks.length;
      requests.push({ action: 'clear', cleared });
      return json({ cleared, ...snapshot() });
    }
    const dismiss = url.pathname.match(/^\/api\/task-center\/([^/]+)\/dismiss$/);
    if (dismiss && method === 'POST') {
      const id = decodeURIComponent(dismiss[1]), task = tasks.find(item => item.id === id);
      const ok = Boolean(task && task.status === 'failed');
      if (ok) tasks.splice(tasks.indexOf(task), 1);
      requests.push({ action: 'dismiss', id, ok });
      return json({ dismissed: ok, ...snapshot() });
    }
    if (url.pathname === '/api/projects/paper/manuscript' && method === 'POST') {
      const document = url.searchParams.get('document');
      requests.push({ action: 'compile', projectId: 'paper', document });
      tasks.push({ id: 'retry-1', projectId: 'paper', document: document || 'main.tex', type: 'compile', status: 'running', stage: 'preparing', startedAt: Date.now(), logs: [] });
      return json(manuscriptState);
    }
    if (url.pathname === '/api/projects/paper/manuscript/html' && method === 'GET') {
      requests.push({ action: 'convert', projectId: 'paper', document: url.searchParams.get('document'), retry: url.searchParams.get('retry') });
      return json({});
    }
    if (url.pathname === '/api/diagnostics') return json({ checks: [], ok: true });
    if (url.pathname.startsWith('/api/writer/')) return json({ providers: [], logins: [] });
    if (url.pathname === '/api/quick-model') return json({ model: null });
    if (url.pathname === '/api/updates') return json({ currentVersion: 'test', phase: 'idle', canUpdate: false });
    if (url.pathname === '/api/note-alternatives') return json({ noteAlternatives: true, noteAlternativeRange: 'few' });
    if (url.pathname === '/api/indirect-changes') return json({ indirectChanges: false });
    if (url.pathname.endsWith('/events')) return route.fulfill({ contentType: 'text/event-stream', body: ': fixture\n\n' });
    if (url.pathname.endsWith('/items')) return json({ items: [] });
    if (url.pathname.endsWith('/note-results')) return json({ notes: [] });
    if (url.pathname.endsWith('/files')) return json({ document: null, files: [] });
    if (url.pathname.endsWith('/skills')) return json({ skills: [] });
    if (url.pathname.endsWith('/git')) return json({ files: [], branch: 'main' });
    if (url.pathname.endsWith('/manuscript')) return json(manuscriptState);
    if (url.pathname.includes('/library')) return json({ entries: [], problems: 0, citations: [] });
    if (url.pathname.includes('/citations')) return json({ citations: [], suggestions: [] });
    return json({});
  });
  await page.goto(`http://127.0.0.1:${server.server.address().port}`);
  await expect(page.locator('.task-center-trigger')).toBeVisible();
  return { context, page, tasks, requests, refresh: () => page.evaluate(() => window.dispatchEvent(new Event('papilot:task-center'))) };
}

try {
  const desktop = await fixture(), { page } = desktop;
  await expect(page.locator('.sidebar .task-center-link')).toHaveCount(0);
  const trigger = page.locator('.pdf-toolbar .task-center-trigger');
  await expect(trigger).toHaveCount(1);
  await expect(trigger).toHaveAttribute('aria-label', 'Task center: 1 running, 2 failed');
  await expect(trigger.locator('.task-center-badge')).toHaveText('3');
  await trigger.click();
  const dialog = page.getByRole('dialog', { name: 'Task center', exact: true });
  await expect(dialog).toBeVisible();
  await expect(dialog).toBeFocused();
  await expect(dialog.locator('.task-center-entry')).toHaveCount(3);
  await expect(dialog.locator('.task-center-entry[data-status="running"]')).toHaveCount(1);
  await expect(dialog.locator('.task-center-entry[data-status="failed"]')).toHaveCount(2);
  await expect(dialog.getByText('done.tex', { exact: true })).toHaveCount(0);
  await expect(dialog.getByText('Succeeded', { exact: true })).toHaveCount(0);
  await expect(dialog.locator('.task-center-entry[data-task-id="bg-done-1"]')).toHaveCount(0);
  await expect(dialog).not.toContainText('Manuscript_ZH.tex');
  const failedOther = dialog.locator('.task-center-entry[data-task-id="fail-2"]');
  await expect(failedOther).toContainText('Other paper');
  await expect(failedOther).toContainText('paper.tex');
  await expect(failedOther).toContainText('Convert');
  await expect(failedOther).toContainText('HTML conversion could not finish.');
  await expect(failedOther).toContainText('Check that the document builds as PDF, then retry the conversion.');
  const failedPdf = dialog.locator('.task-center-entry[data-task-id="fail-1"]');
  await expect(failedPdf).toContainText('Attention Mechanics');
  await expect(failedPdf).toContainText('Undefined control sequence in main.tex');
  await expect(failedPdf).toContainText('Fix the undefined command in main.tex, then recompile.');
  await expect(dialog).not.toContainText('/tmp/');
  await page.screenshot({ path: 'test-results/task-center-desktop.png', animations: 'disabled' });

  await failedPdf.getByRole('button', { name: 'View details', exact: true }).click();
  await expect(failedPdf.locator('.error-report')).toBeVisible();
  await expect(failedPdf.getByText('Technical details', { exact: true })).toBeVisible();
  await failedPdf.getByText('Technical details', { exact: true }).click();
  await expect(failedPdf.locator('.error-report-detail-body pre')).toContainText('Undefined control sequence');
  await expect(failedPdf.getByRole('button', { name: 'Copy details', exact: true })).toBeVisible();
  await failedPdf.getByRole('button', { name: 'Hide details', exact: true }).click();
  await expect(failedPdf.locator('.error-report')).toHaveCount(0);

  await failedPdf.getByRole('button', { name: 'Retry', exact: true }).click();
  await expect(dialog.locator('.task-center-entry[data-task-id="fail-1"]')).toHaveCount(0);
  const retried = dialog.locator('.task-center-entry[data-task-id="retry-1"]');
  await expect(retried).toHaveAttribute('data-status', 'running');
  assert.deepEqual(desktop.requests.find(item => item.action === 'compile'), { action: 'compile', projectId: 'paper', document: 'main.tex' });
  assert.ok(desktop.requests.some(item => item.action === 'dismiss' && item.id === 'fail-1' && item.ok));

  // A running task that succeeds disappears from the list and badge.
  const running = desktop.tasks.find(task => task.id === 'run-1');
  running.status = 'succeeded'; running.stage = 'done'; running.finishedAt = Date.now(); delete running.progress;
  await desktop.refresh();
  await expect(dialog.locator('.task-center-entry[data-task-id="run-1"]')).toHaveCount(0);
  await expect(trigger.locator('.task-center-badge')).toHaveText('2');

  // A running task that fails stays visible with its cause and next step.
  const retryTask = desktop.tasks.find(task => task.id === 'retry-1');
  retryTask.status = 'failed'; retryTask.stage = 'failed'; retryTask.finishedAt = Date.now();
  retryTask.error = 'Missing bibliography file.';
  retryTask.errorReport = { kind: 'missing_file', operation: 'Compilation failed', message: 'Missing bibliography file in {file}.', file: 'main.tex', step: 'Compile', next: 'Restore or update the bibliography path in {file}, then retry.', details: 'I couldn\'t open database file main.bbl' };
  await desktop.refresh();
  await expect(retried).toHaveAttribute('data-status', 'failed');
  await expect(retried).toContainText('Missing bibliography file in main.tex.');
  await expect(retried).toContainText('Restore or update the bibliography path in main.tex, then retry.');

  await retried.getByRole('button', { name: 'Dismiss', exact: true }).click();
  await expect(dialog.locator('.task-center-entry[data-task-id="retry-1"]')).toHaveCount(0);
  assert.ok(desktop.requests.some(item => item.action === 'dismiss' && item.id === 'retry-1' && item.ok));
  await expect(trigger.locator('.task-center-badge')).toHaveText('1');

  // Dismissed failures stay gone after a reload.
  await page.reload();
  await expect(page.locator('.task-center-trigger .task-center-badge')).toHaveText('1');
  await page.locator('.task-center-trigger').click();
  await expect(dialog.locator('.task-center-entry')).toHaveCount(1);
  await expect(dialog.locator('.task-center-entry[data-task-id="retry-1"]')).toHaveCount(0);

  // Open switches to the project and document page for the failed conversion.
  await failedOther.getByRole('button', { name: 'Open', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Document: Other paper', exact: true })).toBeVisible();
  assert.equal(await page.evaluate(() => localStorage.getItem('papilot:project')), 'other');

  // Clear all persists across reload and leaves a clean empty state.
  await page.locator('.task-center-trigger').click();
  const otherDialog = page.getByRole('dialog', { name: 'Task center', exact: true });
  await expect(otherDialog.locator('.task-center-entry')).toHaveCount(1);
  await otherDialog.getByRole('button', { name: 'Clear all', exact: true }).click();
  await expect(otherDialog.locator('.task-center-entry')).toHaveCount(0);
  await expect(otherDialog.getByText('No running or failed tasks.', { exact: true })).toBeVisible();
  assert.ok(desktop.requests.some(item => item.action === 'clear' && item.cleared === 1));
  await expect(page.locator('.task-center-trigger .task-center-badge')).toHaveCount(0);
  await page.reload();
  await expect(page.locator('.task-center-trigger')).toBeVisible();
  await expect(page.locator('.task-center-trigger .task-center-badge')).toHaveCount(0);
  await page.locator('.task-center-trigger').click();
  await expect(page.getByRole('dialog', { name: 'Task center', exact: true }).getByText('No running or failed tasks.', { exact: true })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog', { name: 'Task center', exact: true })).toHaveCount(0);
  await expect(page.locator('.task-center-trigger')).toBeFocused();
  await desktop.context.close();

  const phone = await fixture({ viewport: { width: 390, height: 844 }, hasTouch: true });
  await expect(phone.page.locator('.sidebar .task-center-link')).toHaveCount(0);
  await expect(phone.page.locator('.task-center-trigger')).toHaveCount(1);
  await expect(phone.page.locator('.workspace-navigation .task-center-trigger')).toBeVisible();
  assert.ok(await phone.page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), 'phone layout overflows horizontally');
  await phone.page.locator('.workspace-navigation .task-center-trigger').click();
  const phoneDialog = phone.page.getByRole('dialog', { name: 'Task center', exact: true });
  await expect(phoneDialog).toBeVisible();
  const box = await phoneDialog.boundingBox();
  assert.ok(box && box.x >= 0 && box.y >= 0 && box.x + box.width <= 391 && box.y + box.height <= 845, 'phone task center stays inside the viewport');
  await expect(phoneDialog.locator('.task-center-entry')).toHaveCount(3);
  const phoneFailed = phoneDialog.locator('.task-center-entry[data-task-id="fail-1"]');
  await phoneFailed.getByRole('button', { name: 'View details', exact: true }).click();
  await expect(phoneFailed.locator('.error-report')).toBeVisible();
  await phone.page.screenshot({ path: 'test-results/task-center-phone.png', animations: 'disabled' });
  await phone.page.keyboard.press('Escape');
  await expect(phoneDialog).toHaveCount(0);
  await expect(phone.page.locator('.workspace-navigation .task-center-trigger')).toBeFocused();
  await phone.context.close();

  assert.deepEqual(errors, []);
  console.log('PASS: task center top bar shows running and failed tasks, live transitions, failure detail, retry, open, dismiss, clear-all, and phone layout.');
} finally {
  await browser.close();
  await server.close();
}
