import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { appInfo, browserPackages, collectLicenses } from '../scripts/licenses.ts';

test('the About page uses the release metadata and the unabridged project license', () => {
  const pkg = JSON.parse(fs.readFileSync('package.json', 'utf8'));
  const info = appInfo();
  assert.equal(info.version, pkg.version);
  assert.equal(info.repository, 'https://github.com/PapilotAI/papilot');
  assert.equal(info.issues, pkg.bugs.url);
  assert.equal(info.licenseText, fs.readFileSync('LICENSE', 'utf8').trim());
});

test('notices cover runtime and browser dependencies, nested notices and bundled fonts', () => {
  const notices = collectLicenses();
  const pkg = JSON.parse(fs.readFileSync('package.json', 'utf8'));
  const names = new Set(notices.map(item => item.name));
  for (const name of [...Object.keys(pkg.dependencies), ...browserPackages, 'TeX Gyre Pagella X / newpx', 'Inconsolata zi4', 'scheduler', 'hast-util-to-jsx-runtime']) assert.ok(names.has(name), name);
  assert.equal(new Set(notices.map(item => `${item.name}@${item.version}`)).size, notices.length);
  assert.ok(!names.has('typescript'), 'build-only tools are outside the runtime notices');
  for (const name of ['@embedpdf/pdfium', 'pdf-lib', '@pdf-lib/fontkit']) {
    const notice = notices.find(item => item.name === name)!;
    assert.equal(notice.license, 'MIT', name);
    assert.ok(notice.notices.some(file => file.text.includes('Permission is hereby granted')), name);
  }
  const pdfium = notices.find(item => item.name === '@embedpdf/pdfium')!;
  assert.equal(pdfium.notices.find(file => file.name === 'LICENSE.pdfium')!.text, fs.readFileSync('node_modules/@embedpdf/pdfium/LICENSE.pdfium', 'utf8').trim());
  const hayro = notices.find(item => item.name === 'hayro-svg')!;
  assert.equal(hayro.license, 'Apache-2.0 OR MIT');
  assert.ok(hayro.notices.some(file => file.name === 'LICENSE-MIT'));
  const hayroFont = notices.find(item => item.name === 'hayro-font')!;
  assert.ok(hayroFont.notices.some(file => file.name === 'assets/LICENSE_FOXIT'));
  const hayroCmap = notices.find(item => item.name === 'hayro-cmap')!;
  assert.ok(hayroCmap.notices.some(file => file.name === 'assets/LICENSE.txt' && file.text.includes('Adobe')));
  const xmlwriter = notices.find(item => item.name === 'xmlwriter')!;
  assert.ok(xmlwriter.notices.some(file => file.text.includes('Reizner Evgeniy')));
  const brotliDec = notices.find(item => item.name === 'brotli-decompressor')!;
  assert.ok(brotliDec.notices.some(file => file.text.includes('Dropbox')));
  for (const name of ['dlmalloc', 'hashbrown', 'rust-std']) {
    const entry = notices.find(item => item.name === name)!;
    assert.ok(entry && entry.notices.length > 0, name);
  }
  const pdfjs = notices.find(item => item.name === 'pdfjs-dist')!;
  assert.equal(pdfjs.license, 'Apache-2.0');
  assert.ok(pdfjs.notices.some(item => item.name === 'standard_fonts/LICENSE_FOXIT'));
  assert.ok(pdfjs.notices.some(item => item.name === 'wasm/LICENSE_OPENJPEG'));
  assert.ok(notices.find(item => item.name === 'TeX Gyre Pagella X / newpx')!.notices.some(item => item.name === 'LPPL'));
  for (const notice of notices) assert.match(notice.url, /^https?:\/\//);
});

test('runtime and browser dependencies exclude GPL and AGPL licenses', () => {
  for (const item of collectLicenses()) {
    assert.doesNotMatch(item.license, /\bA?GPL(?:\b|\d)|\b(?:Affero )?General Public License\b/i, item.name);
  }
});
