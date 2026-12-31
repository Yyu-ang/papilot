import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { HtmlReading, assetFile, normalizeCjkFontOptions, resolveConverter, rewriteCssUrls, sanitizeHtml, sourceFingerprint } from '../src/server/html-reading.ts';
import Fastify from 'fastify';
import { guard } from '../src/server/access.ts';
import { buildHtmlSourceIndex, resolveAnnotationSource } from '../src/server/html-anchors.ts';

// A stand-in for latexml-oxide: writes the same shape of output (HTML plus
// css and an image beside it), or fails/sleeps when the source asks it to.
// Each run appends to $FAKE_COUNT so tests can count conversions.
const FAKE_CONVERTER = `
import fs from 'node:fs';
import path from 'node:path';
const [main, destArg, logArg] = process.argv.slice(2);
fs.writeFileSync(logArg?.replace(/^--log=/, '') ?? 'main.latexml.log', 'conversion log');
const dest = destArg.replace(/^--dest=/, '');
if (process.env.FAKE_COUNT) fs.appendFileSync(process.env.FAKE_COUNT, 'run\\n');
const source = fs.readFileSync(main, 'utf8');
if (source.includes('FAILME')) { console.error('latexml exploded: boom details'); process.exit(3); }
const write = () => {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.writeFileSync(dest, '<html><head><link rel="stylesheet" href="LaTeXML.css"><script>alert(1)</script></head>' +
    '<body><p class="ltx_p" onclick="steal()">Hello <math><mi>x</mi></math></p>' +
    '<img src="figs/plot 1.png"><a href="javascript:alert(1)">bad</a><a href="#sec1">ok</a></body></html>');
  fs.writeFileSync(path.join(path.dirname(dest), 'LaTeXML.css'), '.ltx_p { background: url(bg.png); }');
  fs.mkdirSync(path.join(path.dirname(dest), 'figs'), { recursive: true });
  fs.writeFileSync(path.join(path.dirname(dest), 'figs', 'plot 1.png'), 'PNG');
  fs.writeFileSync(path.join(path.dirname(dest), 'bg.png'), 'PNG');
  if (source.includes('REPORT_ERROR')) {
    fs.writeFileSync(dest, '<html><body><p><span class="ltx_ERROR undefined">bad</span></p></body></html>');
    console.error('Error:undefined:foo The token foo is not defined.');
    console.error('Conversion complete: 1 error; 1 undefined macro[foo]');
  }
};
const delay = Number(process.env.FAKE_DELAY_MS || (source.includes('SLOWME') ? 400 : 0));
if (delay) setTimeout(write, delay); else write();
`;

function removeTemp(dir: string) {
  // The fake converter runs with its paper as cwd; on Windows a directory
  // still held by a finishing child cannot be removed at once.
  for (let i = 0; i < 40; i++) {
    try { fs.rmSync(dir, { recursive: true, force: true }); return; } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EBUSY' || i === 39) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
  }
}

function fixture(t: { after: (fn: () => void | Promise<void>) => void }) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-html-'));
  t.after(async () => {
    for (let attempt = 0; ; attempt++) {
      try { fs.rmSync(base, { recursive: true, force: true }); return; }
      catch (error) {
        // Windows keeps a converter's working directory busy until it exits.
        if (attempt >= 50 || (error as NodeJS.ErrnoException).code !== 'EBUSY') throw error;
        await new Promise(resolve => setTimeout(resolve, 100));
      }
    }
  });
  const root = path.join(base, 'paper'), cacheRoot = path.join(base, 'cache');
  fs.mkdirSync(path.join(root, 'figs'), { recursive: true });
  fs.writeFileSync(path.join(root, 'main.tex'), '\\documentclass{article}\\begin{document}Hello\\end{document}');
  fs.writeFileSync(path.join(root, 'refs.bib'), '@article{a, title={A}}');
  fs.writeFileSync(path.join(root, 'figs', 'plot.png'), 'PNGDATA');
  const script = path.join(base, 'fake-converter.mjs');
  fs.writeFileSync(script, FAKE_CONVERTER);
  const countFile = path.join(base, 'count');
  const env = { ...process.env, FAKE_COUNT: countFile };
  const reading = new HtmlReading({ cacheRoot, env, converter: { command: process.execPath, args: [script] } });
  const runs = () => (fs.existsSync(countFile) ? fs.readFileSync(countFile, 'utf8').split('\n').filter(Boolean).length : 0);
  return { base, root, cacheRoot, script, env, reading, runs };
}

async function untilState(reading: HtmlReading, root: string, document: string, status: string) {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const state = await reading.state('paper-1', root, document);
    if (state.status === status) return state;
    if (Date.now() > deadline) assert.fail(`state stayed ${state.status} (${state.error ?? ''}), wanted ${status}`);
    await new Promise(resolve => setTimeout(resolve, 25));
  }
}

test('HTML conversion neither creates a paper log nor overwrites an edited tracked log', async t => {
  const { root, reading } = fixture(t);
  const log = path.join(root, 'main.latexml.log');
  await untilState(reading, root, 'main.tex', 'ready');
  assert.equal(fs.existsSync(log), false);

  execFileSync('git', ['init', '-q'], { cwd: root });
  fs.writeFileSync(log, 'tracked');
  execFileSync('git', ['add', '-f', 'main.latexml.log'], { cwd: root });
  fs.writeFileSync(log, 'pending edit');
  fs.appendFileSync(path.join(root, 'main.tex'), '\n% FAILME\n');
  await untilState(reading, root, 'main.tex', 'failed');
  assert.equal(fs.readFileSync(log, 'utf8'), 'pending edit');
});

test('source fingerprint is stable and follows source edits', async t => {
  const { root } = fixture(t);
  const first = await sourceFingerprint(root, 'main.tex');
  assert.match(first, /^[a-f0-9]{32}$/);
  assert.equal(await sourceFingerprint(root, 'main.tex'), first, 'untouched sources keep the fingerprint');

  // Touching a text source without editing it must not reconvert.
  const later = new Date(Date.now() + 60_000);
  fs.utimesSync(path.join(root, 'main.tex'), later, later);
  assert.equal(await sourceFingerprint(root, 'main.tex'), first);

  fs.appendFileSync(path.join(root, 'main.tex'), '% a comment\n');
  const edited = await sourceFingerprint(root, 'main.tex');
  assert.notEqual(edited, first, 'a .tex edit changes the fingerprint');

  fs.appendFileSync(path.join(root, 'refs.bib'), '@article{b, title={B}}');
  assert.notEqual(await sourceFingerprint(root, 'main.tex'), edited, 'a .bib edit changes the fingerprint');

  const beforeFigure = await sourceFingerprint(root, 'main.tex');
  fs.writeFileSync(path.join(root, 'figs', 'plot.png'), 'PNGDATA-LONGER');
  assert.notEqual(await sourceFingerprint(root, 'main.tex'), beforeFigure, 'a resized figure changes the fingerprint');

  assert.notEqual(await sourceFingerprint(root, 'other.tex'), await sourceFingerprint(root, 'main.tex'),
    'the root document is part of the fingerprint');
});

test('source fingerprint covers untracked files in a Git paper', async t => {
  const { root } = fixture(t);
  try { execFileSync('git', ['-C', root, 'init', '-q'], { stdio: 'ignore' }); }
  catch { t.skip('git is not available'); return; }
  fs.writeFileSync(path.join(root, '.gitignore'), 'ignored.tmp\n');
  const first = await sourceFingerprint(root, 'main.tex');
  fs.writeFileSync(path.join(root, 'ignored.tmp'), 'noise');
  assert.equal(await sourceFingerprint(root, 'main.tex'), first, 'ignored files do not count');
  fs.writeFileSync(path.join(root, 'chapter2.tex'), 'new chapter');
  assert.notEqual(await sourceFingerprint(root, 'main.tex'), first, 'an untracked chapter counts before it is committed');
  const withChapter = await sourceFingerprint(root, 'main.tex');
  fs.writeFileSync(path.join(root, 'main.latexml.log'), 'converter log');
  fs.writeFileSync(path.join(root, 'main.aux'), 'aux');
  assert.equal(await sourceFingerprint(root, 'main.tex'), withChapter, 'build artifacts never retrigger conversion');
});

test('converted HTML is sanitized and its assets rewritten', () => {
  const assetUrl = (relpath: string) => `/asset?path=${encodeURIComponent(relpath)}`;
  const html = sanitizeHtml(
    '<head><link rel="stylesheet" href="LaTeXML.css"><base href="https://evil.example/">' +
    '<meta http-equiv="refresh" content="0;url=https://evil.example/"></head>' +
    '<body><script src="x.js"></script><p onclick="steal()" onmouseover=steal()>Hi</p>' +
    '<img src="figs/plot 1.png"><a href=" JaVaScRiPt:alert(1)">bad</a>' +
    '<a href="https://example.org/paper">external</a><a href="#sec1">anchor</a>' +
    '<div style="background: url(bg.png)"></div><iframe src="https://evil.example/"></iframe></body>',
    assetUrl);
  assert.ok(!html.includes('<script'), 'scripts are removed');
  assert.ok(!html.includes('<base'), 'base is removed');
  assert.ok(!html.includes('refresh'), 'meta refresh is removed');
  assert.ok(!html.includes('<iframe'), 'iframes are removed');
  assert.ok(!/on\w+=/.test(html), 'event handlers are removed');
  assert.ok(html.includes('href="#"'), 'javascript: links are neutralized');
  assert.ok(html.includes('href="/asset?path=LaTeXML.css"'), 'css is rewritten to the asset route');
  assert.ok(html.includes('src="/asset?path=figs%2Fplot%201.png"'), 'images are rewritten and encoded');
  assert.ok(html.includes('href="https://example.org/paper"'), 'external links stay');
  assert.ok(html.includes('href="#sec1"'), 'anchors stay');
  assert.ok(html.includes('url(&quot;/asset?path=bg.png&quot;)') || html.includes('url("/asset?path=bg.png")'),
    'inline style urls are rewritten');
});

test('vector figures become images instead of vanishing', () => {
  const assetUrl = (relpath: string) => `/asset?path=${encodeURIComponent(relpath)}`;
  // A PDF/EPS \includegraphics converts to an SVG <object>, not <img>.
  const html = sanitizeHtml(
    '<body><figure class="ltx_figure">' +
    '<object type="image/svg+xml" data="red.svg" class="ltx_graphics" width="381" height="191"></object>' +
    '<object type="text/html" data="evil.html"></object>' +
    '<object data="no-type.svg"></object></figure></body>',
    assetUrl);
  assert.ok(html.includes('<img'), 'the SVG figure is an image now');
  assert.ok(html.includes('src="/asset?path=red.svg"'), 'its file goes through the asset route');
  assert.ok(html.includes('class="ltx_graphics"') && html.includes('width="381"'), 'layout attributes survive');
  assert.ok(!html.includes('<object') && !html.includes('evil.html') && !html.includes('no-type'),
    'other objects are still removed');
});

test('converted vector figures use only the converter asset and layout attributes', () => {
  const html = sanitizeHtml(
    '<object type="image/svg+xml" src="wrong.svg" data="figure.svg" onload="bad()" srcset="wrong.svg 2x"></object>' +
    '<embed type="image/svg+xml" data="wrong.svg" src="second.svg" onerror="bad()">' +
    '<embed type="image/svg+xml" src="javascript:bad()">' +
    '<object type="image/svg+xml" data="https://example.invalid/remote.svg"></object>',
    file => '/asset/' + file);
  assert.deepEqual(html.match(/src="[^"]*"/g), ['src="/asset/figure.svg"', 'src="/asset/second.svg"']);
  assert.doesNotMatch(html, /wrong|bad|srcset|remote|onload|onerror/);
});

test('sanitizer holds against parser-level bypasses', () => {
  const assetUrl = (relpath: string) => `/asset?path=${encodeURIComponent(relpath)}`;
  const html = sanitizeHtml(
    '<head><meta http-equiv="ref&#114;esh" content="0;url=https://evil.example/"></head><body>' +
    '<svg><animate/onbegin=alert(1) attributeName=x></animate></svg>' +
    '<p title="a>b" onclick="alert(1)">text</p>' +
    '<a href=\'fig.png#x"onclick="alert(1)\'>frag</a>' +
    '<form action="javascript:alert(1)"><button formaction="javascript:alert(2)">go</button></form>' +
    '<img srcset="a.png 1x, b.png 2x"></body>',
    assetUrl);
  assert.ok(!html.includes('refresh') && !html.includes('evil.example'), 'entity-encoded meta refresh is removed');
  assert.ok(!/[\s/]on\w+\s*=/.test(html), 'slash-separated and quoted-> handlers are removed');
  assert.ok(!html.includes('<form') && !html.includes('formaction'), 'forms are removed');
  assert.ok(html.includes('srcset="/asset?path=a.png 1x, /asset?path=b.png 2x"'), 'srcset is rewritten');
});

test('mojibake from raw-loaded ctex stored arguments is repaired', () => {
  // \abstracttitle{摘要} through a raw-loaded ctex/inputenc comes back as
  // UTF-8 bytes decoded as Latin-1; body Chinese converts cleanly.
  const garbled = Buffer.from('摘要', 'utf8').toString('latin1');
  const html = sanitizeHtml(
    `<body><h6 class="ltx_title ltx_title_abstract">${garbled}</h6>` +
    '<p>摘要正文中文正常，São Paulo and café stay as written.</p></body>',
    relpath => `/asset?path=${relpath}`);
  assert.ok(html.includes('>摘要</h6>'), 'abstract heading is readable Chinese again');
  assert.ok(html.includes('摘要正文中文正常'), 'clean Chinese is untouched');
  assert.ok(html.includes('São Paulo and café'), 'real Latin-1 prose is untouched');
});

test('stylesheet urls are rewritten, absolute ones left alone', () => {
  const css = rewriteCssUrls(
    '.a{background:url(bg.png)} .b{background:url("https://cdn.example/x.png")} .c{background:url(data:image/png;base64,AA)}',
    relpath => `/asset?path=${relpath}`);
  assert.ok(css.includes('url("/asset?path=bg.png")'));
  assert.ok(css.includes('url("https://cdn.example/x.png")'));
  assert.ok(css.includes('url(data:image/png;base64,AA)'));
});

test('asset paths cannot escape the conversion directory', async t => {
  const { base } = fixture(t);
  const build = path.join(base, 'build');
  fs.mkdirSync(path.join(build, 'figs'), { recursive: true });
  fs.writeFileSync(path.join(build, 'index.html'), 'x');
  fs.writeFileSync(path.join(build, 'meta.json'), '{}');
  fs.writeFileSync(path.join(build, 'figs', 'plot.png'), 'PNG');
  fs.writeFileSync(path.join(base, 'secret.txt'), 'secret');

  assert.equal(assetFile(build, 'figs/plot.png'), fs.realpathSync(path.join(build, 'figs', 'plot.png')));
  for (const escape of ['../secret.txt', 'figs/../../secret.txt', '%2e%2e%2fsecret.txt', '/etc/passwd',
    'meta.json', '', 'figs', 'missing.png', 'https://evil.example/x.png'])
    assert.equal(assetFile(build, escape), null, `${escape} is refused`);

  if (process.platform !== 'win32') {
    fs.symlinkSync(path.join(base, 'secret.txt'), path.join(build, 'link.txt'));
    assert.equal(assetFile(build, 'link.txt'), null, 'a symlink out of the cache is refused');
  }
});

test('a missing converter reports unavailable with setup guidance', async t => {
  const { root, cacheRoot } = fixture(t);
  const reading = new HtmlReading({ cacheRoot, env: { ...process.env, PAPILOT_LATEXML_OXIDE: '/nonexistent/latexml_oxide' } });
  const state = await reading.state('paper-1', root, 'main.tex');
  assert.equal(state.status, 'unavailable');
  assert.equal(state.reason, 'converter-missing', 'the reader can tell a fixable setup gap from a conversion verdict (#50)');
  assert.match(state.error ?? '', /PAPILOT_LATEXML_OXIDE/);

  const resolved = resolveConverter({ PAPILOT_LATEXML_OXIDE: process.execPath });
  assert.ok('converter' in resolved && resolved.converter.command === process.execPath,
    'a configured executable is used as given');
});

test('converter resolution prefers the configured path, then the desktop bundle, then PATH', async t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-converter-'));
  t.after(() => removeTemp(base));
  const bin = path.join(base, 'bin'), bundledDir = path.join(base, 'bundled');
  fs.mkdirSync(bin); fs.mkdirSync(bundledDir);
  const name = process.platform === 'win32' ? 'latexml_oxide.exe' : 'latexml_oxide';
  const onPath = path.join(bin, name), bundled = path.join(bundledDir, name), configured = path.join(base, name);
  for (const file of [onPath, bundled, configured]) fs.writeFileSync(file, 'fake converter', { mode: 0o755 });
  const env = { PATH: bin, HOME: base, USERPROFILE: base };

  const fromPath = resolveConverter(env);
  assert.ok('converter' in fromPath && fromPath.converter.command === onPath, 'PATH is used when nothing else is set');

  const fromBundled = resolveConverter({ ...env, PAPILOT_BUNDLED_LATEXML_OXIDE_PATH: bundled });
  assert.ok('converter' in fromBundled && fromBundled.converter.command === bundled,
    'the bundled converter beats PATH');

  const fromConfigured = resolveConverter({ ...env, PAPILOT_BUNDLED_LATEXML_OXIDE_PATH: bundled, PAPILOT_LATEXML_OXIDE: configured });
  assert.ok('converter' in fromConfigured && fromConfigured.converter.command === configured,
    'a configured converter beats the bundle');

  const badConfigured = resolveConverter({ ...env, PAPILOT_BUNDLED_LATEXML_OXIDE_PATH: bundled, PAPILOT_LATEXML_OXIDE: path.join(base, 'missing') });
  assert.ok('error' in badConfigured && /PAPILOT_LATEXML_OXIDE/.test(badConfigured.error),
    'a misconfigured converter is reported, not silently replaced by the bundle');

  const staleBundled = resolveConverter({ ...env, PAPILOT_BUNDLED_LATEXML_OXIDE_PATH: path.join(base, 'gone', name) });
  assert.ok('converter' in staleBundled && staleBundled.converter.command === onPath,
    'a missing bundled converter falls through to PATH');

  const missing = resolveConverter({ PATH: path.join(base, 'empty'), HOME: base, USERPROFILE: base, PAPILOT_BUNDLED_LATEXML_OXIDE_PATH: path.join(base, 'gone', name) });
  assert.ok('error' in missing && /Papilot Desktop bundles it/.test(missing.error) && /PAPILOT_LATEXML_OXIDE/.test(missing.error),
    'the missing-converter error explains the bundle and the manual install');
});

test('Typst, Markdown and missing documents are unsupported', async t => {
  const { root, reading } = fixture(t);
  fs.writeFileSync(path.join(root, 'main.typ'), '= Hello');
  fs.writeFileSync(path.join(root, 'notes.md'), '# Hello');
  const typ = await reading.state('paper-1', root, 'main.typ');
  assert.equal(typ.status, 'unsupported');
  assert.equal(typ.reason, 'not-latex', 'a Typst paper never converts here (#50)');
  const md = await reading.state('paper-1', root, 'notes.md');
  assert.equal(md.status, 'unsupported');
  assert.equal(md.reason, 'not-latex');
  const none = await reading.state('paper-1', root, undefined);
  assert.equal(none.status, 'unsupported');
  assert.equal(none.reason, 'no-document', 'no root document yet is not a permanent verdict (#50)');
  const gone = await reading.state('paper-1', root, 'gone.tex');
  assert.equal(gone.status, 'failed');
  assert.equal(gone.reason, 'missing-source', 'a missing root document differs from the converter failing (#50)');
});

test('a failed conversion stops being terminal once the sources are edited', async t => {
  const { root, reading } = fixture(t);
  const main = path.join(root, 'main.tex');
  fs.appendFileSync(main, '\n% FAILME\n');
  const failed = await untilState(reading, root, 'main.tex', 'failed');
  assert.equal(failed.reason, 'conversion-failed');
  // The author fixes the source: the verdict describes the old fingerprint
  // and must not stay this paper's answer (#50).
  fs.writeFileSync(main, '\\documentclass{article}\\begin{document}Hello again\\end{document}');
  const next = await reading.state('paper-1', root, 'main.tex');
  assert.equal(next.status, 'building', 'the fixed sources start a new conversion instead of replaying the failure');
  const ready = await untilState(reading, root, 'main.tex', 'ready');
  assert.equal(ready.reason, undefined);
  assert.ok(ready.key && !ready.stale, 'the published conversion is the fixed one');
  assert.match((await reading.content('paper-1', ready.key!, root))!.html, /Hello/);
});

test('a paper with no root document converts once its root document appears', async t => {
  const { root, reading } = fixture(t);
  const main = path.join(root, 'main.tex');
  fs.rmSync(main);
  const empty = await reading.state('paper-1', root, undefined);
  assert.equal(empty.status, 'unsupported');
  assert.equal(empty.reason, 'no-document');
  fs.writeFileSync(main, '\\documentclass{article}\\begin{document}Hello\\end{document}');
  const ready = await untilState(reading, root, 'main.tex', 'ready');
  assert.ok(ready.key, 'the empty verdict is replaced by the conversion (#50)');
  assert.equal(ready.stale, undefined);
});

test('conversion runs once, caches by fingerprint, and serves stale while rebuilding', async t => {
  const { root, reading, runs } = fixture(t);
  const first = await reading.state('paper-1', root, 'main.tex');
  assert.equal(first.status, 'building');
  const ready = await untilState(reading, root, 'main.tex', 'ready');
  assert.ok(ready.key && ready.builtAt && !ready.stale);
  assert.equal(runs(), 1);

  const again = await reading.state('paper-1', root, 'main.tex');
  assert.deepEqual([again.status, again.key], ['ready', ready.key]);
  assert.equal(runs(), 1, 'a cache hit does not reconvert');

  const content = await reading.content('paper-1', ready.key!);
  assert.ok(content && !content.html.includes('<script') && !content.html.includes('onclick'));
  assert.equal(content!.anchored, false, 'no root, no anchors, and the caller is told');
  assert.ok(content!.html.includes(`/api/projects/paper-1/manuscript/html/asset?key=${ready.key}&amp;path=LaTeXML.css`));
  assert.ok(content!.html.includes('path=figs%2Fplot%201.png'));

  const css = await reading.asset('paper-1', ready.key!, 'LaTeXML.css');
  assert.equal(css?.mime, 'text/css; charset=utf-8');
  assert.ok(css!.body.toString().includes(`asset?key=${ready.key}&path=bg.png`), 'css references point back at the asset route');
  assert.equal((await reading.asset('paper-1', ready.key!, '../meta.json')), null);
  assert.equal(await reading.content('paper-1', 'f'.repeat(32)), null, 'an unknown key serves nothing');
  assert.equal(await reading.content('paper-1', '../../etc'), null, 'a malformed key serves nothing');

  fs.appendFileSync(path.join(root, 'main.tex'), '% edited\n');
  const rebuilding = await reading.state('paper-1', root, 'main.tex');
  assert.equal(rebuilding.status, 'building');
  assert.equal(rebuilding.key, ready.key, 'the previous conversion is offered while rebuilding');
  assert.equal(rebuilding.stale, true);
  const rebuilt = await untilState(reading, root, 'main.tex', 'ready');
  assert.notEqual(rebuilt.key, ready.key);
  assert.equal(runs(), 2);
  assert.ok(await reading.content('paper-1', ready.key!), 'the stale conversion stays servable');
});

test('concurrent state requests share one conversion', async t => {
  const { root, reading, runs } = fixture(t);
  fs.appendFileSync(path.join(root, 'main.tex'), '% SLOWME\n');
  const [a, b] = await Promise.all([
    reading.state('paper-1', root, 'main.tex'),
    reading.state('paper-1', root, 'main.tex'),
  ]);
  assert.equal(a.status, 'building');
  assert.equal(b.status, 'building');
  await untilState(reading, root, 'main.tex', 'ready');
  assert.equal(runs(), 1, 'the same fingerprint converts once');
});

test('HTML waits follow one paper and finish on cancellation, deadline or shared completion', async t => {
  const { reading, root, runs } = fixture(t);
  fs.appendFileSync(path.join(root, 'main.tex'), '% SLOWME\n');
  assert.equal((await reading.state('paper-1', root, 'main.tex')).status, 'building');
  const reader = new AbortController(), leaving = new AbortController();
  const wait = (signal = reader.signal) => reading.waitForBuild('paper-1', 'main.tex', signal);
  let done = false;
  const completed = wait().then(() => { done = true; });
  await reading.waitForBuild('other', 'main.tex', reader.signal);
  await reading.waitForBuild('paper-1', 'other.tex', reader.signal);
  const cancelled = wait(leaving.signal);
  leaving.abort();
  await cancelled;
  await wait(leaving.signal);
  assert.equal(done, false, 'a departing reader does not cancel the conversion');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    let expired = false;
    const bounded = wait().then(() => { expired = true; });
    t.mock.timers.tick(3999);
    await Promise.resolve();
    assert.equal(expired, false);
    t.mock.timers.tick(1);
    await bounded;
    assert.equal(done, false);
  } finally { t.mock.timers.reset(); }
  await completed;
  assert.equal((await reading.state('paper-1', root, 'main.tex')).status, 'ready');
  assert.equal(runs(), 1);
});

test('a failed conversion surfaces the converter log and is not retried at once', async t => {
  const { root, reading, runs } = fixture(t);
  fs.appendFileSync(path.join(root, 'main.tex'), '% FAILME\n');
  const failed = await untilState(reading, root, 'main.tex', 'failed');
  assert.match(failed.error ?? '', /boom details/);
  assert.equal(runs(), 1);
  const again = await reading.state('paper-1', root, 'main.tex');
  assert.equal(again.status, 'failed');
  assert.equal(runs(), 1, 'polling a failure does not reconvert immediately');
});

test('xeCJK trailing font options are normalized before conversion', () => {
  for (const command of ['setCJKmainfont', 'setCJKsansfont', 'setCJKmonofont', 'setCJKmathfont', 'CJKfontspec']) {
    assert.equal(normalizeCjkFontOptions(`\\${command}{Font.otf}[Path=fonts/]`),
      `\\${command}[Path=fonts/]{Font.otf}`);
  }
  assert.equal(normalizeCjkFontOptions('\\setCJKfamilyfont{myfam}{Font.otf}[Path=fonts/]'),
    '\\setCJKfamilyfont{myfam}[Path=fonts/]{Font.otf}');
  assert.equal(normalizeCjkFontOptions('\\setCJKfallbackfamilyfont{fallback}{Font.otf}[Path=fonts/]'),
    '\\setCJKfallbackfamilyfont{fallback}[Path=fonts/]{Font.otf}');
  assert.equal(normalizeCjkFontOptions('\\newCJKfontfamily\\heiti{Heiti.otf}[Path=fonts/]'),
    '\\newCJKfontfamily\\heiti[Path=fonts/]{Heiti.otf}');
  assert.equal(normalizeCjkFontOptions('\\newCJKfontfamily[heiti]\\heiti{Heiti.otf}[Path=fonts/]'),
    '\\newCJKfontfamily[heiti]\\heiti[Path=fonts/]{Heiti.otf}');
  assert.equal(normalizeCjkFontOptions('\\setCJKromanfont{Roman.otf}[Path=fonts/, BoldFont=Roman-B.otf]'),
    '\\setCJKmainfont[Path=fonts/, BoldFont=Roman-B.otf]{Roman.otf}');
  assert.equal(normalizeCjkFontOptions('\\setCJKromanfont[Path=fonts/]{Roman.otf}'),
    '\\setCJKmainfont[Path=fonts/]{Roman.otf}');
  assert.equal(normalizeCjkFontOptions('\\cs_new_eq:NN \\setCJKromanfont \\setCJKmainfont'),
    '\\cs_new_eq:NN \\setCJKromanfont \\setCJKmainfont');
  assert.equal(
    normalizeCjkFontOptions('\\setCJKmainfont{SourceHanSerifCN-Regular.otf}[\n  Path=fonts/,\n  BoldFont=SourceHanSerifCN-Bold.otf,\n  BoldItalicFont=SourceHanSerifCN-BoldItalic.otf\n]'),
    '\\setCJKmainfont[\n  Path=fonts/,\n  BoldFont=SourceHanSerifCN-Bold.otf,\n  BoldItalicFont=SourceHanSerifCN-BoldItalic.otf\n]{SourceHanSerifCN-Regular.otf}');
  assert.equal(
    normalizeCjkFontOptions('a \\setCJKmainfont{A.otf}[Path=x/] b \\setCJKmonofont{B.otf}[Path=y/] c'),
    'a \\setCJKmainfont[Path=x/]{A.otf} b \\setCJKmonofont[Path=y/]{B.otf} c');
  // Legacy order is already what latexml-oxide expects.
  assert.equal(normalizeCjkFontOptions('\\setCJKmainfont[Path=fonts/, BoldFont=Font-B.otf]{Font.otf}'),
    '\\setCJKmainfont[Path=fonts/, BoldFont=Font-B.otf]{Font.otf}');
  assert.equal(normalizeCjkFontOptions('\\setCJKfamilyfont{myfam}[Path=fonts/]{Font.otf}'),
    '\\setCJKfamilyfont{myfam}[Path=fonts/]{Font.otf}');
  // Prose, comments, verbatim and inline listings can mention the same text.
  const literal = [
    'Prose [Path=fonts/, BoldFont=SourceHanSerifCN-Bold.otf] stays visible.',
    '% \\setCJKmainfont{Fake.otf}[Path=fonts/]',
    '\\begin{verbatim}',
    '\\setCJKmainfont{Fake.otf}[Path=fonts/, BoldFont=Fake-B.otf]',
    '\\end{verbatim}',
    '\\verb|\\setCJKmainfont{Fake.otf}[Path=fonts/]|',
    '\\lstinline[language=TeX]|\\setCJKmainfont{Fake.otf}[Path=fonts/]|',
  ].join('\n');
  assert.equal(normalizeCjkFontOptions(literal), literal);
});

test('conversion uses normalized xeCJK options from a staged copy and leaves the paper untouched', async t => {
  const { root, cacheRoot, script, reading } = fixture(t);
  const main = path.join(root, 'main.tex');
  const original = [
    '\\documentclass{article}',
    '\\usepackage{xeCJK}',
    '\\setCJKmainfont{SourceHanSerifCN-Regular.otf}[Path=fonts/, BoldFont=SourceHanSerifCN-Bold.otf]',
    '\\begin{document}',
    'Prose [Path=fonts/, BoldFont=SourceHanSerifCN-Bold.otf] stays.',
    '\\begin{verbatim}',
    '\\setCJKmainfont{Fake.otf}[Path=fonts/]',
    '\\end{verbatim}',
    '\\end{document}',
  ].join('\n');
  fs.writeFileSync(main, original);
  fs.writeFileSync(script, `
import fs from 'node:fs';
import path from 'node:path';
const [main, destArg] = process.argv.slice(2);
const dest = destArg.replace(/^--dest=/, '');
if (process.env.FAKE_COUNT) fs.appendFileSync(process.env.FAKE_COUNT, 'run\\n');
const source = fs.readFileSync(main, 'utf8');
const bs = String.fromCharCode(92);
if (!source.includes(bs + 'setCJKmainfont[Path=fonts/, BoldFont=SourceHanSerifCN-Bold.otf]{SourceHanSerifCN-Regular.otf}')) {
  console.error('converter did not receive normalized font options'); process.exit(3);
}
if (source.includes(bs + 'setCJKmainfont{SourceHanSerifCN-Regular.otf}[')) {
  console.error('modern font order reached the converter'); process.exit(3);
}
if (!source.includes('Prose [Path=fonts/, BoldFont=SourceHanSerifCN-Bold.otf] stays.')) {
  console.error('prose containing font-like text changed'); process.exit(3);
}
if (!source.includes(bs + 'setCJKmainfont{Fake.otf}[Path=fonts/]')) {
  console.error('verbatim content changed'); process.exit(3);
}
fs.mkdirSync(path.dirname(dest), { recursive: true });
fs.writeFileSync(dest, '<html><body><p>Clean reading view.</p></body></html>');
`);
  const ready = await untilState(reading, root, 'main.tex', 'ready');
  assert.ok(ready.key && !ready.stale);
  const content = await reading.content('paper-1', ready.key!);
  assert.ok(content?.html.includes('Clean reading view.'));
  assert.equal(fs.readFileSync(main, 'utf8'), original, 'the paper source is never edited');
  const names = (dir: string): string[] => fs.existsSync(dir)
    ? fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => entry.isDirectory() ? [entry.name, ...names(path.join(dir, entry.name))] : [entry.name])
    : [];
  assert.ok(!names(cacheRoot).some(name => name.startsWith('.src-') || name.startsWith('.tmp-')),
    'staged conversion input is cleaned up');
});

test('included xeCJK font files are normalized in the staged conversion', async t => {
  const { root, script, reading } = fixture(t);
  fs.mkdirSync(path.join(root, 'sections'), { recursive: true });
  const preamble = path.join(root, 'sections', 'preamble.tex');
  const originalPreamble = '\\setCJKmainfont{SourceHanSerifCN-Regular.otf}[Path=fonts/, BoldFont=SourceHanSerifCN-Bold.otf]\n';
  fs.writeFileSync(preamble, originalPreamble);
  fs.writeFileSync(path.join(root, 'main.tex'),
    '\\documentclass{article}\n\\input{sections/preamble}\n\\begin{document}Hello\\end{document}\n');
  fs.writeFileSync(script, `
import fs from 'node:fs';
import path from 'node:path';
const [main, destArg] = process.argv.slice(2);
const dest = destArg.replace(/^--dest=/, '');
const included = fs.readFileSync(path.join(path.dirname(main), 'sections', 'preamble.tex'), 'utf8');
const bs = String.fromCharCode(92);
if (!included.includes(bs + 'setCJKmainfont[Path=fonts/, BoldFont=SourceHanSerifCN-Bold.otf]{SourceHanSerifCN-Regular.otf}')) {
  console.error('included font file was not normalized'); process.exit(3);
}
fs.mkdirSync(path.dirname(dest), { recursive: true });
fs.writeFileSync(dest, '<html><body><p>Normalized include.</p></body></html>');
`);
  const ready = await untilState(reading, root, 'main.tex', 'ready');
  const content = await reading.content('paper-1', ready.key!);
  assert.ok(content?.html.includes('Normalized include.'));
  assert.equal(fs.readFileSync(preamble, 'utf8'), originalPreamble, 'the included paper file is never edited');
});

test('sections reached through \\input survive the staged conversion', async t => {
  const { root, script, reading, runs } = fixture(t);
  const main = path.join(root, 'main.tex');
  fs.mkdirSync(path.join(root, 'sections'), { recursive: true });
  fs.writeFileSync(path.join(root, 'sections', 'one.tex'), '\\section{One}\nFirst chapter.\n');
  fs.writeFileSync(path.join(root, 'sections', 'two.tex'), '\\section{Two}\nSecond chapter.\n');
  const original = '\\documentclass{article}\n'
    + '\\setCJKmainfont{SourceHanSerifCN-Regular.otf}[Path=fonts/, BoldFont=SourceHanSerifCN-Bold.otf]\n'
    + '\\begin{document}\n\\input{sections/one}\n\\input{sections/two}\n\\end{document}\n';
  fs.writeFileSync(main, original);
  // Like latexml-oxide, this converter finds \input beside the document it
  // was handed. A staged copy holding only the rewritten files converts the
  // paper with its chapters missing, which then reads as an incomplete
  // conversion (#50).
  fs.writeFileSync(script, `
import fs from 'node:fs';
import path from 'node:path';
const [main, destArg] = process.argv.slice(2);
const dest = destArg.replace(/^--dest=/, '');
const dir = path.dirname(main);
const section = name => {
  let text;
  try { text = fs.readFileSync(path.join(dir, 'sections', name + '.tex'), 'utf8'); } catch { return ''; }
  const title = text.slice(text.indexOf('{') + 1, text.indexOf('}'));
  const body = text.slice(text.indexOf('}') + 1).trim();
  return '<section class="ltx_section"><h2>' + title + '</h2><p>' + body + '</p></section>';
};
fs.mkdirSync(path.dirname(dest), { recursive: true });
if (process.env.FAKE_COUNT) fs.appendFileSync(process.env.FAKE_COUNT, 'run\\n');
fs.writeFileSync(dest, '<html><body>' + section('one') + section('two') + '</body></html>');
`);
  const ready = await untilState(reading, root, 'main.tex', 'ready');
  const content = await reading.content('paper-1', ready.key!);
  assert.equal(content!.html.match(/ltx_section/g)?.length, 2, 'both included sections are converted');
  assert.match(content!.html, /First chapter/);
  assert.match(content!.html, /Second chapter/);
  assert.equal(runs(), 1, 'a complete conversion is not retried');
  assert.equal(fs.readFileSync(main, 'utf8'), original, 'the paper source is never edited');
});

for (const [label, count, html] of [
  ['front matter headings', 2, '<h2>Abstract</h2><p>Summary</p><h2>Keywords</h2><p>Sample</p>'],
  ['empty section shells', 4, '<section class="ltx_section"></section>'.repeat(4)],
  ['only hidden or sanitized content', 2, ('<section class="ltx_section"><h2>Title</h2>'
    + '<script>bad()</script><p hidden>Hidden</p><div style="display: none">Hidden</div></section>').repeat(2)],
] as const) {
  test(`HTML conversion rejects ${label}`, async t => {
    const { root, reading, script } = fixture(t);
    fs.writeFileSync(path.join(root, 'main.tex'), [
      '\\begin{document}', ...Array.from({ length: count }, (_, i) => `\\section{Part ${i}}\nContent`), '\\end{document}',
    ].join('\n'));
    fs.writeFileSync(script, `import fs from 'node:fs'; fs.writeFileSync(process.argv[3].slice(7), ${JSON.stringify(html)});`);
    const failed = await untilState(reading, root, 'main.tex', 'failed');
    assert.match(failed.error ?? '', /incomplete.*0 of/);
    assert.equal(failed.key, undefined);
  });
}

test('section commands following keywords on the same line still require visible bodies', async t => {
  const { root, reading, script } = fixture(t);
  fs.writeFileSync(path.join(root, 'main.tex'), [
    '\\begin{document}', '\\begin{abstract}Summary\\end{abstract}',
    '\\newcommand{\\example}{\\section{Placeholder}}', '\\verb|\\section{Literal}|',
    '\\begin{keywords}sample\\end{keywords}\\section{One}First \\section*{Two}End marker',
    '\\end{document}',
  ].join('\n'));
  fs.writeFileSync(script, "import fs from 'node:fs'; fs.writeFileSync(process.argv[3].slice(7), '<p>Keywords</p>');");
  const failed = await untilState(reading, root, 'main.tex', 'failed');
  assert.match(failed.error ?? '', /incomplete.*0 of 2/);
  assert.equal(failed.key, undefined);
});

test('exit zero with only front matter cannot publish or replace a complete manuscript', async t => {
  const { root, reading, script, runs } = fixture(t);
  const main = path.join(root, 'main.tex');
  fs.writeFileSync(main, [
    '\\documentclass{article}', '\\begin{document}', '\\begin{abstract}Summary\\end{abstract}',
    '\\keywords{sample}', '% \\section{Ignored}', '\\begin{verbatim}', '\\section{Example}',
    '\\end{verbatim}', '\\iffalse', '\\section{Omitted}', '\\fi', '\\input{body}', '\\end{document}',
  ].join('\n'));
  fs.writeFileSync(path.join(root, 'body.tex'), [
    '\\section{One}', '\\section{Two}', '\\section*{Three}', '\\section{Four}', 'End marker',
  ].join('\n'));
  const convert = (count: number) => {
    const html = '<h1>Title</h1><div class="ltx_abstract">Summary</div><div class="ltx_keywords">Keywords</div>'
      + '<section class="ltx_section"><h2>Heading</h2><p>Body</p></section>'.repeat(count)
      + (count === 4 ? '<p>End marker</p>' : '');
    fs.writeFileSync(script, `
      import fs from 'node:fs';
      fs.writeFileSync(process.argv[3].slice(7), ${JSON.stringify(html)});
    `);
  };
  convert(0);
  const failed = await untilState(reading, root, 'main.tex', 'failed');
  assert.match(failed.error ?? '', /incomplete.*0 of 4/);
  assert.equal(failed.key, undefined);
  convert(4);
  await reading.state('paper-1', root, 'main.tex', true);
  const ready = await untilState(reading, root, 'main.tex', 'ready');
  assert.equal(ready.version, 'current');
  const content = await reading.content('paper-1', ready.key!, root);
  assert.equal(content!.html.match(/ltx_section/g)?.length, 4);
  assert.match(content!.html, /End marker/);
  assert.equal((await reading.state('paper-1', root, 'main.tex')).key, ready.key);
  fs.appendFileSync(main, '\n% revision');
  convert(2);
  const partial = await untilState(reading, root, 'main.tex', 'failed');
  assert.match(partial.error ?? '', /incomplete.*2 of 4/);
  assert.deepEqual([partial.stale, partial.key, partial.version], [true, ready.key, 'old']);
});

test('a failed rebuild keeps the last conversion, stale marker and converter diagnostics', async t => {
  const { root, reading, runs } = fixture(t);
  const main = path.join(root, 'main.tex');
  const original = '\\documentclass{article}\n\\setCJKmainfont{Font.otf}[Path=fonts/, BoldFont=Font-Bold.otf]\n\\begin{document}First\\end{document}';
  fs.writeFileSync(main, original);
  const ready = await untilState(reading, root, 'main.tex', 'ready');
  assert.ok(ready.key && !ready.stale);
  assert.equal(ready.version, 'current');
  fs.appendFileSync(main, '\n% FAILME\n');
  const rebuilding = await reading.state('paper-1', root, 'main.tex');
  assert.deepEqual([rebuilding.status, rebuilding.key, rebuilding.stale, rebuilding.version], ['building', ready.key, true, 'old']);
  const failed = await untilState(reading, root, 'main.tex', 'failed');
  assert.equal(failed.key, ready.key, 'the last good conversion stays available');
  assert.equal(failed.stale, true);
  assert.equal(failed.version, 'old');
  assert.match(failed.error ?? '', /boom details/);
  assert.ok(await reading.content('paper-1', ready.key!), 'the stale HTML is still readable after failure');
  assert.equal(fs.readFileSync(main, 'utf8'), original + '\n% FAILME\n', 'failure leaves the paper untouched');
  assert.equal(runs(), 2);
});

test('an incomplete conversion names the sections the converter dropped', async t => {
  const { root, reading, script } = fixture(t);
  fs.writeFileSync(path.join(root, 'main.tex'),
    ['\\begin{document}', '\\section{Introduction}', 'Opening', '\\section{Method}', 'Runs', '\\end{document}'].join('\n'));
  fs.writeFileSync(script, "import fs from 'node:fs'; fs.writeFileSync(process.argv[3].slice(7), "
    + "'<html><body><section class=\"ltx_section\"><h2>Introduction</h2><p>Opening</p></section></body></html>');");
  const failed = await untilState(reading, root, 'main.tex', 'failed');
  assert.match(failed.error ?? '', /incomplete.*1 of 2/);
  assert.match(failed.error ?? '', /Missing: Method\./);
  assert.match(failed.error ?? '', /open the PDF/, 'the error says what to do instead');
});

test('a verdict for sources that moved on is rechecked instead of reported as a failure', async t => {
  const { base, root, script, reading, runs } = fixture(t);
  const main = path.join(root, 'main.tex');
  const extra = path.join(root, 'extra.tex');
  fs.writeFileSync(main, ['\\begin{document}', '\\section{One}', 'First', '\\input{extra}', '\\end{document}'].join('\n'));
  fs.writeFileSync(extra, '% nothing yet');
  // The paper gains a chapter while the converter runs, exactly as a save or
  // a build script would: the output then describes a version nobody reads
  // any more, and must not become that paper's failure (#50).
  fs.writeFileSync(script, `
import fs from 'node:fs';
import path from 'node:path';
const [main, destArg] = process.argv.slice(2);
const dest = destArg.replace(/^--dest=/, '');
const bs = String.fromCharCode(92);
const marker = ${JSON.stringify(path.join(base, 'edited'))};
if (!fs.existsSync(marker)) {
  fs.writeFileSync(marker, '');
  fs.writeFileSync(path.join(path.dirname(main), 'extra.tex'), bs + 'section{Two}Second');
}
if (process.env.FAKE_COUNT) fs.appendFileSync(process.env.FAKE_COUNT, 'run\\n');
fs.mkdirSync(path.dirname(dest), { recursive: true });
fs.writeFileSync(dest, '<html><body><section class="ltx_section"><h2>One</h2><p>First</p></section></body></html>');
`);
  assert.equal((await reading.state('paper-1', root, 'main.tex')).status, 'building');
  await reading.waitForBuild('paper-1', 'main.tex', new AbortController().signal);
  // The edit is reverted before the next state request: the paper the reader
  // is looking at converts completely, so it must never be reported failed.
  fs.writeFileSync(extra, '% nothing yet');
  const after = await reading.state('paper-1', root, 'main.tex');
  assert.notEqual(after.status, 'failed', `a stale verdict is not shown (${after.error ?? ''})`);
  const ready = await untilState(reading, root, 'main.tex', 'ready');
  assert.ok(ready.key && !ready.stale, 'the build published is the one for the current sources');
  const content = await reading.content('paper-1', ready.key!, root);
  assert.match(content!.html, /First/);
  assert.ok(runs() >= 2, 'the current sources convert again after the discarded verdict');
});

test('a section on the \\begin{document} line counts and is checked like any other', async t => {
  const { root, reading, script } = fixture(t);
  // One-line manuscripts put the first (and last) heading on the document
  // environment's own line. Those sections used to be invisible to the
  // check, so a conversion that dropped them passed as ready (#50).
  fs.writeFileSync(path.join(root, 'main.tex'),
    '\\begin{document}\\section{Introduction}Opening\\section{Method}Runs\\end{document}');
  fs.writeFileSync(script, "import fs from 'node:fs'; fs.writeFileSync(process.argv[3].slice(7), "
    + "'<html><body><p>Opening</p><p>Runs</p></body></html>');");
  const failed = await untilState(reading, root, 'main.tex', 'failed');
  assert.match(failed.error ?? '', /incomplete.*0 of 2/);
  assert.match(failed.error ?? '', /Missing: Introduction, Method\./);
  fs.writeFileSync(script, "import fs from 'node:fs'; fs.writeFileSync(process.argv[3].slice(7), "
    + "'<html><body><section class=\"ltx_section\"><h2>Introduction</h2><p>Opening</p></section>"
    + "<section class=\"ltx_section\"><h2>Method</h2><p>Runs</p></section></body></html>');");
  await reading.state('paper-1', root, 'main.tex', true);
  const ready = await untilState(reading, root, 'main.tex', 'ready');
  assert.ok(ready.key && !ready.stale, 'the same paper is ready once both sections convert');
});

test('a section the sources only print conditionally is not required', async t => {
  const { root, reading, script } = fixture(t);
  const main = path.join(root, 'main.tex');
  fs.writeFileSync(main, [
    '\\begin{document}', '\\section{Always}', 'Always body.', '\\ifdefined\\SOMETHING',
    '\\section{Conditional}', 'Conditional body.', '\\fi', '\\section{Also}', 'Also body.',
    '\\end{document}',
  ].join('\n'));
  // The converter evaluates \ifdefined and rightly prints nothing for that
  // section; requiring it failed a correct conversion (#50).
  const always = '<section class="ltx_section"><h2>Always</h2><p>Always body.</p></section>';
  const also = '<section class="ltx_section"><h2>Also</h2><p>Also body.</p></section>';
  const write = (html: string) => fs.writeFileSync(script,
    'import fs from "node:fs";fs.writeFileSync(process.argv[3].slice(7),' + JSON.stringify(html) + ');');
  write(always + also);
  const ready = await untilState(reading, root, 'main.tex', 'ready');
  assert.ok(ready.key && !ready.stale);
  // An unconditional section is still required: losing it stays a failure.
  fs.appendFileSync(main, '\n% revision');
  write(always);
  const failed = await untilState(reading, root, 'main.tex', 'failed');
  assert.match(failed.error ?? '', /Missing: Also\./);
});

test('a section nested inside another still counts', async t => {
  const { root, reading, script } = fixture(t);
  fs.writeFileSync(path.join(root, 'main.tex'), [
    '\\begin{document}', '\\section{Outer}', 'Outer body.',
    '\\begin{minipage}{0.8\\textwidth}', '\\section{Inner}', 'Inner body.', '\\end{minipage}',
    '\\end{document}',
  ].join('\n'));
  // latexml-oxide nests the inner wrapper inside the outer one; stopping at
  // the outer wrapper lost it and reported a correct conversion incomplete.
  const html = '<section class="ltx_section"><h2>Outer</h2><div class="ltx_para">Outer body.'
    + '<section class="ltx_section"><h2>Inner</h2><p>Inner body.</p></section></div></section>';
  fs.writeFileSync(script, 'import fs from "node:fs";fs.writeFileSync(process.argv[3].slice(7),' + JSON.stringify(html) + ');');
  const ready = await untilState(reading, root, 'main.tex', 'ready');
  assert.ok(ready.key && !ready.stale);
});

test('converter errors reported with exit zero surface diagnostics instead of HTML', async t => {
  const { root, reading, runs } = fixture(t);
  const main = path.join(root, 'main.tex');
  const ready = await untilState(reading, root, 'main.tex', 'ready');
  assert.ok(ready.key);
  fs.appendFileSync(main, '% REPORT_ERROR\n');
  const failed = await untilState(reading, root, 'main.tex', 'failed');
  assert.match(failed.error ?? '', /reported LaTeX errors/);
  assert.match(failed.error ?? '', /1 error/);
  assert.equal(failed.key, ready.key, 'the last good build remains available');
  assert.equal(failed.stale, true);
  assert.ok(await reading.content('paper-1', ready.key!), 'the stale build is still readable');
  assert.equal(runs(), 2);
});

test('an old-fingerprint cached conversion is rebuilt after the font-option fix', async t => {
  const { root, cacheRoot, reading } = fixture(t);
  const main = path.join(root, 'main.tex');
  fs.writeFileSync(main, '\\documentclass{article}\n\\setCJKmainfont{Old.otf}[Path=fonts/, BoldFont=Old-Bold.otf]\n\\begin{document}Hi\\end{document}');
  // Compute the key the previous pipeline (html-reading-v2) used for this
  // non-Git fixture so we can plant a polluted build at that exact key.
  const hash = createHash('sha256');
  hash.update('html-reading-v2\0document\0main.tex\0');
  for (const file of ['figs/plot.png', 'main.tex', 'refs.bib']) {
    const absolute = path.join(root, file);
    const stat = fs.statSync(absolute);
    hash.update(`file\0${file}\0`);
    if (['.tex', '.bib'].includes(path.extname(file).toLowerCase())) hash.update(fs.readFileSync(absolute));
    else hash.update(`${stat.size}\0${Math.trunc(stat.mtimeMs)}`);
    hash.update('\0');
  }
  const oldKey = hash.digest('hex').slice(0, 32);
  const oldDir = path.join(cacheRoot, createHash('sha256').update('paper-1').digest('hex').slice(0, 16), oldKey);
  fs.mkdirSync(oldDir, { recursive: true });
  fs.writeFileSync(path.join(oldDir, 'index.html'), '<html><body><p>[ Path=fonts/, BoldFont=Old-Bold.otf ]</p></body></html>');
  fs.writeFileSync(path.join(oldDir, 'meta.json'),
    JSON.stringify({ key: oldKey, projectId: 'paper-1', document: 'main.tex', builtAt: Date.now() - 1000 }));

  const state = await reading.state('paper-1', root, 'main.tex');
  assert.equal(state.status, 'building', 'the old cached conversion is not treated as current');
  assert.deepEqual([state.key, state.stale], [oldKey, true]);
  const ready = await untilState(reading, root, 'main.tex', 'ready');
  assert.ok(ready.key && ready.key !== oldKey, 'a new key replaces the polluted conversion');
  assert.ok(!ready.stale);
  const content = await reading.content('paper-1', ready.key!, root);
  assert.ok(content && !content.html.includes('Path=fonts/') && !content.html.includes('Old-Bold.otf'));
});

test('a conversion that runs too long times out', async t => {
  const { root, cacheRoot, script, env } = fixture(t);
  const reading = new HtmlReading({
    cacheRoot, env: { ...env, FAKE_DELAY_MS: '30000' }, timeoutMs: 300,
    converter: { command: process.execPath, args: [script] },
  });
  const failed = await untilState(reading, root, 'main.tex', 'failed');
  assert.match(failed.error ?? '', /timed out/);
});


async function until(what: string, check: () => boolean | Promise<boolean>) {
  const deadline = Date.now() + 10_000;
  while (!(await check())) {
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${what}`);
    await new Promise(resolve => setTimeout(resolve, 25));
  }
}

test('prewarm converts in the background before HTML reading is opened', async t => {
  const { root, cacheRoot, script, env, runs } = fixture(t);
  const reading = new HtmlReading({
    cacheRoot, env, prewarmIntervalMs: 0, prewarmDelayMs: 0,
    converter: { command: process.execPath, args: [script] },
  });
  reading.prewarm('paper-1', root, 'main.tex');
  // Nobody polls state(): the conversion still runs to completion, so the
  // first state request a reader makes is already ready.
  await until('the prewarmed conversion to run', () => runs() === 1);
  const cacheDir = path.join(cacheRoot, (await import('node:crypto')).createHash('sha256').update('paper-1').digest('hex').slice(0, 16));
  await until('the prewarmed conversion to finish', () => {
    try { return fs.readdirSync(cacheDir).some(name => fs.existsSync(path.join(cacheDir, name, 'index.html'))); } catch { return false; }
  });
  const ready = await reading.state('paper-1', root, 'main.tex');
  assert.equal(ready.status, 'ready');
  assert.ok(ready.key && !ready.stale);
  assert.equal(runs(), 1, 'prewarm and the reader share one conversion');

  reading.prewarm('paper-1', root, 'main.tex');
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.equal(runs(), 1, 'prewarming a cached fingerprint does not reconvert');
});

test('prewarm checks are throttled, but opening HTML reading is not', async t => {
  const { root, cacheRoot, script, env, runs } = fixture(t);
  const reading = new HtmlReading({
    cacheRoot, env, prewarmIntervalMs: 60_000, prewarmDelayMs: 0,
    converter: { command: process.execPath, args: [script] },
  });
  reading.prewarm('paper-1', root, 'main.tex');
  await untilState(reading, root, 'main.tex', 'ready');
  assert.equal(runs(), 1);

  fs.appendFileSync(path.join(root, 'main.tex'), '% edited\n');
  reading.prewarm('paper-1', root, 'main.tex');
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.equal(runs(), 1, 'a check inside the interval does not fingerprint or convert');

  const rebuilding = await reading.state('paper-1', root, 'main.tex');
  assert.equal(rebuilding.status, 'building', 'the reader path checks at once regardless');
  await untilState(reading, root, 'main.tex', 'ready');
  assert.equal(runs(), 2);
});

test('prewarm silently skips non-LaTeX papers and a missing converter', async t => {
  const { root, cacheRoot, reading, runs } = fixture(t);
  fs.writeFileSync(path.join(root, 'main.typ'), '= Hello');
  fs.writeFileSync(path.join(root, 'notes.md'), '# Hello');
  reading.prewarm('paper-1', root, 'main.typ');
  reading.prewarm('paper-1', root, 'notes.md');
  reading.prewarm('paper-1', root, undefined);
  reading.prewarm('paper-1', root, 'gone.tex');

  const noConverter = new HtmlReading({
    cacheRoot: path.join(cacheRoot, 'other'), prewarmIntervalMs: 0,
    env: { ...process.env, PAPILOT_LATEXML_OXIDE: '/nonexistent/latexml_oxide' },
  });
  noConverter.prewarm('paper-1', root, 'main.tex');
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.equal(runs(), 0, 'nothing converts');
  assert.ok(!fs.existsSync(path.join(cacheRoot, 'other')), 'a missing converter leaves no cache behind');
  // The reader path still explains the missing converter when asked.
  assert.equal((await noConverter.state('paper-1', root, 'main.tex')).status, 'unavailable');
});

test('a missing converter check is throttled like any other prewarm check', t => {
  const { root, cacheRoot, env: baseEnv } = fixture(t);
  let lookups = 0;
  const env = { ...baseEnv } as NodeJS.ProcessEnv;
  Object.defineProperty(env, 'PAPILOT_LATEXML_OXIDE', {
    get() { lookups++; return '/nonexistent/latexml_oxide'; },
  });
  const reading = new HtmlReading({ cacheRoot: path.join(cacheRoot, 'missing'), env, prewarmIntervalMs: 60_000, prewarmDelayMs: 0 });
  reading.prewarm('paper-1', root, 'main.tex');
  assert.equal(lookups, 1);
  reading.prewarm('paper-1', root, 'main.tex');
  assert.equal(lookups, 1, 'a check inside the interval does not resolve the converter again');
});

test('a failing prewarm is not retried in a storm', async t => {
  const { root, cacheRoot, script, env, runs } = fixture(t);
  fs.appendFileSync(path.join(root, 'main.tex'), '% FAILME\n');
  const reading = new HtmlReading({
    cacheRoot, env, prewarmIntervalMs: 0, prewarmDelayMs: 0,
    converter: { command: process.execPath, args: [script] },
  });
  reading.prewarm('paper-1', root, 'main.tex');
  await until('the failing conversion to run', () => runs() === 1);
  // Polls keep arriving; the failure window holds them off.
  for (let i = 0; i < 5; i++) {
    reading.prewarm('paper-1', root, 'main.tex');
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.equal(runs(), 1, 'repeated prewarm polls do not reconvert a failure at once');
  assert.equal((await reading.state('paper-1', root, 'main.tex')).status, 'failed');
});

test('prewarm waits out its startup delay, runs one paper at a time, and never blocks the reader', async t => {
  const { base, root, cacheRoot, script, env, runs } = fixture(t);
  const other = path.join(base, 'other-paper'), third = path.join(base, 'third-paper');
  for (const dir of [other, third]) {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'main.tex'), '\\documentclass{article}\\begin{document}SLOWME\\end{document}');
  }
  fs.appendFileSync(path.join(root, 'main.tex'), '% SLOWME\n');
  const reading = new HtmlReading({
    cacheRoot, env, prewarmIntervalMs: 0, prewarmDelayMs: 250,
    converter: { command: process.execPath, args: [script] },
  });
  reading.prewarm('paper-1', root, 'main.tex');
  reading.prewarm('paper-2', other, 'main.tex');
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(runs(), 0, 'nothing prewarms during the startup delay');
  await until('the first prewarm to start', () => runs() === 1);
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.equal(runs(), 1, 'the second paper queues behind the first conversion');
  // A reader opening HTML reading converts at once, beside the prewarm lane.
  const reader = await reading.state('paper-3', third, 'main.tex');
  assert.equal(reader.status, 'building');
  await until('the reader conversion to start', () => runs() === 2);
  await until('the queued prewarm to run', () => runs() === 3);
  // Let the conversions and their children settle before the temp dirs go.
  await until('every queued conversion to finish', async () =>
    (await reading.state('paper-1', root, 'main.tex')).status === 'ready'
    && (await reading.state('paper-2', other, 'main.tex')).status === 'ready'
    && (await reading.state('paper-3', third, 'main.tex')).status === 'ready');
});

test('prewarming waits 15 seconds by default before the first conversion', async t => {
  const { root, reading, runs } = fixture(t);
  reading.prewarm('paper-1', root, 'main.tex');
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.equal(runs(), 0, 'nothing prewarms during the startup rush');
  const remaining = ((reading as any).prewarmReadyAt as number) - Date.now();
  assert.ok(remaining > 14_000 && remaining <= 15_000, `the default delay is 15s, saw ${remaining}ms left`);
  reading.close();
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(runs(), 0, 'closing the reader drops the queued prewarm');
});

test('a prewarm that throws does not stall the papers queued behind it', async t => {
  const { base, root, cacheRoot, script, env, runs } = fixture(t);
  const other = path.join(base, 'other-paper');
  fs.mkdirSync(other, { recursive: true });
  fs.writeFileSync(path.join(other, 'main.tex'), '\\documentclass{article}\\begin{document}Other\\end{document}');
  const reading = new HtmlReading({
    cacheRoot, env, prewarmIntervalMs: 0, prewarmDelayMs: 0,
    converter: { command: process.execPath, args: [script] },
  });
  // The first paper's turn explodes where the queue cannot see it coming.
  const internal = reading as unknown as { stateInternal: (...args: any[]) => Promise<unknown> };
  const convert = internal.stateInternal.bind(reading);
  internal.stateInternal = async (projectId: string, ...rest: unknown[]) => {
    if (projectId === 'paper-1') throw new Error('the prewarm step exploded');
    return convert(projectId, ...rest);
  };
  reading.prewarm('paper-1', root, 'main.tex');
  reading.prewarm('paper-2', other, 'main.tex');
  await until('the queued paper to be converted after the throw', () => runs() === 1);
  reading.close();
});

test('a prewarm whose paper is busy stays queued instead of spinning or being dropped', async t => {
  const { base, root, cacheRoot, script, env, runs } = fixture(t);
  const other = path.join(base, 'other-paper');
  fs.mkdirSync(other, { recursive: true });
  fs.writeFileSync(path.join(other, 'main.tex'), '\\documentclass{article}\\begin{document}Other\\end{document}');
  // The first paper converts slowly, so the second waits for the lane.
  fs.appendFileSync(path.join(root, 'main.tex'), '% SLOWME\n');
  const reading = new HtmlReading({
    cacheRoot, env, prewarmIntervalMs: 0, prewarmDelayMs: 0,
    converter: { command: process.execPath, args: [script] },
  });
  let busy = false, checks = 0;
  const canStart = () => { checks++; return !busy; };
  reading.prewarm('paper-1', root, 'main.tex');
  await until('the first prewarm to start', () => runs() === 1);
  reading.prewarm('paper-2', other, 'main.tex', canStart);
  // Its PDF build starts while it waits its turn.
  busy = true;
  await new Promise(resolve => setTimeout(resolve, 800));
  assert.equal(runs(), 1, 'a busy paper is not converted when its turn comes');
  // Further polls while it is busy look once each: no timer, no tight loop.
  const before = checks;
  for (let i = 0; i < 4; i++) reading.prewarm('paper-2', other, 'main.tex', canStart);
  await new Promise(resolve => setTimeout(resolve, 200));
  assert.equal(runs(), 1, 'the deferred paper is still waiting');
  assert.ok(checks - before <= 4, `polls check the condition at most once each, saw ${checks - before}`);
  // The build is done: the next poll converts what was kept queued.
  busy = false;
  reading.prewarm('paper-2', other, 'main.tex', canStart);
  await until('the deferred prewarm to run once the paper is free', () => runs() === 2);
  reading.close();
});

test('closing the reader cancels a running background conversion and the queue', async t => {
  const { base, root, cacheRoot, script, env, runs } = fixture(t);
  const other = path.join(base, 'other-paper');
  fs.mkdirSync(other, { recursive: true });
  fs.writeFileSync(path.join(other, 'main.tex'), '\\documentclass{article}\\begin{document}Other\\end{document}');
  fs.appendFileSync(path.join(root, 'main.tex'), '% SLOWME\n');
  const reading = new HtmlReading({
    cacheRoot, env, prewarmIntervalMs: 0, prewarmDelayMs: 0,
    converter: { command: process.execPath, args: [script] },
  });
  reading.prewarm('paper-1', root, 'main.tex');
  reading.prewarm('paper-2', other, 'main.tex');
  await until('the first prewarm to start', () => runs() === 1);
  reading.close();
  assert.equal(reading.busyForProject('paper-1'), false, 'the aborted conversion is no longer tracked');
  // A poll that arrives after shutdown is ignored rather than queued.
  reading.prewarm('paper-1', root, 'main.tex');
  await new Promise(resolve => setTimeout(resolve, 600));
  assert.equal(runs(), 1, 'the queued paper never starts after close');
});

test('block elements anchor to their source lines in document order', async t => {
  const { root } = fixture(t);
  fs.mkdirSync(path.join(root, 'sections'), { recursive: true });
  fs.writeFileSync(path.join(root, 'main.tex'), [
    '\\documentclass{article}',
    '\\newcommand{\\sysname}{Papilot}',
    '\\title{Anchoring \\sysname{} Notes}',
    '\\author{A. Author}',
    '\\begin{document}',
    '\\maketitle',
    '\\begin{abstract}',
    'This abstract explains the anchoring approach in enough detail to match.',
    '\\end{abstract}',
    '\\input{sections/intro}',
    '\\section{Methods}',
    'The method uses $x^2$ inline and cites prior work \\citep{smith2020} before',
    'describing the estimator in detail here.',
    '\\begin{equation}',
    '  E = m c^2',
    '  \\label{eq:energy}',
    '\\end{equation}',
    '\\begin{figure}[htbp]',
    '  \\centering',
    '  \\includegraphics[width=0.8\\textwidth]{figs/plot.png}',
    '  \\caption{Measured response of the segment under cyclic loading.}',
    '  \\label{fig:response}',
    '\\end{figure}',
    '\\begin{table}[htbp]',
    '  \\caption{Specimen parameters for the three test series.}',
    '  \\begin{tabular}{lcc}',
    '    Series & Diameter & Length \\\\',
    '    Alpha & 6200 & 1500 \\\\',
    '    Beta & 6700 & 1800 \\\\',
    '  \\end{tabular}',
    '\\end{table}',
    'The estimator converges quickly under mild regularity conditions on the noise process and the design matrix.',
    '\\subfile{sections/sub}',
    '\\section{Conclusion}',
    'The concluding paragraph wraps up the argument for the reader here.',
    '\\begin{verbatim}',
    '\\end{document} is only an example in this listing',
    '\\end{verbatim}',
    'A final paragraph after the listing still belongs to the paper.',
    '\\end{document}',
  ].join('\n'));
  fs.writeFileSync(path.join(root, 'sections', 'intro.tex'), [
    '\\section{Introduction}',
    'Repeated passage about tunnels and segments appears in this paper twice.',
    'Some intervening text separates the two copies of that passage clearly.',
    'Repeated passage about tunnels and segments appears in this paper twice.',
    '\\iffalse',
    '\\section{Draft}',
    'Draftonlywords that must never anchor anything in the paper.',
    '\\fi',
  ].join('\n'));
  fs.writeFileSync(path.join(root, 'sections', 'sub.tex'), [
    '\\documentclass[../main.tex]{subfiles}',
    '\\begin{document}',
    '\\section{Subfile Part}',
    'A paragraph that lives in a subfile with its own preamble.',
    '\\end{document}',
  ].join('\n'));
  assert.ok(!buildHtmlSourceIndex(root, 'main.tex').text.text.includes('draftonlywords'),
    'an \\iffalse draft is not part of the manuscript stream');

  const html = sanitizeHtml(`<html><body>
    <nav class="ltx_toc"><h2>Contents</h2><ul><li><a class="ltx_ref" href="#s1">1 Introduction</a></li></ul></nav>
    <p class="ltx_p">Front matter the converter generated from nothing at all.</p>
    <h1 class="ltx_title">Anchoring Papilot Notes</h1>
    <div class="ltx_abstract"><p class="ltx_p">This abstract explains the anchoring approach in enough detail to match.</p></div>
    <section id="s1"><h2 class="ltx_title"><span class="ltx_tag ltx_tag_section">1 </span>Introduction</h2>
    <p class="ltx_p">Repeated passage about tunnels and segments appears in this paper twice.</p>
    <p class="ltx_p">Some intervening text separates the two copies of that passage clearly.</p>
    <p class="ltx_p">Repeated passage about tunnels and segments appears in this paper twice.</p></section>
    <section><h2 class="ltx_title"><span class="ltx_tag">2 </span>Methods</h2>
    <p class="ltx_p">The method uses <math><mi>x</mi><mn>2</mn></math> inline and cites prior work <a class="ltx_ref" href="#bib">(Smith, 2020)</a> before describing the estimator in detail here.</p>
    <table class="ltx_eqn_table"><tr><td><math display="block"><mi>E</mi><mo>=</mo><mi>m</mi><msup><mi>c</mi><mn>2</mn></msup><annotation encoding="application/x-tex">E = m c^2</annotation></math></td><td class="ltx_eqn_eqno">(1)</td></tr></table>
    <figure class="ltx_figure"><img src="plot.png"><figcaption><span class="ltx_tag ltx_tag_figure">Figure 1: </span>Measured response of the segment under cyclic loading.</figcaption></figure>
    <figure class="ltx_table"><figcaption><span class="ltx_tag">Table 1: </span>Specimen parameters for the three test series.</figcaption>
    <table class="ltx_tabular"><tr><td>Series</td><td>Diameter</td><td>Length</td></tr><tr><td>Alpha</td><td>6200</td><td>1500</td></tr><tr><td>Beta</td><td>6700</td><td>1800</td></tr></table></figure>
    <p class="ltx_p" data-papilot-file="evil.tex" data-papilot-lines="1-1" data-papilot-kind="para">Words the converter invented that appear in no source file anywhere.</p>
    <p class="ltx_p">The estimator converges quickly under conditions the converter invented entirely on the noise process and the design matrix.</p>
    <h2 class="ltx_title"><span class="ltx_tag">3 </span>Subfile Part</h2>
    <p class="ltx_p">A paragraph that lives in a subfile with its own preamble.</p>
    <h2 class="ltx_title"><span class="ltx_tag">4 </span>Conclusion</h2>
    <p class="ltx_p">The concluding paragraph wraps up the argument for the reader here.</p>
    <pre class="ltx_verbatim">\\end{document} is only an example in this listing</pre>
    <p class="ltx_p">A final paragraph after the listing still belongs to the paper.</p>
    </section>
    <section class="ltx_bibliography"><h2>References</h2><ul><li><p>Smith, J. (2020). A cited work.</p></li></ul></section>
    </body></html>`, relpath => `/asset?path=${relpath}`, buildHtmlSourceIndex(root, 'main.tex'));

  const anchors = [...html.matchAll(/data-papilot-file="([^"]+)" data-papilot-lines="([^"]+)" data-papilot-kind="([^"]+)"/g)]
    .map(match => [match[1], match[2], match[3]]);
  assert.deepEqual(anchors, [
    ['main.tex', '3-3', 'heading'],
    ['main.tex', '8-8', 'para'],
    ['sections/intro.tex', '1-1', 'heading'],
    ['sections/intro.tex', '2-2', 'para'],
    ['sections/intro.tex', '3-3', 'para'],
    ['sections/intro.tex', '4-4', 'para'],
    ['main.tex', '11-11', 'heading'],
    ['main.tex', '12-13', 'para'],
    ['main.tex', '14-17', 'math'],
    ['main.tex', '18-23', 'figure'],
    ['main.tex', '24-31', 'table'],
    // Unmatched text degrades to the enclosing section heading, and a
    // partly rewritten paragraph still anchors by its agreeing windows.
    ['main.tex', '11-11', 'para'],
    ['main.tex', '32-32', 'para'],
    ['sections/sub.tex', '3-3', 'heading'],
    ['sections/sub.tex', '4-4', 'para'],
    ['main.tex', '34-34', 'heading'],
    ['main.tex', '35-35', 'para'],
    ['main.tex', '37-37', 'para'],
    ['main.tex', '39-39', 'para'],
  ], 'anchors follow the source, repeats advance, and spoofed attributes are replaced');
  assert.ok(!html.includes('evil.tex'));
  assert.ok(html.includes('<h2>Contents</h2>'), 'the table of contents stays unanchored');
  assert.ok(html.includes('<p class="ltx_p">Front matter'), 'generated front matter before any heading stays unanchored');
  assert.ok(html.includes('<h2>References</h2>'), 'the bibliography stays unanchored');
});

test('content anchors blocks against the paper sources', async t => {
  const { root, reading, script } = fixture(t);
  fs.writeFileSync(path.join(root, 'main.tex'), [
    '\\documentclass{article}',
    '\\begin{document}',
    '\\section{Introduction}',
    'A paragraph long enough to anchor against the source text here.',
    '\\end{document}',
  ].join('\n'));
  fs.writeFileSync(script, `
import fs from 'node:fs';
import path from 'node:path';
const dest = process.argv[3].replace(/^--dest=/, '');
fs.mkdirSync(path.dirname(dest), { recursive: true });
fs.writeFileSync(dest, '<html><body><h2><span class="ltx_tag">1 </span>Introduction</h2>' +
  '<p class="ltx_p">A paragraph long enough to anchor against the source text here.</p></body></html>');
`);
  const ready = await untilState(reading, root, 'main.tex', 'ready');
  const anchored = await reading.content('paper-1', ready.key!, root);
  assert.ok(anchored!.html.includes('data-papilot-file="main.tex" data-papilot-lines="3-3" data-papilot-kind="heading"'));
  assert.ok(anchored!.html.includes('data-papilot-file="main.tex" data-papilot-lines="4-4" data-papilot-kind="para"'));
  const plain = await reading.content('paper-1', ready.key!);
  assert.ok(!plain!.html.includes('data-papilot-'), 'without the paper root the conversion serves unanchored');
  assert.equal(anchored!.anchored, true);
  assert.equal(plain!.anchored, false);
  assert.equal(reading.documentOf('paper-1', ready.key!), 'main.tex',
    'a note keyed by the conversion still knows its document');
  assert.equal(reading.documentOf('paper-1', 'f'.repeat(32)), undefined);
  assert.equal(reading.documentOf('other-paper', ready.key!), undefined);
});

test('an HTML note source is validated against the paper on disk', async t => {
  const { base, root } = fixture(t);
  fs.mkdirSync(path.join(root, 'sections'), { recursive: true });
  fs.writeFileSync(path.join(root, 'sections', 'intro.tex'), 'First line.\nSecond line.\nThird line.\n');
  fs.writeFileSync(path.join(base, 'outside.tex'), 'Outside the paper.\n');

  const resolved = resolveAnnotationSource(root, { file: 'sections/intro.tex', lines: [2, 3], excerpt: 'spoofed' });
  assert.deepEqual(resolved, { file: 'sections/intro.tex', lines: [2, 3], excerpt: 'Second line.\nThird line.' },
    'the excerpt is read from disk, never taken from the client');

  // A note on a rendered reference anchors to its bibliography entry.
  fs.writeFileSync(path.join(root, 'refs.bib'),
    '@article{doe2020,\n  title = {Segmental lining behaviour},\n  year = {2020},\n}\n');
  assert.deepEqual(resolveAnnotationSource(root, { file: 'refs.bib', lines: [1, 4] }), {
    file: 'refs.bib', lines: [1, 4],
    excerpt: '@article{doe2020,\n  title = {Segmental lining behaviour},\n  year = {2020},\n}',
  }, 'a .bib entry anchors like any source file, excerpt read from disk');

  for (const bad of [
    { file: '../outside.tex', lines: [1, 1] },
    { file: 'sections/../../outside.tex', lines: [1, 1] },
    { file: '/etc/passwd', lines: [1, 1] },
    { file: 'missing.tex', lines: [1, 1] },
    { file: 'sections/intro.tex', lines: [0, 1] },
    { file: 'sections/intro.tex', lines: [3, 2] },
    { file: 'sections/intro.tex', lines: [1, 999] },
    { file: 'sections/intro.tex', lines: [1.5, 2] },
    { file: 42, lines: [1, 1] },
    { lines: [1, 1] },
    null,
    'sections/intro.tex',
  ]) assert.throws(() => resolveAnnotationSource(root, bad), /not part of the paper|does not name|no longer in the source/,
    `${JSON.stringify(bad)} is refused`);

  if (process.platform !== 'win32') {
    fs.symlinkSync(path.join(base, 'outside.tex'), path.join(root, 'link.tex'));
    assert.throws(() => resolveAnnotationSource(root, { file: 'link.tex', lines: [1, 1] }),
      /not part of the paper/, 'a symlink out of the paper is refused');
  }
});

test('a prewarm that is queued skips itself when its PDF build starts before its turn', async t => {
  const { base, root, cacheRoot, script, env, runs } = fixture(t);
  const other = path.join(base, 'other-paper');
  fs.mkdirSync(other, { recursive: true });
  fs.writeFileSync(path.join(other, 'main.tex'), '\\\\documentclass{article}\\\\begin{document}SLOWME\\\\end{document}');
  fs.appendFileSync(path.join(root, 'main.tex'), '% SLOWME\n');
  const reading = new HtmlReading({
    cacheRoot, env, prewarmIntervalMs: 0, prewarmDelayMs: 0,
    converter: { command: process.execPath, args: [script] },
  });
  // Paper 1 is converting; paper 2 queues behind it, and its PDF build
  // starts while it waits.
  reading.prewarm('paper-1', root, 'main.tex');
  let building = false;
  reading.prewarm('paper-2', other, 'main.tex', () => !building);
  await until('the first prewarm to start', () => runs() === 1);
  building = true;
  await until('the first prewarm to finish', async () => (await reading.state('paper-1', root, 'main.tex')).status === 'ready');
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.equal(runs(), 1, 'a queued prewarm does not convert beside a PDF build that started while it waited');
  building = false;
  reading.prewarm('paper-2', other, 'main.tex', () => !building);
  await until('the skipped prewarm to run once its build settles', () => runs() === 2);
  await until('the second conversion to finish', async () =>
    (await reading.state('paper-2', other, 'main.tex')).status === 'ready');
});

test('content cache invalidates on source edit, new include, different root, and deletion', async t => {
  const { base, root, cacheRoot, script, reading } = fixture(t);
  const altRoot = path.join(base, 'alt-paper');
  fs.mkdirSync(altRoot, { recursive: true });
  const initialTex = [
    '\\documentclass{article}',
    '\\begin{document}',
    '\\section{Introduction}',
    '\\input{sections/missing_note}',
    'Alpha paragraph long enough to anchor reliably against the source.',
    '\\end{document}',
  ].join('\n');
  fs.writeFileSync(path.join(root, 'main.tex'), initialTex);
  fs.writeFileSync(path.join(altRoot, 'main.tex'), [
    '\\documentclass{article}',
    '\\begin{document}',
    '\\section{Other}',
    'Completely unrelated sentence so alt root anchors differ.',
    '\\end{document}',
  ].join('\n'));
  fs.writeFileSync(script, `
import fs from 'node:fs';
import path from 'node:path';
const dest = process.argv[3].replace(/^--dest=/, '');
fs.mkdirSync(path.dirname(dest), { recursive: true });
fs.writeFileSync(dest, '<html><body><h2><span class="ltx_tag">1 </span>Introduction</h2>' +
  '<p class="ltx_p">Alpha paragraph long enough to anchor reliably against the source.</p>' +
  '<p class="ltx_p">Beta included sentence long enough to anchor after creation.</p></body></html>');
`);
  const ready = await untilState(reading, root, 'main.tex', 'ready');
  const first = await reading.content('paper-1', ready.key!, root);
  assert.equal(first?.anchored, true);
  assert.ok(first!.html.includes('data-papilot-file="main.tex" data-papilot-lines="5-5"'));

  // Same projectId + key + root is served from cache.
  const cached = await reading.content('paper-1', ready.key!, root);
  assert.equal(cached, first, 'unchanged call returns the cached object');

  // Different root for the same projectId + key must NOT reuse anchors from root.
  const alt = await reading.content('paper-1', ready.key!, altRoot);
  assert.equal(alt?.anchored, false, 'different root does not reuse cached anchors from the first root');

  // Editing main.tex under the same build key invalidates cached anchors immediately.
  fs.writeFileSync(path.join(root, 'main.tex'), [
    '\\documentclass{article}',
    '\\begin{document}',
    '\\section{Introduction}',
    '\\input{sections/missing_note}',
    '% shifted line 1',
    '% shifted line 2',
    'Alpha paragraph long enough to anchor reliably against the source.',
    '\\end{document}',
  ].join('\n'));
  const afterEdit = await reading.content('paper-1', ready.key!, root);
  assert.equal(afterEdit?.anchored, true);
  assert.ok(afterEdit!.html.includes('data-papilot-file="main.tex" data-papilot-lines="7-7"'),
    'source edit invalidates cached anchors even under the same key');

  // Creating a previously missing \\input file invalidates cached anchors immediately.
  fs.mkdirSync(path.join(root, 'sections'), { recursive: true });
  fs.writeFileSync(path.join(root, 'sections', 'missing_note.tex'),
    'Beta included sentence long enough to anchor after creation.\n');
  const afterInclude = await reading.content('paper-1', ready.key!, root);
  assert.equal(afterInclude?.anchored, true);
  assert.ok(afterInclude!.html.includes('data-papilot-file="sections/missing_note.tex"'),
    'newly created include file invalidates cached anchors');

  // Deleting the conversion directory on disk must return null instead of a stale cache hit.
  for (const name of fs.readdirSync(cacheRoot)) {
    fs.rmSync(path.join(cacheRoot, name), { recursive: true, force: true });
  }
  assert.equal(await reading.content('paper-1', ready.key!, root), null,
    'deleted build returns null even if previously cached');
});

test('transient anchoring failures never poison the content cache', async t => {
  const { root, cacheRoot, script, reading } = fixture(t);
  fs.writeFileSync(path.join(root, 'main.tex'), [
    '\\documentclass{article}',
    '\\begin{document}',
    '\\section{Overview}',
    'A paragraph long enough to anchor reliably once the error clears.',
    '\\end{document}',
  ].join('\n'));
  fs.writeFileSync(script, `
import fs from 'node:fs';
import path from 'node:path';
const dest = process.argv[3].replace(/^--dest=/, '');
fs.mkdirSync(path.dirname(dest), { recursive: true });
fs.writeFileSync(dest, '<html><body><h2>Overview</h2>' +
  '<p class="ltx_p">A paragraph long enough to anchor reliably once the error clears.</p></body></html>');
`);
  const ready = await untilState(reading, root, 'main.tex', 'ready');
  const projectFolder = path.join(cacheRoot, fs.readdirSync(cacheRoot)[0]);
  const metaPath = path.join(projectFolder, ready.key!, 'meta.json');
  const originalMeta = fs.readFileSync(metaPath, 'utf8');

  // Simulate a transient meta.json corruption/read failure.
  fs.writeFileSync(metaPath, '{not json');
  const failed = await reading.content('paper-1', ready.key!, root);
  assert.equal(failed?.anchored, false, 'failed anchoring still serves readable HTML');
  assert.ok(failed?.html.includes('Overview'));

  // Once meta.json recovers, the next call must retry anchoring and succeed.
  fs.writeFileSync(metaPath, originalMeta);
  const recovered = await reading.content('paper-1', ready.key!, root);
  assert.equal(recovered?.anchored, true, 'transient anchoring failure was not cached');
  assert.ok(recovered!.html.includes('data-papilot-file="main.tex"'));

  // Unanchored content returned with a root (e.g. temporarily missing root tex) must not stick either.
  const texPath = path.join(root, 'main.tex');
  const originalTex = fs.readFileSync(texPath, 'utf8');
  const key2 = 'a'.repeat(32);
  const dir2 = path.join(projectFolder, key2);
  fs.mkdirSync(dir2, { recursive: true });
  fs.writeFileSync(path.join(dir2, 'index.html'), '<html><body><p class="ltx_p">A paragraph long enough to anchor reliably once the error clears.</p></body></html>');
  fs.writeFileSync(path.join(dir2, 'meta.json'), JSON.stringify({ key: key2, projectId: 'paper-1', document: 'main.tex', builtAt: Date.now() }));
  fs.unlinkSync(texPath);
  const missingSource = await reading.content('paper-1', key2, root);
  assert.equal(missingSource?.anchored, false);
  fs.writeFileSync(texPath, originalTex);
  const restored = await reading.content('paper-1', key2, root);
  assert.equal(restored?.anchored, true, 'missing source did not poison the cache');
});

test('content cache isolates projects without delimiter collisions and forgetProject clears state', async t => {
  const { root, script, reading } = fixture(t);
  fs.writeFileSync(path.join(root, 'main.tex'), [
    '\\documentclass{article}',
    '\\begin{document}',
    'Isolation paragraph long enough to anchor for project isolation.',
    '\\end{document}',
  ].join('\n'));
  fs.writeFileSync(script, `
import fs from 'node:fs';
import path from 'node:path';
const dest = process.argv[3].replace(/^--dest=/, '');
fs.mkdirSync(path.dirname(dest), { recursive: true });
fs.writeFileSync(dest, '<html><body><p class="ltx_p">Isolation paragraph long enough to anchor for project isolation.</p></body></html>');
`);
  const idA = 'a:b';
  const idB = 'a';
  const deadline = Date.now() + 10_000;
  let stateA;
  for (;;) {
    stateA = await reading.state(idA, root, 'main.tex');
    if (stateA.status === 'ready') break;
    assert.ok(Date.now() < deadline);
    await new Promise(resolve => setTimeout(resolve, 40));
  }
  const servedA = await reading.content(idA, stateA.key!, root);
  assert.equal(servedA?.anchored, true);
  assert.equal(await reading.content(idB, stateA.key!, root), null,
    'project with colliding colon prefix cannot read another project cache entry');
  assert.equal(await reading.content('a:b:' + stateA.key!, '0'.repeat(32), root), null);

  // Calling forgetProject evicts in-memory cache so the next read recomputes (returns a new object).
  reading.forgetProject(idA);
  const afterForget = await reading.content(idA, stateA.key!, root);
  assert.equal(afterForget?.anchored, true);
  assert.notEqual(afterForget, servedA, 'forgetProject evicted the cached entry');

  // Calling forgetProject while a slow conversion is in flight prevents resurrecting failures/cache.
  const slowEnv = { ...process.env, FAKE_DELAY_MS: '150' };
  const slow = new HtmlReading({
    cacheRoot: path.join(path.dirname(root), 'slow-cache'),
    env: slowEnv,
    converter: { command: process.execPath, args: [script] },
    prewarmDelayMs: 0,
    prewarmIntervalMs: 60_000,
  });
  const s1 = await slow.state('drop-me', root, 'main.tex');
  assert.equal(s1.status, 'building');
  slow.prewarm('drop-me', root, 'main.tex');
  slow.forgetProject('drop-me');
  await new Promise(resolve => setTimeout(resolve, 250));
  assert.equal((slow as unknown as { contentCache: Map<string, unknown> }).contentCache.size, 0);
  assert.equal((slow as unknown as { failures: Map<string, unknown> }).failures.size, 0);
  assert.equal((slow as unknown as { prewarmChecks: Map<string, unknown> }).prewarmChecks.size, 0);
  assert.equal((slow as unknown as { prewarmQueue: unknown[] }).prewarmQueue.length, 0);
});

test('HTML content route enforces authorization and project isolation on warm cache hits', async t => {
  const { root, script, reading } = fixture(t);
  fs.writeFileSync(path.join(root, 'main.tex'), [
    '\\documentclass{article}',
    '\\begin{document}',
    'Authorized paragraph long enough to anchor on warm cache hit.',
    '\\end{document}',
  ].join('\n'));
  fs.writeFileSync(script, `
import fs from 'node:fs';
import path from 'node:path';
const dest = process.argv[3].replace(/^--dest=/, '');
fs.mkdirSync(path.dirname(dest), { recursive: true });
fs.writeFileSync(dest, '<html><body><p class="ltx_p">Authorized paragraph long enough to anchor on warm cache hit.</p></body></html>');
`);
  const ready = await untilState(reading, root, 'main.tex', 'ready');
  // Warm the in-memory cache first.
  const warm = await reading.content('paper-1', ready.key!, root);
  assert.equal(warm?.anchored, true);

  let authenticated = true;
  const projects = new Map([['paper-1', { id: 'paper-1', path: root }], ['paper-2', { id: 'paper-2', path: root }]]);
  const app = Fastify();
  t.after(() => app.close());
  guard(app, {
    listener: { kind: 'local', port: 7274, publicOrigin: '', owner: '' },
    csrf: 'test-csrf',
    connect: {
      tunnelHostname: () => 'connect.example.test',
      identity: { environmentId: 'env-local' },
      authenticateRequest: () => authenticated ? { kind: 'cookie', id: 'sess-1' } : null,
    } as never,
  });
  app.get<{ Params: { id: string }; Querystring: { key?: string } }>('/api/projects/:id/manuscript/html/content', async (request, reply) => {
    const current = projects.get(request.params.id);
    if (!current) return reply.code(404).send({ error: 'Not found' });
    const served = await reading.content(current.id, String(request.query.key || ''), current.path);
    if (!served) return reply.code(404).send({ error: 'Unavailable' });
    return reply.type('text/html; charset=utf-8')
      .header('X-Papilot-Anchors', served.anchored ? '1' : '0')
      .header('Cache-Control', served.anchored ? 'private, max-age=31536000, immutable' : 'private, no-store')
      .send(served.html);
  });

  const tunnelHeaders = {
    host: 'connect.example.test',
    'x-forwarded-host': 'connect.example.test',
    'x-forwarded-proto': 'https',
    'cf-connecting-ip': '203.0.113.1',
  };
  const okRes = await app.inject({
    method: 'GET',
    url: `/api/projects/paper-1/manuscript/html/content?key=${ready.key}`,
    headers: tunnelHeaders,
  });
  assert.equal(okRes.statusCode, 200);
  assert.equal(okRes.headers['x-papilot-anchors'], '1');
  assert.equal(okRes.headers['cache-control'], 'private, max-age=31536000, immutable');

  // Wrong project cannot read paper-1's warm cached key.
  const wrongProject = await app.inject({
    method: 'GET',
    url: `/api/projects/paper-2/manuscript/html/content?key=${ready.key}`,
    headers: tunnelHeaders,
  });
  assert.equal(wrongProject.statusCode, 404);

  // Revoked session is rejected even when the entry is hot in contentCache.
  authenticated = false;
  const revoked = await app.inject({
    method: 'GET',
    url: `/api/projects/paper-1/manuscript/html/content?key=${ready.key}`,
    headers: tunnelHeaders,
  });
  assert.equal(revoked.statusCode, 401);
});

test('a heading-only section needs its visible title and the following section still needs its body', async t => {
  const { root, reading, script } = fixture(t);
  const main = path.join(root, 'main.tex');
  const source = ['\\begin{document}', '\\section{Opening}', '\\section{Closing}', 'CobaltTail', '\\end{document}'];
  const render = async (first: string, last: string, state: 'failed' | 'ready') => {
    const html = '<section class="ltx_section">' + first + '</section>'
      + '<section class="ltx_section"><h2>Closing</h2>' + last + '</section>';
    fs.writeFileSync(script, 'import fs from "node:fs";fs.writeFileSync(process.argv[3].slice(7),' + JSON.stringify(html) + ');');
    await reading.state('paper-1', root, 'main.tex', true);
    await untilState(reading, root, 'main.tex', state);
  };
  fs.writeFileSync(main, source.join('\n'));
  await render('<h2>Wrong</h2>', '<p>CobaltTail</p>', 'failed');
  await render('<h2 hidden>Opening</h2>', '<p>CobaltTail</p>', 'failed');
  await render('<h2><span hidden>Opening</span></h2>', '<p>CobaltTail</p>', 'failed');
  await render('<h2><span style="display:none">Opening</span></h2>', '<p>CobaltTail</p>', 'failed');
  await render('<h2>Open<span hidden>ing</span></h2>', '<p>CobaltTail</p>', 'failed');
  await render('<h2>Opening</h2>', '', 'failed');
  await render('<h2><span>1 </span>Opening</h2>', '<p>CobaltTail</p>', 'ready');
  source.splice(2, 0, 'Missing paragraph');
  fs.writeFileSync(main, source.join('\n'));
  await render('<h2>Opening</h2>', '<p>CobaltTail</p>', 'failed');
});
