import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_APPEARANCE, INTERFACE_SIZES, PRESET_IDS, appearanceVariables, contrastText, parseAppearance, stepInterfaceSize } from '../src/web/appearance.ts';

test('older or invalid appearance preferences default reviews to following the PDF', () => {
  for (const value of [null, '{broken', '{}', '{"pdf":"light"}', '{"review":"invalid"}', '{"review":false}']) {
    assert.equal(parseAppearance(value).review, 'pdf');
  }
  assert.equal(parseAppearance('{"pdf":"light"}').pdf, 'light');
  assert.equal(DEFAULT_APPEARANCE.review, 'pdf');
});

test('review appearance survives saving independently of the PDF preference', () => {
  for (const review of ['pdf', 'theme', 'light'] as const) {
    const saved = { ...DEFAULT_APPEARANCE, pdf: 'light' as const, review };
    const restored = parseAppearance(JSON.stringify(saved));
    assert.equal(restored.review, review);
    assert.equal(restored.pdf, 'light');
  }
});

test('interface size keeps supported zoom factors and steps through them', () => {
  assert.equal(DEFAULT_APPEARANCE.size, 1);
  for (const value of [null, '{}', '{"size":3}', '{"size":0.5}', '{"size":"1.5"}', '{"size":1.3}']) assert.equal(parseAppearance(value).size, 1);
  for (const size of INTERFACE_SIZES) assert.equal(parseAppearance(JSON.stringify({ ...DEFAULT_APPEARANCE, size })).size, size);
  assert.equal(stepInterfaceSize(1, 'in'), 1.1);
  assert.equal(stepInterfaceSize(1.25, 'out'), 1.1);
  assert.equal(stepInterfaceSize(1, 'out'), 1);
  assert.equal(stepInterfaceSize(2, 'in'), 2);
  assert.equal(stepInterfaceSize(1.75, 'reset'), 1);
});

test('all curated theme presets parse cleanly and preserve high-contrast primary foregrounds', () => {
  assert.equal(parseAppearance('{"preset":"unknown"}').preset, 'papilot');
  for (const preset of PRESET_IDS) {
    assert.equal(parseAppearance(JSON.stringify({ ...DEFAULT_APPEARANCE, preset })).preset, preset);
    for (const mode of ['light', 'dark'] as const) {
      const vars = appearanceVariables({ ...DEFAULT_APPEARANCE, preset }, mode);
      assert.equal(vars['--primary-fg'], contrastText(vars['--primary']));
      assert.equal(vars['--switch-knob'], contrastText(vars['--switch-on']));
      assert.equal(vars['--menu-selection-fg'], vars['--text']);
    }
  }
  const lightDefault = appearanceVariables(DEFAULT_APPEARANCE, 'light');
  const darkDefault = appearanceVariables(DEFAULT_APPEARANCE, 'dark');
  assert.equal(lightDefault['--primary'], '#1b4ed8');
  assert.equal(lightDefault['--primary-fg'], '#ffffff');
  assert.equal(lightDefault['--accent'], '#1b4ed8');
  assert.equal(lightDefault['--switch-on'], '#1b4ed8');
  assert.equal(darkDefault['--bg'], '#000000');
  assert.equal(darkDefault['--primary'], '#346bf1');
  assert.equal(darkDefault['--primary-fg'], '#ffffff');
  assert.equal(darkDefault['--accent'], '#346bf1');
  assert.equal(darkDefault['--switch-on'], '#346bf1');
  const groveDark = appearanceVariables({ ...DEFAULT_APPEARANCE, preset: 'grove' }, 'dark');
  assert.equal(groveDark['--bg'], '#1b2821');
  assert.equal(groveDark['--primary'], '#e3b34e');
  assert.equal(groveDark['--primary-fg'], '#18181b');
});

test('custom themes and independent per-mode presets resolve cleanly and fall back when single-mode', () => {
  const darkOnly = {
    id: 'midnight-ink',
    name: 'Midnight Ink',
    dark: {
      bg: '#0f172a',
      sidebar: '#0b1120',
      canvas: '#090e1a',
      raised: '#1e293b',
      text: '#f8fafc',
      accent: '#38bdf8',
      primary: '#38bdf8',
      line: '#334155',
      preview: { canvas: '#0f172a', accent: '#38bdf8', action: '#38bdf8' },
    },
    source: 'custom' as const,
  };
  const saved = JSON.stringify({
    ...DEFAULT_APPEARANCE,
    preset: 'midnight-ink',
    presets: { light: 'paper', dark: 'midnight-ink' },
  });
  const parsed = parseAppearance(saved, [darkOnly]);
  assert.equal(parsed.preset, 'midnight-ink');
  assert.deepEqual(parsed.presets, { light: 'paper', dark: 'midnight-ink' });
  assert.equal(appearanceVariables(parsed, 'light', [darkOnly])['--bg'], '#faf9f6');
  assert.equal(appearanceVariables(parsed, 'dark', [darkOnly])['--bg'], '#0f172a');
  assert.equal(appearanceVariables(parsed, 'dark', [darkOnly])['--primary'], '#38bdf8');
  // Without explicit light override, dark-only custom theme falls back to Papilot light in light mode.
  const darkOnlyAppearance = { ...DEFAULT_APPEARANCE, preset: 'midnight-ink' };
  assert.equal(appearanceVariables(darkOnlyAppearance, 'light', [darkOnly])['--bg'], '#fcfcfc');
  assert.equal(appearanceVariables(darkOnlyAppearance, 'dark', [darkOnly])['--bg'], '#0f172a');
  // Unknown custom IDs still fall back to Papilot when not installed.
  assert.equal(parseAppearance(saved, []).preset, 'papilot');
});
