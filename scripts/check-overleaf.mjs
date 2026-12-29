import { readyRequirements } from './required-tools-fixture.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import Fastify from 'fastify';
import staticFiles from '@fastify/static';
import { chromium, expect } from './playwright.mjs';

// Overleaf sync in the workspace: signing in with a session cookie or a
// browser already signed in, choosing a project, comparing and linking, the sidebar row, the details panel with
// a conflict, and an import that keeps syncing.
fs.mkdirSync('test-results', { recursive: true });
const server = Fastify();
await server.register(staticFiles, { root: path.resolve('dist') });
await server.listen({ host: '127.0.0.1', port: 0 });
const origin = `http://127.0.0.1:${server.server.address().port}`;
const browser = await chromium.launch({ channel: process.env.PAPILOT_BROWSER_CHANNEL || 'chrome', headless: true });
const context = await browser.newContext({ locale: 'en-US', viewport: { width: 1440, height: 960 } });
await context.addInitScript(() => { localStorage.setItem('papilot:setup-seen', '1'); });
const page = await context.newPage();
context.setDefaultTimeout(15000);
const errors = [], posts = [];
page.on('pageerror', error => errors.push(error.message));
const project = { id: 'paper', name: 'Example paper', path: '/tmp/overleaf-fixture', createdAt: 1 };
const runtime = { connected: true, authenticated: true, account: null, error: null, models: [{ id: 'model', name: 'Model', isDefault: true, efforts: ['high'], defaultEffort: 'high' }] };
const OVERLEAF = 'https://www.overleaf.com', projectId = '0123456789abcdef01234567';
let overleaf = { accounts: [], syncs: [] }, emptyWorkspace = true;
const linked = () => ({ projectId: 'paper', origin: OVERLEAF, overleafId: projectId, name: 'Thesis draft', url: `${OVERLEAF}/project/${projectId}`, state: 'synced', readOnly: false, pending: 0, syncedAt: Date.now(),
  collaborators: [{ id: 'u1', name: 'Ada Lovelace', file: 'chapters/intro.tex' }, { id: 'u2', name: 'Grace Hopper' }, { id: 'me', name: 'Author', you: true, file: 'main.tex' }],
  cursors: [{ client: 'P.ada', id: 'u1', name: 'Ada Lovelace', file: 'chapters/intro.tex', line: 1, column: 4 }, { client: 'P.me', id: 'me', name: 'Author', you: true, file: 'chapters/intro.tex', line: 0, column: 0 }],
  conflicts: [{ id: 'c1', path: 'chapters/intro.tex', kind: 'text', at: Date.now(), ours: 'Our results improve accuracy by 4%.', theirs: 'Our results improve accuracy by 3.8%.' }], skipped: [] });
let importNeedsSignIn = true, browserSessions = [];
let projectSessionExpired = false, compareSessionExpired = false;
const poster = 'f'.repeat(24);
const intro = 'Intro line one.\nAda wrote this sentence.\nThird line.\n';
const routeApi = async route => {
  const url = new URL(route.request().url()), json = data => route.fulfill({ json: data });
  const body = route.request().method() === 'POST' ? route.request().postDataJSON() : undefined;
  if (body !== undefined) posts.push({ path: url.pathname, body });
  if (url.pathname === '/api/note-alternatives') return json({ noteAlternatives: true, noteAlternativeRange: 'few' });
  if (url.pathname === '/api/indirect-changes') return json({ indirectChanges: false });
  if (url.pathname === '/api/runtime/requirements') return json(readyRequirements);
  if (url.pathname === '/api/task-center') return route.fulfill({ json: { tasks: [], active: 0 } });
  if (url.pathname === '/api/state') return json({ version: 'test', csrf: 'fixture', projects: emptyWorkspace ? [] : [project], tasks: [], requests: [], runtime, gitAvailable: true, overleaf });
  if (url.pathname === '/api/events') return route.fulfill({ contentType: 'text/event-stream', body: ': fixture\n\n' });
  if (url.pathname === '/api/updates') return json({ currentVersion: 'test', latestVersion: 'test', phase: 'idle', checkedAt: 1, error: null, canUpdate: true });
  if (url.pathname.endsWith('/files')) return json({ document: null, files: [] });
  if (url.pathname.endsWith('/skills')) return json({ skills: [] });
  if (url.pathname.endsWith('/manuscript.pdf')) return route.fulfill({ contentType: 'application/pdf', body: fs.readFileSync('tests/fixtures/outline.pdf') });
  if (url.pathname.endsWith('/manuscript/words')) return json(JSON.parse(fs.readFileSync('tests/fixtures/outline-words.json', 'utf8'))[Number(url.searchParams.get('page'))]);
  if (url.pathname.endsWith('/manuscript')) return json({ git: { branch: 'main', upstream: null, ahead: 0, behind: 0, files: [], head: null }, build: { status: 'ready', key: 'fixture', pages: [[612, 792], [612, 792]], builtAt: 1, current: true }, annotations: [] });
  // A file Ada changed on Overleaf since the last commit: her sentence is hers.
  if (url.pathname === '/api/projects/paper/manuscript/source') return json({ file: 'chapters/intro.tex', revision: 'r1', text: intro, base: 'Intro line one.\nThird line.\n', passage: [0, 0], focus: [0, 0], drifted: false,
    authors: [{ from: intro.indexOf('Ada wrote'), to: intro.indexOf('sentence.') + 9, id: 'u1', name: 'Ada Lovelace', at: Date.now() }, { from: 0, to: 5, id: 'u1', name: 'Ada Lovelace', at: Date.now() }] });
  if (url.pathname.endsWith('/git')) return json({ branch: 'main', upstream: null, ahead: 0, behind: 0, files: [], head: null });
  if (url.pathname === '/api/overleaf/browsers') return json({ sessions: browserSessions });
  if (url.pathname === '/api/overleaf/sign-in') {
    if (!/^overleaf_session2=s%3A/.test(body.cookies) && !browserSessions.some(session => session.id === body.browser)) return route.fulfill({ status: 400, json: { error: 'Overleaf did not accept this sign-in. Sign in again.' } });
    projectSessionExpired = compareSessionExpired = false;
    overleaf = { ...overleaf, accounts: [{ origin: OVERLEAF, email: 'author@example.com' }] };
    return json({ origin: OVERLEAF, email: 'author@example.com' });
  }
  if (url.pathname === '/api/overleaf/projects') {
    if (projectSessionExpired) return route.fulfill({ status: 401, json: { error: 'Sign in to Overleaf again.', signIn: OVERLEAF } });
    return json({ projects: [{ id: projectId, name: 'Thesis draft', updatedAt: Date.now() - 3600_000, owner: 'Ada Lovelace', access: 'readAndWrite' }, { id: 'f'.repeat(24), name: 'Workshop poster', updatedAt: Date.now() - 86400_000 * 40, owner: 'Author', access: 'owner' },
      ...Array.from({ length: 8 }, (_, index) => ({ id: String(index).padStart(24, '0'), name: `Research notes ${index + 1}`, updatedAt: null, owner: 'Author', access: 'owner' }))] });
  }
  if (url.pathname === '/api/projects/paper/overleaf/compare') {
    if (compareSessionExpired) return route.fulfill({ status: 401, json: { error: 'Sign in to Overleaf again.', signIn: OVERLEAF } });
    return json({ name: body.url.includes(poster) ? 'Workshop poster' : 'Thesis draft', same: 12, overleaf: ['figures/new.pdf'], local: ['notes.md'], different: ['main.tex', 'chapters/intro.tex'], origin: OVERLEAF, overleafId: projectId });
  }
  if (url.pathname === '/api/projects/paper/overleaf/link') { overleaf = { ...overleaf, syncs: [body.replace ? { ...linked(), name: 'Workshop poster', overleafId: poster, url: `${OVERLEAF}/project/${poster}`, conflicts: [] } : linked()] }; return json(overleaf); }
  if (url.pathname === '/api/projects/paper/overleaf/conflicts/c1/use-mine') { overleaf = { ...overleaf, syncs: [{ ...linked(), conflicts: [] }] }; return json(overleaf); }
  if (url.pathname === '/api/projects/paper/overleaf/unlink') { overleaf = { ...overleaf, syncs: [] }; return json(overleaf); }
  if (url.pathname === '/api/imports/ordinary-draft') return json({ id: 'ordinary-draft', path: '/tmp/papers/zip-paper', copied: true, name: 'ZIP paper', candidates: ['main.tex'], main: 'main.tex', engine: 'pdflatex', phase: 'ready', versioned: true });
  if (url.pathname === '/api/imports/overleaf-draft') return json({ id: 'overleaf-draft', path: '/tmp/papers/overleaf-paper', copied: true, name: 'Overleaf paper', candidates: ['main.tex'], main: 'main.tex', engine: 'pdflatex', phase: 'ready', versioned: true, overleaf: 'link' });
  if (url.pathname === '/api/imports/overleaf-draft/finish') return json(project);
  const draft = { id: '00000000-0000-4000-8000-000000000001', path: '/tmp/papers/thesis', copied: true, name: 'Thesis draft', candidates: ['main.tex'], main: 'main.tex', engine: 'xelatex', phase: 'choose', overleaf: 'link' };
  if (url.pathname === '/api/imports') {
    if (importNeedsSignIn) { importNeedsSignIn = false; return route.fulfill({ status: 401, json: { error: 'Sign in to this Overleaf server first.', signIn: OVERLEAF } }); }
    return json(draft);
  }
  if (url.pathname.startsWith(`/api/imports/${draft.id}`)) return json({ ...draft, phase: 'ready', versioned: true });
  return json({});
};
await context.route('**/api/**', routeApi);

try {
  await page.goto(origin);
  const homeSync = page.locator('.home .home-integrations').getByRole('button', { name: 'Sync with Overleaf', exact: true });
  for (const colorScheme of ['light', 'dark']) {
    await page.emulateMedia({ colorScheme });
    await expect(page.locator('html')).toHaveAttribute('data-theme', colorScheme);
    for (const width of [1440, 390, 320]) {
      await page.setViewportSize({ width, height: 900 });
      await expect(homeSync).toBeInViewport();
      const firstCol = await page.locator('.home-paper-actions').boundingBox(), secondCol = await homeSync.boundingBox();
      if (width > 720) assert.ok(secondCol.x >= firstCol.x + firstCol.width + 8, 'Overleaf sync sits in its own right-hand column beside the document actions on desktop');
      else assert.ok(secondCol.y >= firstCol.y + firstCol.height + 8, 'Overleaf sync stacks below the document actions on narrow viewports');
      await expect(homeSync.locator('[data-brand="overleaf"]')).toBeVisible();
      await page.screenshot({ path: `test-results/overleaf-home-${width}-${colorScheme}.png`, animations: 'disabled' });
    }
  }
  await page.evaluate(() => localStorage.setItem('papilot:paper-import', 'ordinary-draft'));
  await homeSync.click();
  const importDialog = page.getByRole('dialog', { name: 'Sync with Overleaf', exact: true });
  const projectLink = importDialog.getByRole('textbox', { name: 'Paste the link of an Overleaf project.', exact: true });
  await expect(projectLink).toBeFocused();
  await expect(importDialog.getByRole('switch', { name: 'Keep in sync with Overleaf' })).toBeChecked();
  await projectLink.fill('https://github.com/example/paper');
  await importDialog.getByRole('button', { name: 'Import link', exact: true }).click();
  await expect(importDialog.getByRole('alert')).toHaveText('Paste the link of an Overleaf project.');
  assert.equal(posts.filter(item => item.path === '/api/imports').length, 0);
  await projectLink.fill(`${OVERLEAF}/project/${projectId}`);
  await importDialog.getByRole('button', { name: 'Import link', exact: true }).click();
  await expect(importDialog.getByLabel('Session cookie from overleaf.com')).toBeVisible();
  assert.deepEqual(posts.filter(item => item.path === '/api/imports').at(-1), { path: '/api/imports', body: { url: `${OVERLEAF}/project/${projectId}`, sync: true } });
  await expect(projectLink).toHaveValue(`${OVERLEAF}/project/${projectId}`);
  await importDialog.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(homeSync).toBeFocused();
  assert.equal(await page.evaluate(() => localStorage.getItem('papilot:paper-import')), 'ordinary-draft');
  await page.evaluate(() => localStorage.setItem('papilot:overleaf-import', 'overleaf-draft'));
  await page.locator('.home-paper-actions').getByRole('button', { name: 'Import or open', exact: true }).click();
  const ordinaryImport = page.getByRole('dialog', { name: 'New document', exact: true });
  await expect(ordinaryImport.getByRole('textbox', { name: 'Document name', exact: true })).toHaveValue('ZIP paper');
  assert.equal(await page.evaluate(() => localStorage.getItem('papilot:overleaf-import')), 'overleaf-draft');
  await ordinaryImport.getByRole('button', { name: 'Choose different files', exact: true }).click();
  await ordinaryImport.getByRole('button', { name: 'Close', exact: true }).click();
  assert.equal(await page.evaluate(() => localStorage.getItem('papilot:paper-import')), null);
  importNeedsSignIn = true; emptyWorkspace = false;
  await page.setViewportSize({ width: 1440, height: 960 });
  await page.emulateMedia({ colorScheme: 'light' });
  await page.reload();
  // The generic entry can resume an Overleaf import after a different paper opens.
  await page.locator('.project-switcher').click();
  await page.getByRole('menuitem', { name: 'Import or open', exact: true }).click();
  await expect(ordinaryImport.getByRole('textbox', { name: 'Document name', exact: true })).toHaveValue('Overleaf paper');
  await ordinaryImport.getByRole('button', { name: 'Open document', exact: true }).click();
  await expect(ordinaryImport).toBeHidden();
  assert.equal(await page.evaluate(() => localStorage.getItem('papilot:overleaf-import')), null);
  await expect(page.locator('.new-task-panel')).toBeVisible();
  await expect(page.locator('.new-task-panel').getByRole('button', { name: /^(Sync with Overleaf|Overleaf sync)/ })).toHaveCount(0);
  await page.locator('.project-switcher').click();
  await page.getByRole('menuitem', { name: 'Sync with Overleaf…', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Sync with Overleaf' });
  await expect(dialog).toBeVisible();
  // Signed out in a browser: a session cookie signs in.
  await expect(dialog.getByLabel('Session cookie from overleaf.com')).toBeVisible();
  await expect(dialog.getByLabel('Session cookie from overleaf.com')).toHaveCSS('font-size', '12px');
  await expect(dialog.getByLabel('Session cookie from overleaf.com')).toHaveCSS('height', '28px');
  await expect(dialog.getByRole('button', { name: 'Sign in' })).toHaveCSS('height', '28px');
  // Where to find the cookie opens in place instead of leaving the app.
  const steps = dialog.locator('.overleaf-help');
  await expect(steps.locator('ol')).toBeHidden();
  await steps.getByText('Where to find it').click();
  await expect(steps.getByText('overleaf_session2', { exact: true })).toBeVisible();
  await expect(steps.getByText('https://www.overleaf.com', { exact: true })).toBeVisible();
  expect(page.url().startsWith(origin)).toBe(true);
  await page.screenshot({ path: 'test-results/overleaf-sign-in.png', animations: 'disabled' });
  await dialog.getByLabel('Session cookie from overleaf.com').fill('overleaf_session2=s%3Afixture');
  await dialog.getByRole('button', { name: 'Sign in' }).click();
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  // The account's projects, then the comparison and the choice.
  await expect(dialog.getByRole('button', { name: /Thesis draft/ })).toBeVisible();
  await page.screenshot({ path: 'test-results/overleaf-projects.png', animations: 'disabled' });
  // The account stays stored when its session expires. Opening the picker
  // must offer sign-in again and load projects afterwards without a state refresh.
  await page.keyboard.press('Escape');
  projectSessionExpired = true;
  await page.locator('.project-switcher').click();
  const syncMenu = page.getByRole('menuitem', { name: 'Sync with Overleaf…' });
  const syncIcon = syncMenu.locator('.brand-icon');
  await expect(syncIcon).toHaveCount(1);
  await expect(syncIcon).toHaveAttribute('data-brand', 'overleaf');
  await expect(syncIcon).toHaveAttribute('aria-hidden', 'true');
  for (const theme of ['light', 'dark']) {
    await page.emulateMedia({ colorScheme: theme });
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
    await page.mouse.move(1000, 600);
    await page.keyboard.press('Home');
    await page.screenshot({ path: `test-results/overleaf-menu-${theme}.png`, animations: 'disabled' });
    const hoverIconColor = theme === 'light' ? 'rgb(24, 24, 27)' : 'rgb(245, 245, 245)';
    await syncMenu.hover();
    await expect(syncIcon).toHaveCSS('color', hoverIconColor);
    await page.mouse.move(1000, 600);
    await page.keyboard.press('End');
    await expect(syncMenu).toBeFocused();
    await expect(syncIcon).toHaveCSS('color', hoverIconColor);
  }
  await page.emulateMedia({ colorScheme: 'light' });
  await syncMenu.click();
  await expect(dialog.getByLabel('Session cookie from overleaf.com')).toBeFocused();
  await expect(dialog.getByText('Loading projects…')).toBeHidden();
  await page.screenshot({ path: 'test-results/overleaf-reauth.png', animations: 'disabled' });
  await dialog.getByLabel('Session cookie from overleaf.com').fill('overleaf_session2=s%3Arenewed');
  await dialog.getByRole('button', { name: 'Sign in' }).click();
  await expect(dialog.getByRole('button', { name: /Thesis draft/ })).toBeVisible();
  // Expiry during comparison keeps the selected project and resumes that
  // comparison after sign-in, rather than asking the author to choose it again.
  compareSessionExpired = true;
  await dialog.getByRole('button', { name: /Thesis draft/ }).click();
  await expect(dialog.getByLabel('Session cookie from overleaf.com')).toBeFocused();
  await dialog.getByLabel('Session cookie from overleaf.com').fill('overleaf_session2=s%3Arenewed-again');
  await dialog.getByRole('button', { name: 'Sign in' }).click();
  await expect(dialog.getByText('2 files differ')).toBeVisible();
  assert.deepEqual(posts.filter(post => post.path.endsWith('/overleaf/compare')).map(post => post.body), [
    { url: `${OVERLEAF}/project/${projectId}` }, { url: `${OVERLEAF}/project/${projectId}` },
  ]);
  await expect(dialog.getByRole('button', { name: 'Keep Overleaf’s' })).toHaveAttribute('aria-pressed', 'true');
  await dialog.getByRole('button', { name: 'Keep this document’s' }).click();
  await page.screenshot({ path: 'test-results/overleaf-compare.png', animations: 'disabled' });
  await dialog.getByRole('button', { name: 'Start syncing' }).click();
  await expect(dialog).toBeHidden();
  assert.deepEqual(posts.find(post => post.path.endsWith('/overleaf/link')).body, { url: `${OVERLEAF}/project/${projectId}`, choice: 'local' });
  // The sidebar row and the details panel.
  const row = page.getByRole('button', { name: /^Overleaf:/ });
  await expect(row).toBeVisible();
  await expect(row).toHaveCSS('margin-top', '0px');
  await expect(row.locator('.count')).toHaveText('1');
  await row.click();
  const panel = page.getByRole('dialog', { name: 'Sync with Overleaf' });
  // The project is named beside the button that changes it.
  await expect(panel.locator('.overleaf-project')).toContainText('Thesis draft');
  await expect(panel.locator('.overleaf-project')).toContainText('overleaf.com');
  await expect(panel.locator('.overleaf-project').getByRole('button', { name: 'Change project…' })).toHaveText('Change…');
  // Who is on Overleaf, by name, with the file they are in; this account in a browser is the author.
  await expect(panel.getByText('Ada Lovelace')).toBeVisible();
  await expect(panel.getByText('Author (you)')).toBeVisible();
  await expect(panel.locator('.overleaf-people li').last()).toContainText('Author (you)');
  await expect(panel.getByRole('button', { name: 'chapters/intro.tex' })).toHaveAttribute('title', 'Open chapters/intro.tex where Ada Lovelace is');
  await expect(panel.getByText('Our results improve accuracy by 3.8%.')).toBeVisible();
  await page.screenshot({ path: 'test-results/overleaf-panel.png', animations: 'disabled' });
  await page.emulateMedia({ colorScheme: 'dark' });
  // The screenshot waits for the dark theme to reach the panel's buttons.
  await expect(panel.getByRole('button', { name: 'Use mine' })).not.toHaveCSS('background-color', 'rgb(255, 255, 255)');
  await page.screenshot({ path: 'test-results/overleaf-panel-dark.png', animations: 'disabled' });
  await page.emulateMedia({ colorScheme: 'light' });
  await panel.getByRole('button', { name: 'Use mine' }).click();
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(panel.getByText('Our results improve accuracy by 3.8%.')).toBeHidden();
  // Ada's file opens where she is: her words since the last commit carry her
  // colour and name, and her cursor shows with it; the author's own browser does not.
  await panel.getByRole('button', { name: 'chapters/intro.tex' }).click();
  await expect(panel).toBeHidden();
  const editor = page.locator('.source-panel .cm-content');
  await expect(editor).toContainText('Ada wrote this sentence.');
  // Her cursor sits inside her words, which the editor draws in two parts;
  // the committed line she also wrote is not marked.
  await expect(page.locator('.cm-author').first()).toBeVisible();
  expect((await page.locator('.cm-author').allTextContents()).join('')).toBe('Ada wrote this sentence.');
  for (const title of await page.locator('.cm-author').evaluateAll(marks => marks.map(mark => mark.title))) expect(title).toMatch(/^Ada Lovelace · /);
  await expect(page.locator('.cm-remote-cursor')).toHaveCount(1);
  await expect(page.locator('.cm-remote-flag')).toHaveAttribute('data-name', 'Ada Lovelace');
  await expect(editor).toHaveText('Intro line one.Ada wrote this sentence.Third line.');
  expect(await page.locator('.cm-remote-cursor').evaluate(caret => caret.parentElement.closest('.cm-line').textContent)).toBe('Ada wrote this sentence.');
  await page.locator('.cm-remote-cursor').hover();
  await expect(page.locator('.cm-remote-flag')).toHaveCSS('opacity', '1');
  await page.screenshot({ path: 'test-results/overleaf-authors.png', animations: 'disabled' });
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.screenshot({ path: 'test-results/overleaf-authors-dark.png', animations: 'disabled' });
  await page.emulateMedia({ colorScheme: 'light' });
  // Another project can take this one's place, compared first; changing
  // one's mind goes back to the panel.
  await row.click();
  await panel.getByRole('button', { name: 'Change project…' }).click();
  const change = page.getByRole('dialog', { name: 'Change Overleaf project' });
  await expect(change).toBeVisible();
  await expect(change.getByRole('button', { name: /Thesis draft/ })).toBeDisabled();
  await expect(change.getByRole('button', { name: /Thesis draft/ })).toContainText('Syncing now');
  await expect(change.getByRole('button', { name: /Workshop poster/ })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(change).toBeHidden();
  await expect(panel).toBeVisible();
  await panel.getByRole('button', { name: 'Change project…' }).click();
  await change.getByRole('button', { name: /Workshop poster/ }).click();
  await expect(change.getByText('2 files differ')).toBeVisible();
  assert.equal(posts.filter(post => post.path.endsWith('/overleaf/compare')).at(-1).body.replace, true);
  await page.screenshot({ path: 'test-results/overleaf-change.png', animations: 'disabled' });
  await change.getByRole('button', { name: 'Switch project' }).click();
  await expect(change).toBeHidden();
  assert.deepEqual(posts.filter(post => post.path.endsWith('/overleaf/link')).at(-1).body, { url: `${OVERLEAF}/project/${poster}`, choice: 'overleaf', replace: true });
  await row.click();
  const moved = page.getByRole('dialog', { name: 'Sync with Overleaf' });
  await expect(moved.locator('.overleaf-project')).toContainText('Workshop poster');
  await moved.getByRole('button', { name: 'Stop syncing…' }).click();
  await moved.getByRole('button', { name: 'Stop syncing', exact: true }).click();
  await expect(moved).toBeHidden();
  await expect(row).toBeHidden();
  // Phone width.
  overleaf = { ...overleaf, syncs: [linked()] };
  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload();
  await page.getByRole('button', { name: /Show task list|Documents and tasks|menu/i }).first().click().catch(() => undefined);
  const phoneRow = page.getByRole('button', { name: /^Overleaf:/ });
  if (await phoneRow.isVisible()) {
    await phoneRow.click();
    await expect(page.getByRole('dialog', { name: 'Sync with Overleaf' })).toBeVisible();
    await page.screenshot({ path: 'test-results/overleaf-panel-phone.png', animations: 'disabled' });
    await page.keyboard.press('Escape');
  }
  await page.setViewportSize({ width: 1440, height: 960 });
  // An import of an Overleaf link keeps syncing and signs in on the way.
  overleaf = { accounts: [], syncs: [] };
  await page.reload();
  await page.locator('.project-switcher').click();
  await page.getByRole('menuitem', { name: 'Import or open' }).click();
  await page.getByPlaceholder('Paste a link…').fill(`${OVERLEAF}/project/${projectId}`);
  const keep = page.getByRole('switch', { name: 'Keep in sync with Overleaf' });
  await expect(keep).toBeChecked();
  await expect(keep).toHaveCSS('width', '30px');
  await expect(keep).toHaveCSS('height', '18px');
  await expect(page.locator('.import-sync')).toHaveCSS('font-size', '12px');
  await expect(page.locator('.import-sync')).toHaveCSS('font-weight', '400');
  await expect(page.locator('.import-sync')).toHaveCSS('gap', '8px');
  // A browser on this computer already signed in comes first, one click.
  browserSessions = [{ id: 'chrome:Profile 1', browser: 'Chrome' }, { id: 'firefox:Profiles/ab12.default-release', browser: 'Firefox' }];
  await page.getByRole('button', { name: 'Import link' }).click();
  const useChrome = page.getByRole('button', { name: 'Use the sign-in from Chrome' });
  await expect(useChrome).toBeFocused();
  await expect(page.getByRole('button', { name: 'Use the sign-in from Firefox' })).toBeVisible();
  await expect(page.getByLabel('Session cookie from overleaf.com')).toBeHidden();
  await page.getByText('Paste a session cookie instead').click();
  await expect(page.getByLabel('Session cookie from overleaf.com')).toBeVisible();
  await page.screenshot({ path: 'test-results/overleaf-import-sign-in.png', animations: 'disabled' });
  await useChrome.click();
  await expect(page.getByLabel('Document name')).toHaveValue('Thesis draft');
  assert.deepEqual(posts.filter(post => post.path === '/api/overleaf/sign-in').at(-1).body, { origin: OVERLEAF, browser: 'chrome:Profile 1' });
  await expect(page.getByRole('button', { name: 'Open document' })).toBeVisible();
  assert.deepEqual(posts.filter(post => post.path === '/api/imports').at(-1).body, { url: `${OVERLEAF}/project/${projectId}`, sync: true });
  await page.keyboard.press('Escape');
  // Real touch media queries must keep the shared phone input typography.
  const touch = await browser.newContext({ locale: 'en-US', viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  await touch.route('**/api/**', routeApi);
  const phone = await touch.newPage();
  phone.on('pageerror', error => errors.push(error.message));
  await phone.addInitScript(() => localStorage.setItem('papilot:language', 'en'));
  overleaf = { accounts: [], syncs: [] }; browserSessions = [];
  await phone.goto(origin);
  await phone.getByRole('button', { name: 'Show task list', exact: true }).click();
  await phone.locator('.project-switcher').click();
  await phone.getByRole('menuitem', { name: 'Sync with Overleaf…' }).click();
  const phoneDialog = phone.getByRole('dialog', { name: 'Sync with Overleaf' });
  const cookie = phoneDialog.getByLabel('Session cookie from overleaf.com');
  await expect(cookie).toBeVisible();
  assert.equal(await phone.evaluate(() => matchMedia('(pointer: coarse)').matches), true);
  for (const width of [390, 320]) {
    await phone.setViewportSize({ width, height: 844 });
    for (const colorScheme of ['light', 'dark']) {
      await phone.emulateMedia({ colorScheme });
      await expect(phone.locator('html')).toHaveAttribute('data-theme', colorScheme);
      await expect(cookie).toHaveCSS('font-size', '16px');
      await expect(cookie).toHaveCSS('height', '44px');
      await expect(phoneDialog.getByRole('button', { name: 'Sign in' })).toHaveCSS('height', '44px');
      await phone.screenshot({ path: `test-results/overleaf-sign-in-touch-${width}-${colorScheme}.png`, animations: 'disabled' });
      const inputBox = await cookie.boundingBox(), buttonBox = await phoneDialog.getByRole('button', { name: 'Sign in' }).boundingBox();
      assert.ok(inputBox.x >= 0 && inputBox.x + inputBox.width <= buttonBox.x && buttonBox.x + buttonBox.width <= width, 'the sign-in row fits without overlapping controls');
    }
  }
  await phoneDialog.getByRole('button', { name: 'Use another Overleaf server' }).click();
  await expect(phoneDialog.getByLabel('Overleaf server')).toHaveCSS('font-size', '16px');
  await phone.keyboard.press('Escape');
  await expect(phoneDialog).toBeHidden();
  if (!await phone.locator('.project-switcher').isVisible()) await phone.getByRole('button', { name: 'Show task list', exact: true }).click();
  await phone.locator('.project-switcher').click();
  await phone.getByRole('menuitem', { name: 'Import or open' }).click();
  await phone.getByPlaceholder('Paste a link…').fill(`${OVERLEAF}/project/${projectId}`);
  const phoneKeep = phone.getByRole('switch', { name: 'Keep in sync with Overleaf' });
  await expect(phoneKeep).toBeChecked();
  await expect(phoneKeep).toHaveCSS('width', '40px');
  await expect(phoneKeep).toHaveCSS('height', '24px');
  await expect(phone.locator('.import-sync')).toHaveCSS('font-size', '13px');
  await expect(phone.locator('.import-sync')).toHaveCSS('font-weight', '400');
  await expect(phone.locator('.import-sync')).toHaveCSS('gap', '8px');
  await phoneKeep.focus(); await phone.keyboard.press('Space');
  await expect(phoneKeep).not.toBeChecked();
  await phone.getByText('Keep in sync with Overleaf', { exact: true }).click();
  await expect(phoneKeep).toBeChecked();
  await phone.screenshot({ path: 'test-results/overleaf-import-touch-320-dark.png', animations: 'disabled' });
  await touch.close();
  // More than eight projects exposes search beside the translated heading.
  // CJK text must not be compressed into several lines by the modal input styles.
  overleaf = { accounts: [{ origin: OVERLEAF, email: 'author@example.com' }], syncs: [] };
  projectSessionExpired = false;
  const chinese = await browser.newContext({ locale: 'zh-CN', viewport: { width: 1440, height: 960 }, hasTouch: true, isMobile: true });
  await chinese.route('**/api/**', routeApi);
  const picker = await chinese.newPage();
  picker.on('pageerror', error => errors.push(error.message));
  await picker.addInitScript(() => localStorage.setItem('papilot:language', 'zh-CN'));
  await picker.goto(origin);
  await picker.locator('.project-switcher').click();
  await picker.getByRole('menuitem', { name: '与 Overleaf 同步…', exact: true }).click();
  const heading = picker.locator('.overleaf-projects-head > span');
  const search = picker.getByRole('searchbox', { name: '搜索项目' });
  await expect(heading).toHaveText('你的项目');
  await expect(search).toBeVisible();
  for (const width of [1440, 390, 320]) {
    await picker.setViewportSize({ width, height: 960 });
    for (const colorScheme of ['light', 'dark']) {
      await picker.emulateMedia({ colorScheme });
      await expect(picker.locator('html')).toHaveAttribute('data-theme', colorScheme);
      await picker.screenshot({ path: `test-results/overleaf-projects-zh-${width}-${colorScheme}.png`, animations: 'disabled' });
      const lines = await heading.evaluate(element => { const range = document.createRange(); range.selectNodeContents(element); return range.getClientRects().length; });
      assert.equal(lines, 1, `Chinese project heading stays on one line at ${width}px`);
      const titleBox = await heading.boundingBox(), searchBox = await search.boundingBox();
      assert.ok(searchBox.x >= 0 && searchBox.x + searchBox.width <= width, 'project search stays in the viewport');
      assert.ok(searchBox.x >= titleBox.x + titleBox.width || searchBox.y >= titleBox.y + titleBox.height, 'project search does not overlap the heading');
      await search.fill('Workshop');
      await expect(picker.locator('.overleaf-projects li')).toHaveCount(1);
      await expect(picker.locator('.overleaf-projects li')).toContainText('Workshop poster');
      await search.fill('no such project');
      await expect(picker.locator('.overleaf-projects li')).toHaveText('无匹配项目');
      await search.clear();
      await expect(picker.locator('.overleaf-projects li')).toHaveCount(10);
    }
  }
  await chinese.close();
  assert.deepEqual(errors, []);
  console.log('Overleaf sync UI checks passed.');
} finally {
  await browser.close();
  await server.close();
}
