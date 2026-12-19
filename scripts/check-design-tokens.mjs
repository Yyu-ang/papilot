import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { PRESETS, appearanceVariables, DEFAULT_APPEARANCE } from '../src/web/appearance.ts';

function read(relPath) {
  return fs.readFileSync(path.resolve(relPath), 'utf8');
}

function parseRootBlock(css, selectorPattern) {
  const match = css.match(selectorPattern);
  assert.ok(match, `Missing CSS block matching ${selectorPattern}`);
  const vars = {};
  for (const [, name, value] of match[1].matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/gi)) {
    vars[name] = value.trim().replace(/\s+/g, ' ');
  }
  return vars;
}

const themeCss = read('src/web/theme.css');
const engineCss = read('engine/src/web/style.css');

const lightThemeVars = parseRootBlock(themeCss, /:root\s*\{([\s\S]*?)\}/);
const darkThemeVars = parseRootBlock(themeCss, /:root\[data-theme="dark"\]\s*\{([\s\S]*?)\}/);
const engineLightVars = parseRootBlock(engineCss, /:root\s*\{([\s\S]*?)\}/);

// 1. Keep shared light tokens synchronized between workspace and review viewer.
for (const token of ['--bg', '--canvas', '--bg-muted', '--text', '--text-2', '--text-3', '--accent', '--primary', '--primary-hover', '--primary-fg', '--green', '--red', '--amber', '--amber-soft', '--amber-text', '--purple', '--r-sm', '--r', '--r-md', '--r-lg', '--r-xl', '--r-2xl', '--r-pill']) {
  assert.equal(engineLightVars[token], lightThemeVars[token], `engine/src/web/style.css ${token} should match src/web/theme.css`);
}

// 1b. Keep desktop/environment.css and site/style.css core palette aligned with theme.css.
const desktopEnvCss = read('desktop/environment.css');
const desktopLightVars = parseRootBlock(desktopEnvCss, /:root\s*\{([\s\S]*?)\}/);
const desktopDarkVars = parseRootBlock(desktopEnvCss, /@media\s*\(prefers-color-scheme\s*:\s*dark\)\s*\{\s*:root\s*\{([\s\S]*?)\}/);
for (const token of ['--bg', '--raised', '--text', '--text-2', '--text-3', '--green', '--primary-fg']) {
  assert.equal(desktopLightVars[token], lightThemeVars[token], `desktop/environment.css light ${token} should match theme.css`);
  assert.equal(desktopDarkVars[token], darkThemeVars[token], `desktop/environment.css dark ${token} should match theme.css`);
}
assert.equal(desktopLightVars['--danger'], lightThemeVars['--red'], 'desktop/environment.css light --danger should match theme.css --red for >=4.5:1 on --danger-soft');
assert.equal(desktopDarkVars['--danger'], darkThemeVars['--danger'], 'desktop/environment.css dark --danger should match theme.css');
assert.equal(desktopDarkVars['--surface'], darkThemeVars['--bg-subtle'], 'desktop/environment.css dark --surface should step below --raised');
assert.equal(desktopLightVars['--primary-bg'], lightThemeVars['--primary'], 'desktop/environment.css light --primary-bg should match --primary');
assert.equal(desktopDarkVars['--primary-bg'], darkThemeVars['--primary'], 'desktop/environment.css dark --primary-bg should match --primary');

const siteCss = read('site/style.css');
const siteLightVars = parseRootBlock(siteCss, /:root\s*\{([\s\S]*?)\}/);
const siteDarkVars = parseRootBlock(siteCss, /:root\[data-theme=dark\]\s*\{([\s\S]*?)\}/);
for (const token of ['--bg', '--text', '--text-2', '--text-3', '--green', '--red']) {
  assert.equal(siteLightVars[token], lightThemeVars[token], `site/style.css light ${token} should match theme.css`);
  assert.equal(siteDarkVars[token], darkThemeVars[token], `site/style.css dark ${token} should match theme.css`);
}
assert.equal(siteLightVars['--accent'], lightThemeVars['--accent'], 'site/style.css light --accent should match theme.css');
assert.equal(siteDarkVars['--accent'], desktopDarkVars['--accent'], 'site/style.css dark --accent should use AA-safe dark link cobalt');
assert.equal(siteLightVars['--button'], lightThemeVars['--primary'], 'site/style.css light --button should match --primary');
assert.equal(siteDarkVars['--button'], darkThemeVars['--primary'], 'site/style.css dark --button should match --primary');

// 2. Keep default appearance preset synchronized with theme.css in both modes.
const lightVars = appearanceVariables(DEFAULT_APPEARANCE, 'light');
const darkVars = appearanceVariables(DEFAULT_APPEARANCE, 'dark');
for (const token of ['--bg', '--sidebar', '--canvas', '--bg-muted', '--text', '--text-2', '--text-3', '--primary', '--primary-hover', '--primary-fg', '--switch-on', '--switch-knob', '--accent']) {
  assert.equal(lightVars[token], lightThemeVars[token], `appearanceVariables(light) ${token} should match theme.css`);
  assert.equal(darkVars[token], darkThemeVars[token], `appearanceVariables(dark) ${token} should match theme.css dark`);
}

// 3. Every preset must define valid light & dark hex colors and preview triples.
for (const [id, spec] of Object.entries(PRESETS)) {
  for (const mode of ['light', 'dark']) {
    for (const key of ['background', 'foreground', 'accent', 'primary']) {
      assert.match(spec[mode][key], /^#[0-9a-f]{6}$/i, `Preset ${id}.${mode}.${key} must be 6-digit hex`);
    }
    for (const key of ['canvas', 'accent', 'action']) {
      assert.match(spec[mode].preview[key], /^#[0-9a-f]{6}$/i, `Preset ${id}.${mode}.preview.${key} must be 6-digit hex`);
    }
  }
}

// 4. Guard against hardcoded white text on var(--primary) or var(--accent), which breaks luminous dark themes,
//    and against invalid outline syntax referencing box-shadow token var(--ring).
function walkCss(dir) {
  const out = [];
  for (const entry of fs.readdirSync(path.resolve(dir), { withFileTypes: true })) {
    const rel = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkCss(rel));
    else if (entry.isFile() && entry.name.endsWith('.css')) out.push(rel);
  }
  return out;
}
const cssFiles = [...walkCss('src/web'), ...walkCss('engine/src/web')];
const violations = [];
const invalidOutlines = [];
const undefinedLegacyTokens = [];
for (const file of cssFiles) {
  const content = read(file);
  for (const match of content.matchAll(/\{[^{}]*\}/g)) {
    const block = match[0];
    if (/background(?:-color)?\s*:\s*var\(--(?:primary|accent)(?:-hover)?\)/i.test(block) && /(?:^|[;{\s])color\s*:\s*(?:#fff(?:fff)?|white)\b/i.test(block)) {
      violations.push(`${file}: ${block.replace(/\s+/g, ' ').slice(0, 120)}`);
    }
  }
  for (const match of content.matchAll(/outline\s*:[^;{}]*var\(--ring\)/gi)) {
    invalidOutlines.push(`${file}: ${match[0]}`);
  }
  for (const match of content.matchAll(/var\(\s*--(bg-sidebar|border-subtle|red-text)\b/g)) {
    undefinedLegacyTokens.push(`${file}: ${match[0]}`);
  }
}
assert.deepEqual(violations, [], `Hardcoded white text on var(--primary)/var(--accent) found:\n${violations.join('\n')}`);
assert.deepEqual(invalidOutlines, [], `Invalid outline referencing box-shadow token var(--ring) found:\n${invalidOutlines.join('\n')}`);
assert.deepEqual(undefinedLegacyTokens, [], `Undefined legacy CSS token references found:\n${undefinedLegacyTokens.join('\n')}`);

// 4b. Dark theme + Light review override must reset foreground tokens alongside light cobalt primary/accent.
const reviewFrameTsx = read('src/web/review-frame.tsx');
const lightReviewBlock = reviewFrameTsx.match(/:root\[data-theme="dark"\]\[data-review-theme="light"\][^{]*\{([\s\S]*?)\}/);
assert.ok(lightReviewBlock, 'Missing dark+light review override block in src/web/review-frame.tsx');
for (const token of ['--primary-fg', '--accent-fg', '--switch-knob']) {
  assert.ok(lightReviewBlock[1].includes(`${token}:`), `src/web/review-frame.tsx light review override must reset ${token}`);
}

// 5. Enforce WCAG AA (>= 4.5:1) contrast for semantic text tokens against base and raised surfaces.
function hexLuminance(hex) {
  const m = /^#([0-9a-f]{6})$/i.exec(hex);
  assert.ok(m, `Expected 6-digit hex color, got ${hex}`);
  const rgb = [0, 2, 4].map(i => parseInt(m[1].slice(i, i + 2), 16) / 255)
    .map(c => c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  return rgb[0] * 0.2126 + rgb[1] * 0.7152 + rgb[2] * 0.0722;
}
function contrastRatio(a, b) {
  const l1 = hexLuminance(a), l2 = hexLuminance(b);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}
for (const [mode, vars] of [['light', lightThemeVars], ['dark', darkThemeVars]]) {
  for (const fgToken of ['--text', '--text-2', '--green', '--red', '--danger', '--amber-text']) {
    for (const bgToken of ['--bg', '--raised']) {
      const ratio = contrastRatio(vars[fgToken], vars[bgToken]);
      assert.ok(ratio >= 4.5, `${mode} ${fgToken} (${vars[fgToken]}) on ${bgToken} (${vars[bgToken]}) has contrast ${ratio.toFixed(2)}:1 < 4.5:1`);
    }
  }
  const primaryRatio = contrastRatio(vars['--primary-fg'], vars['--primary']);
  assert.ok(primaryRatio >= 4.5, `${mode} --primary-fg (${vars['--primary-fg']}) on --primary (${vars['--primary']}) has contrast ${primaryRatio.toFixed(2)}:1 < 4.5:1`);
  for (const [fg, bg] of [['--red-fg', '--red'], ['--purple-fg', '--purple']]) {
    const r = contrastRatio(vars[fg], vars[bg]);
    assert.ok(r >= 4.5, `${mode} ${fg} (${vars[fg]}) on ${bg} (${vars[bg]}) has contrast ${r.toFixed(2)}:1 < 4.5:1`);
  }
}
for (const id of Object.keys(PRESETS)) {
  for (const mode of ['light', 'dark']) {
    const vars = appearanceVariables({ ...DEFAULT_APPEARANCE, preset: id }, mode);
    for (const [fg, bg] of [['--text', '--bg'], ['--text-2', '--bg'], ['--text', '--raised'], ['--text-2', '--raised'], ['--accent-fg', '--accent'], ['--primary-fg', '--primary']]) {
      const r = contrastRatio(vars[fg], vars[bg]);
      assert.ok(r >= 4.5, `preset ${id}.${mode} ${fg} (${vars[fg]}) on ${bg} (${vars[bg]}) has contrast ${r.toFixed(2)}:1 < 4.5:1`);
    }
  }
}
for (const [mode, vars] of [['light', desktopLightVars], ['dark', desktopDarkVars]]) {
  for (const [fg, bg] of [['--green', '--green-soft'], ['--danger', '--danger-soft'], ['--accent', '--bg'], ['--accent', '--raised'], ['--primary-fg', '--primary-bg']]) {
    const r = contrastRatio(vars[fg], vars[bg]);
    assert.ok(r >= 4.5, `desktop/environment.css ${mode} ${fg} (${vars[fg]}) on ${bg} (${vars[bg]}) has contrast ${r.toFixed(2)}:1 < 4.5:1`);
  }
}
for (const bg of ['--bg', '--bg-subtle', '--bg-muted']) {
  const r = contrastRatio(siteDarkVars['--accent'], siteDarkVars[bg]);
  assert.ok(r >= 4.5, `site/style.css dark --accent (${siteDarkVars['--accent']}) on ${bg} (${siteDarkVars[bg]}) has contrast ${r.toFixed(2)}:1 < 4.5:1`);
}
for (const [mode, vars] of [['light', siteLightVars], ['dark', siteDarkVars]]) {
  const r = contrastRatio('#ffffff', vars['--button']);
  assert.ok(r >= 4.5, `site/style.css ${mode} #ffffff on --button (${vars['--button']}) has contrast ${r.toFixed(2)}:1 < 4.5:1`);
}

console.log(`PASS: Design tokens synced across theme.css, appearance.ts (${Object.keys(PRESETS).length} presets), and engine/src/web/style.css`);
