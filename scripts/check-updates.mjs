import { readyRequirements } from './required-tools-fixture.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import Fastify from 'fastify';
import staticFiles from '@fastify/static';
import { chromium, expect } from './playwright.mjs';
import { selectOption } from './select.mjs';

const server = Fastify();
await server.register(staticFiles, { root: path.resolve('dist') });
await server.listen({ host: '127.0.0.1', port: 0 });
const origin = `http://127.0.0.1:${server.server.address().port}`;
const browser = await chromium.launch({ channel: process.env.PAPILOT_BROWSER_CHANNEL || 'chrome', headless: true });
const state = { version: '0.6.0', csrf: 'fixture', projects: [], tasks: [], requests: [], runtime: { connected: true, authenticated: false, account: null, error: null, models: [] } };
let update = { currentVersion: '0.6.0', latestVersion: '0.6.0', phase: 'idle', checkedAt: Date.now(), error: null, canUpdate: true }, offline = false;
const installs = [], cancels = [], errors = [];
const devVersion = '0.7.0-dev.' + 'a'.repeat(40), channels = [];
fs.mkdirSync('test-results', { recursive: true });
try {
  const context = await browser.newContext({ locale: 'zh-CN', viewport: { width: 1440, height: 900 } });
  await context.addInitScript(() => { localStorage.setItem('papilot:setup-seen', '1'); });
  await context.route('**/api/**', route => {
    const pathname = new URL(route.request().url()).pathname;
    if (pathname === '/api/runtime/requirements') return route.fulfill({ json: readyRequirements });
    if (pathname === '/api/task-center') return route.fulfill({ json: { tasks: [], active: 0 } });
    if (pathname === '/api/state') return route.fulfill({ json: state });
    if (pathname === '/api/updates') return offline ? route.abort() : route.fulfill({ json: update });
    if (pathname === '/api/updates/install') { installs.push(route.request().postDataJSON()); update.phase = 'installing'; return route.fulfill({ json: update }); }
    if (pathname === '/api/updates/cancel') { cancels.push(true); update = { ...update, phase: 'available', progress: undefined, canCancel: undefined, error: null }; return route.fulfill({ json: update }); }
    if (pathname === '/api/updates/channel') {
      const { channel } = route.request().postDataJSON(); channels.push(channel);
      update = { ...update, channel, latestVersion: channel === 'dev' ? devVersion : '0.7.0', error: null };
      update.phase = update.latestVersion === update.currentVersion ? 'idle' : 'available';
      return route.fulfill({ json: update });
    }
    if (pathname === '/api/updates/check') return route.fulfill({ json: update });
    if (pathname === '/api/events') return route.fulfill({ contentType: 'text/event-stream', body: ': fixture\n\n' });
    return route.fulfill({ json: {} });
  });
  const page = await context.newPage();
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(origin); await page.getByRole('button', { name: '设置', exact: true }).waitFor();
  assert.equal(await page.locator('.update-badge').count(), 0, 'Up-to-date installations do not show an update badge');
  await expect(page.locator('.brand-version')).toHaveText('v0.6.0');
  update = { ...update, latestVersion: '0.7.0', phase: 'available' };
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  const badge = page.locator('.update-badge'); await badge.waitFor();
  const settings = await page.getByRole('button', { name: '设置', exact: true }).boundingBox(), tag = await badge.boundingBox();
  assert.ok(Math.abs(tag.y + tag.height / 2 - settings.y - settings.height / 2) < 1, 'The version and update dot stay on the same row as Settings');
  await expect(badge).toHaveText('v0.6.0');
  await expect(badge).toHaveAccessibleName(/有新版本.*v0\.7\.0/);
  await expect(badge.locator('.update-dot')).toBeVisible();
  assert.equal(await page.locator('a .update-badge').count(), 0, 'The update button is separate from the home link');
  await page.locator('.sidebar-footer').screenshot({ path: 'test-results/update-badge.png' });
  await badge.click();
  const dialog = page.getByRole('dialog', { name: '更新 Papilot', exact: true }); await dialog.waitFor();
  await page.screenshot({ path: 'test-results/update-dialog.png' });
  await dialog.getByRole('button', { name: '稍后', exact: true }).click(); assert.equal(installs.length, 0);
  assert.ok(await badge.evaluate(element => element === document.activeElement));
  await badge.click(); await dialog.getByRole('button', { name: '更新到 0.7.0', exact: true }).click();
  await dialog.getByText('正在下载并检查新版本…', { exact: true }).waitFor();
  await expect(badge).toHaveAttribute('aria-busy', 'true');
  await expect(badge).toHaveText('v0.6.0');
  assert.deepEqual(installs, [{ version: '0.7.0' }]);
  assert.equal(await dialog.getByRole('button', { name: '更新到 0.7.0', exact: true }).count(), 0);
  update.phase = 'waiting'; await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await dialog.getByText('更新已就绪，将在任务和 PDF 编译完成后重启。', { exact: true }).waitFor();
  update.phase = 'failed'; update.error = 'Startup check failed.';
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await dialog.getByRole('button', { name: '重试更新', exact: true }).click();
  assert.equal(installs.length, 2);
  update.phase = 'restarting'; update.error = null;
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await dialog.getByText('正在重启 Papilot，页面将自动重连，草稿会保留。', { exact: true }).waitFor();
  offline = true; await page.evaluate(() => window.dispatchEvent(new Event('online')));
  assert.ok(await dialog.isVisible(), 'The update panel survives a disconnected restart');
  await page.evaluate(() => localStorage.setItem('papilot:update-test-draft', 'keep this draft'));
  offline = false; update.phase = 'updated'; update.currentVersion = state.version = '0.7.0';
  await Promise.all([page.waitForNavigation(), page.evaluate(() => window.dispatchEvent(new Event('online')))]);
  assert.equal(await page.evaluate(() => localStorage.getItem('papilot:update-test-draft')), 'keep this draft');
  await page.getByRole('button', { name: '设置', exact: true }).waitFor();
  assert.equal(await page.locator('.update-badge').count(), 0);
  await expect(page.locator('.brand-version')).toHaveText('v0.7.0');
  await page.getByRole('button', { name: '设置', exact: true }).click();
  const settingsDialog = page.getByRole('dialog', { name: '设置', exact: true });
  const channel = settingsDialog.getByRole('combobox', { name: '更新通道', exact: true });
  await expect(channel).toHaveAttribute('data-value', 'stable');
  await settingsDialog.getByRole('button', { name: '检查更新', exact: true }).click();
  await expect(settingsDialog.locator('.update-current-status')).toContainText('已是最新版本');
  assert.equal(await settingsDialog.locator('.update-status').count(), 0, 'Up to date renders inline without a nested status card');
  await selectOption(channel, 'dev');
  await expect(settingsDialog.getByText('0.7.0-dev.aaaaaaa', { exact: true })).toBeVisible();
  assert.equal(installs.length, 2, 'changing channels only checks; it never installs automatically');
  await settingsDialog.getByRole('button', { name: '立即更新', exact: true }).click();
  assert.deepEqual(installs.at(-1), { version: devVersion });
  await expect(channel).toBeDisabled();
  await expect(settingsDialog.getByText('正在下载并构建选定的 GitHub 提交…', { exact: true })).toBeVisible();
  update.phase = 'failed'; update.error = 'The dev build needs at least 2 GB of free disk space. Free some space and retry.';
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await expect(settingsDialog.getByRole('alert')).toContainText('至少需要 2 GB');
  await expect(channel).toBeEnabled();
  await page.setViewportSize({ width: 320, height: 700 });
  await page.screenshot({ path: 'test-results/dev-updates-mobile.png', animations: 'disabled' });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 320);
  update.error = null; update.phase = 'updated'; update.currentVersion = state.version = devVersion;
  await Promise.all([page.waitForNavigation(), page.evaluate(() => window.dispatchEvent(new Event('online')))]);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await expect(channel).toHaveAttribute('data-value', 'dev');
  await selectOption(channel, 'stable');
  await settingsDialog.getByRole('button', { name: '立即更新', exact: true }).click();
  assert.deepEqual(installs.at(-1), { version: '0.7.0' }, 'returning to stable is available from a dev build');
  assert.deepEqual(channels, ['dev', 'stable']);
  await settingsDialog.getByRole('button', { name: '关闭', exact: true }).click();
  update = { ...update, currentVersion: devVersion, latestVersion: devVersion, phase: 'idle' }; state.version = devVersion;
  update = { ...update, latestVersion: '0.8.0', phase: 'available' };
  await page.reload(); await badge.waitFor();
  const version = page.locator('.brand-version');
  await expect(version).toHaveText('v0.7.0-dev.aaaaaaa');
  assert.ok(await version.evaluate(element => element.scrollWidth <= element.clientWidth), 'The update action must not clip a development version');
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.locator('.sidebar-footer').screenshot({ path: 'test-results/update-badge-dark.png' });
  await page.setViewportSize({ width: 320, height: 640 });
  await page.getByRole('button', { name: '显示任务列表', exact: true }).click();
  await badge.waitFor();
  assert.ok(await version.evaluate(element => element.scrollWidth <= element.clientWidth), 'The full development version also fits on a phone');
  await page.locator('.sidebar-footer').screenshot({ path: 'test-results/update-badge-mobile.png' });
  await badge.click(); await dialog.waitFor();
  assert.ok((await dialog.boundingBox()).width <= 320);
  await page.screenshot({ path: 'test-results/update-dialog-mobile.png', animations: 'disabled' });
  await dialog.getByRole('button', { name: '稍后', exact: true }).click();
  // The development desktop app has no channel and links to installers.
  await page.setViewportSize({ width: 1440, height: 900 });
  state.version = '0.8.0';
  update = { currentVersion: '0.8.0', latestVersion: null, phase: 'idle', checkedAt: null, error: null, canUpdate: false, downloadUrl: 'https://github.com/PapilotAI/papilot/releases' };
  await page.reload();
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await expect(settingsDialog.getByRole('button', { name: '检查更新', exact: true })).toBeVisible();
  assert.equal(await channel.count(), 0, 'The development desktop app runs its checkout');
  assert.equal(await settingsDialog.getByText(/npm/).count(), 0);
  await settingsDialog.getByRole('button', { name: '关闭', exact: true }).click();
  // Packaged desktop apps choose Stable or Dev and update in place.
  update = { currentVersion: '0.8.0', latestVersion: '0.8.0', phase: 'idle', checkedAt: Date.now(), error: null, canUpdate: true, channel: 'stable' };
  await page.reload();
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await expect(settingsDialog.getByRole('button', { name: '检查更新', exact: true })).toBeVisible();
  await expect(settingsDialog.locator('.update-current-status')).toContainText('已是最新版本');
  assert.equal(await settingsDialog.locator('.update-status').count(), 0, 'Up to date renders inline without a nested status card');
  assert.equal(await settingsDialog.getByRole('link', { name: '下载桌面版更新', exact: true }).count(), 0, 'An up-to-date desktop app offers nothing to download');
  assert.equal(await settingsDialog.getByText(/npm/).count(), 0);
  update.error = 'Could not check for updates. Try again when connected.';
  await settingsDialog.getByRole('button', { name: '检查更新', exact: true }).click();
  await expect(settingsDialog.getByRole('alert')).toContainText('检查网络连接');
  update.error = null;
  await expect(channel).toHaveAttribute('data-value', 'stable');
  await settingsDialog.screenshot({ path: 'test-results/desktop-updates.png' });
  await settingsDialog.getByRole('button', { name: '关闭', exact: true }).click();
  const downloadUrl = 'https://github.com/PapilotAI/papilot/releases/tag/v0.9.0';
  // A release built for another installer shell links to that installer.
  update = { ...update, latestVersion: '0.9.0', phase: 'available', downloadUrl };
  await page.reload(); await badge.waitFor(); await badge.click(); await dialog.waitFor();
  await expect(dialog.getByRole('link', { name: '下载桌面版更新', exact: true })).toHaveAttribute('href', downloadUrl);
  await expect(dialog.getByText('从 GitHub Releases 下载适合当前系统的最新桌面版。文档和设置会保留。', { exact: true })).toBeVisible();
  assert.equal(await dialog.getByText(/npm/).count(), 0, 'A release that needs a new installer is not an npm problem');
  await page.screenshot({ path: 'test-results/desktop-installer-dialog.png' });
  await dialog.getByRole('button', { name: '稍后', exact: true }).click();
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await expect(settingsDialog.getByRole('link', { name: '下载桌面版更新', exact: true })).toBeVisible();
  await expect(settingsDialog.locator('#update-latest-version')).toContainText('0.9.0');
  await expect(channel).toBeVisible();
  assert.equal(await settingsDialog.getByRole('button', { name: '立即更新', exact: true }).count(), 0, 'An installer download is not an in-place update');
  await settingsDialog.screenshot({ path: 'test-results/desktop-installer-settings.png' });
  await settingsDialog.getByRole('button', { name: '关闭', exact: true }).click();
  // Direct platform installer fallback shows direct download + release notes.
  const directUrl = 'https://github.com/PapilotAI/papilot/releases/download/v0.9.0/Papilot-0.9.0-mac-arm64.dmg';
  update = { currentVersion: '0.8.0', latestVersion: '0.9.0', phase: 'available', checkedAt: Date.now(), error: null, canUpdate: true, channel: 'stable', downloadUrl: directUrl, releaseNotesUrl: downloadUrl };
  await page.reload();
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await expect(settingsDialog.getByRole('link', { name: '下载桌面版更新', exact: true })).toHaveAttribute('href', directUrl);
  await expect(settingsDialog.getByRole('link', { name: '更新日志', exact: true })).toHaveAttribute('href', downloadUrl);
  await settingsDialog.screenshot({ path: 'test-results/desktop-direct-download.png', animations: 'disabled' });
  // In-app installer download shows native <progress>, MB/percent and Cancel.
  update = {
    currentVersion: '0.8.0', latestVersion: '0.9.0', phase: 'installing', checkedAt: Date.now(), error: null, canUpdate: true, channel: 'stable',
    updateMode: 'auto-installer', canCancel: true, progress: { downloaded: 48 * 1024 * 1024, total: 192 * 1024 * 1024 },
  };
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  const progressBar = settingsDialog.locator('progress.update-progress-bar');
  await expect(progressBar).toBeVisible();
  await expect(progressBar).toHaveAttribute('value', String(48 * 1024 * 1024));
  await expect(settingsDialog.getByText('48.0 MB / 192 MB', { exact: true })).toBeVisible();
  await expect(settingsDialog.getByText('25%', { exact: true })).toBeVisible();
  await settingsDialog.screenshot({ path: 'test-results/desktop-progress-settings-dark.png', animations: 'disabled' });
  await page.emulateMedia({ colorScheme: 'light' });
  await settingsDialog.screenshot({ path: 'test-results/desktop-progress-settings-light.png', animations: 'disabled' });
  await page.setViewportSize({ width: 320, height: 700 });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 320);
  await settingsDialog.screenshot({ path: 'test-results/desktop-progress-mobile.png', animations: 'disabled' });
  await page.setViewportSize({ width: 1440, height: 900 });
  await settingsDialog.getByRole('button', { name: '取消下载', exact: true }).click();
  assert.equal(cancels.length, 1);
  // Unsigned macOS open-installer downloads and opens the DMG directly.
  update = {
    currentVersion: '0.8.0', latestVersion: '0.9.0', phase: 'available', checkedAt: Date.now(), error: null, canUpdate: true, channel: 'stable',
    updateMode: 'open-installer',
  };
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await expect(settingsDialog.getByRole('button', { name: '下载安装包', exact: true })).toBeVisible();
  await settingsDialog.screenshot({ path: 'test-results/desktop-open-installer.png', animations: 'disabled' });
  update = { ...update, openedInstaller: 'Papilot-0.9.0-mac-arm64.dmg' };
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await expect(settingsDialog.getByText(/已下载并打开 Papilot-0\.9\.0-mac-arm64\.dmg/)).toBeVisible();
  await settingsDialog.screenshot({ path: 'test-results/desktop-dmg-opened.png', animations: 'disabled' });
  await settingsDialog.getByRole('button', { name: '关闭', exact: true }).click();
  // Installations that pin their own version (PAPILOT_INSTALL_METHOD) update outside Papilot.
  state.version = '0.9.0';
  for (const [packageManager, notice] of [['managed', '更新不由 Papilot 管理。'], ['nix', '更新由 Nix 管理。']]) {
    update = { currentVersion: '0.9.0', latestVersion: null, phase: 'idle', checkedAt: null, error: null, canUpdate: false, packageManager };
    await page.reload();
    await page.getByRole('button', { name: '设置', exact: true }).click();
    await expect(settingsDialog.getByText(notice, { exact: true })).toBeVisible();
    await expect(settingsDialog.locator('.update-current-version code')).toHaveText('0.9.0');
    assert.equal(await settingsDialog.getByRole('button', { name: '检查更新', exact: true }).count(), 0, 'There is nothing to check');
    assert.equal(await settingsDialog.locator('.update-status').count(), 0, 'No status invites a check');
    assert.equal(await channel.count(), 0, 'The installation chooses the version, so there is no channel');
    assert.equal(await settingsDialog.getByText(/npm/).count(), 0);
    assert.equal(await page.locator('.update-badge').count(), 0);
    if (packageManager === 'managed') {
      await settingsDialog.screenshot({ path: 'test-results/managed-updates.png' });
      await page.setViewportSize({ width: 320, height: 700 });
      await expect(settingsDialog.getByText(notice, { exact: true })).toBeVisible();
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 320);
      await page.screenshot({ path: 'test-results/managed-updates-mobile.png', animations: 'disabled' });
      await page.setViewportSize({ width: 1440, height: 900 });
    }
    await settingsDialog.getByRole('button', { name: '关闭', exact: true }).click();
  }
  assert.deepEqual(errors, []);
  console.log('PASS: Update discovery, compact badge, confirmation, progress, retry, automatic reconnect/reload, dark/mobile layout, desktop channels, installer links and managed installations');
} finally { await browser.close(); await server.close(); }
