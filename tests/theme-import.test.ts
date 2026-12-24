import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { deflateRawSync } from 'node:zlib';
import Fastify from 'fastify';
import {
  RESERVED_THEME_IDS,
  contrastRatio,
  deriveModeFromSeed,
  flattenColorOver,
  normalizeHexColor,
  pairImportedThemes,
  parseImportedThemeJson,
  parseJsonc,
  parsePapilotThemeFile,
  parseVsCodeTheme,
  serializeThemeFile,
  stripJsonc,
  themeIdFromName,
} from '../src/theme-import.ts';
import {
  OpenVsxError,
  SUPPORTED_LICENSES,
  importOpenVsxTheme,
  normalizePackagePath,
  publicSourceUrl,
  registerThemeRoutes,
  sanitizeThemeObject,
  searchOpenVsxThemes,
  trustedOpenVsxUrl,
} from '../src/server/themes.ts';

// Minimal deterministic ZIP builder for in-memory .vsix fixtures (zero external deps).
const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let j = 0; j < 8; j += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buffer: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buffer.length; i += 1) {
    crc = CRC32_TABLE[(crc ^ buffer[i]!) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function buildZip(
  entries: Array<{
    name: string;
    content: string | Buffer;
    deflate?: boolean;
    externalFileAttributes?: number;
  }>,
): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const raw = Buffer.isBuffer(entry.content)
      ? entry.content
      : Buffer.from(entry.content, 'utf8');
    const useDeflate = entry.deflate ?? true;
    const data = useDeflate ? deflateRawSync(raw) : raw;
    const method = useDeflate ? 8 : 0;
    const checksum = crc32(raw);

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0, 6);
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(0, 10);
    localHeader.writeUInt16LE(0, 12);
    localHeader.writeUInt32LE(checksum, 14);
    localHeader.writeUInt32LE(data.length, 18);
    localHeader.writeUInt32LE(raw.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);

    localParts.push(localHeader, nameBuf, data);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0, 8);
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt16LE(0, 12);
    centralHeader.writeUInt16LE(0, 14);
    centralHeader.writeUInt32LE(checksum, 16);
    centralHeader.writeUInt32LE(data.length, 20);
    centralHeader.writeUInt32LE(raw.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE((entry.externalFileAttributes ?? 0) >>> 0, 38);
    centralHeader.writeUInt32LE(offset, 42);

    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + data.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDir, eocd]);
}

function sha256Hex(buffer: Buffer): string {
  return createHash('sha256').update(buffer).digest('hex');
}

function makeMockFetch(
  routes: Record<string, (url: string, init?: RequestInit) => Response | Promise<Response>>,
): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const handler = routes[url];
    if (!handler) {
      return new Response('Not found', { status: 404 });
    }
    return handler(url, init);
  }) as typeof fetch;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

test('stripJsonc and parseJsonc handle comments, trailing commas, strings, escapes, and oversize inputs', () => {
  const input = `{
    // line comment
    "url": "https://open-vsx.org/api // not a comment",
    "blockInString": "/* also not a comment */",
    "escaped": "quote \\" // still string \\\\",
    /* multi-line
       block comment */
    "colors": {
      "editor.background": "#1e1e1e", // trailing comma below
    },
    "items": [1, 2, /* c */ ],
  }`;

  const stripped = stripJsonc(input);
  assert.ok(stripped.includes('https://open-vsx.org/api // not a comment'));
  assert.ok(stripped.includes('/* also not a comment */'));

  const parsed = parseJsonc(input) as Record<string, unknown>;
  assert.equal(parsed.url, 'https://open-vsx.org/api // not a comment');
  assert.equal(parsed.blockInString, '/* also not a comment */');
  assert.equal(parsed.escaped, 'quote " // still string \\');
  assert.deepEqual(parsed.items, [1, 2]);
  assert.deepEqual(parsed.colors, { 'editor.background': '#1e1e1e' });

  // Unterminated block comment rejected.
  assert.throws(() => parseJsonc('{ /* unterminated }'), /Unterminated block comment/);

  // Leading/double commas must still fail JSON.parse.
  assert.throws(() => parseJsonc('[,]'));
  assert.throws(() => parseJsonc('[1,,]'));

  // Oversize (> 512 KB) input rejected.
  const oversize = `"${'a'.repeat(512 * 1024 + 10)}"`;
  assert.throws(() => stripJsonc(oversize), /limit/i);
  assert.throws(() => parseJsonc(oversize), /limit/i);

  // Prototype-pollution keys stripped by parseJsonc.
  const protoParsed = parseJsonc(
    '{"__proto__":{"polluted":true},"constructor":{"bad":1},"prototype":{"bad":2},"safe":123}',
  ) as Record<string, unknown>;
  assert.equal(Object.hasOwn(protoParsed, '__proto__'), false);
  assert.equal(Object.hasOwn(protoParsed, 'constructor'), false);
  assert.equal(Object.hasOwn(protoParsed, 'prototype'), false);
  assert.equal(protoParsed.safe, 123);
  assert.equal(({} as Record<string, unknown>).polluted, undefined);
});

test('normalizeHexColor, flattenColorOver, and deriveModeFromSeed handle color formats and WCAG contrast', () => {
  assert.equal(normalizeHexColor('#abc'), '#aabbcc');
  assert.equal(normalizeHexColor('#AbC8'), '#aabbcc');
  assert.equal(normalizeHexColor('#112233'), '#112233');
  assert.equal(normalizeHexColor('#11223380'), '#112233');
  assert.equal(normalizeHexColor('rgb(255, 0, 128)'), '#ff0080');
  assert.equal(normalizeHexColor('rgba(16, 32, 48, 0.5)'), '#102030');
  assert.equal(normalizeHexColor('rgb(255 0 128 / 50%)'), '#ff0080');
  assert.equal(normalizeHexColor('not-a-color'), null);
  assert.equal(normalizeHexColor('facade'), null);
  assert.equal(normalizeHexColor('rgb(300, 0, 0)'), null);
  assert.equal(normalizeHexColor('rgb(0xff, 0, 0)'), null);
  assert.equal(normalizeHexColor('rgb(%, 0, 0)'), null);
  assert.equal(normalizeHexColor('rgba(10, 20, 30, %)'), null);
  assert.equal(normalizeHexColor('color(srgb 0x1 0 0)'), null);
  assert.equal(normalizeHexColor(42), null);

  assert.equal(flattenColorOver('#ffffff80', '#000000'), '#808080');
  assert.equal(flattenColorOver('rgba(255, 0, 0, 0.5)', '#000000'), '#800000');
  assert.equal(flattenColorOver('#ff0000', '#000000'), '#ff0000');
  assert.equal(flattenColorOver('bad', '#000000'), null);

  const darkPalette = deriveModeFromSeed('dark', {
    bg: '#14161a',
    text: '#22242a', // too low contrast on #14161a
    accent: '#202430', // too low contrast on #14161a
  });
  assert.equal(darkPalette.bg, '#14161a');
  assert.ok(contrastRatio(darkPalette.text, darkPalette.bg) >= 4.5);
  assert.ok(contrastRatio(darkPalette.accent, darkPalette.bg) >= 3.0);

  const lightPalette = deriveModeFromSeed('light', {
    bg: '#faf8f5',
    accent: '#2563eb',
  });
  assert.ok(contrastRatio(lightPalette.text, lightPalette.bg) >= 4.5);
  assert.ok(contrastRatio(lightPalette.accent, lightPalette.bg) >= 3.0);
});

test('parseVsCodeTheme handles light/dark modes, translucent colors, WCAG text repair, and accent priority', () => {
  // Dark theme with translucent sidebar/widget/border and low-contrast foreground + low-contrast focusBorder.
  const dark = parseVsCodeTheme(
    {
      name: 'tokyo-night-storm',
      colors: {
        'editor.background': '#1a1b26',
        'editor.foreground': '#222436', // far too dim against #1a1b26
        'sideBar.background': '#00000080', // 50% black over #1a1b26
        'editorWidget.background': 'rgba(255, 255, 255, 0.1)',
        'panel.border': '#ffffff20',
        focusBorder: '#1c1d28', // contrast < 1.15 vs #1a1b26 -> must skip!
        'button.background': '#1b1c27', // also < 1.15 -> must skip!
        'textLink.foreground': '#7aa2f7', // passes >= 1.15!
      },
    },
    'Fallback',
  );

  assert.equal(dark.mode, 'dark');
  assert.equal(dark.name, 'Tokyo Night Storm');
  assert.equal(dark.palette.bg, '#1a1b26');
  assert.equal(dark.palette.sidebar, '#0d0d13');
  assert.equal(dark.palette.accent, '#7aa2f7');
  assert.equal(dark.palette.primary, '#7aa2f7');
  assert.match(dark.palette.raised, /^#[0-9a-f]{6}$/);
  assert.match(dark.palette.line!, /^#[0-9a-f]{6}$/);
  assert.ok(
    contrastRatio(dark.palette.text, dark.palette.bg) >= 4.5,
    `expected dark text contrast >= 4.5, got ${contrastRatio(dark.palette.text, dark.palette.bg)}`,
  );

  // Light theme inferred from uiTheme with missing editor.foreground and editorPane.background fallback.
  const light = parseVsCodeTheme(
    {
      colors: {
        'editorPane.background': '#f7f5f0',
        'button.background': '#2b5b84',
      },
    },
    'Warm Paper',
    'vs',
  );
  assert.equal(light.mode, 'light');
  assert.equal(light.name, 'Warm Paper');
  assert.equal(light.palette.bg, '#f7f5f0');
  assert.equal(light.palette.accent, '#2b5b84');
  assert.equal(light.palette.primary, '#2b5b84');
  assert.ok(contrastRatio(light.palette.text, light.palette.bg) >= 4.5);

  // Low-contrast focusBorder (~1.25:1) and button.background are repaired to WCAG >= 3.0.
  const repaired = parseVsCodeTheme(
    {
      name: 'Low Contrast Accent',
      type: 'dark',
      colors: {
        'editor.background': '#1e1e2e',
        'editor.foreground': '#cdd6f4',
        focusBorder: '#2a2a40', // ~1.25:1 against #1e1e2e
        'button.background': '#2e2b44', // ~1.30:1 against #1e1e2e
      },
    },
    'Fallback',
  );
  assert.ok(
    contrastRatio(repaired.palette.accent, repaired.palette.bg) >= 3.0,
    `expected repaired accent contrast >= 3.0, got ${contrastRatio(repaired.palette.accent, repaired.palette.bg)}`,
  );
  assert.ok(
    contrastRatio(repaired.palette.primary, repaired.palette.bg) >= 3.0,
    `expected repaired primary contrast >= 3.0, got ${contrastRatio(repaired.palette.primary, repaired.palette.bg)}`,
  );

  // Missing background throws.
  assert.throws(() => parseVsCodeTheme({ colors: { 'editor.foreground': '#fff' } }, 'Broken'));
});

test('parsePapilotThemeFile, serializeThemeFile round-trip, and parseImportedThemeJson auto-detection', () => {
  const light = deriveModeFromSeed('light', { bg: '#fafaf9', accent: '#0f766e' });
  const dark = deriveModeFromSeed('dark', { bg: '#111317', accent: '#2dd4bf' });
  const original = {
    id: 'nordic-mist',
    name: 'Nordic Mist',
    light,
    dark,
    source: 'custom' as const,
  };

  const file = serializeThemeFile(original);
  assert.equal(file.version, 1);
  const parsed = parsePapilotThemeFile(file);
  assert.equal(parsed.id, 'nordic-mist');
  assert.equal(parsed.name, 'Nordic Mist');
  assert.deepEqual(parsed.light, light);
  assert.deepEqual(parsed.dark, dark);
  assert.equal(parsed.source, 'imported');

  // Auto-detect Papilot v1 JSONC.
  const viaAuto = parseImportedThemeJson(`// Papilot export\n${JSON.stringify(file)}`);
  assert.equal(viaAuto.id, 'nordic-mist');
  assert.ok(viaAuto.light && viaAuto.dark);

  // Auto-detect VS Code JSONC.
  const vsCodeAuto = parseImportedThemeJson(
    `{
      // VS Code theme
      "name": "Monokai Night",
      "type": "dark",
      "colors": {
        "editor.background": "#272822",
        "editor.foreground": "#f8f8f2",
        "focusBorder": "#a6e22e",
      },
    }`,
  );
  assert.equal(vsCodeAuto.id, 'monokai-night');
  assert.ok(vsCodeAuto.dark);
  assert.equal(vsCodeAuto.light, undefined);

  // Invalid payloads rejected.
  assert.throws(() => parsePapilotThemeFile({ version: 2, name: 'Bad', light }));
  assert.throws(() => parsePapilotThemeFile({ version: 1, name: 'Bad' }));
  assert.throws(() => parsePapilotThemeFile({ version: 1, id: 'papilot', name: 'Bad', light }));
  assert.throws(() => parsePapilotThemeFile({ version: 1, id: 'BAD ID', name: 'Bad', light }));
  assert.throws(() => parsePapilotThemeFile({ version: 1, name: '   ', light }));
  assert.throws(() =>
    parsePapilotThemeFile({ version: 1, name: 'Bad', light: { ...light, bg: 'not-hex' } }),
  );
});

test('themeIdFromName and pairImportedThemes pair Light+Dark variants and avoid reserved/colliding IDs', () => {
  // Reserved ID collision avoidance.
  for (const reserved of RESERVED_THEME_IDS) {
    const id = themeIdFromName(reserved);
    assert.ok(!RESERVED_THEME_IDS.has(id), `generated reserved id ${id}`);
    assert.equal(id, `${reserved}-2`);
  }

  // Non-Latin name produces FNV-1a theme-<base36>.
  const jpId = themeIdFromName('夜間テーマ');
  assert.match(jpId, /^theme-[a-z0-9]+$/);
  assert.equal(themeIdFromName('夜間テーマ'), jpId);
  assert.notEqual(themeIdFromName('夜間テーマ', [jpId]), jpId);

  const lightPalette = deriveModeFromSeed('light', { bg: '#f8fafc', accent: '#2563eb' });
  const darkPalette = deriveModeFromSeed('dark', { bg: '#0f172a', accent: '#60a5fa' });

  const paired = pairImportedThemes(
    [
      { name: 'Nord Light', mode: 'light', palette: lightPalette },
      { name: 'Nord Dark', mode: 'dark', palette: darkPalette },
      { name: 'Rose Light', mode: 'light', palette: lightPalette },
      { name: 'Rose Dark', mode: 'dark', palette: darkPalette },
      { name: 'Solarized (Light)', mode: 'light', palette: lightPalette },
      { name: 'Solarized (Dark)', mode: 'dark', palette: darkPalette },
      { name: 'Dracula', mode: 'dark', palette: darkPalette },
      { name: 'Dracula', mode: 'dark', palette: darkPalette },
    ],
    { id: 'open-vsx:acme.pack', label: 'Acme Pack' },
    'open-vsx',
  );

  assert.equal(paired.length, 5);
  assert.equal(paired[0]!.name, 'Nord');
  assert.equal(paired[0]!.id, 'nord');
  assert.ok(paired[0]!.light && paired[0]!.dark);

  // 'rose' is reserved -> becomes 'rose-2'.
  assert.equal(paired[1]!.name, 'Rose');
  assert.equal(paired[1]!.id, 'rose-2');
  assert.ok(paired[1]!.light && paired[1]!.dark);

  // Parenthesized variants pair cleanly.
  assert.equal(paired[2]!.name, 'Solarized');
  assert.equal(paired[2]!.id, 'solarized');
  assert.ok(paired[2]!.light && paired[2]!.dark);

  // Duplicate names get distinct IDs.
  assert.equal(paired[3]!.id, 'dracula');
  assert.equal(paired[4]!.id, 'dracula-2');
});

test('trustedOpenVsxUrl, publicSourceUrl, and redirect SSRF protections', async () => {
  assert.equal(
    trustedOpenVsxUrl('https://open-vsx.org/api/-/search?query=nord'),
    'https://open-vsx.org/api/-/search?query=nord',
  );
  assert.equal(
    trustedOpenVsxUrl('https://OPEN-VSX.ORG:443/api/a/b'),
    'https://open-vsx.org/api/a/b',
  );

  // Reject HTTP, non-open-vsx hosts, subdomains, credentials, custom ports.
  assert.equal(trustedOpenVsxUrl('http://open-vsx.org/api/a/b'), null);
  assert.equal(trustedOpenVsxUrl('https://evil.example/api/a/b'), null);
  assert.equal(trustedOpenVsxUrl('https://open-vsx.org.evil.example/api/a/b'), null);
  assert.equal(trustedOpenVsxUrl('https://cdn.open-vsx.org/api/a/b'), null);
  assert.equal(trustedOpenVsxUrl('https://user:pass@open-vsx.org/api/a/b'), null);
  assert.equal(trustedOpenVsxUrl('https://open-vsx.org:8443/api/a/b'), null);
  assert.equal(trustedOpenVsxUrl('file:///etc/passwd'), null);

  assert.equal(publicSourceUrl('https://github.com/org/repo'), 'https://github.com/org/repo');
  assert.equal(publicSourceUrl({ url: 'https://example.com' }), 'https://example.com/');
  assert.equal(publicSourceUrl('http://example.com'), undefined);
  assert.equal(publicSourceUrl('https://user:pass@example.com'), undefined);

  // Redirect to untrusted host must be blocked (SSRF protection).
  const ssrfFetch = makeMockFetch({
    'https://open-vsx.org/api/-/search?query=test&category=Themes&sortBy=relevance&sortOrder=desc&size=16':
      () => new Response(null, { status: 302, headers: { location: 'https://169.254.169.254/latest' } }),
  });
  await assert.rejects(
    () => searchOpenVsxThemes('test', 'relevance', { fetchImpl: ssrfFetch }),
    (err: unknown) => err instanceof OpenVsxError && /untrusted/i.test(err.message),
  );

  // Protocol-relative redirect to another host must also be blocked.
  const protoRelFetch = makeMockFetch({
    'https://open-vsx.org/api/-/search?query=rel&category=Themes&sortBy=relevance&sortOrder=desc&size=16':
      () => new Response(null, { status: 302, headers: { location: '//evil.example/payload' } }),
  });
  await assert.rejects(
    () => searchOpenVsxThemes('rel', 'relevance', { fetchImpl: protoRelFetch }),
    (err: unknown) => err instanceof OpenVsxError && /untrusted/i.test(err.message),
  );

  // Trusted redirect staying on https://open-vsx.org is followed cleanly.
  const trustedRedirectFetch = makeMockFetch({
    'https://open-vsx.org/api/-/search?query=ok&category=Themes&sortBy=relevance&sortOrder=desc&size=16':
      () => new Response(null, { status: 302, headers: { location: '/api/-/search-v2' } }),
    'https://open-vsx.org/api/-/search-v2': () => jsonResponse({ extensions: [] }),
  });
  assert.deepEqual(
    await searchOpenVsxThemes('ok', 'relevance', { fetchImpl: trustedRedirectFetch }),
    [],
  );

  // Redirect loop (> 3 hops on open-vsx.org) must be rejected.
  const loopFetch = makeMockFetch({
    'https://open-vsx.org/api/-/search?query=loop&category=Themes&sortBy=relevance&sortOrder=desc&size=16':
      () => new Response(null, { status: 302, headers: { location: 'https://open-vsx.org/hop1' } }),
    'https://open-vsx.org/hop1': () =>
      new Response(null, { status: 302, headers: { location: 'https://open-vsx.org/hop2' } }),
    'https://open-vsx.org/hop2': () =>
      new Response(null, { status: 302, headers: { location: 'https://open-vsx.org/hop3' } }),
    'https://open-vsx.org/hop3': () =>
      new Response(null, { status: 302, headers: { location: 'https://open-vsx.org/hop4' } }),
  });
  await assert.rejects(
    () => searchOpenVsxThemes('loop', 'relevance', { fetchImpl: loopFetch }),
    (err: unknown) => err instanceof OpenVsxError && /too many times/i.test(err.message),
  );
});

test('searchOpenVsxThemes filters unsupported licenses, oversize packages, missing themes, and license mismatches', async () => {
  assert.ok(SUPPORTED_LICENSES.has('MIT'));
  assert.ok(!SUPPORTED_LICENSES.has('GPL-3.0'));

  const searchUrl =
    'https://open-vsx.org/api/-/search?query=night&category=Themes&sortBy=downloadCount&sortOrder=desc&size=16';

  const mockFetch = makeMockFetch({
    [searchUrl]: () =>
      jsonResponse({
        extensions: [
          { namespace: 'acme', name: 'good-theme' },
          { namespace: 'acme', name: 'gpl-theme' },
          { namespace: 'acme', name: 'huge-theme' },
          { namespace: 'acme', name: 'no-themes' },
          { namespace: 'acme', name: 'license-mismatch' },
          { namespace: 'acme', name: 'missing-sha256' },
        ],
      }),
    'https://open-vsx.org/api/acme/good-theme': () =>
      jsonResponse({
        namespace: 'acme',
        name: 'good-theme',
        displayName: 'Good Night',
        version: '1.2.0',
        license: 'MIT',
        description: 'Clean night theme',
        downloadCount: 12345,
        homepage: 'https://example.com/good-night',
        files: {
          manifest: 'https://open-vsx.org/files/good/package.json',
          download: 'https://open-vsx.org/files/good/good.vsix',
          sha256: 'https://open-vsx.org/files/good/good.vsix.sha256',
          icon: 'https://open-vsx.org/files/good/icon.png',
        },
      }),
    'https://open-vsx.org/files/good/package.json': () =>
      jsonResponse({
        license: 'MIT',
        contributes: {
          themes: [
            { label: 'Good Night Dark', uiTheme: 'vs-dark', path: './themes/dark.json' },
            { label: 'Good Night Light', uiTheme: 'vs', path: './themes/light.json' },
          ],
        },
      }),
    'https://open-vsx.org/files/good/good.vsix': () =>
      new Response(null, { status: 200, headers: { 'content-length': '50000' } }),

    // Unsupported license (GPL-3.0).
    'https://open-vsx.org/api/acme/gpl-theme': () =>
      jsonResponse({
        namespace: 'acme',
        name: 'gpl-theme',
        version: '1.0.0',
        license: 'GPL-3.0',
        files: {
          manifest: 'https://open-vsx.org/files/gpl/package.json',
          download: 'https://open-vsx.org/files/gpl/gpl.vsix',
        },
      }),

    // Oversize download (> 20 MB).
    'https://open-vsx.org/api/acme/huge-theme': () =>
      jsonResponse({
        namespace: 'acme',
        name: 'huge-theme',
        version: '1.0.0',
        license: 'MIT',
        files: {
          manifest: 'https://open-vsx.org/files/huge/package.json',
          download: 'https://open-vsx.org/files/huge/huge.vsix',
          sha256: 'https://open-vsx.org/files/huge/huge.vsix.sha256',
        },
      }),
    'https://open-vsx.org/files/huge/package.json': () =>
      jsonResponse({
        license: 'MIT',
        contributes: { themes: [{ label: 'Huge', path: './t.json' }] },
      }),
    'https://open-vsx.org/files/huge/huge.vsix': () =>
      new Response(null, {
        status: 200,
        headers: { 'content-length': String(25 * 1024 * 1024) },
      }),

    // Missing contributes.themes.
    'https://open-vsx.org/api/acme/no-themes': () =>
      jsonResponse({
        namespace: 'acme',
        name: 'no-themes',
        version: '1.0.0',
        license: 'MIT',
        files: {
          manifest: 'https://open-vsx.org/files/empty/package.json',
          download: 'https://open-vsx.org/files/empty/empty.vsix',
          sha256: 'https://open-vsx.org/files/empty/empty.vsix.sha256',
        },
      }),
    'https://open-vsx.org/files/empty/package.json': () =>
      jsonResponse({ license: 'MIT', contributes: { themes: [] } }),
    'https://open-vsx.org/files/empty/empty.vsix': () =>
      new Response(null, { status: 200, headers: { 'content-length': '1024' } }),

    // Manifest license mismatch.
    'https://open-vsx.org/api/acme/license-mismatch': () =>
      jsonResponse({
        namespace: 'acme',
        name: 'license-mismatch',
        version: '1.0.0',
        license: 'MIT',
        files: {
          manifest: 'https://open-vsx.org/files/mismatch/package.json',
          download: 'https://open-vsx.org/files/mismatch/mismatch.vsix',
          sha256: 'https://open-vsx.org/files/mismatch/mismatch.vsix.sha256',
        },
      }),
    'https://open-vsx.org/files/mismatch/package.json': () =>
      jsonResponse({
        license: 'Apache-2.0',
        contributes: { themes: [{ label: 'Mismatch', path: './t.json' }] },
      }),
    'https://open-vsx.org/files/mismatch/mismatch.vsix': () =>
      new Response(null, { status: 200, headers: { 'content-length': '1024' } }),

    // Missing files.sha256 must be filtered out during search.
    'https://open-vsx.org/api/acme/missing-sha256': () =>
      jsonResponse({
        namespace: 'acme',
        name: 'missing-sha256',
        version: '1.0.0',
        license: 'MIT',
        files: {
          manifest: 'https://open-vsx.org/files/nosha/package.json',
          download: 'https://open-vsx.org/files/nosha/nosha.vsix',
        },
      }),
  });

  const results = await searchOpenVsxThemes('night', 'downloadCount', { fetchImpl: mockFetch });
  assert.equal(results.length, 1);
  assert.deepEqual(results[0], {
    namespace: 'acme',
    name: 'good-theme',
    displayName: 'Good Night',
    publisher: 'acme',
    version: '1.2.0',
    license: 'MIT',
    description: 'Clean night theme',
    downloadCount: 12345,
    iconUrl: 'https://open-vsx.org/files/good/icon.png',
    homepage: 'https://example.com/good-night',
    themeCount: 2,
  });
});

test('importOpenVsxTheme full happy path: include inheritance, SHA-256 verification, Light+Dark pairing, deterministic ovx-theme-* IDs', async () => {
  const vsix = buildZip([
    { name: '[Content_Types].xml', content: '<Types/>' },
    {
      name: 'extension/package.json',
      content: JSON.stringify({
        publisher: 'catppuccin',
        name: 'catppuccin-vsc',
        version: '3.15.0',
        license: 'MIT',
        contributes: {
          themes: [
            { label: 'Catppuccin Light', uiTheme: 'vs', path: './themes/latte.json' },
            { label: 'Catppuccin Dark', uiTheme: 'vs-dark', path: './themes/mocha.json' },
            { label: 'Catppuccin Frappe', uiTheme: 'vs-dark', path: './themes/frappe.json' },
          ],
        },
      }),
    },
    {
      name: 'extension/themes/base.json',
      content: `{
        // shared base theme
        "colors": {
          "editor.background": "#1e1e2e",
          "editor.foreground": "#cdd6f4",
          "sideBar.background": "#181825",
          "focusBorder": "#cba6f7",
        }
      }`,
    },
    {
      name: 'extension/themes/mocha.json',
      content: JSON.stringify({
        include: './base.json',
        colors: {
          'button.background': '#89b4fa',
        },
      }),
    },
    {
      name: 'extension/themes/latte.json',
      content: JSON.stringify({
        colors: {
          'editor.background': '#eff1f5',
          'editor.foreground': '#4c4f69',
          'sideBar.background': '#e6e9ef',
          focusBorder: '#8839ef',
        },
      }),
    },
    {
      name: 'extension/themes/frappe.json',
      content: JSON.stringify({
        include: './base.json',
        colors: {
          'editor.background': '#303446',
          focusBorder: '#ca9ee6',
        },
      }),
    },
  ]);

  const digest = sha256Hex(vsix);
  const mockFetch = makeMockFetch({
    'https://open-vsx.org/api/catppuccin/catppuccin-vsc': () =>
      jsonResponse({
        namespace: 'catppuccin',
        name: 'catppuccin-vsc',
        displayName: 'Catppuccin',
        version: '3.15.0',
        license: 'MIT',
        files: {
          manifest: 'https://open-vsx.org/files/cat/package.json',
          download: 'https://open-vsx.org/files/cat/cat.vsix',
          sha256: 'https://open-vsx.org/files/cat/cat.vsix.sha256',
        },
      }),
    'https://open-vsx.org/files/cat/cat.vsix': () =>
      new Response(new Uint8Array(vsix), {
        status: 200,
        headers: { 'content-length': String(vsix.length) },
      }),
    'https://open-vsx.org/files/cat/cat.vsix.sha256': () =>
      new Response(`${digest}  cat.vsix\n`, { status: 200 }),
  });

  const first = await importOpenVsxTheme('catppuccin', 'catppuccin-vsc', { fetchImpl: mockFetch });
  const second = await importOpenVsxTheme('catppuccin', 'catppuccin-vsc', { fetchImpl: mockFetch });

  assert.deepEqual(first.collection, {
    id: 'open-vsx:catppuccin.catppuccin-vsc',
    label: 'Catppuccin',
    publisher: 'catppuccin',
    version: '3.15.0',
  });
  assert.equal(first.themes.length, 2);

  // First theme is paired Light + Dark ("Catppuccin").
  const paired = first.themes[0]!;
  assert.equal(paired.name, 'Catppuccin');
  assert.match(paired.id, /^ovx-theme-[0-9a-f]{12}$/);
  assert.equal(paired.source, 'open-vsx');
  assert.deepEqual(paired.collection, first.collection);
  assert.equal(paired.light?.bg, '#eff1f5');
  assert.equal(paired.dark?.bg, '#1e1e2e'); // inherited from base.json
  assert.equal(paired.dark?.primary, '#89b4fa'); // overridden by mocha.json
  assert.equal(paired.dark?.accent, '#cba6f7'); // inherited from base.json

  // Second theme is standalone dark ("Catppuccin Frappe").
  const frappe = first.themes[1]!;
  assert.equal(frappe.name, 'Catppuccin Frappe');
  assert.match(frappe.id, /^ovx-theme-[0-9a-f]{12}$/);
  assert.equal(frappe.dark?.bg, '#303446');
  assert.equal(frappe.dark?.sidebar, '#181825'); // inherited from base.json

  // Re-importing yields identical deterministic IDs.
  assert.deepEqual(
    first.themes.map(t => t.id),
    second.themes.map(t => t.id),
  );
});

test('importOpenVsxTheme security rejections: SHA-256 mismatch, path traversal, license mismatch, include cycle, ZIP bomb', async () => {
  // Direct normalizePackagePath checks.
  assert.equal(normalizePackagePath('./themes/dark.json'), 'extension/themes/dark.json');
  assert.equal(
    normalizePackagePath('../shared/base.json', 'extension/themes/dark.json'),
    'extension/shared/base.json',
  );
  assert.throws(() => normalizePackagePath('../evil.json'), OpenVsxError);
  assert.throws(() => normalizePackagePath('../../evil.json', 'extension/themes/dark.json'), OpenVsxError);
  assert.throws(() => normalizePackagePath('/etc/passwd'), OpenVsxError);
  assert.throws(() => normalizePackagePath('C:\\windows\\win.ini'), OpenVsxError);
  assert.throws(() => normalizePackagePath('themes/foo\0.json'), OpenVsxError);

  // 1. SHA-256 mismatch rejected BEFORE opening ZIP (even with non-ZIP payload).
  {
    const badBytes = Buffer.from('not-even-a-zip');
    const mockFetch = makeMockFetch({
      'https://open-vsx.org/api/acme/badhash': () =>
        jsonResponse({
          namespace: 'acme',
          name: 'badhash',
          version: '1.0.0',
          license: 'MIT',
          files: {
            manifest: 'https://open-vsx.org/files/manifest.json',
            download: 'https://open-vsx.org/files/bad.vsix',
            sha256: 'https://open-vsx.org/files/bad.sha256',
          },
        }),
      'https://open-vsx.org/files/bad.vsix': () => new Response(new Uint8Array(badBytes)),
      'https://open-vsx.org/files/bad.sha256': () => new Response('0'.repeat(64)),
    });
    await assert.rejects(
      () => importOpenVsxTheme('acme', 'badhash', { fetchImpl: mockFetch }),
      (err: unknown) => err instanceof OpenVsxError && /sha-256/i.test(err.message),
    );
  }

  // 2. Path traversal in package.json theme path (`../evil.json`).
  {
    const vsix = buildZip([
      {
        name: 'extension/package.json',
        content: JSON.stringify({
          publisher: 'acme',
          name: 'traversal',
          version: '1.0.0',
          license: 'MIT',
          contributes: { themes: [{ label: 'Evil', path: '../evil.json' }] },
        }),
      },
      { name: 'evil.json', content: '{"colors":{"editor.background":"#000000"}}' },
    ]);
    const mockFetch = makeMockFetch({
      'https://open-vsx.org/api/acme/traversal': () =>
        jsonResponse({
          namespace: 'acme',
          name: 'traversal',
          version: '1.0.0',
          license: 'MIT',
          files: {
            manifest: 'https://open-vsx.org/files/manifest.json',
            download: 'https://open-vsx.org/files/t.vsix',
            sha256: 'https://open-vsx.org/files/t.sha256',
          },
        }),
      'https://open-vsx.org/files/t.vsix': () => new Response(new Uint8Array(vsix)),
      'https://open-vsx.org/files/t.sha256': () => new Response(sha256Hex(vsix)),
    });
    await assert.rejects(
      () => importOpenVsxTheme('acme', 'traversal', { fetchImpl: mockFetch }),
      (err: unknown) => err instanceof OpenVsxError && /escape|path/i.test(err.message),
    );
  }

  // 3. License mismatch inside extension/package.json.
  {
    const vsix = buildZip([
      {
        name: 'extension/package.json',
        content: JSON.stringify({
          publisher: 'acme',
          name: 'lic',
          version: '1.0.0',
          license: 'GPL-3.0',
          contributes: { themes: [{ label: 'T', path: './themes/t.json' }] },
        }),
      },
      {
        name: 'extension/themes/t.json',
        content: '{"colors":{"editor.background":"#111111"}}',
      },
    ]);
    const mockFetch = makeMockFetch({
      'https://open-vsx.org/api/acme/lic': () =>
        jsonResponse({
          namespace: 'acme',
          name: 'lic',
          version: '1.0.0',
          license: 'MIT',
          files: {
            manifest: 'https://open-vsx.org/files/manifest.json',
            download: 'https://open-vsx.org/files/lic.vsix',
            sha256: 'https://open-vsx.org/files/lic.sha256',
          },
        }),
      'https://open-vsx.org/files/lic.vsix': () => new Response(new Uint8Array(vsix)),
      'https://open-vsx.org/files/lic.sha256': () => new Response(sha256Hex(vsix)),
    });
    await assert.rejects(
      () => importOpenVsxTheme('acme', 'lic', { fetchImpl: mockFetch }),
      (err: unknown) => err instanceof OpenVsxError && /license/i.test(err.message),
    );
  }

  // 4. Include cycle (`a.json` -> `b.json` -> `a.json`).
  {
    const vsix = buildZip([
      {
        name: 'extension/package.json',
        content: JSON.stringify({
          publisher: 'acme',
          name: 'cycle',
          version: '1.0.0',
          license: 'MIT',
          contributes: { themes: [{ label: 'Cycle', path: './themes/a.json' }] },
        }),
      },
      {
        name: 'extension/themes/a.json',
        content: JSON.stringify({ include: './b.json', colors: { 'editor.background': '#111111' } }),
      },
      {
        name: 'extension/themes/b.json',
        content: JSON.stringify({ include: './a.json', colors: { 'editor.background': '#111111' } }),
      },
    ]);
    const mockFetch = makeMockFetch({
      'https://open-vsx.org/api/acme/cycle': () =>
        jsonResponse({
          namespace: 'acme',
          name: 'cycle',
          version: '1.0.0',
          license: 'MIT',
          files: {
            manifest: 'https://open-vsx.org/files/manifest.json',
            download: 'https://open-vsx.org/files/cycle.vsix',
            sha256: 'https://open-vsx.org/files/cycle.sha256',
          },
        }),
      'https://open-vsx.org/files/cycle.vsix': () => new Response(new Uint8Array(vsix)),
      'https://open-vsx.org/files/cycle.sha256': () => new Response(sha256Hex(vsix)),
    });
    await assert.rejects(
      () => importOpenVsxTheme('acme', 'cycle', { fetchImpl: mockFetch }),
      (err: unknown) => err instanceof OpenVsxError && /cycle/i.test(err.message),
    );
  }

  // 5. ZIP bomb (high compression ratio > 200).
  {
    const bombPayload = Buffer.alloc(1024 * 1024, 0); // 1 MB of zeroes compresses to ~1 KB (ratio ~1000)
    const vsix = buildZip([
      {
        name: 'extension/package.json',
        content: JSON.stringify({
          publisher: 'acme',
          name: 'bomb',
          version: '1.0.0',
          license: 'MIT',
          contributes: { themes: [{ label: 'Bomb', path: './themes/t.json' }] },
        }),
      },
      { name: 'extension/themes/bomb.bin', content: bombPayload, deflate: true },
    ]);
    const mockFetch = makeMockFetch({
      'https://open-vsx.org/api/acme/bomb': () =>
        jsonResponse({
          namespace: 'acme',
          name: 'bomb',
          version: '1.0.0',
          license: 'MIT',
          files: {
            manifest: 'https://open-vsx.org/files/manifest.json',
            download: 'https://open-vsx.org/files/bomb.vsix',
            sha256: 'https://open-vsx.org/files/bomb.sha256',
          },
        }),
      'https://open-vsx.org/files/bomb.vsix': () => new Response(new Uint8Array(vsix)),
      'https://open-vsx.org/files/bomb.sha256': () => new Response(sha256Hex(vsix)),
    });
    await assert.rejects(
      () => importOpenVsxTheme('acme', 'bomb', { fetchImpl: mockFetch }),
      (err: unknown) => err instanceof OpenVsxError && /compression ratio/i.test(err.message),
    );
  }

  // 6. Invalid namespace/name validation (including "." and "-").
  for (const [ns, nm] of [
    ['../evil', 'theme'],
    ['.', 'theme'],
    ['-', 'theme'],
    ['acme', '.'],
    ['acme', '-'],
  ] as const) {
    await assert.rejects(
      () => importOpenVsxTheme(ns, nm, { fetchImpl: makeMockFetch({}) }),
      (err: unknown) => err instanceof OpenVsxError && err.statusCode === 400,
    );
  }

  // 7. Missing files.sha256 rejected unconditionally in import.
  {
    const mockFetch = makeMockFetch({
      'https://open-vsx.org/api/acme/nosha': () =>
        jsonResponse({
          namespace: 'acme',
          name: 'nosha',
          version: '1.0.0',
          license: 'MIT',
          files: {
            manifest: 'https://open-vsx.org/files/manifest.json',
            download: 'https://open-vsx.org/files/nosha.vsix',
          },
        }),
    });
    await assert.rejects(
      () => importOpenVsxTheme('acme', 'nosha', { fetchImpl: mockFetch }),
      (err: unknown) => err instanceof OpenVsxError && err.statusCode === 400,
    );
  }

  // 8. sanitizeThemeObject strips prototype keys, tokenColors, arbitrary keys, and overlong colors.
  {
    const dirty = JSON.parse(
      '{"type":"dark","name":"X","tokenColors":[{"scope":"comment"}],"extra":42,"colors":{"editor.background":"#111111","__proto__":"#000","constructor":"#fff","tooLong":"' +
        'a'.repeat(200) +
        '"}}',
    ) as Record<string, unknown>;
    const clean = sanitizeThemeObject(dirty);
    assert.equal(clean.type, 'dark');
    assert.equal(clean.name, 'X');
    assert.equal('tokenColors' in clean, false);
    assert.equal('extra' in clean, false);
    const colors = clean.colors as Record<string, string>;
    assert.equal(colors['editor.background'], '#111111');
    assert.equal(Object.hasOwn(colors, '__proto__'), false);
    assert.equal(Object.hasOwn(colors, 'constructor'), false);
    assert.equal('tooLong' in colors, false);
  }

  // 9. Include depth > 8 rejected.
  {
    const themeEntries = Array.from({ length: 10 }, (_, idx) => ({
      name: `extension/themes/t${idx}.json`,
      content: JSON.stringify(
        idx < 9
          ? { include: `./t${idx + 1}.json`, colors: { 'editor.background': '#111111' } }
          : { colors: { 'editor.background': '#111111' } },
      ),
    }));
    const vsix = buildZip([
      {
        name: 'extension/package.json',
        content: JSON.stringify({
          publisher: 'acme',
          name: 'deep',
          version: '1.0.0',
          license: 'MIT',
          contributes: { themes: [{ label: 'Deep', path: './themes/t0.json' }] },
        }),
      },
      ...themeEntries,
    ]);
    const mockFetch = makeMockFetch({
      'https://open-vsx.org/api/acme/deep': () =>
        jsonResponse({
          namespace: 'acme',
          name: 'deep',
          version: '1.0.0',
          license: 'MIT',
          files: {
            manifest: 'https://open-vsx.org/files/manifest.json',
            download: 'https://open-vsx.org/files/deep.vsix',
            sha256: 'https://open-vsx.org/files/deep.sha256',
          },
        }),
      'https://open-vsx.org/files/deep.vsix': () => new Response(new Uint8Array(vsix)),
      'https://open-vsx.org/files/deep.sha256': () => new Response(sha256Hex(vsix)),
    });
    await assert.rejects(
      () => importOpenVsxTheme('acme', 'deep', { fetchImpl: mockFetch }),
      (err: unknown) => err instanceof OpenVsxError && /nested too deeply/i.test(err.message),
    );
  }

  // 10. Symlink ZIP entry (0o120000) rejected.
  {
    const vsix = buildZip([
      {
        name: 'extension/package.json',
        content: JSON.stringify({
          publisher: 'acme',
          name: 'symlink',
          version: '1.0.0',
          license: 'MIT',
          contributes: { themes: [{ label: 'S', path: './themes/t.json' }] },
        }),
      },
      {
        name: 'extension/themes/t.json',
        content: '/etc/passwd',
        externalFileAttributes: (0o120777 << 16) >>> 0,
      },
    ]);
    const mockFetch = makeMockFetch({
      'https://open-vsx.org/api/acme/symlink': () =>
        jsonResponse({
          namespace: 'acme',
          name: 'symlink',
          version: '1.0.0',
          license: 'MIT',
          files: {
            manifest: 'https://open-vsx.org/files/manifest.json',
            download: 'https://open-vsx.org/files/sym.vsix',
            sha256: 'https://open-vsx.org/files/sym.sha256',
          },
        }),
      'https://open-vsx.org/files/sym.vsix': () => new Response(new Uint8Array(vsix)),
      'https://open-vsx.org/files/sym.sha256': () => new Response(sha256Hex(vsix)),
    });
    await assert.rejects(
      () => importOpenVsxTheme('acme', 'symlink', { fetchImpl: mockFetch }),
      (err: unknown) => err instanceof OpenVsxError && /special files/i.test(err.message),
    );
  }

  // 11. Duplicate ZIP entry rejected.
  {
    const vsix = buildZip([
      {
        name: 'extension/package.json',
        content: JSON.stringify({
          publisher: 'acme',
          name: 'dup',
          version: '1.0.0',
          license: 'MIT',
          contributes: { themes: [{ label: 'D', path: './themes/t.json' }] },
        }),
      },
      { name: 'extension/themes/t.json', content: '{"colors":{"editor.background":"#111111"}}' },
      { name: 'extension/themes/t.json', content: '{"colors":{"editor.background":"#222222"}}' },
    ]);
    const mockFetch = makeMockFetch({
      'https://open-vsx.org/api/acme/dup': () =>
        jsonResponse({
          namespace: 'acme',
          name: 'dup',
          version: '1.0.0',
          license: 'MIT',
          files: {
            manifest: 'https://open-vsx.org/files/manifest.json',
            download: 'https://open-vsx.org/files/dup.vsix',
            sha256: 'https://open-vsx.org/files/dup.sha256',
          },
        }),
      'https://open-vsx.org/files/dup.vsix': () => new Response(new Uint8Array(vsix)),
      'https://open-vsx.org/files/dup.sha256': () => new Response(sha256Hex(vsix)),
    });
    await assert.rejects(
      () => importOpenVsxTheme('acme', 'dup', { fetchImpl: mockFetch }),
      (err: unknown) => err instanceof OpenVsxError && /duplicate/i.test(err.message),
    );
  }

  // 12. package.json publisher and version mismatch rejected.
  for (const override of [{ publisher: 'other-pub' }, { version: '9.9.9' }]) {
    const vsix = buildZip([
      {
        name: 'extension/package.json',
        content: JSON.stringify({
          publisher: 'acme',
          name: 'ident',
          version: '1.0.0',
          license: 'MIT',
          ...override,
          contributes: { themes: [{ label: 'I', path: './themes/t.json' }] },
        }),
      },
      { name: 'extension/themes/t.json', content: '{"colors":{"editor.background":"#111111"}}' },
    ]);
    const mockFetch = makeMockFetch({
      'https://open-vsx.org/api/acme/ident': () =>
        jsonResponse({
          namespace: 'acme',
          name: 'ident',
          version: '1.0.0',
          license: 'MIT',
          files: {
            manifest: 'https://open-vsx.org/files/manifest.json',
            download: 'https://open-vsx.org/files/ident.vsix',
            sha256: 'https://open-vsx.org/files/ident.sha256',
          },
        }),
      'https://open-vsx.org/files/ident.vsix': () => new Response(new Uint8Array(vsix)),
      'https://open-vsx.org/files/ident.sha256': () => new Response(sha256Hex(vsix)),
    });
    await assert.rejects(
      () => importOpenVsxTheme('acme', 'ident', { fetchImpl: mockFetch }),
      (err: unknown) => err instanceof OpenVsxError && /identity/i.test(err.message),
    );
  }

  // 13. collection.id is always lowercased even when Open VSX returns mixed-case publisher/name.
  {
    const vsix = buildZip([
      {
        name: 'extension/package.json',
        content: JSON.stringify({
          publisher: 'AcmeCorp',
          name: 'MixedCase',
          version: '1.0.0',
          license: 'MIT',
          contributes: { themes: [{ label: 'Mixed', path: './themes/t.json' }] },
        }),
      },
      { name: 'extension/themes/t.json', content: '{"colors":{"editor.background":"#111111"}}' },
    ]);
    const mockFetch = makeMockFetch({
      'https://open-vsx.org/api/AcmeCorp/MixedCase': () =>
        jsonResponse({
          namespace: 'AcmeCorp',
          name: 'MixedCase',
          displayName: 'Mixed Case Pack',
          version: '1.0.0',
          license: 'MIT',
          files: {
            manifest: 'https://open-vsx.org/files/manifest.json',
            download: 'https://open-vsx.org/files/mixed.vsix',
            sha256: 'https://open-vsx.org/files/mixed.sha256',
          },
        }),
      'https://open-vsx.org/files/mixed.vsix': () => new Response(new Uint8Array(vsix)),
      'https://open-vsx.org/files/mixed.sha256': () => new Response(sha256Hex(vsix)),
    });
    const imported = await importOpenVsxTheme('AcmeCorp', 'MixedCase', { fetchImpl: mockFetch });
    assert.equal(imported.collection.id, 'open-vsx:acmecorp.mixedcase');
  }
});

test('Fastify Open VSX theme routes return 200 on success and 400/502 JSON errors on failure', async () => {
  const vsix = buildZip([
    {
      name: 'extension/package.json',
      content: JSON.stringify({
        publisher: 'acme',
        name: 'aurora',
        version: '1.0.0',
        license: 'MIT',
        contributes: {
          themes: [{ label: 'Aurora Dark', uiTheme: 'vs-dark', path: './themes/dark.json' }],
        },
      }),
    },
    {
      name: 'extension/themes/dark.json',
      content: JSON.stringify({
        colors: { 'editor.background': '#10141c', 'editor.foreground': '#e2e8f0', focusBorder: '#38bdf8' },
      }),
    },
  ]);

  const mockFetch = makeMockFetch({
    'https://open-vsx.org/api/-/search?query=aurora&category=Themes&sortBy=relevance&sortOrder=desc&size=16':
      () => jsonResponse({ extensions: [{ namespace: 'acme', name: 'aurora' }] }),
    'https://open-vsx.org/api/acme/aurora': () =>
      jsonResponse({
        namespace: 'acme',
        name: 'aurora',
        displayName: 'Aurora',
        version: '1.0.0',
        license: 'MIT',
        description: 'Aurora theme',
        downloadCount: 500,
        files: {
          manifest: 'https://open-vsx.org/files/aurora/package.json',
          download: 'https://open-vsx.org/files/aurora/aurora.vsix',
          sha256: 'https://open-vsx.org/files/aurora/aurora.sha256',
        },
      }),
    'https://open-vsx.org/files/aurora/package.json': () =>
      jsonResponse({
        license: 'MIT',
        contributes: { themes: [{ label: 'Aurora Dark', path: './themes/dark.json' }] },
      }),
    'https://open-vsx.org/files/aurora/aurora.vsix': (_url, init) =>
      init?.method === 'HEAD'
        ? new Response(null, { status: 200, headers: { 'content-length': String(vsix.length) } })
        : new Response(new Uint8Array(vsix), { status: 200 }),
    'https://open-vsx.org/files/aurora/aurora.sha256': () => new Response(sha256Hex(vsix)),
    'https://open-vsx.org/api/acme/upstream-down': () => new Response('down', { status: 503 }),
  });

  const app = Fastify({ logger: false });
  registerThemeRoutes(app, { fetchImpl: mockFetch });
  try {
    const searchRes = await app.inject({
      method: 'GET',
      url: '/api/themes/openvsx/search?q=aurora&sort=relevance',
    });
    assert.equal(searchRes.statusCode, 200);
    const searchBody = searchRes.json() as { results: Array<{ name: string }> };
    assert.equal(searchBody.results.length, 1);
    assert.equal(searchBody.results[0]!.name, 'aurora');

    const badSortRes = await app.inject({
      method: 'GET',
      url: '/api/themes/openvsx/search?q=aurora&sort=invalid',
    });
    assert.equal(badSortRes.statusCode, 400);
    assert.ok(badSortRes.json().error);

    const importRes = await app.inject({
      method: 'POST',
      url: '/api/themes/openvsx/import',
      payload: { namespace: 'acme', name: 'aurora' },
    });
    assert.equal(importRes.statusCode, 200);
    const importBody = importRes.json() as { collection: { id: string }; themes: Array<{ id: string }> };
    assert.equal(importBody.collection.id, 'open-vsx:acme.aurora');
    assert.equal(importBody.themes.length, 1);

    const invalidBodyRes = await app.inject({
      method: 'POST',
      url: '/api/themes/openvsx/import',
      payload: { namespace: '../bad', name: 'aurora' },
    });
    assert.equal(invalidBodyRes.statusCode, 400);
    assert.ok(invalidBodyRes.json().error);

    const upstreamErrRes = await app.inject({
      method: 'POST',
      url: '/api/themes/openvsx/import',
      payload: { namespace: 'acme', name: 'upstream-down' },
    });
    assert.equal(upstreamErrRes.statusCode, 502);
    assert.ok(upstreamErrRes.json().error);
  } finally {
    await app.close();
  }

  // Unexpected non-OpenVsxError exceptions must not leak internal messages in 502 responses.
  const leakingApp = Fastify({ logger: false });
  registerThemeRoutes(leakingApp, {
    fetchImpl: (async () => {
      return {
        status: 200,
        ok: true,
        headers: new Headers(),
        get body() {
          throw new Error('SENSITIVE_INTERNAL_SECRET_12345');
        },
      } as unknown as Response;
    }) as typeof fetch,
  });
  try {
    const searchLeak = await leakingApp.inject({
      method: 'GET',
      url: '/api/themes/openvsx/search?q=test',
    });
    assert.equal(searchLeak.statusCode, 502);
    assert.equal(searchLeak.json().error, 'Open VSX search failed.');
    assert.ok(!JSON.stringify(searchLeak.json()).includes('SENSITIVE_INTERNAL_SECRET_12345'));

    const importLeak = await leakingApp.inject({
      method: 'POST',
      url: '/api/themes/openvsx/import',
      payload: { namespace: 'acme', name: 'aurora' },
    });
    assert.equal(importLeak.statusCode, 502);
    assert.equal(importLeak.json().error, 'Open VSX theme import failed.');
    assert.ok(!JSON.stringify(importLeak.json()).includes('SENSITIVE_INTERNAL_SECRET_12345'));
  } finally {
    await leakingApp.close();
  }
});

test('Open VSX POST import succeeds over real localhost HTTP with an async preHandler hook', async () => {
  const pkg = JSON.parse(fs.readFileSync(path.resolve('package.json'), 'utf8')) as { files?: string[] };
  assert.ok(pkg.files?.includes('src/theme-import.ts'), 'package.json files allowlist must include src/theme-import.ts');

  const vsixBytes = buildZip([
    {
      name: 'extension/package.json',
      content: JSON.stringify({
        publisher: 'acme',
        name: 'aurora',
        version: '1.0.0',
        license: 'MIT',
        displayName: 'Aurora Theme',
        contributes: {
          themes: [{ label: 'Aurora Dark', uiTheme: 'vs-dark', path: './themes/aurora.json' }],
        },
      }),
    },
    {
      name: 'extension/themes/aurora.json',
      content: JSON.stringify({
        name: 'Aurora Dark',
        type: 'dark',
        colors: {
          'editor.background': '#0f172a',
          'editor.foreground': '#e2e8f0',
          'focusBorder': '#38bdf8',
        },
      }),
    },
  ]);
  const vsixSha = sha256Hex(vsixBytes);
  let sawAbortedSignal = false;

  const app = Fastify({ logger: false });
  // Mirror app.ts:331 async preHandler so Node finishes consuming the POST body stream before the route runs.
  app.addHook('preHandler', async () => {
    await new Promise(resolve => setTimeout(resolve, 15));
  });
  registerThemeRoutes(app, {
    fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
      if (init?.signal?.aborted) {
        sawAbortedSignal = true;
        throw new DOMException('Aborted', 'AbortError');
      }
      const href = typeof url === 'string' ? url : url instanceof URL ? url.href : url.url;
      if (href.endsWith('/package.json')) {
        return jsonResponse({
          license: 'MIT',
          contributes: { themes: [{ label: 'Aurora Dark', uiTheme: 'vs-dark', path: './themes/aurora.json' }] },
        });
      }
      if (href.endsWith('.sha256')) {
        return new Response(vsixSha, { status: 200, headers: { 'content-type': 'text/plain' } });
      }
      if (href.endsWith('.vsix')) {
        return init?.method === 'HEAD'
          ? new Response(null, { status: 200, headers: { 'content-length': String(vsixBytes.length) } })
          : new Response(new Uint8Array(vsixBytes), { status: 200, headers: { 'content-type': 'application/octet-stream' } });
      }
      if (href.includes('/api/acme/aurora')) {
        return jsonResponse({
          namespace: 'acme',
          name: 'aurora',
          displayName: 'Aurora',
          version: '1.0.0',
          license: 'MIT',
          files: {
            manifest: 'https://open-vsx.org/files/acme/aurora/package.json',
            download: 'https://open-vsx.org/files/acme/aurora/acme.aurora-1.0.0.vsix',
            sha256: 'https://open-vsx.org/files/acme/aurora/acme.aurora-1.0.0.sha256',
          },
        });
      }
      if (href.includes('/api/acme/upstream-down')) {
        return new Response('down', { status: 503 });
      }
      return new Response('not found', { status: 404 });
    }) as typeof fetch,
  });

  await app.listen({ host: '127.0.0.1', port: 0 });
  const address = app.server.address();
  assert.ok(address && typeof address === 'object');
  const origin = `http://127.0.0.1:${address.port}`;
  try {
    const okRes = await fetch(`${origin}/api/themes/openvsx/import`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ namespace: 'acme', name: 'aurora' }),
    });
    assert.equal(okRes.status, 200);
    assert.equal(sawAbortedSignal, false);
    const okBody = await okRes.json() as { collection: { id: string }; themes: Array<{ id: string }> };
    assert.equal(okBody.collection.id, 'open-vsx:acme.aurora');
    assert.equal(okBody.themes.length, 1);

    const errRes = await fetch(`${origin}/api/themes/openvsx/import`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ namespace: 'acme', name: 'upstream-down' }),
    });
    assert.equal(errRes.status, 502);
    const errBody = await errRes.json() as { error: string };
    assert.ok(errBody.error);
  } finally {
    await app.close();
  }
});
