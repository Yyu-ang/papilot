import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import Fastify from 'fastify';
import staticFiles from '@fastify/static';
import { chromium, expect } from './playwright.mjs';
import { readyRequirements } from './required-tools-fixture.mjs';

// Settings → Agents: turning agents off, hiding models and resetting both
// change what the model pickers offer.
const server = Fastify();
await server.register(staticFiles, { root: path.resolve('dist') });
await server.listen({ host: '127.0.0.1', port: 0 });
const origin = `http://127.0.0.1:${server.server.address().port}`;
const browser = await chromium.launch({ channel: process.env.PAPILOT_BROWSER_CHANNEL || 'chrome', headless: true });
const errors = [];
fs.mkdirSync('test-results', { recursive: true });
const model = (id, name, isDefault = false) => ({ id, name, isDefault, efforts: [], defaultEffort: null });
const ready = models => ({ installed: true, connected: true, authenticated: true, account: 'author@example.com', error: null, models });
const missing = { installed: false, connected: false, authenticated: false, account: null, error: null, models: [] };

try {
  for (const [width, dark, language] of [[1280, false, 'en'], [390, true, 'en'], [390, false, 'zh-CN']]) {
    const context = await browser.newContext({ locale: 'en-US', viewport: { width, height: 900 }, colorScheme: dark ? 'dark' : 'light', hasTouch: width < 600 });
    const runtimes = {
      codex: ready([model('sol', 'GPT-6.1 Sol', true), model('luna', 'GPT-6 Luna'), model('nova', 'GPT-6 Nova')]),
      claude: ready([model('opus', 'Opus 5.5', true), model('haiku', 'Haiku 5.5')]),
      kimi: ready([model('k3', 'Kimi K3', true)]),
      deepseek: {
        ...ready([
          { id: '["opengateway","deepseek/deepseek-v4.1-flash-ultrafast"]', name: 'DeepSeek V4.1 Flash UltraFast', source: 'OpenGateway', isDefault: false, efforts: [], defaultEffort: null },
          { id: '["deepseek-official","deepseek-v4-flash"]', name: 'deepseek-v4-flash', source: 'DeepSeek', isDefault: true, efforts: ['off', 'low', 'high', 'max'], defaultEffort: 'high' },
          { id: '["gateway","my-model"]', name: '["gateway","my-model"]', source: 'Gateway', isDefault: false, efforts: [], defaultEffort: null },
          { id: '["gateway-b","my-model"]', name: '["gateway-b","my-model"]', source: 'Gateway B', isDefault: false, efforts: [], defaultEffort: null },
          { id: '["gateway","no-src-model"]', name: '["gateway","no-src-model"]', isDefault: false, efforts: [], defaultEffort: null },
          { id: '["gateway-b","no-src-model"]', name: '["gateway-b","no-src-model"]', isDefault: false, efforts: [], defaultEffort: null },
          { id: '["gateway","model-latest"]', name: 'Long Shared Model Display Name Edition', source: 'Gateway', isDefault: false, efforts: [], defaultEffort: null },
          { id: '["gateway","model-2026"]', name: 'Long Shared Model Display Name Edition', source: 'Gateway', isDefault: false, efforts: [], defaultEffort: null },
        ]),
        account: 'Local DeepSeek configuration',
      },
      opencode: ready([model('big-pickle', 'Big Pickle', true), ...['deepseek/v4-pro', 'deepseek/v4-flash', 'google/gemini-3', 'google/gemini-3-flash', 'openai/gpt-6', 'openai/gpt-6-mini', 'qwen/qwen-4'].map(id => model(id, id))]),
      papilot: missing,
    };
    const state = { version: 'test', csrf: 'fixture', projects: [{ id: 'paper', name: 'Paper', path: '/tmp/paper', createdAt: 1 }], tasks: [], requests: [], runtime: runtimes.codex, runtimes, favoriteModels: [] };
    const changes = [];
    let quickChoice = null;
    await context.addInitScript(language => {
      localStorage.setItem('papilot:language', language); localStorage.setItem('papilot:setup-seen', '1'); localStorage.setItem('papilot:project', 'paper');
      localStorage.setItem('papilot:agent', 'codex');
    }, language);
    await context.route('**/api/**', route => {
      const pathname = new URL(route.request().url()).pathname;
      if (pathname === '/api/task-center') return route.fulfill({ json: { tasks: [], active: 0 } });
      if (pathname === '/api/state') return route.fulfill({ json: state });
      if (pathname === '/api/agent-settings') {
        const change = route.request().postDataJSON(); changes.push(change);
        if (change.reset) for (const runtime of Object.values(runtimes)) { delete runtime.hidden; delete runtime.hiddenModels; }
        if (change.favoriteModels !== undefined) state.favoriteModels = change.favoriteModels;
        if (change.enabled !== undefined) { if (change.enabled) delete runtimes[change.agent].hidden; else runtimes[change.agent].hidden = true; }
        if (change.hiddenModels) { if (change.hiddenModels.length) runtimes[change.agent].hiddenModels = change.hiddenModels; else delete runtimes[change.agent].hiddenModels; }
        return route.fulfill({ json: { ok: true } });
      }
      if (pathname === '/api/quick-model') {
        if (route.request().method() === 'POST') {
          const body = route.request().postDataJSON();
          quickChoice = body.agent === null ? null : { agent: body.agent, model: body.model ?? null, effort: body.effort ?? null };
        }
        return route.fulfill({ json: { choice: quickChoice } });
      }
      if (pathname === '/api/events') return route.fulfill({ contentType: 'text/event-stream', body: ': fixture\n\n' });
      if (pathname === '/api/runtime/requirements') return route.fulfill({ json: readyRequirements });
      if (pathname === '/api/diagnostics') return route.fulfill({ json: { checks: [], ok: true } });
      if (pathname === '/api/note-alternatives') return route.fulfill({ json: { noteAlternatives: false, noteAlternativeRange: 'few' } });
      if (pathname === '/api/indirect-changes') return route.fulfill({ json: { indirectChanges: false } });
      if (pathname.startsWith('/api/updates')) return route.fulfill({ json: { currentVersion: 'test', phase: 'idle', canUpdate: false } });
      if (pathname.endsWith('/manuscript')) return route.fulfill({ json: { git: { files: [] }, annotations: [], build: { status: 'building', current: false } } });
      if (pathname.endsWith('/files')) return route.fulfill({ json: { document: null, files: [] } });
      if (pathname.endsWith('/skills')) return route.fulfill({ json: { skills: [] } });
      if (pathname.endsWith('/git')) return route.fulfill({ json: { files: [], branch: 'main', ahead: 0, behind: 0 } });
      return route.fulfill({ json: {} });
    });
    const page = await context.newPage();
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(origin);
    const desktop = width >= 600;
    const picker = page.locator('.new-task-panel').getByRole('button', { name: 'Agent settings', exact: true });
    const menu = page.getByRole('dialog', { name: 'Agent settings', exact: true });
    const option = name => menu.getByRole('option', { name, exact: true });
    if (desktop) {
      await picker.click();
      await expect(option('GPT-6 Luna · Codex')).toHaveCount(1);
      await menu.getByRole('tab', { name: 'Claude', exact: true }).click();
      await expect(option('Haiku 5.5 · Claude')).toHaveCount(1);
      await menu.getByRole('tab', { name: 'Kimi', exact: true }).click();
      await expect(option('Kimi K3 · Kimi')).toHaveCount(1);
      // JSON-tuple wire IDs echoed as display names unwrap in both picker options and trigger while keeping wire IDs.
      await menu.getByRole('tab', { name: 'DeepSeek', exact: true }).click();
      await expect(option('my-model · Gateway · DeepSeek')).toHaveCount(1);
      await expect(option('no-src-model · gateway · DeepSeek')).toHaveCount(1);
      await expect(option('no-src-model · gateway-b · DeepSeek')).toHaveCount(1);
      await expect(option('Long Shared Model Display Name Edition · model-latest · Gateway · DeepSeek')).toHaveCount(1);
      await expect(option('Long Shared Model Display Name Edition · model-2026 · Gateway · DeepSeek')).toHaveCount(1);
      await option('my-model · Gateway · DeepSeek').click();
      await expect(picker).toContainText('my-model');
      assert.equal(await page.evaluate(() => localStorage.getItem('papilot:model:deepseek')), '["gateway","my-model"]');
      await menu.getByRole('tab', { name: 'Codex', exact: true }).click();
      await option('GPT-6.1 Sol · Codex').click();
      await menu.press('Escape');
    }
    const openAgents = async () => {
      if (!desktop) await page.locator('.sidebar-toggle').click();
      await page.locator('.settings-link').click();
      await page.locator('[data-settings-page="agents"]').click();
    };
    await openAgents();
    const card = id => page.locator(`[data-agent="${id}"]`);
    const toggle = id => card(id).getByRole('switch');
    const choices = page.locator('.runtime-agent-choices');
    await expect(choices).toHaveCount(0);
    await expect(toggle('claude')).toBeChecked();
    await expect(card('collaboration').getByRole('switch')).toHaveCount(0);
    await expect(card('papilot').getByRole('switch'), 'an agent that is not installed has no switch').toHaveCount(0);
    await toggle('claude').click();
    await expect(card('claude')).toHaveAttribute('data-availability', 'off');
    await expect(toggle('claude')).not.toBeChecked();
    assert.deepEqual(changes.at(-1), { agent: 'claude', enabled: false });
    // A switch turns an agent on with the keyboard, too.
    await toggle('kimi').focus(); await page.keyboard.press('Space');
    await expect(card('kimi')).toHaveAttribute('data-availability', 'off');
    await page.keyboard.press('Space');
    await expect(card('kimi')).toHaveAttribute('data-availability', 'ready');

    await card('codex').locator('.diagnostic-agent-button').click();
    const models = page.locator('.runtime-agent-detail').getByRole('group');
    await expect(models.locator('.runtime-model-toggle')).toHaveCount(3);
    await expect(models.locator('.runtime-model-default')).toHaveCount(0);
    await expect(models.getByRole('button', { name: 'GPT-6.1 Sol', exact: true }), 'every model is toggleable, with no locked default').toHaveAttribute('aria-pressed', 'true');
    // Star GPT-6.1 Sol from Settings → Agents and verify it groups into Favorites inside the model list.
    await models.locator('.runtime-model-chip').first().locator('.runtime-model-star').click();
    await expect(models.locator('.runtime-model-star.is-favorite')).toHaveCount(1);
    assert.deepEqual(changes.at(-1), { favoriteModels: [{ agent: 'codex', model: 'sol' }] });
    await models.getByRole('button', { name: 'GPT-6 Luna', exact: true }).click();
    await expect(models.getByRole('button', { name: 'GPT-6 Luna', exact: true })).toHaveAttribute('aria-pressed', 'false');
    assert.deepEqual(changes.at(-1), { agent: 'codex', hiddenModels: ['luna'] });
    if (language === 'en') {
      await expect(choices).toContainText('1 agent off and 1 model hidden');
      await expect(page.locator('.runtime-agent-detail')).toContainText('2 of 3');
      await expect(page.locator('.runtime-agent-detail')).toContainText('1 favorite');
    }
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth), false);
    await page.locator('.settings-content').evaluate(element => { element.scrollTop = 0; });
    await page.screenshot({ path: `test-results/agent-choices-${width}-${dark ? 'dark' : 'light'}-${language}.png`, animations: 'disabled' });
    if (!desktop && language === 'en') {
      await card('deepseek').locator('.diagnostic-agent-button').click();
      await models.locator('.runtime-model-chip').nth(0).locator('.runtime-model-star').click();
      await models.locator('.runtime-model-chip').nth(1).locator('.runtime-model-star').click();
      await expect(models.locator('.runtime-model-star.is-favorite')).toHaveCount(2);
      const nameBox = await models.locator('.runtime-model-toggle>span:first-child').first().boundingBox();
      assert.ok(nameBox && nameBox.width >= 90, `mobile model name must remain readable, got ${nameBox?.width}px`);
      // Non-colliding slugs stay hidden on mobile, while slugs needed to disambiguate same-provider rows stay readable even with long shared names.
      await expect(models.locator('.runtime-model-toggle').nth(0).locator('.runtime-model-slug')).toBeHidden();
      const mobileLatest = models.locator('.runtime-model-toggle').nth(6);
      const mobile2026 = models.locator('.runtime-model-toggle').nth(7);
      const latestSlugBox = await mobileLatest.locator('.runtime-model-slug').boundingBox();
      const slug2026Box = await mobile2026.locator('.runtime-model-slug').boundingBox();
      assert.ok(latestSlugBox && latestSlugBox.width >= 100 && latestSlugBox.height >= 10, `required mobile slug must stay readable, got ${JSON.stringify(latestSlugBox)}`);
      assert.ok(slug2026Box && slug2026Box.width >= 100 && slug2026Box.height >= 10, `required mobile slug must stay readable, got ${JSON.stringify(slug2026Box)}`);
      assert.match(await mobileLatest.innerText(), /Long Shared Model Display Name Edition[\s\S]*model-latest[\s\S]*Gateway/);
      assert.match(await mobile2026.innerText(), /Long Shared Model Display Name Edition[\s\S]*model-2026[\s\S]*Gateway/);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth), false);
      await page.locator('.runtime-agent-detail').screenshot({ path: `test-results/agent-choices-deepseek-${width}-${dark ? 'dark' : 'light'}.png`, animations: 'disabled' });
    }

    if (desktop) {
      await page.locator('.modal-close').click();
      await picker.click();
      await expect(menu.getByRole('tab', { name: 'Claude', exact: true }), 'an agent that is off leaves the picker rail').toHaveCount(0);
      await expect(option('GPT-6.1 Sol · Codex'), 'starred model opens directly in Favorites').toHaveCount(1);
      await menu.getByRole('tab', { name: 'Codex', exact: true }).click();
      await expect(option('GPT-6 Luna · Codex'), 'a hidden model leaves the picker').toHaveCount(0);
      for (const name of ['GPT-6.1 Sol · Codex', 'GPT-6 Nova · Codex']) await expect(option(name)).toHaveCount(1);
      await menu.getByRole('tab', { name: 'Kimi', exact: true }).click();
      await expect(option('Kimi K3 · Kimi')).toHaveCount(1);
      await menu.getByRole('tab', { name: 'Favorites', exact: true }).click();
      await page.screenshot({ path: `test-results/agent-choices-picker-${width}.png`, animations: 'disabled' });
      await menu.press('Escape');
      await openAgents();
      await choices.getByRole('button', { name: 'Reset' }).click();
      assert.deepEqual(changes.at(-1), { reset: true });
      await expect(choices).toHaveCount(0);
      await expect(card('claude')).toHaveAttribute('data-availability', 'ready');
      await card('codex').locator('.diagnostic-agent-button').click();
      await expect(models.getByRole('button', { name: 'GPT-6 Luna', exact: true })).toHaveAttribute('aria-pressed', 'true');
      // Hiding only the default model removes it from the new-task picker and selects the next offered model.
      await models.getByRole('button', { name: 'GPT-6.1 Sol', exact: true }).click();
      await expect(models.getByRole('button', { name: 'GPT-6.1 Sol', exact: true })).toHaveAttribute('aria-pressed', 'false');
      await page.locator('.modal-close').click();
      await expect(picker).toContainText('6 Luna');
      await expect(picker).toHaveAttribute('aria-description', /GPT-6 Luna/);
      await picker.click();
      await expect(option('GPT-6.1 Sol · Codex'), 'a hidden default model leaves the new-task picker').toHaveCount(0);
      await expect(option('GPT-6 Luna · Codex')).toHaveCount(1);
      await menu.press('Escape');
      await openAgents();
      await card('codex').locator('.diagnostic-agent-button').click();
      // Deselecting the remaining models turns the agent switch off; turning it back on restores all models.
      await models.getByRole('button', { name: 'GPT-6 Luna', exact: true }).click();
      await models.getByRole('button', { name: 'GPT-6 Nova', exact: true }).click();
      assert.deepEqual(changes.at(-1), { agent: 'codex', enabled: false, hiddenModels: [] });
      await expect(card('codex')).toHaveAttribute('data-availability', 'off');
      await expect(toggle('codex')).not.toBeChecked();
      await expect(choices).toContainText('1 agent off');
      await toggle('codex').click();
      assert.deepEqual(changes.at(-1), { agent: 'codex', enabled: true });
      await expect(card('codex')).toHaveAttribute('data-availability', 'ready');
      await expect(toggle('codex')).toBeChecked();
      await expect(models.locator('.runtime-model-toggle[aria-pressed="true"]')).toHaveCount(3);
      // Hide all with no search filter turns the agent off too.
      await page.locator('.runtime-models-actions').getByRole('button', { name: 'Hide all' }).click();
      assert.deepEqual(changes.at(-1), { agent: 'codex', enabled: false, hiddenModels: [] });
      await expect(card('codex')).toHaveAttribute('data-availability', 'off');
      await expect(toggle('codex')).not.toBeChecked();
      await toggle('codex').click();
      await expect(card('codex')).toHaveAttribute('data-availability', 'ready');
      await expect(models.locator('.runtime-model-toggle[aria-pressed="true"]')).toHaveCount(3);
      // A long catalog is searched, and Hide all then hides only the matches.
      await card('opencode').locator('.diagnostic-agent-button').click();
      await expect(models.locator('.runtime-model-toggle')).toHaveCount(8);
      await page.getByRole('searchbox', { name: 'Search models' }).fill('deepseek');
      await expect(models.locator('.runtime-model-toggle')).toHaveCount(2);
      await page.locator('.runtime-models-actions').getByRole('button', { name: 'Hide all' }).click();
      assert.deepEqual(changes.at(-1), { agent: 'opencode', hiddenModels: ['deepseek/v4-pro', 'deepseek/v4-flash'] });
      await expect(toggle('opencode')).toBeChecked();
      // If a refresh shrinks the catalog to <= 6 models while a query is active, keep the search box visible to clear it.
      const savedOpencodeModels = runtimes.opencode.models;
      runtimes.opencode.models = savedOpencodeModels.slice(0, 4);
      await page.evaluate(() => window.dispatchEvent(new Event('online')));
      await expect(page.getByRole('searchbox', { name: 'Search models' })).toBeVisible();
      await page.getByRole('searchbox', { name: 'Search models' }).fill('');
      runtimes.opencode.models = savedOpencodeModels;
      await page.evaluate(() => window.dispatchEvent(new Event('online')));
      await expect(page.locator('.runtime-agent-detail')).toContainText('6 of 8');
      await page.screenshot({ path: `test-results/agent-choices-search-${width}.png`, animations: 'disabled' });
      // JSON-tuple wire IDs (DeepSeek Harness) display unwrapped slugs and group sources without exposing raw JSON.
      await card('deepseek').locator('.diagnostic-agent-button').click();
      await expect(models.locator('.runtime-model-toggle')).toHaveCount(8);
      const dsFirst = models.locator('.runtime-model-toggle').nth(0);
      const dsSecond = models.locator('.runtime-model-toggle').nth(1);
      const dsThird = models.locator('.runtime-model-toggle').nth(2);
      const dsFifth = models.locator('.runtime-model-toggle').nth(4);
      const dsSixth = models.locator('.runtime-model-toggle').nth(5);
      const dsSeventh = models.locator('.runtime-model-toggle').nth(6);
      const dsEighth = models.locator('.runtime-model-toggle').nth(7);
      await expect(dsFirst.locator('.runtime-model-slug')).toHaveText('deepseek/deepseek-v4.1-flash-ultrafast');
      await expect(dsFirst.locator('.runtime-model-slug')).toBeVisible();
      await expect(dsFirst.locator('.runtime-model-meta')).toHaveText('OpenGateway');
      await expect(dsFirst).toHaveAttribute('title', 'deepseek/deepseek-v4.1-flash-ultrafast');
      await expect(dsSecond.locator('.runtime-model-slug')).toHaveCount(0);
      await expect(dsSecond.locator('.runtime-model-meta')).toHaveText('DeepSeek');
      await expect(dsSecond).toHaveAttribute('title', 'deepseek-v4-flash');
      await expect(dsThird.locator('> span').first()).toHaveText('my-model');
      await expect(dsThird.locator('.runtime-model-slug')).toHaveCount(0);
      await expect(dsThird.locator('.runtime-model-meta')).toHaveText('Gateway');
      await expect(dsThird).toHaveAttribute('title', 'my-model · Gateway');
      await expect(dsThird).toHaveAttribute('aria-label', 'my-model · Gateway');
      await expect(dsFifth.locator('> span').first()).toHaveText('no-src-model');
      await expect(dsFifth.locator('.runtime-model-meta')).toHaveText('gateway');
      await expect(dsFifth).toHaveAttribute('title', 'no-src-model · gateway');
      await expect(dsFifth).toHaveAttribute('aria-label', 'no-src-model · gateway');
      await expect(dsSixth.locator('> span').first()).toHaveText('no-src-model');
      await expect(dsSixth.locator('.runtime-model-meta')).toHaveText('gateway-b');
      await expect(dsSixth).toHaveAttribute('title', 'no-src-model · gateway-b');
      await expect(dsSixth).toHaveAttribute('aria-label', 'no-src-model · gateway-b');
      // Same display name + same provider keeps distinguishing slugs readable even with long shared display names.
      const desktopLatestBox = await dsSeventh.locator('.runtime-model-slug').boundingBox();
      const desktop2026Box = await dsEighth.locator('.runtime-model-slug').boundingBox();
      assert.ok(desktopLatestBox && desktopLatestBox.width >= 100 && desktopLatestBox.height >= 10, `required desktop slug must stay readable, got ${JSON.stringify(desktopLatestBox)}`);
      assert.ok(desktop2026Box && desktop2026Box.width >= 100 && desktop2026Box.height >= 10, `required desktop slug must stay readable, got ${JSON.stringify(desktop2026Box)}`);
      await expect(dsSeventh.locator('.runtime-model-slug')).toHaveText('model-latest');
      await expect(dsEighth.locator('.runtime-model-slug')).toHaveText('model-2026');
      assert.match(await dsSeventh.innerText(), /Long Shared Model Display Name Edition[\s\S]*model-latest[\s\S]*Gateway/);
      assert.match(await dsEighth.innerText(), /Long Shared Model Display Name Edition[\s\S]*model-2026[\s\S]*Gateway/);
      await page.locator('.runtime-agent-detail').screenshot({ path: `test-results/agent-choices-deepseek-${width}.png`, animations: 'disabled' });
      await dsThird.click();
      assert.deepEqual(changes.at(-1), { agent: 'deepseek', hiddenModels: ['["gateway","my-model"]'] });
      await dsThird.click();
      await dsFirst.click();
      assert.deepEqual(changes.at(-1), { agent: 'deepseek', hiddenModels: ['["opengateway","deepseek/deepseek-v4.1-flash-ultrafast"]'] });
      // Settings → General Quick model picker uses AgentPicker, disambiguates colliding JSON-tuple models by source while saving raw wire IDs.
      await page.locator('[data-settings-page="general"]').click();
      const autoQuick = page.getByRole('switch', { name: 'Choose quick model automatically', exact: true });
      await expect(autoQuick).toBeEnabled();
      if (await autoQuick.isChecked()) await autoQuick.uncheck();
      const quickTrigger = page.getByRole('button', { name: /^Quick model/ });
      await quickTrigger.click();
      const quickDialog = page.getByRole('dialog', { name: 'Quick model', exact: true });
      await quickDialog.getByRole('tab', { name: 'DeepSeek', exact: true }).click();
      const quickOptionA = quickDialog.getByRole('option', { name: 'my-model · Gateway · DeepSeek', exact: true });
      const quickOptionB = quickDialog.getByRole('option', { name: 'my-model · Gateway B · DeepSeek', exact: true });
      await expect(quickOptionA).toBeVisible();
      await expect(quickOptionB).toBeVisible();
      await quickOptionA.click();
      assert.deepEqual(quickChoice, { agent: 'deepseek', model: '["gateway","my-model"]', effort: null });
      await quickTrigger.click();
      await quickDialog.getByRole('tab', { name: 'DeepSeek', exact: true }).click();
      await quickOptionB.click();
      assert.deepEqual(quickChoice, { agent: 'deepseek', model: '["gateway-b","my-model"]', effort: null });
      // Removing the saved model from the catalog keeps it visible and disambiguated from the remaining sibling.
      const savedDeepSeekModels = runtimes.deepseek.models;
      runtimes.deepseek.models = savedDeepSeekModels.filter(m => m.id !== '["gateway-b","my-model"]');
      await page.evaluate(() => window.dispatchEvent(new Event('online')));
      await quickTrigger.click();
      await quickDialog.getByRole('tab', { name: 'DeepSeek', exact: true }).click();
      await expect(quickDialog.getByRole('option', { name: 'my-model · Gateway · DeepSeek', exact: true })).toBeVisible();
      await expect(quickDialog.getByRole('option', { name: 'my-model · gateway-b · DeepSeek', exact: true })).toBeVisible();
      await page.keyboard.press('Escape');
      runtimes.deepseek.models = savedDeepSeekModels;
      await autoQuick.check();
    }
    await context.close();
  }
  assert.deepEqual(errors, []);
  console.log('Agent choices: switches, hidden models, picker filtering and reset passed on desktop/mobile, light/dark, English/Chinese.');
} finally { await browser.close(); await server.close(); }
