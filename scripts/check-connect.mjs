import { demoLan, demoMcpSettings, disabledLan } from './connection-fixtures.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import Fastify from 'fastify';
import staticFiles from '@fastify/static';
import { chromium, expect } from './playwright.mjs';

const server = Fastify();
await server.register(staticFiles, { root: path.resolve('dist') });
await server.listen({ host: '127.0.0.1', port: 0 });
const browser = await chromium.launch({ channel: process.env.PAPILOT_BROWSER_CHANNEL || 'chrome', headless: true });
const origin = `http://127.0.0.1:${server.server.address().port}`;
const screenshotsDir = path.resolve('test-results/connect');
fs.mkdirSync(screenshotsDir, { recursive: true });

const runtime = {
  connected: true,
  authenticated: true,
  account: 'author@example.edu',
  error: null,
  models: [{ id: 'model', name: 'Research Model', isDefault: true, efforts: ['medium', 'high'], defaultEffort: 'high' }],
};

async function verifyLayout(page, label) {
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  assert.ok(overflow <= 1, `${label}: horizontal overflow ${overflow}px`);
}

try {
  // 1. Settings -> Papilot Connect (unconfigured guidance state) in desktop light & dark, and mobile.
  for (const variant of [
    { name: 'desktop-light', width: 1280, height: 800, theme: 'light', short: false },
    { name: 'desktop-dark', width: 1280, height: 800, theme: 'dark', short: false },
    { name: 'mobile-light', width: 390, height: 844, theme: 'light', short: false },
    { name: 'mobile-landscape', width: 640, height: 360, theme: 'light', short: true },
  ]) {
    const context = await browser.newContext({ viewport: { width: variant.width, height: variant.height } });
    await context.addInitScript(theme => {
      localStorage.setItem('papilot:language', 'en');
      localStorage.setItem('papilot:setup-seen', '1');
      localStorage.setItem('papilot:theme', theme);
    }, variant.theme);

    const state = {
      version: '0.16.0',
      csrf: 'fixture',
      projects: [],
      tasks: [],
      requests: [],
      runtime,
      connect: {
        enabled: false,
        environmentId: 'env_1234567890abcdef1234567890abcdef',
        label: 'Lab MacBook',
        clerkPublishableKey: '',
        clerkJwtTemplate: 'papilot-relay',
        relayUrl: '',
        hostedAppUrl: '',
        linked: false,
        linkRevoked: false,
        cloudUserId: null,
        linkedAt: null,
        tunnelUrl: null,
        tunnelHostname: null,
        activeSessions: 0,
        tunnel: {
          state: 'disabled',
          pid: null,
          protocol: null,
          readyConnections: 0,
          tunnelId: null,
          tunnelName: null,
          error: null,
          cloudflared: { available: false, supported: true, reason: 'cloudflared is not installed yet.' },
        },
        remote: false,
      },
    };

    await context.route('**/api/**', route => {
      const pathname = new URL(route.request().url()).pathname;
      if (pathname === '/api/lan') return route.fulfill({ json: demoLan });
      if (pathname === '/api/mcp-settings') return route.fulfill({ json: demoMcpSettings });
      if (pathname === '/api/mcp-settings/edge/reconnect') return route.fulfill({ json: demoMcpSettings });
      if (pathname === '/api/task-center') return route.fulfill({ json: { tasks: [], active: 0 } });
      if (pathname === '/api/state') return route.fulfill({ json: state });
      if (pathname === '/api/events') return route.fulfill({ contentType: 'text/event-stream', body: ': fixture\n\n' });
      return route.fulfill({ json: {} });
    });

    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', err => errors.push(err.message));
    await page.goto(origin);
    // Sidebar footer should stay clean with no extra Connect account button.
    await expect(page.locator('.connect-signin-chip, .connect-avatar-button')).toHaveCount(0);
    if (variant.width < 760) {
      await page.locator('.sidebar-toggle').first().click();
    }
    await page.locator('.settings-link').click();
    await page.locator('.settings-dialog').waitFor();
    const connectNav = page.locator('[data-settings-page="connect"]');
    await expect(connectNav).toBeVisible();
    await connectNav.click();
    await expect(page.getByText('Papilot Connect is not configured')).toBeVisible();
    await verifyLayout(page, `connect-unconfigured-${variant.name}`);
    await page.screenshot({ path: path.join(screenshotsDir, `connect-settings-${variant.name}.png`) });
    assert.deepEqual(errors, [], `Page errors on ${variant.name}: ${errors.join('; ')}`);
    await context.close();
  }

  // 1b. Three existing hosts, with both current and older Relay responses.
  for (const variant of [
    { name: 'desktop-dark', width: 1280, height: 800, theme: 'dark', limit: 1 },
    { name: 'mobile-light', width: 390, height: 844, theme: 'light', limit: undefined },
  ]) {
    const context = await browser.newContext({ viewport: { width: variant.width, height: variant.height } });
    await context.addInitScript(theme => {
      localStorage.setItem('papilot:language', 'en');
      localStorage.setItem('papilot:setup-seen', '1');
      localStorage.setItem('papilot:theme', theme);
    }, variant.theme);

    let linked = true;
    let previousHost = true;
    let removeAttempts = 0;
    let maxTunnelsOverride = variant.limit;
    let switchedTo = undefined;
    let sync = {
      enabled: true,
      scopes: { preferences: true, shortcuts: true, quickNotes: true, memory: true, skills: true, statistics: true },
      version: 3,
      lastSyncedAt: '2026-12-12T00:05:00.000Z',
      lastSyncedByDevice: 'LAPTOP-462ID7L6',
      lastError: null,
    };
    const makeState = () => ({
      version: '0.16.0',
      csrf: 'fixture',
      projects: [],
      tasks: [],
      requests: [],
      runtime,
      connect: {
        enabled: true,
        environmentId: 'env_1234567890abcdef1234567890abcdef',
        label: 'Chen-Mac-mini.local',
        // pk_live_* on 127.0.0.1 mounts DeviceOAuthShell cleanly with zero external Clerk CDN requests.
        clerkPublishableKey: 'pk_live_Y2xlcmsucGFwaWxvdC5haSQ',
        clerkJwtTemplate: 'papilot-relay',
        relayUrl: 'https://relay.papilot.ai',
        hostedAppUrl: '',
        linked,
        linkRevoked: false,
        cloudUserId: linked ? 'user_demo' : null,
        linkedAt: linked ? '2026-12-11T10:00:00.000Z' : null,
        tunnelUrl: linked ? 'https://e-demo-lab.papilot.app' : null,
        tunnelHostname: linked ? 'e-demo-lab.papilot.app' : null,
        activeSessions: linked ? 2 : 0,
        tunnel: {
          state: linked ? 'connected' : 'disabled',
          pid: linked ? 4242 : null,
          protocol: linked ? 'http2' : null,
          readyConnections: linked ? 4 : 0,
          tunnelId: linked ? 'tun_demo' : null,
          tunnelName: linked ? 'papilot-env_1234' : null,
          error: null,
          cloudflared: { available: true, executablePath: '/usr/local/bin/cloudflared', source: 'path', version: '2026.10.4' },
        },
        sync,
        remote: false,
      },
    });

    let accountProfile = {
      id: 'user_demo',
      firstName: 'Chen',
      lastName: '',
      name: 'Chen',
      email: 'author@example.edu',
      imageUrl: '',
      emails: [{ id: 'em_1', email: 'author@example.edu', primary: true, verified: true }],
      connectedAccounts: [
        { id: 'ext_1', provider: 'google', email: 'author@example.edu', label: 'author@example.edu' },
      ],
      hasPassword: false,
      activeSessionCount: 2,
      createdAt: '2026-12-11T00:00:00.000Z',
    };

    await context.route('https://relay.papilot.ai/**', route => {
      const url = new URL(route.request().url());
      if (url.pathname === '/v1/client/account/emails') {
        const body = route.request().postDataJSON() || {};
        const email = typeof body.email === 'string' ? body.email.trim() : '';
        const id = 'em_2';
        accountProfile = {
          ...accountProfile,
          emails: [...accountProfile.emails, { id, email, primary: false, verified: false }],
        };
        return route.fulfill({ json: { emailId: id, profile: accountProfile } });
      }
      if (url.pathname === '/v1/client/account/emails/verify') {
        const body = route.request().postDataJSON() || {};
        accountProfile = {
          ...accountProfile,
          emails: accountProfile.emails.map(item => item.id === body.emailId ? { ...item, verified: true } : item),
        };
        return route.fulfill({ json: accountProfile });
      }
      if (url.pathname === '/v1/client/account/emails/primary') {
        const body = route.request().postDataJSON() || {};
        accountProfile = {
          ...accountProfile,
          email: accountProfile.emails.find(item => item.id === body.emailId)?.email || accountProfile.email,
          emails: accountProfile.emails.map(item => ({ ...item, primary: item.id === body.emailId })),
        };
        return route.fulfill({ json: accountProfile });
      }
      if (url.pathname === '/v1/client/account/emails/delete') {
        const body = route.request().postDataJSON() || {};
        accountProfile = {
          ...accountProfile,
          emails: accountProfile.emails.filter(item => item.id !== body.emailId),
        };
        return route.fulfill({ json: accountProfile });
      }
      if (url.pathname === '/v1/client/account/external-accounts/start') {
        const body = route.request().postDataJSON() || {};
        return route.fulfill({ json: { url: `https://example.test/oauth/${body.provider || 'github'}` } });
      }
      if (url.pathname === '/v1/client/account/external-accounts/disconnect') {
        const body = route.request().postDataJSON() || {};
        accountProfile = {
          ...accountProfile,
          connectedAccounts: accountProfile.connectedAccounts.filter(item => item.id !== body.externalAccountId),
        };
        return route.fulfill({ json: accountProfile });
      }
      if (url.pathname === '/v1/client/account') {
        if (route.request().method() === 'POST') {
          const body = route.request().postDataJSON() || {};
          const first = typeof body.firstName === 'string' ? body.firstName.trim() : (accountProfile.firstName || '');
          const last = typeof body.lastName === 'string' ? body.lastName.trim() : (accountProfile.lastName || '');
          accountProfile = {
            ...accountProfile,
            firstName: first || null,
            lastName: last || null,
            name: [first, last].filter(Boolean).join(' ') || accountProfile.email,
          };
        }
        return route.fulfill({ json: accountProfile });
      }
      if (url.pathname === '/v1/client/t3chat-link') {
        return route.fulfill({ json: { available: false, link: null, maxTunnelsOverride } });
      }
      if (url.pathname === '/v1/client/environment-links/env_previous' && route.request().method() === 'DELETE') {
        removeAttempts++;
        // First fail before revocation. On the older Relay, fail during cleanup on retry.
        const failure = { status: 500, json: { code: 'internal_error', reason: 'upstream_unavailable' } };
        if (removeAttempts === 1) return route.fulfill(failure);
        previousHost = false;
        return route.fulfill(variant.limit === undefined ? failure : { json: { ok: true } });
      }
      if (url.pathname === '/v1/environments' && removeAttempts === 1 && variant.limit === undefined) {
        // An invalid list cannot confirm that the host was removed.
        return route.fulfill({ json: { environments: [{ environmentId: 'env_other' }] } });
      }
      return route.fulfill({
        json: {
          environments: [
            ...(previousHost ? [{
              environmentId: 'env_previous',
              label: 'Previous workstation',
              linkedAt: '2026-12-10T10:00:00.000Z',
              endpoint: { httpBaseUrl: 'https://e-previous.papilot.app/', wsBaseUrl: 'wss://e-previous.papilot.app/ws', providerKind: 'cloudflare_tunnel' },
            }] : []),
            {
              environmentId: 'env_windows_demo',
              label: 'LAPTOP-462ID7L6',
              linkedAt: '2026-12-11T17:54:00.000Z',
              endpoint: { httpBaseUrl: 'https://e-demo-win.papilot.app/', wsBaseUrl: 'wss://e-demo-win.papilot.app/ws', providerKind: 'cloudflare_tunnel' },
            },
            ...(linked ? [{
              environmentId: 'env_1234567890abcdef1234567890abcdef',
              label: 'Chen-Mac-mini.local',
              linkedAt: '2026-12-11T10:00:00.000Z',
              endpoint: { httpBaseUrl: 'https://e-demo-lab.papilot.app/', wsBaseUrl: 'wss://e-demo-lab.papilot.app/ws', providerKind: 'cloudflare_tunnel' },
            }] : []),
          ],
        },
      });
    });

    await context.route('**/api/**', route => {
      const pathname = new URL(route.request().url()).pathname;
      if (pathname === '/api/lan') return route.fulfill({ json: demoLan });
      if (pathname === '/api/mcp-settings') return route.fulfill({ json: demoMcpSettings });
      if (pathname === '/api/mcp-settings/edge/reconnect') return route.fulfill({ json: demoMcpSettings });
      if (pathname === '/api/task-center') return route.fulfill({ json: { tasks: [], active: 0 } });
      if (pathname === '/api/state') return route.fulfill({ json: makeState() });
      if (pathname === '/api/connect/oauth/session') {
        return route.fulfill({
          json: {
            available: true,
            signedIn: true,
            user: { id: 'user_demo', name: 'Chen', email: 'author@example.edu', imageUrl: '' },
          },
        });
      }
      if (pathname === '/api/connect/oauth/token') {
        return route.fulfill({ json: { token: 'oat_demo_token' } });
      }
      if (pathname === '/api/connect/oauth/user') {
        const body = route.request().postDataJSON() || {};
        return route.fulfill({
          json: {
            user: {
              id: 'user_demo',
              name: typeof body.name === 'string' ? body.name : accountProfile.name,
              email: 'author@example.edu',
              imageUrl: '',
            },
          },
        });
      }
      if (pathname === '/api/connect/unlink') {
        linked = false;
        return route.fulfill({ json: makeState().connect });
      }
      if (pathname === '/api/connect/sync/config') {
        const body = route.request().postDataJSON() || {};
        sync = {
          ...sync,
          ...(typeof body.enabled === 'boolean' ? { enabled: body.enabled } : {}),
          ...(body.scopes ? { scopes: { ...sync.scopes, ...body.scopes } } : {}),
        };
        return route.fulfill({ json: sync });
      }
      if (pathname === '/api/connect/sync/preview') {
        return route.fulfill({
          json: {
            hasCloudData: true,
            version: 3,
            updatedAt: '2026-12-12T00:05:00.000Z',
            updatedByDevice: 'LAPTOP-462ID7L6',
          },
        });
      }
      if (pathname === '/api/connect/sync/clear') {
        sync = {
          ...sync,
          enabled: false,
          version: 0,
          lastSyncedAt: null,
          lastSyncedByDevice: null,
          lastError: null,
        };
        return route.fulfill({ json: sync });
      }
      if (pathname === '/api/connect/sync/now') {
        const body = route.request().postDataJSON() || {};
        if (body.mode === 'pull') {
          return route.fulfill({ json: { action: 'noop', state: sync, appliedClientSettings: null, serverChanged: false } });
        }
        sync = {
          ...sync,
          ...(body.activate ? { enabled: true } : {}),
          version: sync.version + 1,
          lastSyncedAt: '2026-12-12T00:10:00.000Z',
          lastSyncedByDevice: 'Chen-Mac-mini.local',
        };
        return route.fulfill({ json: { action: 'pushed', state: sync, appliedClientSettings: null, serverChanged: false } });
      }
      if (pathname === '/api/connect/remote/switch') {
        const body = route.request().postDataJSON() || {};
        switchedTo = body.environmentId ?? null;
        return route.fulfill({ json: { activeRemote: switchedTo ? { environmentId: switchedTo, label: 'LAPTOP-462ID7L6' } : null } });
      }
      if (pathname === '/api/events') return route.fulfill({ contentType: 'text/event-stream', body: ': fixture\n\n' });
      return route.fulfill({ json: {} });
    });

    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', err => errors.push(err.message));
    await page.goto(origin);
    await expect(page.locator('.connect-signin-chip, .connect-avatar-button')).toHaveCount(0);
    if (variant.width < 760) {
      await page.locator('.sidebar-toggle').first().click();
    }
    // Idle state collapses .sidebar-status cleanly without taking vertical space.
    await expect(page.locator('.sidebar-status .host-status')).toHaveCount(0);
    assert.equal(await page.locator('.sidebar-status').evaluate(el => getComputedStyle(el).display), 'none');
    // Sidebar shows the compact computer switcher when another computer is linked.
    const envSwitcher = page.locator('.connect-env-switcher');
    await expect(envSwitcher).toBeVisible();
    await expect(envSwitcher).toContainText('Chen-Mac-mini.local');
    await envSwitcher.click();
    await expect(page.getByRole('menuitemradio', { name: /LAPTOP-462ID7L6/ }).or(page.getByRole('menuitem', { name: /LAPTOP-462ID7L6/ }))).toBeVisible();
    await page.screenshot({ path: path.join(screenshotsDir, `connect-env-switcher-${variant.name}.png`), animations: 'disabled' });
    await page.keyboard.press('Escape');
    await page.locator('.settings-link').click();
    await page.locator('.settings-dialog').waitFor();
    const topConnectEntry = page.locator('.settings-connect-entry[data-settings-page="connect"]');
    await expect(topConnectEntry).toBeVisible();
    await expect(topConnectEntry).toContainText('Chen');
    await expect(topConnectEntry).toContainText('Connections');
    if (variant.width < 760) {
      await verifyLayout(page, `connect-settings-browse-${variant.name}`);
      await page.screenshot({ path: path.join(screenshotsDir, `connect-settings-browse-${variant.name}.png`), animations: 'disabled' });
    }
    await topConnectEntry.click();
    await expect(page.getByText('Your other devices can access this computer through Papilot Connect.')).toBeVisible();
    await expect(page.locator('.settings-dialog').getByText('Connected', { exact: true })).toBeVisible();
    await expect(page.getByText('HTTP2')).toHaveCount(0);
    // Existing hosts survive the lower cap. Report the real count without exceeding the numeric meter range.
    const previous = page.getByRole('listitem').filter({ hasText: 'Previous workstation' });
    const overLimit = page.getByRole('meter', { name: '3/1 tunnels used' });
    await expect(overLimit).toHaveAttribute('aria-valuetext', '3/1 tunnels used');
    await expect(overLimit).toHaveAttribute('aria-valuenow', '1');
    await expect(previous.getByRole('button', { name: 'Switch' })).toBeEnabled();
    await verifyLayout(page, `connect-over-limit-${variant.name}`);
    await page.screenshot({ path: path.join(screenshotsDir, `connect-over-limit-${variant.name}.png`), animations: 'disabled' });
    await previous.getByRole('button', { name: 'Remove' }).click();
    const confirmRemoval = previous.getByRole('button', { name: 'Confirm' });
    await confirmRemoval.click();
    const removalAlert = page.locator('.settings-dialog').getByRole('alert');
    await expect(removalAlert).toHaveText('Request failed. Please try again.');
    await expect(confirmRemoval).toBeEnabled();
    await expect(overLimit).toBeVisible();
    await removalAlert.scrollIntoViewIfNeeded();
    await verifyLayout(page, `connect-remove-error-${variant.name}`);
    await page.screenshot({ path: path.join(screenshotsDir, `connect-remove-error-${variant.name}.png`), animations: 'disabled' });
    await confirmRemoval.click();
    await expect(previous).toHaveCount(0);
    await expect(removalAlert).toHaveCount(0);
    assert.equal(removeAttempts, 2);
    const quotaMeter = page.getByRole('meter', { name: '2/1 tunnels used' });
    await expect(quotaMeter).toBeVisible();
    await expect(quotaMeter).toHaveAttribute('aria-valuemin', '0');
    await expect(quotaMeter).toHaveAttribute('aria-valuemax', '1');
    await expect(quotaMeter).toHaveAttribute('aria-valuenow', '1');
    await expect(page.getByText('Settings Sync')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Clear cloud data' })).toBeVisible();
    await expect(page.getByRole('region', { name: 'Linked computers' }).getByText('LAPTOP-462ID7L6', { exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Switch', exact: true })).toBeVisible();
    // No raw tunnel URLs cluttering the settings card.
    await expect(page.getByText('https://e-demo-lab.papilot.app')).toHaveCount(0);
    await verifyLayout(page, `connect-linked-${variant.name}`);
    await page.screenshot({ path: path.join(screenshotsDir, `connect-linked-${variant.name}.png`), animations: 'disabled' });
    const connectToggle = page.getByRole('switch', { name: 'Papilot Connect' });
    await expect(connectToggle).toBeChecked();
    await connectToggle.click();
    await expect(connectToggle).not.toBeChecked();
    await expect(page.getByRole('meter', { name: '1/1 tunnel used' })).toBeVisible();
    await verifyLayout(page, `connect-at-limit-${variant.name}`);
    await page.screenshot({ path: path.join(screenshotsDir, `connect-at-limit-${variant.name}.png`), animations: 'disabled' });
    // Clear cloud data -> Confirm clear resets sync to disabled (version 0).
    await page.getByRole('button', { name: 'Clear cloud data' }).click();
    await page.getByRole('button', { name: 'Confirm clear' }).click();
    const syncToggle = page.getByRole('switch', { name: 'Settings Sync' });
    await expect(syncToggle).not.toBeChecked();
    // Scope chips stay visible BEFORE enabling sync so sensitive scopes can be excluded prior to first upload.
    const memoryChip = page.getByRole('group', { name: 'Synced items' }).getByRole('button', { name: 'Memory', exact: true });
    await expect(memoryChip).toBeVisible();
    await expect(memoryChip).toHaveAttribute('aria-pressed', 'true');
    await memoryChip.click();
    await expect(memoryChip).toHaveAttribute('aria-pressed', 'false');
    await expect(syncToggle).not.toBeChecked();
    // Turning sync back on when cloud data exists opens the first-sync choice bar.
    await syncToggle.click();
    await expect(page.getByRole('button', { name: 'Merge' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Use cloud' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Use local' })).toBeVisible();
    await verifyLayout(page, `connect-sync-choice-${variant.name}`);
    await page.screenshot({ path: path.join(screenshotsDir, `connect-sync-choice-${variant.name}.png`) });
    await page.getByRole('button', { name: 'Merge' }).click();
    await expect(syncToggle).toBeChecked();
    // Manage account opens the dedicated Account sub-page inside Settings without redirecting or opening a popup.
    let popupOpened = false;
    page.on('popup', () => { popupOpened = true; });
    await page.getByRole('button', { name: 'Manage account' }).click();
    await expect(page.getByRole('region', { name: 'Account settings' })).toBeVisible();
    await expect(page.getByText('Profile details')).toBeVisible();
    await expect(page.getByText('Google')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Add email address' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Connect account' })).toBeVisible();
    assert.equal(popupOpened, false, 'Manage account must stay inside Settings');
    await verifyLayout(page, `connect-account-profile-${variant.name}`);
    await page.screenshot({ path: path.join(screenshotsDir, `connect-account-profile-${variant.name}.png`) });
    await page.getByRole('button', { name: 'Update profile' }).click();
    await page.getByLabel('Last name').fill('Lin');
    // Triggering a SettingsDialog re-render (e.g. via search input) must NOT wipe the open edit form.
    if (variant.width >= 760) {
      await page.getByLabel('Search settings').fill('account');
      await page.getByLabel('Search settings').fill('');
      await expect(page.getByLabel('Last name')).toHaveValue('Lin');
    }
    await page.screenshot({ path: path.join(screenshotsDir, `connect-account-edit-${variant.name}.png`) });
    await page.getByRole('button', { name: 'Save' }).click();
    await expect(page.getByRole('region', { name: 'Account settings' }).getByText('Chen Lin')).toBeVisible();
    if (variant.width >= 760) {
      await expect(topConnectEntry).toContainText('Chen Lin');
    }
    // Add email -> enter verification code -> verify -> secondary email gets Set as primary / Remove.
    await page.getByRole('button', { name: 'Add email address' }).click();
    await page.getByLabel('Email address').fill('lab@example.edu');
    await page.getByRole('button', { name: 'Continue' }).click();
    await expect(page.getByText('Verify email address')).toBeVisible();
    await page.screenshot({ path: path.join(screenshotsDir, `connect-account-verify-email-${variant.name}.png`) });
    await page.getByLabel('Verification code').fill('123456');
    await page.locator('form').getByRole('button', { name: 'Verify', exact: true }).click();
    await expect(page.getByText('lab@example.edu', { exact: true })).toBeVisible();
    // Overflow menu on secondary email exposes Set as primary & Remove.
    await page.getByRole('button', { name: 'lab@example.edu' }).click();
    await expect(page.getByRole('menuitem', { name: 'Set as primary' })).toBeVisible();
    await page.keyboard.press('Escape');
    // Connect account opens a native floating popover menu (showing GitHub since Google is already connected).
    await page.getByRole('button', { name: 'Connect account' }).click();
    await expect(page.getByRole('menuitem', { name: 'GitHub' })).toBeVisible();
    await page.screenshot({ path: path.join(screenshotsDir, `connect-account-connect-provider-${variant.name}.png`), animations: 'disabled' });
    await page.keyboard.press('Escape');
    await page.getByRole('tab', { name: 'Security' }).click();
    await expect(page.getByText('Active devices')).toBeVisible();
    await expect(page.getByText('2 active sessions')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Delete account' })).toBeVisible();
    await verifyLayout(page, `connect-account-security-${variant.name}`);
    await page.screenshot({ path: path.join(screenshotsDir, `connect-account-security-${variant.name}.png`) });
    // An account-specific limit takes precedence when the user returns to Connect.
    maxTunnelsOverride = 5;
    await page.locator('.settings-content-header').getByRole('button', { name: 'Connections' }).click();
    await expect(page.getByText('Settings Sync')).toBeVisible();
    await expect(page.getByRole('meter', { name: '1/5 tunnel used' })).toHaveAttribute('aria-valuemax', '5');
    // Clicking Switch switches in-place via /api/connect/remote/switch with zero popups.
    const switchResponse = page.waitForResponse(res => new URL(res.url()).pathname === '/api/connect/remote/switch');
    await page.getByRole('button', { name: 'Switch', exact: true }).click();
    await switchResponse;
    assert.equal(switchedTo, 'env_windows_demo');
    assert.equal(popupOpened, false, 'Switch must stay inside the same window');
    assert.deepEqual(errors, [], `Page errors on linked ${variant.name}: ${errors.join('; ')}`);
    await context.close();
  }

  // 1c. Active task status row sits below the task list and above the Connect computer switcher.
  for (const variant of [
    { name: 'desktop-light', width: 1280, height: 800, theme: 'light', short: false },
    { name: 'desktop-dark', width: 1280, height: 800, theme: 'dark', short: false },
    { name: 'mobile-light', width: 390, height: 844, theme: 'light', short: false },
    { name: 'mobile-landscape', width: 640, height: 360, theme: 'light', short: true },
  ]) {
    const context = await browser.newContext({ viewport: { width: variant.width, height: variant.height } });
    await context.addInitScript(theme => {
      localStorage.setItem('papilot:language', 'en');
      localStorage.setItem('papilot:setup-seen', '1');
      localStorage.setItem('papilot:theme', theme);
      localStorage.setItem('papilot:project', 'paper-1');
    }, variant.theme);

    const now = Date.now();
    const state = {
      version: '0.17.2',
      csrf: 'fixture',
      gitAvailable: true,
      projects: [{ id: 'paper-1', name: 'Attention Mechanisms', path: '/tmp/paper', createdAt: now - 3600_000 }],
      tasks: [
        {
          id: 'task-running',
          projectId: 'paper-1',
          title: 'Clarify introduction',
          status: 'running',
          createdAt: now - 120_000,
          updatedAt: now - 5_000,
        },
        {
          id: 'task-idle',
          projectId: 'paper-1',
          title: 'Polish related work',
          status: 'reviewing',
          createdAt: now - 600_000,
          updatedAt: now - 300_000,
        },
      ],
      requests: [],
      runtime,
      connect: {
        enabled: true,
        environmentId: 'env_1234567890abcdef1234567890abcdef',
        label: 'Chen-Mac-mini.local',
        clerkPublishableKey: 'pk_live_Y2xlcmsucGFwaWxvdC5haSQ',
        clerkJwtTemplate: 'papilot-relay',
        relayUrl: 'https://relay.papilot.ai',
        hostedAppUrl: '',
        linked: true,
        linkRevoked: false,
        cloudUserId: 'user_demo',
        linkedAt: '2026-12-11T10:00:00.000Z',
        tunnelUrl: 'https://e-demo-lab.papilot.app',
        tunnelHostname: 'e-demo-lab.papilot.app',
        activeSessions: 1,
        tunnel: {
          state: 'connected',
          pid: 4242,
          protocol: 'http2',
          readyConnections: 4,
          tunnelId: 'tun_demo',
          tunnelName: 'papilot-env_1234',
          error: null,
          cloudflared: { available: true, executablePath: '/usr/local/bin/cloudflared', source: 'path', version: '2026.10.4' },
        },
        remote: false,
      },
    };

    await context.route('https://relay.papilot.ai/**', route => route.fulfill({
      json: {
        environments: [
          {
            environmentId: 'env_windows_demo',
            label: 'LAPTOP-462ID7L6',
            linkedAt: '2026-12-11T17:54:00.000Z',
            endpoint: { httpBaseUrl: 'https://e-demo-win.papilot.app/', wsBaseUrl: 'wss://e-demo-win.papilot.app/ws', providerKind: 'cloudflare_tunnel' },
          },
          {
            environmentId: 'env_1234567890abcdef1234567890abcdef',
            label: 'Chen-Mac-mini.local',
            linkedAt: '2026-12-11T10:00:00.000Z',
            endpoint: { httpBaseUrl: 'https://e-demo-lab.papilot.app/', wsBaseUrl: 'wss://e-demo-lab.papilot.app/ws', providerKind: 'cloudflare_tunnel' },
          },
        ],
      },
    }));

    await context.route('**/api/**', route => {
      const pathname = new URL(route.request().url()).pathname;
      if (pathname === '/api/lan') return route.fulfill({ json: demoLan });
      if (pathname === '/api/mcp-settings') return route.fulfill({ json: demoMcpSettings });
      if (pathname === '/api/mcp-settings/edge/reconnect') return route.fulfill({ json: demoMcpSettings });
      if (pathname === '/api/task-center') return route.fulfill({ json: { tasks: [], active: 0 } });
      if (pathname === '/api/state') return route.fulfill({ json: state });
      if (pathname === '/api/connect/oauth/session') {
        return route.fulfill({
          json: {
            available: true,
            signedIn: true,
            user: { id: 'user_demo', name: 'Chen', email: 'author@example.edu', imageUrl: '' },
          },
        });
      }
      if (pathname === '/api/connect/oauth/token') return route.fulfill({ json: { token: 'oat_demo_token' } });
      if (pathname === '/api/events') return route.fulfill({ contentType: 'text/event-stream', body: ': fixture\n\n' });
      if (pathname.endsWith('/manuscript')) return route.fulfill({ json: { git: { files: [] }, annotations: [], build: { status: 'ready', current: true } } });
      if (pathname.endsWith('/files')) return route.fulfill({ json: { document: 'main.tex', files: [{ path: 'main.tex', root: true }] } });
      if (pathname.endsWith('/git')) return route.fulfill({ json: { files: [], branch: 'main', ahead: 0, behind: 0 } });
      return route.fulfill({ json: {} });
    });

    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', err => errors.push(err.message));
    await page.goto(origin);
    if (variant.width < 760) {
      await page.locator('.sidebar-toggle').first().click();
      await page.locator('.sidebar.is-open').waitFor();
    }

    const sidebarStatus = page.locator('.sidebar > .sidebar-status');
    const envBar = page.locator('.sidebar > .connect-env-bar');
    const sidebarFooter = page.locator('.sidebar > .sidebar-footer');
    const taskList = page.locator('.sidebar > .task-list');

    await expect(sidebarStatus.locator('.host-status')).toHaveText('1 active task');
    await expect(envBar.locator('.connect-env-switcher')).toBeVisible();
    await expect(sidebarFooter).toBeVisible();

    // Deterministic DOM order check: task-list -> sidebar-status -> connect-env-bar -> sidebar-footer.
    const domOrder = await page.evaluate(() => {
      const sidebar = document.querySelector('.sidebar');
      const list = sidebar?.querySelector(':scope > .task-list');
      const status = sidebar?.querySelector(':scope > .sidebar-status');
      const env = sidebar?.querySelector(':scope > .connect-env-bar');
      const footer = sidebar?.querySelector(':scope > .sidebar-footer');
      return {
        statusNotInFooter: Boolean(status && footer && !footer.contains(status)),
        listBeforeStatus: Boolean(list && status && (list.compareDocumentPosition(status) & Node.DOCUMENT_POSITION_FOLLOWING)),
        statusBeforeEnv: Boolean(status && env && (status.compareDocumentPosition(env) & Node.DOCUMENT_POSITION_FOLLOWING)),
        envBeforeFooter: Boolean(env && footer && (env.compareDocumentPosition(footer) & Node.DOCUMENT_POSITION_FOLLOWING)),
      };
    });
    assert.deepEqual(domOrder, {
      statusNotInFooter: true,
      listBeforeStatus: true,
      statusBeforeEnv: true,
      envBeforeFooter: true,
    }, `Unexpected sidebar DOM order on ${variant.name}`);

    // Bounding-box vertical stacking check: status sits strictly above the Connect switcher.
    const [listBox, statusBox, envBox, footerBox] = await Promise.all([
      taskList.boundingBox(),
      sidebarStatus.boundingBox(),
      envBar.boundingBox(),
      sidebarFooter.boundingBox(),
    ]);
    assert.ok(listBox && statusBox && envBox && footerBox, `Missing sidebar bounding boxes on ${variant.name}`);
    assert.ok(statusBox.height > 0, `Expected visible .sidebar-status height on ${variant.name}`);
    assert.ok(listBox.y + listBox.height <= statusBox.y + 1, `Expected .task-list above .sidebar-status on ${variant.name}`);
    assert.ok(statusBox.y + statusBox.height <= envBox.y + 1, `Expected .sidebar-status above .connect-env-bar on ${variant.name}`);
    assert.ok(envBox.y + envBox.height <= footerBox.y + 1, `Expected .connect-env-bar above .sidebar-footer on ${variant.name}`);

    const settingsButton = sidebarFooter.locator('.settings-link');
    if (variant.short) {
      assert.ok(listBox.height >= 80, `Expected usable .task-list height on short ${variant.name}, got ${listBox.height}`);
      const sidebarScroll = await page.locator('.sidebar').evaluate(el => ({ scrollHeight: el.scrollHeight, clientHeight: el.clientHeight }));
      assert.ok(sidebarScroll.scrollHeight > sidebarScroll.clientHeight, `Expected short sidebar to scroll vertically on ${variant.name}`);
      await settingsButton.scrollIntoViewIfNeeded();
      const settingsBox = await settingsButton.boundingBox();
      assert.ok(settingsBox && settingsBox.y >= 0 && settingsBox.y + settingsBox.height <= variant.height + 1, `Expected Settings button reachable inside ${variant.name} viewport, got ${JSON.stringify(settingsBox)}`);
    } else {
      const settingsBox = await settingsButton.boundingBox();
      assert.ok(settingsBox && settingsBox.y >= 0 && settingsBox.y + settingsBox.height <= variant.height + 1, `Expected Settings button visible inside ${variant.name} viewport, got ${JSON.stringify(settingsBox)}`);
    }

    await verifyLayout(page, `connect-sidebar-active-${variant.name}`);
    await page.locator('.sidebar').screenshot({ path: path.join(screenshotsDir, `connect-sidebar-active-${variant.name}.png`), animations: 'disabled' });
    assert.deepEqual(errors, [], `Page errors on sidebar-active ${variant.name}: ${errors.join('; ')}`);
    await context.close();
  }

  // 2. Remote tunnel sign-in gate with production pk_live_* key (`clerk.papilot.ai` on non-papilot.ai origin):
  // completes DPoP-bound RFC 8628 remote browser OAuth flow -> redeems session -> loads remote workspace.
  for (const variant of [
    { name: 'desktop-dark', width: 1280, height: 800, theme: 'dark' },
    { name: 'mobile-light', width: 390, height: 844, theme: 'light' },
  ]) {
    const context = await browser.newContext({ viewport: { width: variant.width, height: variant.height } });
    await context.addInitScript(theme => {
      localStorage.setItem('papilot:language', 'en');
      localStorage.setItem('papilot:setup-seen', '1');
      localStorage.setItem('papilot:theme', theme);
      // Avoid opening real browser tabs during headless check.
      window.open = () => null;
    }, variant.theme);

    let remoteAuthenticated = false;
    let sawStartDpop = false;
    let sawPollDpop = false;
    let sawRedeemDpop = false;
    let clerkExternalRequests = 0;

    await context.route('https://clerk.papilot.ai/**', route => {
      clerkExternalRequests += 1;
      return route.abort();
    });

    await context.route('**/api/**', route => {
      const pathname = new URL(route.request().url()).pathname;
      const method = route.request().method();
      const dpopHeader = route.request().headers()['dpop'] || '';
      if (pathname === '/api/lan') return route.fulfill({ json: demoLan });
      if (pathname === '/api/mcp-settings') return route.fulfill({ json: demoMcpSettings });
      if (pathname === '/api/mcp-settings/edge/reconnect') return route.fulfill({ json: demoMcpSettings });
      if (pathname === '/api/task-center') return route.fulfill({ json: { tasks: [], active: 0 } });
      if (pathname === '/api/state') {
        if (!remoteAuthenticated) {
          return route.fulfill({
            status: 401,
            json: { error: 'Sign in with Papilot Connect to access this workspace.', connectAuthRequired: true },
          });
        }
        return route.fulfill({
          json: {
            version: '0.16.0',
            csrf: 'remote-csrf',
            projects: [],
            tasks: [],
            requests: [],
            runtime,
            connect: {
              enabled: true,
              environmentId: 'env_1234567890abcdef1234567890abcdef',
              label: 'Lab MacBook',
              clerkPublishableKey: 'pk_live_Y2xlcmsucGFwaWxvdC5haSQ',
              clerkJwtTemplate: 't3-relay',
              relayUrl: 'https://relay.papilot.app',
              hostedAppUrl: '',
              linked: true,
              linkRevoked: false,
              cloudUserId: 'user_demo',
              linkedAt: '2026-12-11T10:00:00.000Z',
              tunnelUrl: 'https://relay-374165446130.papilot.app',
              tunnelHostname: 'relay-374165446130.papilot.app',
              activeSessions: 1,
              tunnel: {
                state: 'connected',
                pid: 4242,
                protocol: 'http2',
                readyConnections: 4,
                tunnelId: 'tun_demo',
                tunnelName: 'papilot-env_1234',
                error: null,
                cloudflared: { available: true, executablePath: '/usr/local/bin/cloudflared', source: 'path', version: '2026.10.4' },
              },
              remote: true,
            },
          },
        });
      }
      if (pathname === '/api/connect/session' && method === 'GET') {
        return route.fulfill({
          json: {
            authenticated: remoteAuthenticated,
            remote: true,
            enabled: true,
            environmentId: 'env_1234567890abcdef1234567890abcdef',
            label: 'Lab MacBook',
            clerkPublishableKey: 'pk_live_Y2xlcmsucGFwaWxvdC5haSQ',
            clerkJwtTemplate: 't3-relay',
            relayUrl: 'https://relay.papilot.app',
            remoteOAuthAvailable: true,
            expiresAt: null,
          },
        });
      }
      if (pathname === '/api/connect/remote-auth/start' && method === 'POST') {
        sawStartDpop = dpopHeader.split('.').length === 3;
        return route.fulfill({
          json: {
            flowId: 'flow_remote_demo',
            userCode: 'ABCD-5678',
            verificationUri: 'https://accounts.papilot.ai/device',
            verificationUriComplete: 'https://accounts.papilot.ai/device?user_code=ABCD-5678',
            expiresAt: new Date(Date.now() + 300_000).toISOString(),
            intervalSeconds: 1,
          },
        });
      }
      if (pathname === '/api/connect/remote-auth/poll' && method === 'POST') {
        sawPollDpop = dpopHeader.split('.').length === 3;
        return route.fulfill({
          json: {
            status: 'authorized',
            credential: 'cred_remote_demo',
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
          },
        });
      }
      if (pathname === '/api/connect/session' && method === 'POST') {
        sawRedeemDpop = dpopHeader.split('.').length === 3;
        remoteAuthenticated = true;
        return route.fulfill({
          json: { authenticated: true, expiresAt: new Date(Date.now() + 3600_000).toISOString(), csrf: 'remote-csrf' },
        });
      }
      if (pathname === '/api/events') {
        return remoteAuthenticated
          ? route.fulfill({ contentType: 'text/event-stream', body: ': fixture\n\n' })
          : route.fulfill({ status: 401, json: { error: 'Unauthorized' } });
      }
      return route.fulfill({ json: {} });
    });

    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', err => errors.push(err.message));
    await page.goto(origin);
    await expect(page.locator('.connect-gate')).toBeVisible();
    await expect(page.locator('#connect-gate-title')).toHaveText('Lab MacBook');
    const signInBtn = page.getByRole('button', { name: 'Sign in with Papilot Connect' });
    await expect(signInBtn).toBeVisible();
    await verifyLayout(page, `connect-gate-${variant.name}`);
    await page.screenshot({ path: path.join(screenshotsDir, `connect-gate-${variant.name}.png`) });
    // Complete DPoP-bound remote browser sign-in flow and verify workspace loads cleanly.
    await signInBtn.click();
    await expect(page.locator('.connect-gate')).toHaveCount(0);
    await expect(page.locator('.app-shell')).toBeVisible();
    assert.equal(clerkExternalRequests, 0, 'Production remote gate must never load incompatible clerk.papilot.ai browser JS');
    assert.equal(sawStartDpop, true, 'Remote auth start must send browser DPoP proof');
    assert.equal(sawPollDpop, true, 'Remote auth poll must send browser DPoP proof');
    assert.equal(sawRedeemDpop, true, 'Tunnel session redeem must send browser DPoP proof');
    assert.deepEqual(errors, [], `Page errors on gate ${variant.name}: ${errors.join('; ')}`);
    await context.close();
  }

  // 3. Remote environment offline recovery banner -> "Back to this computer" switches back with local CSRF.
  {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    await context.addInitScript(() => {
      localStorage.setItem('papilot:language', 'en');
      localStorage.setItem('papilot:setup-seen', '1');
      localStorage.setItem('papilot:theme', 'dark');
    });
    let offline = true;
    let switchRequest = null;
    await context.route('**/api/**', route => {
      const pathname = new URL(route.request().url()).pathname;
      if (pathname === '/api/lan') return route.fulfill({ json: demoLan });
      if (pathname === '/api/mcp-settings') return route.fulfill({ json: demoMcpSettings });
      if (pathname === '/api/mcp-settings/edge/reconnect') return route.fulfill({ json: demoMcpSettings });
      if (pathname === '/api/task-center') return route.fulfill({ json: { tasks: [], active: 0 } });
      if (pathname === '/api/state') {
        if (offline) {
          return route.fulfill({
            status: 502,
            json: {
              error: 'Could not reach LAPTOP-462ID7L6.',
              remoteEnvironmentOffline: true,
              csrf: 'fixture-csrf',
              activeRemote: { environmentId: 'env_windows_demo', label: 'LAPTOP-462ID7L6' },
            },
          });
        }
        return route.fulfill({
          json: {
            version: '0.16.0',
            csrf: 'fixture-csrf',
            projects: [],
            tasks: [],
            requests: [],
            runtime,
          },
        });
      }
      if (pathname === '/api/connect/remote/switch') {
        switchRequest = {
          body: route.request().postDataJSON(),
          csrf: route.request().headers()['x-papilot-token'],
          env: route.request().headers()['x-papilot-env'],
        };
        offline = false;
        return route.fulfill({ json: { activeRemote: null } });
      }
      if (pathname === '/api/events') return route.fulfill({ contentType: 'text/event-stream', body: ': fixture\n\n' });
      return route.fulfill({ json: {} });
    });

    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', err => errors.push(err.message));
    await page.goto(origin);
    const backBtn = page.getByRole('button', { name: 'Back to this computer' });
    await expect(backBtn).toBeVisible();
    await verifyLayout(page, 'connect-offline-recovery');
    await page.screenshot({ path: path.join(screenshotsDir, 'connect-offline-recovery.png') });
    await backBtn.click();
    await expect(backBtn).toHaveCount(0);
    assert.deepEqual(switchRequest, { body: { environmentId: null }, csrf: 'fixture-csrf', env: 'env_windows_demo' });
    assert.deepEqual(errors, [], `Page errors on offline recovery: ${errors.join('; ')}`);
    await context.close();
  }

  // 4. Hosted HostChrome mode hides all Connect UI and makes zero /api/connect/* requests.
  {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    await context.addInitScript(() => {
      localStorage.setItem('papilot:language', 'en');
      localStorage.setItem('papilot:setup-seen', '1');
    });
    const connectRequests = [];
    await context.route('**/api/**', route => {
      const pathname = new URL(route.request().url()).pathname;
      if (pathname.startsWith('/api/connect/')) connectRequests.push(pathname);
      if (pathname === '/api/lan') return route.fulfill({ json: demoLan });
      if (pathname === '/api/mcp-settings') return route.fulfill({ json: demoMcpSettings });
      if (pathname === '/api/mcp-settings/edge/reconnect') return route.fulfill({ json: demoMcpSettings });
      if (pathname === '/api/task-center') return route.fulfill({ json: { tasks: [], active: 0 } });
      if (pathname === '/api/state') {
        return route.fulfill({
          json: {
            version: '0.16.0',
            csrf: 'fixture',
            projects: [],
            tasks: [],
            requests: [],
            runtime,
            host: {
              name: 'Hosted Lab',
              homeUrl: 'https://hosted.example.test',
            },
            // Even if a connect payload were ever present, `state.host` must suppress all Connect UI & calls.
            connect: {
              enabled: true,
              environmentId: 'env_hosted_ignored',
              label: 'Hosted Box',
              clerkPublishableKey: 'pk_live_Y2xlcmsucGFwaWxvdC5haSQ',
              clerkJwtTemplate: 'papilot-relay',
              relayUrl: 'https://relay.papilot.ai',
              hostedAppUrl: '',
              linked: true,
              linkRevoked: false,
              cloudUserId: 'user_demo',
              linkedAt: '2026-12-11T10:00:00.000Z',
              tunnelUrl: 'https://e-hosted.papilot.app',
              tunnelHostname: 'e-hosted.papilot.app',
              activeSessions: 0,
              tunnel: {
                state: 'connected',
                pid: 1,
                protocol: 'http2',
                readyConnections: 1,
                tunnelId: 'tun',
                tunnelName: 'tun',
                error: null,
                cloudflared: { available: true, executablePath: '/usr/local/bin/cloudflared', source: 'path', version: '2026.10.4' },
              },
              remote: false,
            },
          },
        });
      }
      if (pathname === '/api/events') return route.fulfill({ contentType: 'text/event-stream', body: ': fixture\n\n' });
      return route.fulfill({ json: {} });
    });

    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', err => errors.push(err.message));
    await page.goto(origin);
    await expect(page.locator('.connect-env-switcher')).toHaveCount(0);
    await page.locator('.settings-link').click();
    await page.locator('.settings-dialog').waitFor();
    await expect(page.locator('[data-settings-page="connect"]')).toHaveCount(0);
    assert.deepEqual(connectRequests, [], `Unexpected Connect requests in HostChrome mode: ${connectRequests.join(', ')}`);
    assert.deepEqual(errors, [], `Page errors in HostChrome mode: ${errors.join('; ')}`);
    await context.close();
  }


  // 5. Connections page: three labeled channels, visible ports, working copy
  // buttons verified by pasting, checkbox fallback without Clipboard API, and
  // desktop/phone-width evidence screenshots with example runtime data.
  for (const variant of [
    { name: 'desktop-light', width: 1280, height: 800, theme: 'light' },
    { name: 'mobile-light', width: 390, height: 844, theme: 'light' },
  ]) {
    const context = await browser.newContext({ viewport: { width: variant.width, height: variant.height } });
    await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin });
    await context.addInitScript(theme => {
      localStorage.setItem('papilot:language', 'en');
      localStorage.setItem('papilot:setup-seen', '1');
      localStorage.setItem('papilot:theme', theme);
    }, variant.theme);
    const state = {
      version: '0.18.0',
      csrf: 'fixture',
      projects: [],
      tasks: [],
      requests: [],
      runtime,
      connect: {
        enabled: true,
        environmentId: 'env_1234567890abcdef1234567890abcdef',
        label: 'Lab PC',
        clerkPublishableKey: '',
        clerkJwtTemplate: 'papilot-relay',
        relayUrl: '',
        hostedAppUrl: '',
        linked: false,
        linkRevoked: false,
        cloudUserId: null,
        linkedAt: null,
        tunnelUrl: null,
        tunnelHostname: null,
        activeSessions: 0,
        tunnel: {
          state: 'disabled', pid: null, protocol: null, readyConnections: 0,
          tunnelId: null, tunnelName: null, error: null,
          cloudflared: { available: false, supported: true, reason: 'cloudflared is not installed yet.' },
        },
        remote: false,
      },
    };
    await context.route('**/api/**', route => {
      const pathname = new URL(route.request().url()).pathname;
      if (pathname === '/api/lan') return route.fulfill({ json: demoLan });
      if (pathname === '/api/mcp-settings') return route.fulfill({ json: demoMcpSettings });
      if (pathname === '/api/mcp-settings/connectors') return route.fulfill({ json: { enrolled: true, pending: [], connectors: [] } });
      if (pathname === '/api/mcp-settings/edge/reconnect') return route.fulfill({ json: demoMcpSettings });
      if (pathname === '/api/task-center') return route.fulfill({ json: { tasks: [], active: 0 } });
      if (pathname === '/api/state') return route.fulfill({ json: state });
      if (pathname === '/api/connect/oauth/session') return route.fulfill({ json: { available: true, signedIn: false, user: null } });
      if (pathname === '/api/events') return route.fulfill({ contentType: 'text/event-stream', body: ': fixture\n\n' });
      return route.fulfill({ json: {} });
    });
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', err => errors.push(err.message));
    await page.goto(origin);
    if (variant.width < 760) await page.locator('.sidebar-toggle').first().click();
    await page.locator('.settings-link').click();
    await page.locator('.settings-dialog').waitFor();
    const nav = page.locator('.settings-connect-entry[data-settings-page="connect"]');
    await expect(nav).toContainText('Connections');
    await nav.click();
    await expect(page.locator('#settings-title')).toHaveText('Connections');
    const localCard = page.locator('.connections-card[aria-label="Local MCP"]');
    const lanCard = page.locator('.connections-card[aria-label="LAN access"]');
    const remoteCard = page.locator('.connections-card[aria-label="Remote MCP"]');
    await expect(localCard).toContainText('For AI tools running on this computer.');
    await expect(localCard).toContainText('http://127.0.0.1:7274/mcp');
    await expect(localCard).toContainText('Local MCP port 7274');
    await expect(localCard).toContainText('Online');
    await expect(lanCard).toContainText('For the phone app and other computers on the same LAN or overlay network.');
    await expect(lanCard).toContainText('http://192.0.2.20:7275');
    await expect(lanCard).toContainText('http://198.51.100.20:7275');
    await expect(lanCard).toContainText('Default port 7275');
    await expect(lanCard).toContainText('Port 7275');
    await expect(lanCard).toContainText('Listening');
    await expect(lanCard).toContainText('123456');
    await expect(lanCard).toContainText('iPhone');
    await expect(remoteCard).toContainText('For external AI clients over the internet.');
    await expect(remoteCard).toContainText('https://edge.example.com/mcp');
    await expect(remoteCard).toContainText('Workstation online');
    await expect(remoteCard).toContainText('Sign in to Papilot Connect');
    await expect(page.locator('.connections-notes')).toContainText('Papilot Connect: this computer’s identity and remote relay');
    await expect(page.locator('.connections-notes')).toContainText('MCP: the interface AI uses to read and write papers');
    const copied = [];
    async function verifyCopy(card, address, key) {
      const row = card.locator('.connections-address-row', { hasText: address });
      const button = row.locator('button');
      await button.click();
      await expect(button).toHaveText('Copied');
      assert.equal(await page.evaluate(() => navigator.clipboard.readText()), address, `${variant.name} clipboard read for ${key}`);
      await page.evaluate(() => {
        const existing = document.getElementById('paste-check');
        existing?.remove();
        const field = document.createElement('textarea');
        field.id = 'paste-check';
        field.style.cssText = 'position:fixed;inset-block-start:0;left:0;opacity:0';
        (document.querySelector('.settings-dialog') || document.body).append(field);
        field.focus();
      });
      await page.keyboard.press('Control+V');
      assert.equal(await page.locator('#paste-check').inputValue(), address, `${variant.name} paste check for ${key}`);
      await page.evaluate(() => document.getElementById('paste-check')?.remove());
      copied.push(`${key}=${address}`);
    }
    await verifyCopy(localCard, 'http://127.0.0.1:7274/mcp', 'local');
    await verifyCopy(lanCard, 'http://192.0.2.20:7275', 'lan-1');
    await verifyCopy(lanCard, 'http://198.51.100.20:7275', 'lan-2');
    await verifyCopy(remoteCard, 'https://edge.example.com/mcp', 'remote');
    await verifyLayout(page, `connections-${variant.name}`);
    const contentHeight = await page.locator('.settings-content-body').evaluate(el => el.scrollHeight);
    await page.setViewportSize({ width: variant.width, height: Math.min(3600, Math.max(variant.height, contentHeight + 160)) });
    await page.locator('.settings-content-body').evaluate(el => { el.scrollTop = 0; });
    await verifyLayout(page, `connections-${variant.name}`);
    await page.screenshot({ path: path.join(screenshotsDir, `connections-${variant.name}.png`), animations: 'disabled' });
    assert.deepEqual(errors, [], `Page errors on Connections ${variant.name}: ${errors.join('; ')}`);
    console.log(`Connections ${variant.name}: ${copied.join(' | ')}`);
    await context.close();
  }

  // 5b. Copy buttons still work through the hidden-selection fallback when
  // the Clipboard API is unavailable (as in a restricted desktop shell).
  {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    await context.addInitScript(() => {
      localStorage.setItem('papilot:language', 'en');
      localStorage.setItem('papilot:setup-seen', '1');
      localStorage.setItem('papilot:theme', 'light');
      Object.defineProperty(Navigator.prototype, 'clipboard', { get: () => undefined, configurable: true });
    });
    await context.route('**/api/**', route => {
      const pathname = new URL(route.request().url()).pathname;
      if (pathname === '/api/lan') return route.fulfill({ json: demoLan });
      if (pathname === '/api/mcp-settings') return route.fulfill({ json: demoMcpSettings });
      if (pathname === '/api/mcp-settings/connectors') return route.fulfill({ json: { enrolled: true, pending: [], connectors: [] } });
      if (pathname === '/api/task-center') return route.fulfill({ json: { tasks: [], active: 0 } });
      if (pathname === '/api/state') return route.fulfill({ json: { version: '0.18.0', csrf: 'fixture', projects: [], tasks: [], requests: [], runtime } });
      if (pathname === '/api/events') return route.fulfill({ contentType: 'text/event-stream', body: ': fixture\n\n' });
      return route.fulfill({ json: {} });
    });
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', err => errors.push(err.message));
    await page.goto(origin);
    await page.locator('.settings-link').click();
    await page.locator('.settings-dialog').waitFor();
    await page.locator('.settings-connect-entry[data-settings-page="connect"]').click();
    const localCard = page.locator('.connections-card[aria-label="Local MCP"]');
    const row = localCard.locator('.connections-address-row', { hasText: 'http://127.0.0.1:7274/mcp' });
    const button = row.locator('button');
    await button.click();
    await expect(button).toHaveText('Copied');
    await page.evaluate(() => {
      const field = document.createElement('textarea');
      field.id = 'paste-check-fallback';
      field.style.cssText = 'position:fixed;inset-block-start:0;left:0;opacity:0';
      (document.querySelector('.settings-dialog') || document.body).append(field);
      field.focus();
    });
    await page.keyboard.press('Control+V');
    assert.equal(await page.locator('#paste-check-fallback').inputValue(), 'http://127.0.0.1:7274/mcp', 'fallback paste check');
    assert.equal(await page.evaluate(() => typeof navigator.clipboard), 'undefined');
    assert.deepEqual(errors, [], `Page errors on fallback: ${errors.join('; ')}`);
    await context.close();
    console.log('Connections copy fallback: ok');
  }

  // 5c. Offline channels show the reason and a reconnect/turn-on action.
  {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    await context.addInitScript(() => {
      localStorage.setItem('papilot:language', 'en');
      localStorage.setItem('papilot:setup-seen', '1');
      localStorage.setItem('papilot:theme', 'light');
    });
    const offlineLan = { ...demoLan, enabled: false, listening: false, pairingCode: null, devices: [] };
    const offlineMcp = { ...demoMcpSettings, edge: { ...demoMcpSettings.edge, linkConnected: false, linkError: 'Edge link connection failed.' } };
    await context.route('**/api/**', route => {
      const pathname = new URL(route.request().url()).pathname;
      if (pathname === '/api/lan') return route.fulfill({ json: offlineLan });
      if (pathname === '/api/mcp-settings') return route.fulfill({ json: offlineMcp });
      if (pathname === '/api/mcp-settings/connectors') return route.fulfill({ json: { enrolled: true, pending: [], connectors: [] } });
      if (pathname === '/api/task-center') return route.fulfill({ json: { tasks: [], active: 0 } });
      if (pathname === '/api/state') return route.fulfill({ json: { version: '0.18.0', csrf: 'fixture', projects: [], tasks: [], requests: [], runtime } });
      if (pathname === '/api/events') return route.fulfill({ contentType: 'text/event-stream', body: ': fixture\n\n' });
      return route.fulfill({ json: {} });
    });
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', err => errors.push(err.message));
    await page.goto(origin);
    await page.locator('.settings-link').click();
    await page.locator('.settings-dialog').waitFor();
    await page.locator('.settings-connect-entry[data-settings-page="connect"]').click();
    await expect(page.locator('.connections-summary')).toContainText('LAN access: LAN access is turned off.');
    await expect(page.locator('.connections-summary')).toContainText('Remote MCP: Edge link connection failed.');
    const lanCard = page.locator('.connections-card[aria-label="LAN access"]');
    await expect(lanCard).toContainText('Offline');
    await expect(lanCard).toContainText('Port 7275');
    await expect(lanCard).toContainText('Default port 7275');
    await expect(lanCard.getByRole('button', { name: 'Turn on', exact: true })).toBeVisible();
    const remoteCard = page.locator('.connections-card[aria-label="Remote MCP"]');
    await expect(remoteCard).toContainText('Offline');
    await expect(remoteCard).toContainText('Edge link connection failed.');
    await expect(remoteCard.getByRole('button', { name: 'Reconnect', exact: true })).toBeVisible();
    assert.deepEqual(errors, [], `Page errors on offline channels: ${errors.join('; ')}`);
    await context.close();
  }


  // 5d. MCP settings keeps only a link to Connections; a LAN port conflict
  // is reported explicitly and does not change the running port.
  {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    await context.addInitScript(() => {
      localStorage.setItem('papilot:language', 'en');
      localStorage.setItem('papilot:setup-seen', '1');
      localStorage.setItem('papilot:theme', 'light');
    });
    await context.route('**/api/**', route => {
      const pathname = new URL(route.request().url()).pathname;
      if (pathname === '/api/lan' && route.request().method() === 'POST') {
        return route.fulfill({ status: 409, json: { error: 'Could not listen on port 7399: address already in use' } });
      }
      if (pathname === '/api/lan') return route.fulfill({ json: demoLan });
      if (pathname === '/api/mcp-settings') return route.fulfill({ json: demoMcpSettings });
      if (pathname === '/api/mcp-settings/connectors') return route.fulfill({ json: { enrolled: true, pending: [], connectors: [] } });
      if (pathname === '/api/task-center') return route.fulfill({ json: { tasks: [], active: 0 } });
      if (pathname === '/api/state') return route.fulfill({ json: { version: '0.18.0', csrf: 'fixture', projects: [], tasks: [], requests: [], runtime } });
      if (pathname === '/api/events') return route.fulfill({ contentType: 'text/event-stream', body: ': fixture\n\n' });
      return route.fulfill({ json: {} });
    });
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', err => errors.push(err.message));
    await page.goto(origin);
    await page.locator('.settings-link').click();
    await page.locator('.settings-dialog').waitFor();
    await page.locator('.settings-category[data-settings-page="mcp"]').click();
    await expect(page.locator('#settings-title')).toHaveText('MCP');
    await expect(page.getByRole('button', { name: 'Open Connections', exact: true })).toBeVisible();
    await expect(page.locator('.settings-content-body')).not.toContainText('http://127.0.0.1:7274/mcp');
    await expect(page.locator('.mcp-endpoint-row')).toHaveCount(0);
    await page.getByRole('button', { name: 'Open Connections', exact: true }).click();
    await expect(page.locator('#settings-title')).toHaveText('Connections');
    const lanCard = page.locator('.connections-card[aria-label="LAN access"]');
    await expect(lanCard).toContainText('Port 7275');
    await lanCard.locator('#connections-lan-port').fill('7399');
    await lanCard.getByRole('button', { name: 'Apply', exact: true }).click();
    await expect(lanCard.getByRole('alert')).toContainText('Could not listen on port 7399');
    await expect(lanCard).toContainText('Port 7275');
    assert.deepEqual(errors, [], `Page errors on MCP link and LAN port conflict: ${errors.join('; ')}`);
    await context.close();
  }

  // 5e. An occupied Local MCP port reports configured vs actual and keeps copying
  // the active endpoint without conflating the LAN port.
  {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin });
    await context.addInitScript(() => {
      localStorage.setItem('papilot:language', 'en');
      localStorage.setItem('papilot:setup-seen', '1');
      localStorage.setItem('papilot:theme', 'light');
    });
    const conflictMcp = {
      ...demoMcpSettings,
      localEndpoint: 'http://127.0.0.1:54321/mcp',
      localMcpPort: 54321,
      configuredLocalMcpPort: 61939,
      localMcpPortConflict: { configuredPort: 61939, boundPort: 54321, reason: 'in-use' },
      endpoints: ['http://127.0.0.1:54321/mcp', 'https://edge.example.com/mcp'],
    };
    await context.route('**/api/**', route => {
      const pathname = new URL(route.request().url()).pathname;
      if (pathname === '/api/lan') return route.fulfill({ json: demoLan });
      if (pathname === '/api/mcp-settings') return route.fulfill({ json: conflictMcp });
      if (pathname === '/api/mcp-settings/connectors') return route.fulfill({ json: { enrolled: true, pending: [], connectors: [] } });
      if (pathname === '/api/task-center') return route.fulfill({ json: { tasks: [], active: 0 } });
      if (pathname === '/api/state') return route.fulfill({ json: { version: '0.18.0', csrf: 'fixture', projects: [], tasks: [], requests: [], runtime } });
      if (pathname === '/api/events') return route.fulfill({ contentType: 'text/event-stream', body: ': fixture\n\n' });
      return route.fulfill({ json: {} });
    });
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', err => errors.push(err.message));
    await page.goto(origin);
    await page.locator('.settings-link').click();
    await page.locator('.settings-dialog').waitFor();
    await page.locator('.settings-connect-entry[data-settings-page="connect"]').click();
    const localCard = page.locator('.connections-card[aria-label="Local MCP"]');
    await expect(localCard).toContainText('http://127.0.0.1:54321/mcp');
    await expect(localCard).toContainText('Local MCP port 54321');
    const warning = localCard.getByRole('alert');
    await expect(warning).toContainText('Local MCP port 61939 is in use');
    await expect(warning).toContainText('this launch uses port 54321');
    await expect(warning).toContainText('saved port stays 61939');
    await expect(page.locator('.connections-card[aria-label="LAN access"]')).toContainText('Port 7275');
    const row = localCard.locator('.connections-address-row', { hasText: 'http://127.0.0.1:54321/mcp' });
    await row.locator('button').click();
    await expect(row.locator('button')).toHaveText('Copied');
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), 'http://127.0.0.1:54321/mcp');
    await verifyLayout(page, 'connections-port-conflict');
    await page.screenshot({ path: path.join(screenshotsDir, 'connections-port-conflict.png'), animations: 'disabled' });
    assert.deepEqual(errors, [], `Page errors on Local MCP port conflict: ${errors.join('; ')}`);
    await context.close();
  }

  console.log('Connect UI checks passed.');
} finally {
  await browser.close();
  await server.close();
}
