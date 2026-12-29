import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import Fastify from 'fastify';
import staticFiles from '@fastify/static';
import { chromium, expect } from './playwright.mjs';

// Verifies the T3-style first-run Onboarding Wizard:
// 1. Direct landing on the single-page two-column checklist (Environment, Agents, Appearance, optional Connect)
// 2. Start disabled until an agent is ready, with "Start without an agent" escape hatch
// 3. Inline lightweight Git install + inline Papilot Writer setup enabling "Start"
// 4. Light/dark & desktop/mobile layout, landing on WelcomeHome, plus reopening from Settings -> General
fs.mkdirSync('test-results', { recursive: true });
const server = Fastify();
await server.register(staticFiles, { root: path.resolve('dist') });
await server.listen({ host: '127.0.0.1', port: 0 });
const origin = `http://127.0.0.1:${server.server.address().port}`;
const browser = await chromium.launch({ channel: process.env.PAPILOT_BROWSER_CHANNEL || 'chrome', headless: true });

const errors = [];
let gitInstalled = false;
let gitServerInstalling = false;
let failRequirementsCount = 0;
let writerAuthenticated = false;
let claudeAuthenticated = false;
let rejectNextAgentToggle = false;
const hiddenAgents = new Set();
let typstInstalled = true;
let connectSignedIn = false;

function requirementsPayload() {
  return {
    platform: 'darwin',
    checks: [
      { id: 'git', ok: gitInstalled },
      { id: 'latexmk', ok: true },
      { id: 'synctex', ok: true },
      { id: 'tex-engine', ok: true },
    ],
    gitInstall: {
      supported: true,
      installing: gitServerInstalling,
      progress: gitServerInstalling ? { phase: 'downloading', downloaded: 5_000_000, total: 10_000_000 } : null,
      version: 'v2.56.1',
      ...(gitInstalled ? {
        source: 'managed',
        activeVersion: '2.56.1',
        activePath: '/fixture/data/tools/git/v2.56.1/bin/git',
        managedInstalled: true,
      } : {}),
    },
  };
}

function writerAuthPayload() {
  return {
    providers: [
      { id: 'openai-codex', name: 'ChatGPT', kind: 'login', configured: false },
      { id: 'github-copilot', name: 'GitHub Copilot', kind: 'login', configured: false },
      { id: 'anthropic', name: 'Anthropic', kind: 'key', env: 'ANTHROPIC_API_KEY', configured: writerAuthenticated, source: writerAuthenticated ? 'stored' : undefined },
      { id: 'openai', name: 'OpenAI', kind: 'key', env: 'OPENAI_API_KEY', configured: false },
    ],
    logins: [],
  };
}

function statePayload() {
  const unready = { connected: false, authenticated: false, account: null, error: null, models: [], installed: false };
  return {
    version: '0.18.0',
    csrf: 'fixture',
    gitAvailable: gitInstalled,
    projects: [],
    tasks: [],
    requests: [],
    runtime: writerAuthenticated
      ? { connected: true, authenticated: true, account: null, error: null, models: [{ id: 'claude-sonnet-4-5', name: 'Claude Sonnet 4.5', isDefault: true, efforts: ['medium', 'high'], defaultEffort: 'high' }], installed: true }
      : { connected: true, authenticated: false, account: null, error: null, models: [], installed: true },
    runtimes: {
      papilot: writerAuthenticated
        ? { connected: true, authenticated: true, account: null, error: null, models: [{ id: 'claude-sonnet-4-5', name: 'Claude Sonnet 4.5', isDefault: true, efforts: ['medium', 'high'], defaultEffort: 'high' }], installed: true, hidden: hiddenAgents.has('papilot') }
        : { connected: true, authenticated: false, account: null, error: null, models: [], installed: true, hidden: hiddenAgents.has('papilot') },
      codex: unready,
      antigravity: unready,
      claude: claudeAuthenticated
        ? { connected: true, authenticated: true, account: 'author@example.com', error: null, models: [{ id: 'claude-opus-4-6', name: 'Claude Opus 4.6', isDefault: true, efforts: ['medium', 'high'], defaultEffort: 'high' }], installed: true, hidden: hiddenAgents.has('claude') }
        : { connected: true, authenticated: false, account: null, error: null, models: [], installed: true, hidden: hiddenAgents.has('claude') },
      zcode: { connected: true, authenticated: true, authenticationUnchecked: true, account: null, error: null, models: [], installed: true, hidden: hiddenAgents.has('zcode') },
      cursor: unready,
      opencode: unready,
      kimi: unready,
      deepseek: unready,
    },
    connect: {
      enabled: true,
      environmentId: 'env_onboarding_test',
      label: 'Lab MacBook',
      clerkPublishableKey: 'pk_live_Y2xlcmsucGFwaWxvdC5haSQ',
      clerkJwtTemplate: 'papilot-relay',
      relayUrl: 'https://relay.papilot.ai',
      hostedAppUrl: 'https://papilot.ai',
      linked: connectSignedIn,
      linkRevoked: false,
      cloudUserId: connectSignedIn ? 'user_ada' : null,
      linkedAt: null,
      tunnelUrl: null,
      tunnelHostname: null,
      activeSessions: 0,
      tunnel: { state: 'stopped', pid: null, protocol: null, readyConnections: 0, tunnelId: null, tunnelName: null, error: null, cloudflared: { available: false, supported: true, reason: null } },
      remote: false,
    },
  };
}

try {
  const context = await browser.newContext({ locale: 'en-US', colorScheme: 'light', viewport: { width: 1440, height: 900 } });
  await context.addInitScript(() => {
    localStorage.setItem('papilot:language', 'en');
  });

  await context.route('**/api/**', route => {
    const url = new URL(route.request().url());
    if (url.pathname === '/api/task-center') return route.fulfill({ json: { tasks: [], active: 0 } });
    if (url.pathname === '/api/state') return route.fulfill({ json: statePayload() });
    if (url.pathname === '/api/runtime/requirements') {
      if (failRequirementsCount > 0) {
        failRequirementsCount -= 1;
        return route.fulfill({ status: 500, json: { error: 'Temporary check failure' } });
      }
      return route.fulfill({ json: requirementsPayload() });
    }
    if (url.pathname === '/api/runtime/latex') return route.fulfill({ json: { distribution: 'TeX Live', version: '2026', path: '/Library/TeX/texbin' } });
    if (url.pathname === '/api/runtime/typst') return route.fulfill({ json: typstInstalled ? { version: '0.13.1', path: '/opt/homebrew/bin/typst' } : null });
    if (url.pathname === '/api/runtime/git/status') return route.fulfill({ json: { supported: true, installing: gitServerInstalling, progress: null } });
    if (url.pathname === '/api/runtime/git/install') {
      gitInstalled = true;
      return route.fulfill({ json: { ok: true, source: 'managed', version: 'v2.56.1', requirements: requirementsPayload() } });
    }
    if (url.pathname === '/api/writer/auth') return route.fulfill({ json: writerAuthPayload() });
    if (url.pathname === '/api/writer/keys') {
      writerAuthenticated = true;
      return route.fulfill({ json: writerAuthPayload() });
    }
    if (url.pathname === '/api/agent-settings') {
      if (rejectNextAgentToggle) {
        rejectNextAgentToggle = false;
        return route.fulfill({ status: 500, json: { error: 'Could not save agent setting.' } });
      }
      const body = route.request().postDataJSON();
      if (body?.agent) {
        if (body.enabled === false) hiddenAgents.add(body.agent);
        if (body.enabled === true) hiddenAgents.delete(body.agent);
      }
      return route.fulfill({ json: { ok: true } });
    }
    if (url.pathname === '/api/events') return route.fulfill({ contentType: 'text/event-stream', body: ': fixture\n\n' });
    if (url.pathname === '/api/projects/create-defaults') return route.fulfill({ json: { parent: '/home/author/documents' } });
    if (url.pathname === '/api/universe') return route.fulfill({ json: { templates: [{ id: 'neurips', version: '2026', name: 'NeurIPS 2026', category: 'conference', tags: [], engine: 'pdflatex' }] } });
    if (url.pathname === '/api/connect/session') return route.fulfill({ json: { available: true, signedIn: connectSignedIn, user: null } });
    if (url.pathname === '/api/connect/auth/status') return route.fulfill({ json: { signedIn: connectSignedIn, user: null } });
    if (url.pathname === '/api/connect/oauth/device/start') {
      return route.fulfill({
        json: {
          flowId: 'flow_onboarding_test',
          userCode: 'ABCD-EFGH',
          verificationUri: 'https://papilot.ai/device',
          verificationUriComplete: 'https://papilot.ai/device?user_code=ABCD-EFGH',
          expiresAt: new Date(Date.now() + 600_000).toISOString(),
          intervalSeconds: 5,
        },
      });
    }
    if (url.pathname === '/api/connect/oauth/device/poll') return route.fulfill({ json: { status: 'pending', intervalSeconds: 5 } });
    if (url.pathname === '/api/connect/oauth/device/cancel') return route.fulfill({ json: { ok: true } });
    if (url.pathname === '/api/note-alternatives') return route.fulfill({ json: { noteAlternatives: false, noteAlternativeRange: 'few' } });
    if (url.pathname === '/api/indirect-changes') return route.fulfill({ json: { indirectChanges: false } });
    if (url.pathname === '/api/quick-model') return route.fulfill({ json: { choice: null } });
    if (url.pathname.startsWith('/api/updates')) return route.fulfill({ json: { currentVersion: '0.18.0', phase: 'idle', canUpdate: false } });
    return route.fulfill({ json: {} });
  });

  const page = await context.newPage();
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(origin);

  // 1. Fresh launch lands directly on Step 1 (Environment) of the full-window 3-step wizard.
  await expect(page.locator('#task-sidebar')).toHaveCount(0);
  await expect(page.locator('.workspace-navigation')).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Welcome to Papilot', exact: true })).toBeVisible();
  await expect(page.getByText('Check your tools, connect an AI agent, and personalize your workspace.')).toBeVisible();
  await expect(page.getByText('TeX Live 2026', { exact: true })).toBeVisible();
  await expect(page.getByText('/Library/TeX/texbin', { exact: true })).toBeVisible();
  await expect(page.getByText('Typst', { exact: true })).toBeVisible();
  await expect(page.getByText('v0.13.1', { exact: true })).toBeVisible();
  await expect(page.getByText('/opt/homebrew/bin/typst', { exact: true })).toBeVisible();
  await expect(page.locator('.onboarding-pill.is-warn', { hasText: 'Missing' })).toBeVisible();
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await page.screenshot({ path: 'test-results/onboarding-step1-env-1440-light.png', animations: 'disabled' });

  // Inline Lightweight Git install resolves Missing pill to quiet factual metadata.
  await page.getByRole('button', { name: 'Install lightweight Git', exact: true }).click();
  await expect(page.locator('.onboarding-pill.is-warn', { hasText: 'Missing' })).toHaveCount(0);
  await expect(page.getByText(/Lightweight Git \/ v2\.56\.1/)).toBeVisible();

  // Advance to Step 2 (Agents). Unchecked ZCode must NOT unlock Next, and first-class order stays intact.
  await page.getByRole('button', { name: 'Next', exact: true }).click();
  const agentTitles = await page.locator('.onboarding-agent-entry .onboarding-row-title').allTextContents();
  assert.deepEqual(agentTitles, ['Papilot Writer', 'Codex', 'Antigravity', 'Claude', 'ZCode']);
  await expect(page.locator('.onboarding-agent-entry[data-agent="zcode"]')).toHaveAttribute('data-state', 'unchecked');
  await expect(page.getByRole('button', { name: 'Continue without an agent', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Next', exact: true })).toBeDisabled();

  // ZCode (unchecked auth) explains that Papilot cannot verify login, avoids a dead-end Check again loop,
  // and offers a clear Continue action without pretending ZCode is verified ready.
  const zcodeSignInBtn = page.getByRole('button', { name: 'Sign in: ZCode', exact: true });
  await zcodeSignInBtn.click();
  const zcodeDialog = page.getByRole('dialog', { name: 'ZCode', exact: true });
  await expect(zcodeDialog).toBeVisible();
  await expect(zcodeDialog).toContainText('Installed locally. Papilot cannot verify sign-in status for this agent.');
  await expect(zcodeDialog.locator('.onboarding-command code')).toHaveText('zcode login');
  await expect(zcodeDialog.getByRole('button', { name: 'Check again', exact: true })).toHaveCount(0);
  await expect(zcodeDialog.getByRole('button', { name: 'Continue', exact: true })).toBeVisible();
  await zcodeDialog.locator('.wizard-footer').getByRole('button', { name: 'Close', exact: true }).click();
  await expect(zcodeDialog).toHaveCount(0);
  await expect(page.locator('.onboarding-agent-entry[data-agent="zcode"]')).toHaveAttribute('data-state', 'unchecked');
  await expect(page.getByRole('button', { name: 'Next', exact: true })).toBeDisabled();

  // Clicking Continue inside ZCode's modal advances cleanly to Step 3 with Start enabled,
  // while keeping ZCode marked unchecked when returning to Step 2.
  await zcodeSignInBtn.click();
  await page.getByRole('dialog', { name: 'ZCode', exact: true }).getByRole('button', { name: 'Continue', exact: true }).click();
  await expect(page.getByText('Color mode', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Start', exact: true })).toBeEnabled();
  await page.reload();
  await page.getByRole('button', { name: /Agents, step 2/ }).click();
  await expect(page.locator('.onboarding-agent-entry[data-agent="zcode"]')).toHaveAttribute('data-state', 'unchecked');
  await expect(page.getByRole('button', { name: 'Next', exact: true })).toBeDisabled();

  // Installed signed-out Claude receives sign-in instructions (NOT missing-CLI instructions),
  // and WizardPopup supports drag-out non-dismissal + native backdrop click dismissal + focus restoration.
  const claudeSignInBtn = page.getByRole('button', { name: 'Sign in: Claude', exact: true });
  await claudeSignInBtn.click();
  const claudeDialog = page.getByRole('dialog', { name: 'Claude', exact: true });
  await expect(claudeDialog).toBeVisible();
  await expect(claudeDialog).toContainText('Installed locally. Sign in to connect.');
  await expect(claudeDialog).not.toContainText('was not found');
  await expect(claudeDialog.locator('.onboarding-command code')).toHaveText('claude auth login');
  const box = await claudeDialog.boundingBox();
  // Dragging from inside the card to outside must NOT dismiss the dialog.
  await page.mouse.move(box.x + 24, box.y + 24);
  await page.mouse.down();
  await page.mouse.move(8, 8);
  await page.mouse.up();
  await expect(claudeDialog).toBeVisible();
  // Clicking directly on the backdrop outside the card dismisses it and restores focus to the opener.
  await page.mouse.click(8, 8);
  await expect(claudeDialog).toHaveCount(0);
  await expect(claudeSignInBtn).toBeFocused();

  // 2. Papilot Writer setup opens in a crisp WizardPopup modal, saves key, and auto-closes to enable "Next".
  await page.getByRole('button', { name: 'Set up: Papilot Writer', exact: true }).click();
  const writerDialog = page.getByRole('dialog', { name: 'Papilot Writer', exact: true });
  await expect(writerDialog).toBeVisible();
  const anthropicBtn = writerDialog.getByRole('button', { name: /Anthropic/ });
  await expect(anthropicBtn).toBeVisible();
  await anthropicBtn.click();
  await writerDialog.locator('#writer-api-key').fill('sk-ant-fixture-key');
  await writerDialog.getByRole('button', { name: 'Save', exact: true }).click();

  // Instant real-time update: setup modal auto-closes, Papilot Writer becomes ready with quiet metadata (no green Ready pill), and "Next" enables!
  await expect(writerDialog).toHaveCount(0);
  await expect(page.locator('.onboarding-agent-entry[data-agent="papilot"]')).toHaveAttribute('data-state', 'ready');
  await expect(page.locator('.onboarding-agent-entry[data-agent="papilot"]')).toContainText('Claude Sonnet 4.5 / 1 model');
  await expect(page.getByRole('button', { name: 'Next', exact: true })).toBeEnabled();

  // Reloading stays on the wizard until finished; jump straight to Step 2 via step bar with Claude auto-detected Ready.
  claudeAuthenticated = true;
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Welcome to Papilot', exact: true })).toBeVisible();
  await page.getByRole('button', { name: /Agents, step 2/ }).click();
  await expect(page.locator('.onboarding-agent-entry[data-state="ready"]')).toHaveCount(2);
  await expect(page.getByRole('button', { name: 'Next', exact: true })).toBeEnabled();

  // 3. Rejected agent toggle surfaces an accessible inline alert beside the row and reverts cleanly; retry succeeds.
  const claudeSwitch = page.getByRole('switch', { name: 'Claude', exact: true });
  await expect(claudeSwitch).toBeChecked();
  rejectNextAgentToggle = true;
  await claudeSwitch.click();
  await expect(page.locator('.onboarding-agent-entry[data-agent="claude"]').getByRole('alert')).toContainText('Could not save agent setting.');
  await expect(claudeSwitch).toBeChecked();
  await claudeSwitch.click();
  await expect(page.locator('.onboarding-agent-entry[data-agent="claude"]').getByRole('alert')).toHaveCount(0);
  await expect(claudeSwitch).not.toBeChecked();
  await expect(page.locator('.onboarding-agent-entry[data-agent="claude"] .onboarding-row')).toHaveClass(/is-off/);
  await expect(page.locator('.onboarding-agent-entry[data-state="ready"]')).toHaveCount(1);
  await claudeSwitch.click();
  await expect(claudeSwitch).toBeChecked();
  await expect(page.locator('.onboarding-agent-entry[data-state="ready"]')).toHaveCount(2);

  // 4. More agents collapsible toggles cleanly; env-var agent (Cursor) shows no fake shell Copy bar, and Escape closes modal + restores focus.
  const moreBtn = page.getByRole('button', { name: /More agents/ });
  await expect(moreBtn).toHaveAttribute('aria-expanded', 'false');
  await moreBtn.click();
  await expect(moreBtn).toHaveAttribute('aria-expanded', 'true');
  await expect(page.locator('.onboarding-more-grid')).toBeVisible();
  const cursorSetupBtn = page.getByRole('button', { name: 'Set up: Cursor', exact: true });
  await cursorSetupBtn.click();
  const cursorDialog = page.getByRole('dialog', { name: 'Cursor', exact: true });
  await expect(cursorDialog).toBeVisible();
  await expect(cursorDialog.locator('.onboarding-command')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(cursorDialog).toHaveCount(0);
  await expect(cursorSetupBtn).toBeFocused();
  await moreBtn.click();

  // Capture Step 2 (Agents) across light/dark and mobile.
  for (const colorScheme of ['light', 'dark']) {
    await page.emulateMedia({ colorScheme });
    await expect(page.locator('html')).toHaveAttribute('data-theme', colorScheme);
    for (const width of [1440, 390, 320]) {
      await page.setViewportSize({ width, height: 900 });
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
      assert.equal(overflow, false, `no horizontal overflow on step 2 at ${width}px (${colorScheme})`);
    }
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await page.screenshot({ path: `test-results/onboarding-step2-agents-1440-${colorScheme}.png`, animations: 'disabled' });
  }
  await page.emulateMedia({ colorScheme: 'light' });
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.locator('#task-sidebar')).toHaveCount(0);
  await expect(page.locator('.workspace-navigation')).toHaveCount(0);
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await page.screenshot({ path: 'test-results/onboarding-step2-agents-390-light.png', animations: 'disabled' });
  await page.setViewportSize({ width: 1440, height: 900 });

  // 5. Advance to Step 3 (Preferences: Color mode, Theme swatches, Language, optional Papilot Connect).
  await page.getByRole('button', { name: 'Next', exact: true }).click();
  await expect(page.getByText('Color mode', { exact: true })).toBeVisible();
  await expect(page.getByText('Papilot Connect', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Start', exact: true })).toBeEnabled();

  // Clicking Papilot Connect "Sign in" opens the Device OAuth modal on localhost (not a no-op).
  await page.locator('.onboarding-connect-block').getByRole('button', { name: 'Sign in', exact: true }).click();
  const connectDialog = page.getByRole('dialog', { name: 'Papilot Connect', exact: true });
  await expect(connectDialog).toBeVisible();
  await expect(connectDialog.getByText('ABCD-EFGH', { exact: true })).toBeVisible();
  await connectDialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(connectDialog).toHaveCount(0);
  for (const width of [1440, 390, 320]) {
    await page.setViewportSize({ width, height: 900 });
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
    assert.equal(overflow, false, `no horizontal overflow on step 3 at ${width}px`);
  }
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await page.screenshot({ path: 'test-results/onboarding-step3-prefs-1440-light.png', animations: 'disabled' });

  // 6. Clicking "Start" persists seen and lands directly on WelcomeHome with sidebar restored.
  await page.getByRole('button', { name: 'Start', exact: true }).click();
  await expect(page.locator('#task-sidebar')).toBeVisible();
  await expect(page.locator('.home-welcome')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Add your first document', exact: true })).toBeVisible();

  // Reloading now skips the wizard and lands on WelcomeHome.
  await page.reload();
  await expect(page.locator('.home-welcome')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Add your first document', exact: true })).toBeVisible();

  // 7. Reopening from Settings -> General opens full-window setup guide with Back button.
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await page.getByRole('button', { name: 'Open setup guide', exact: true }).click();
  await expect(page.locator('#task-sidebar')).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Welcome to Papilot', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Back', exact: true }).click();
  await expect(page.locator('#task-sidebar')).toBeVisible();
  await expect(page.locator('.home-welcome')).toBeVisible();

  // 8. External Git installation finishing while final requirements refresh fails stops polling and allows manual retry recovery.
  gitInstalled = false;
  gitServerInstalling = true;
  const recoveryContext = await browser.newContext({ locale: 'en-US', colorScheme: 'light', viewport: { width: 1280, height: 800 } });
  await recoveryContext.addInitScript(() => { localStorage.setItem('papilot:language', 'en'); });
  let statusPolls = 0;
  await recoveryContext.route('**/api/**', route => {
    const url = new URL(route.request().url());
    if (url.pathname === '/api/task-center') return route.fulfill({ json: { tasks: [], active: 0 } });
    if (url.pathname === '/api/state') return route.fulfill({ json: statePayload() });
    if (url.pathname === '/api/runtime/requirements') {
      if (failRequirementsCount > 0) {
        failRequirementsCount -= 1;
        return route.fulfill({ status: 500, json: { error: 'Temporary failure' } });
      }
      return route.fulfill({ json: requirementsPayload() });
    }
    if (url.pathname === '/api/runtime/git/status') {
      statusPolls += 1;
      if (statusPolls >= 2) {
        gitServerInstalling = false;
        failRequirementsCount = 1;
      }
      return route.fulfill({ json: { supported: true, installing: gitServerInstalling, progress: null } });
    }
    if (url.pathname === '/api/runtime/latex') return route.fulfill({ json: { distribution: 'TeX Live', version: '2026', path: '/Library/TeX/texbin' } });
    if (url.pathname === '/api/runtime/typst') return route.fulfill({ json: null });
    if (url.pathname === '/api/events') return route.fulfill({ contentType: 'text/event-stream', body: ': fixture\n\n' });
    if (url.pathname.startsWith('/api/updates')) return route.fulfill({ json: { currentVersion: '0.18.0', phase: 'idle', canUpdate: false } });
    return route.fulfill({ json: {} });
  });
  const recoveryPage = await recoveryContext.newPage();
  recoveryPage.on('pageerror', error => errors.push(error.message));
  await recoveryPage.goto(origin);
  await expect(recoveryPage.locator('.onboarding-progress-panel')).toBeVisible();
  // Once external install ends and recheck fails, progress clears and Check failed + retry button appear.
  await expect(recoveryPage.locator('.onboarding-progress-panel')).toHaveCount(0);
  await expect(recoveryPage.locator('.onboarding-pill.is-warn', { hasText: 'Check failed' }).first()).toBeVisible();
  const pollsAfterStop = statusPolls;
  await recoveryPage.waitForTimeout(600);
  assert.equal(statusPolls, pollsAfterStop, 'Polling stops cleanly after external install ends even if recheck fails');
  gitInstalled = true;
  await recoveryPage.getByRole('button', { name: 'Check again', exact: true }).first().click();
  await expect(recoveryPage.getByText(/Lightweight Git \/ v2\.56\.1/)).toBeVisible();
  await recoveryContext.close();

  // 9. Fresh desktop demo seeding: reloading unfinished onboarding must NOT suppress onboarding
  //    even though `papilot:project` stores the seeded demo ID; finishing persists setup-seen.
  const demoContext = await browser.newContext({ locale: 'en-US', colorScheme: 'light', viewport: { width: 1280, height: 800 } });
  await demoContext.addInitScript(() => { localStorage.setItem('papilot:language', 'en'); });
  await demoContext.route('**/api/**', route => {
    const url = new URL(route.request().url());
    if (url.pathname === '/api/task-center') return route.fulfill({ json: { tasks: [], active: 0 } });
    if (url.pathname === '/api/state') {
      return route.fulfill({
        json: {
          ...statePayload(),
          projects: [{ id: 'demo-paper-1', name: 'Papilot Demo paper', path: '/tmp/demo', demo: true }],
        },
      });
    }
    if (url.pathname === '/api/runtime/requirements') return route.fulfill({ json: requirementsPayload() });
    if (url.pathname === '/api/runtime/latex') return route.fulfill({ json: { distribution: 'TeX Live', version: '2026', path: '/Library/TeX/texbin' } });
    if (url.pathname === '/api/runtime/typst') return route.fulfill({ json: null });
    if (url.pathname === '/api/events') return route.fulfill({ contentType: 'text/event-stream', body: ': fixture\n\n' });
    if (url.pathname.endsWith('/manuscript')) return route.fulfill({ json: { git: { files: [] }, build: { status: 'idle' }, annotations: [] } });
    if (url.pathname.startsWith('/api/updates')) return route.fulfill({ json: { currentVersion: '0.18.0', phase: 'idle', canUpdate: false } });
    return route.fulfill({ json: {} });
  });
  const demoPage = await demoContext.newPage();
  demoPage.on('pageerror', error => errors.push(error.message));
  await demoPage.goto(origin);
  await expect(demoPage.getByRole('heading', { name: 'Welcome to Papilot', exact: true })).toBeVisible();
  await expect.poll(() => demoPage.evaluate(() => localStorage.getItem('papilot:project'))).toBe('demo-paper-1');
  assert.equal(await demoPage.evaluate(() => localStorage.getItem('papilot:setup-seen')), null);
  // Reload before completing onboarding: seeded demo project ID must not mark setup complete.
  await demoPage.reload();
  await expect(demoPage.getByRole('heading', { name: 'Welcome to Papilot', exact: true })).toBeVisible();
  assert.equal(await demoPage.evaluate(() => localStorage.getItem('papilot:setup-seen')), null);
  // Complete onboarding, then reload: onboarding stays dismissed.
  await demoPage.getByRole('button', { name: 'Next', exact: true }).click();
  await demoPage.getByRole('button', { name: 'Next', exact: true }).click();
  await demoPage.getByRole('button', { name: 'Start', exact: true }).click();
  await expect(demoPage.locator('#task-sidebar')).toBeVisible();
  await expect.poll(() => demoPage.evaluate(() => localStorage.getItem('papilot:setup-seen'))).toBe('1');
  await demoPage.reload();
  await expect(demoPage.locator('#task-sidebar')).toBeVisible();
  await expect(demoPage.locator('.onboarding-page')).toHaveCount(0);
  await demoContext.close();

  // 10. Custom theme recognition & clearing explicit color/accent overrides when selecting a built-in preset.
  const themeContext = await browser.newContext({ locale: 'en-US', colorScheme: 'light', viewport: { width: 1280, height: 800 } });
  await themeContext.addInitScript(() => {
    localStorage.setItem('papilot:language', 'en');
    localStorage.setItem('papilot:custom-themes', JSON.stringify([{
      id: 'solar-paper',
      name: 'Solar Paper',
      source: 'custom',
      light: {
        bg: '#fdf6e3',
        sidebar: '#eee8d5',
        canvas: '#fdf6e3',
        raised: '#ffffff',
        text: '#073642',
        accent: '#268bd2',
        primary: '#268bd2',
      },
    }]));
    localStorage.setItem('papilot:appearance', JSON.stringify({
      preset: 'solar-paper',
      accent: 'blue',
      colors: { light: { background: '#123456', foreground: '#fedcba' }, dark: {} },
      pdf: 'theme',
      review: 'pdf',
      size: 1,
    }));
  });
  await themeContext.route('**/api/**', route => {
    const url = new URL(route.request().url());
    if (url.pathname === '/api/task-center') return route.fulfill({ json: { tasks: [], active: 0 } });
    if (url.pathname === '/api/state') return route.fulfill({ json: statePayload() });
    if (url.pathname === '/api/runtime/requirements') return route.fulfill({ json: requirementsPayload() });
    if (url.pathname === '/api/runtime/latex') return route.fulfill({ json: { distribution: 'TeX Live', version: '2026', path: '/Library/TeX/texbin' } });
    if (url.pathname === '/api/runtime/typst') return route.fulfill({ json: null });
    if (url.pathname === '/api/events') return route.fulfill({ contentType: 'text/event-stream', body: ': fixture\n\n' });
    if (url.pathname.startsWith('/api/updates')) return route.fulfill({ json: { currentVersion: '0.18.0', phase: 'idle', canUpdate: false } });
    return route.fulfill({ json: {} });
  });
  const themePage = await themeContext.newPage();
  themePage.on('pageerror', error => errors.push(error.message));
  await themePage.goto(origin);
  await themePage.getByRole('button', { name: /Preferences, step 3/ }).click();
  await expect(themePage.locator('.onboarding-pref-value')).toHaveText('Solar Paper');
  await expect(themePage.locator('.onboarding-swatch-btn[aria-pressed="true"]')).toHaveCount(0);
  await themePage.getByRole('button', { name: 'Rose', exact: true }).click();
  await expect(themePage.getByRole('button', { name: 'Rose', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(themePage.locator('.onboarding-pref-value')).toHaveText('Rose');
  const roseVars = await themePage.evaluate(() => {
    const style = getComputedStyle(document.documentElement);
    return {
      bg: style.getPropertyValue('--bg').trim().toLowerCase(),
      text: style.getPropertyValue('--text').trim().toLowerCase(),
      accent: style.getPropertyValue('--accent').trim().toLowerCase(),
      primary: style.getPropertyValue('--primary').trim().toLowerCase(),
    };
  });
  assert.deepEqual(roseVars, {
    bg: '#faf3fb',
    text: '#501854',
    accent: '#db2777',
    primary: '#db2777',
  });
  await themeContext.close();

  // 11. 320px narrow-screen Step 1 with missing Git and incomplete LaTeX in English and German:
  //     tool titles remain fully visible (never collapsed) and zero horizontal overflow occurs.
  for (const lang of ['en', 'de']) {
    const narrowContext = await browser.newContext({ locale: lang === 'de' ? 'de-DE' : 'en-US', colorScheme: 'light', viewport: { width: 320, height: 800 } });
    await narrowContext.addInitScript(value => { localStorage.setItem('papilot:language', value); }, lang);
    await narrowContext.route('**/api/**', route => {
      const url = new URL(route.request().url());
      if (url.pathname === '/api/task-center') return route.fulfill({ json: { tasks: [], active: 0 } });
      if (url.pathname === '/api/state') return route.fulfill({ json: statePayload() });
      if (url.pathname === '/api/runtime/requirements') {
        return route.fulfill({
          json: {
            platform: 'linux',
            checks: [
              { id: 'git', ok: false },
              { id: 'latexmk', ok: false },
              { id: 'synctex', ok: true },
              { id: 'tex-engine', ok: true },
            ],
            gitInstall: { supported: true, installing: false, progress: null, version: 'v2.56.1' },
          },
        });
      }
      if (url.pathname === '/api/runtime/latex') return route.fulfill({ json: null });
      if (url.pathname === '/api/runtime/typst') return route.fulfill({ json: null });
      if (url.pathname === '/api/events') return route.fulfill({ contentType: 'text/event-stream', body: ': fixture\n\n' });
      if (url.pathname.startsWith('/api/updates')) return route.fulfill({ json: { currentVersion: '0.18.0', phase: 'idle', canUpdate: false } });
      return route.fulfill({ json: {} });
    });
    const narrowPage = await narrowContext.newPage();
    narrowPage.on('pageerror', error => errors.push(error.message));
    await narrowPage.goto(origin);
    await expect(narrowPage.locator('.onboarding-row.is-tool')).toHaveCount(3);
    const overflow = await narrowPage.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
    assert.equal(overflow, false, `no horizontal overflow on step 1 at 320px (${lang})`);
    const titleMetrics = await narrowPage.locator('.onboarding-row.is-tool .onboarding-row-title').evaluateAll(nodes =>
      nodes.map(node => ({
        text: node.textContent?.trim(),
        width: node.getBoundingClientRect().width,
        scrollWidth: node.scrollWidth,
        clientWidth: node.clientWidth,
      })),
    );
    assert.deepEqual(titleMetrics.map(item => item.text), ['Git', 'LaTeX', 'Typst']);
    for (const item of titleMetrics) {
      assert.ok(item.width >= 15, `${item.text} title visible at 320px (${lang}): width=${item.width}`);
      assert.ok(item.scrollWidth <= item.clientWidth + 1, `${item.text} title not clipped at 320px (${lang}): scroll=${item.scrollWidth}, client=${item.clientWidth}`);
    }
    if (lang === 'de') {
      await narrowPage.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      await narrowPage.screenshot({ path: 'test-results/onboarding-step1-320-de.png', animations: 'disabled' });
    }
    await narrowContext.close();
  }

  // 12. Reopening setup via Command Palette (Ctrl/Cmd+K -> Open setup guide) guards unsaved PDF annotations:
  //     a failed save preserves the open draft and stays on the manuscript; a successful save commits before opening setup.
  const guardNote = {
    id: 'note1',
    projectId: 'paper',
    key: 'pdf',
    page: 0,
    rect: [0.2, 0.2, 0.4, 0.3],
    rects: [[0.2, 0.2, 0.4, 0.3]],
    quote: 'Example',
    comment: 'Original note',
    createdAt: 1,
    updatedAt: 1,
  };
  let failNoteSave = true;
  const savedComments = [];
  const guardContext = await browser.newContext({ locale: 'en-US', colorScheme: 'light', viewport: { width: 1280, height: 800 } });
  await guardContext.addInitScript(() => {
    localStorage.setItem('papilot:language', 'en');
    localStorage.setItem('papilot:setup-seen', '1');
    localStorage.setItem('papilot:project', 'paper');
    localStorage.setItem('papilot:task', '');
  });
  await guardContext.route('**/api/**', route => {
    const url = new URL(route.request().url());
    if (url.pathname === '/api/task-center') return route.fulfill({ json: { tasks: [], active: 0 } });
    if (url.pathname === '/api/state') {
      return route.fulfill({
        json: {
          ...statePayload(),
          projects: [{ id: 'paper', name: 'Paper', path: '/tmp/paper' }],
        },
      });
    }
    if (url.pathname === '/api/runtime/requirements') return route.fulfill({ json: requirementsPayload() });
    if (url.pathname === '/api/runtime/latex') return route.fulfill({ json: { distribution: 'TeX Live', version: '2026', path: '/Library/TeX/texbin' } });
    if (url.pathname === '/api/runtime/typst') return route.fulfill({ json: null });
    if (url.pathname === '/api/events') return route.fulfill({ contentType: 'text/event-stream', body: ': fixture\n\n' });
    if (url.pathname.endsWith('/manuscript')) {
      return route.fulfill({
        json: {
          git: { files: [] },
          build: { status: 'ready', key: 'pdf', pages: [[612, 792], [612, 792]], current: true },
          annotations: [guardNote],
        },
      });
    }
    if (url.pathname.endsWith('/manuscript.pdf')) {
      return route.fulfill({ contentType: 'application/pdf', body: fs.readFileSync('tests/fixtures/outline.pdf') });
    }
    if (url.pathname.endsWith('/manuscript/words')) {
      return route.fulfill({ json: JSON.parse(fs.readFileSync('tests/fixtures/outline-words.json', 'utf8'))[Number(url.searchParams.get('page'))] });
    }
    if (url.pathname.endsWith('/annotations/note1') && route.request().method() === 'POST') {
      const body = route.request().postDataJSON();
      if (failNoteSave) {
        return route.fulfill({ status: 500, json: { error: 'Could not save note.' } });
      }
      guardNote.comment = body.comment;
      savedComments.push(body.comment);
      return route.fulfill({ json: guardNote });
    }
    if (url.pathname.endsWith('/skills')) return route.fulfill({ json: { skills: [] } });
    if (url.pathname.endsWith('/git')) return route.fulfill({ json: { branch: 'main', files: [] } });
    if (url.pathname.endsWith('/items')) return route.fulfill({ json: { items: [] } });
    if (url.pathname.endsWith('/note-results')) return route.fulfill({ json: { notes: [] } });
    if (url.pathname.startsWith('/api/updates')) return route.fulfill({ json: { currentVersion: '0.18.0', phase: 'idle', canUpdate: false } });
    return route.fulfill({ json: {} });
  });
  const guardPage = await guardContext.newPage();
  guardPage.on('pageerror', error => errors.push(error.message));
  await guardPage.goto(origin);
  await guardPage.locator('.note-tag[data-note="note1"]').click();
  await guardPage.getByRole('button', { name: 'Edit note 1: Original note', exact: true }).click();
  const noteInput = guardPage.getByRole('textbox', { name: 'Edit note 1', exact: true });
  await noteInput.fill('Unsaved PDF draft before setup');
  await guardPage.keyboard.press('ControlOrMeta+k');
  const paletteInput = guardPage.getByRole('combobox', { name: /Search commands/i });
  await expect(paletteInput).toBeVisible();
  await expect(paletteInput).toHaveValue('');
  await paletteInput.fill('Open setup guide');
  await expect(guardPage.getByRole('option', { name: /Open setup guide/ })).toBeVisible();
  const failedSave = guardPage.waitForResponse(response => response.url().endsWith('/annotations/note1') && response.status() === 500);
  await guardPage.keyboard.press('Enter');
  await failedSave;
  // Failed note save must block opening onboarding and keep the draft in the editor.
  await expect(guardPage.locator('.onboarding-page')).toHaveCount(0);
  await expect(noteInput).toBeVisible();
  await expect(noteInput).toHaveValue('Unsaved PDF draft before setup');
  await expect(guardPage.getByRole('alert').first()).toContainText('Could not save note.');
  assert.deepEqual(savedComments, []);
  // When note saving succeeds, the draft commits first and onboarding opens cleanly.
  failNoteSave = false;
  await guardPage.keyboard.press('ControlOrMeta+k');
  await expect(paletteInput).toBeVisible();
  await expect(paletteInput).toHaveValue('');
  await paletteInput.fill('Open setup guide');
  await expect(guardPage.getByRole('option', { name: /Open setup guide/ })).toBeVisible();
  await guardPage.keyboard.press('Enter');
  await expect.poll(() => savedComments.length).toBe(1);
  assert.equal(savedComments[0], 'Unsaved PDF draft before setup');
  await expect(guardPage.getByRole('heading', { name: 'Welcome to Papilot', exact: true })).toBeVisible();
  await guardContext.close();

  // 13. First-run onboarding defers automatic `papilot:agent` persistence until setup completes:
  //     when Papilot Writer and Codex both start signed out and the user signs into Codex during setup,
  //     finishing onboarding selects authenticated Codex (not unauthenticated Writer) in the composer.
  let deferredCodexAuth = false;
  const agentDefaultContext = await browser.newContext({ locale: 'en-US', colorScheme: 'light', viewport: { width: 1280, height: 800 } });
  await agentDefaultContext.addInitScript(() => { localStorage.setItem('papilot:language', 'en'); });
  await agentDefaultContext.route('**/api/**', route => {
    const url = new URL(route.request().url());
    if (url.pathname === '/api/task-center') return route.fulfill({ json: { tasks: [], active: 0 } });
    if (url.pathname === '/api/state') {
      const codexRuntime = deferredCodexAuth
        ? { connected: true, authenticated: true, account: 'codex@example.com', error: null, models: [{ id: 'gpt-5.3-codex', name: 'GPT-5.3 Codex', isDefault: true, efforts: ['medium', 'high'], defaultEffort: 'high' }], installed: true }
        : { connected: true, authenticated: false, account: null, error: null, models: [], installed: true };
      const writerRuntime = { connected: true, authenticated: false, account: null, error: null, models: [], installed: true };
      return route.fulfill({
        json: {
          ...statePayload(),
          projects: [{ id: 'demo-agent-1', name: 'Papilot Demo paper', path: '/tmp/demo', demo: true }],
          runtime: codexRuntime,
          runtimes: { papilot: writerRuntime, codex: codexRuntime },
        },
      });
    }
    if (url.pathname === '/api/runtime/codex/refresh') {
      deferredCodexAuth = true;
      return route.fulfill({ json: { ok: true } });
    }
    if (url.pathname === '/api/runtime/requirements') return route.fulfill({ json: requirementsPayload() });
    if (url.pathname === '/api/runtime/latex') return route.fulfill({ json: { distribution: 'TeX Live', version: '2026', path: '/Library/TeX/texbin' } });
    if (url.pathname === '/api/runtime/typst') return route.fulfill({ json: null });
    if (url.pathname === '/api/events') return route.fulfill({ contentType: 'text/event-stream', body: ': fixture\n\n' });
    if (url.pathname.endsWith('/manuscript')) return route.fulfill({ json: { git: { files: [] }, build: { status: 'idle' }, annotations: [] } });
    if (url.pathname.endsWith('/skills')) return route.fulfill({ json: { skills: [] } });
    if (url.pathname.endsWith('/git')) return route.fulfill({ json: { branch: 'main', files: [] } });
    if (url.pathname.endsWith('/items')) return route.fulfill({ json: { items: [] } });
    if (url.pathname.startsWith('/api/updates')) return route.fulfill({ json: { currentVersion: '0.18.0', phase: 'idle', canUpdate: false } });
    return route.fulfill({ json: {} });
  });
  const agentDefaultPage = await agentDefaultContext.newPage();
  agentDefaultPage.on('pageerror', error => errors.push(error.message));
  await agentDefaultPage.goto(origin);
  await expect(agentDefaultPage.getByRole('heading', { name: 'Welcome to Papilot', exact: true })).toBeVisible();
  // Command Palette must not expose "Open setup guide" while first-run onboarding is already open.
  await agentDefaultPage.keyboard.press('ControlOrMeta+k');
  const firstRunPalette = agentDefaultPage.getByRole('combobox', { name: /Search commands/i });
  await expect(firstRunPalette).toBeVisible();
  await firstRunPalette.fill('Open setup guide');
  await expect(agentDefaultPage.getByRole('option', { name: /Open setup guide/ })).toHaveCount(0);
  await agentDefaultPage.keyboard.press('Escape');
  // Automatic preference must NOT have locked onto unauthenticated Writer while onboarding is open.
  assert.equal(await agentDefaultPage.evaluate(() => localStorage.getItem('papilot:agent')), null);
  await agentDefaultPage.getByRole('button', { name: 'Next', exact: true }).click();
  await agentDefaultPage.getByRole('button', { name: 'Sign in: Codex', exact: true }).click();
  await agentDefaultPage.getByRole('dialog', { name: 'Codex', exact: true }).getByRole('button', { name: 'Check again', exact: true }).click();
  await expect(agentDefaultPage.locator('.onboarding-agent-entry[data-agent="codex"]')).toHaveAttribute('data-state', 'ready');
  await agentDefaultPage.getByRole('button', { name: 'Next', exact: true }).click();
  await agentDefaultPage.getByRole('button', { name: 'Start', exact: true }).click();
  await expect(agentDefaultPage.locator('#task-sidebar')).toBeVisible();
  await expect.poll(() => agentDefaultPage.evaluate(() => localStorage.getItem('papilot:agent'))).toBe('codex');
  await agentDefaultContext.close();

  assert.deepEqual(errors, [], `page errors: ${errors.join('; ')}`);
  console.log('Onboarding wizard checks passed.');
} finally {
  await browser.close();
  await server.close();
}
