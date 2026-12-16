import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { HtmlReading, assetFile, resolveConverter, rewriteCssUrls, sanitizeHtml, sourceFingerprint } from '../src/server/html-reading.ts';

// A stand-in for latexml-oxide: writes the same shape of output (HTML plus
// css and an image beside it), or fails/sleeps when the source asks it to.
// Each run appends to $FAKE_COUNT so tests can count conversions.
const FAKE_CONVERTER = `
import fs from 'node:fs';
import path from 'node:path';
const [main, destArg] = process.argv.slice(2);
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
};
const delay = Number(process.env.FAKE_DELAY_MS || (source.includes('SLOWME') ? 400 : 0));
if (delay) setTimeout(write, delay); else write();
`;

function fixture(t: { after: (fn: () => void) => void }) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-html-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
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
  assert.match(state.error ?? '', /PAPILOT_LATEXML_OXIDE/);

  const resolved = resolveConverter({ PAPILOT_LATEXML_OXIDE: process.execPath });
  assert.ok('converter' in resolved && resolved.converter.command === process.execPath,
    'a configured executable is used as given');
});

test('Typst, Markdown and missing documents are unsupported', async t => {
  const { root, reading } = fixture(t);
  fs.writeFileSync(path.join(root, 'main.typ'), '= Hello');
  fs.writeFileSync(path.join(root, 'notes.md'), '# Hello');
  assert.equal((await reading.state('paper-1', root, 'main.typ')).status, 'unsupported');
  assert.equal((await reading.state('paper-1', root, 'notes.md')).status, 'unsupported');
  assert.equal((await reading.state('paper-1', root, undefined)).status, 'unsupported');
  assert.equal((await reading.state('paper-1', root, 'gone.tex')).status, 'failed');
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
  assert.ok(content && !content.includes('<script') && !content.includes('onclick'));
  assert.ok(content!.includes(`/api/projects/paper-1/manuscript/html/asset?key=${ready.key}&amp;path=LaTeXML.css`));
  assert.ok(content!.includes('path=figs%2Fplot%201.png'));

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

test('a conversion that runs too long times out', async t => {
  const { root, cacheRoot, script, env } = fixture(t);
  const reading = new HtmlReading({
    cacheRoot, env: { ...env, FAKE_DELAY_MS: '30000' }, timeoutMs: 300,
    converter: { command: process.execPath, args: [script] },
  });
  const failed = await untilState(reading, root, 'main.tex', 'failed');
  assert.match(failed.error ?? '', /timed out/);
});
