# Papilot Design Language — T3 Cobalt & Multi-Theme System

Papilot adopts T3 Code's source color architecture (`pingdotgg/t3code` `apps/web/src/index.css` & `packages/shared/src/themePalettes.ts`): crisp zinc-25 light mode, true-black OLED dark mode with lifted `#111111` cards and no milky gray fills, royal cobalt primary accents, tactile edge-highlighted controls, and OKLCH-derived multi-theme palettes.

## 1. Core Principles

1. **Crisp neutral chrome + flat matte royal cobalt primary**
   - Light mode pairs a near-white `--bg` / `--canvas` (`#fcfcfc`, Zinc-25), `--sidebar` (`#fafafa`, Zinc-50), and pure white `--raised` (`#ffffff`) with clean `#e4e4e7` borders and `#18181b` ink.
   - Dark mode uses **true black (`#000000`)** for `--bg` and `--sidebar`, lifting cards, popovers, and composers to `#111111` with `rgb(255 255 255 / 8%)` borders — clean separation without milky gray fills.
   - Primary actions, active switches, sliders, focus rings, links, and PDF annotations use T3's royal cobalt blue (`#1b4ed8` light / `#346bf1` dark) rendered completely flat and matte (`box-shadow: none`, zero bevel or plastic gloss).

2. **Flat primary buttons and crisp hairline elevation**
   - Primary buttons are completely flat (`box-shadow: none`, no bevel or inset gloss) with clean hover darkening and subtle active press scale (`0.97`).
   - Secondary buttons use `1px solid var(--line-strong)` borders with calm neutral fills (`var(--raised)` in light, `rgb(255 255 255 / 4%)` in dark).
   - Structural panels divide with `1px solid var(--line)` hairlines; shadows (`--shadow-xs`, `--shadow-sm`, `--float`) are reserved for floating toolbars, popovers, and dialogs.

3. **Compact geometry and tabular monospace metadata**
   - Radii scale (`src/web/theme.css`): `--r-sm: 4px`, `--r: 6px`, `--r-md: 8px`, `--r-lg: 12px`, `--r-xl: 14px`, `--r-2xl: 16px`, `--r-pill: 999px`.
   - Standard control heights: `--control-height: 28px`, `--control-height-sm: 24px` (mobile `<= 680px` scales touch targets to `>= 36px`).
   - Typography scale: `--text-xs: 11px`, `--text-sm: 12px`, `--text-base: 13px`, `--text-md: 15px`, `--text-lg: 20px`. Technical metadata uses `var(--mono)` with `font-variant-numeric: tabular-nums`.

## 2. Default Palette (Papilot — T3 Code Default)

| Role | Token | Light | Dark (True Black) |
| --- | --- | --- | --- |
| Primary panel | `--bg` | `#fcfcfc` | `#000000` |
| Sidebar | `--sidebar` | `#fafafa` | `#000000` (`#111111` in Settings) |
| PDF / page canvas | `--canvas` | `#fcfcfc` | `#0a0a0a` |
| Floating / raised surface | `--raised` | `#ffffff` | `#111111` |
| Muted control fill | `--bg-muted` | `#f4f4f5` | `rgb(255 255 255 / 4%)` |
| Hairline divider | `--line` | `#e4e4e7` | `rgb(255 255 255 / 8%)` |
| Strong control border | `--line-strong` | `#d4d4d8` | `rgb(255 255 255 / 12%)` |
| Primary text | `--text` | `#18181b` | `#f5f5f5` |
| Secondary text | `--text-2` | `#52525b` | `#a3a3a3` |
| Muted metadata | `--text-3` | `#71717b` | `#8f8f8f` |
| Primary action | `--primary` | `#1b4ed8` | `#346bf1` |
| Primary hover | `--primary-hover` | `#1742b8` | `#3061d9` |
| Primary foreground | `--primary-fg` | `#ffffff` | `#ffffff` |
| Signal accent (switches, sliders, focus, marks) | `--accent` / `--switch-on` | `#1b4ed8` | `#346bf1` |

## 3. Multi-Theme System, Flat Geometric Swatches & Open VSX Import

Appearance settings (`src/web/appearance.ts`, `src/web/appearance-settings.tsx`, `src/web/theme-dialogs.tsx`) present 8 curated light/dark themes plus user-created and Open VSX / VS Code imported themes. Every swatch is a **flat geometric vector disc** (crisp diagonal solid color planes, zero `radial-gradient`, zero `filter: blur`), with independent Light and Dark selection rings:

- **Papilot**: T3 Code default (`#fcfcfc`/`#ffffff` + flat matte `#1b4ed8` cobalt in light; `#000000`/`#111111` + flat matte `#346bf1` cobalt in dark).
- **Paper** & **Slate**: Papilot's classic warm ivory and cool blue-gray editorial themes.
- **Rose** (T3 Chat): Blush-rose light (`#fdf7fd` / `#f2e1f4` sidebar / `#db2777` magenta) & velvet-plum dark (`#1f1a24` / `#171018` sidebar / `#a3004c` berry).
- **Grove**: Tinted sage light (`#f3f7f4` / `#e2ede7` sidebar / `#1b7d50` forest + `#8f6410` gold action) & deep moss dark (`#1b2821` / `#21362b` sidebar / `#69d69a` mint + `#e3b34e` ochre action).
- **Ocean**: Coastal mist light (`#f5f7f8` / `#e4ecf2` sidebar / `#2672af` blue + `#0a6f75` teal action) & deep navy dark (`#17212b` / `#1e2d3b` sidebar / `#70b9ee` sky + `#5bd0d6` aqua action).
- **Ember**: Warm parchment light (`#f9f7f5` / `#f3eae5` sidebar / `#ae552a` terracotta + `#b23535` crimson action) & espresso dark (`#291e1a` / `#39281f` sidebar / `#f09a64` amber + `#f78a7a` coral action).
- **Iris**: Soft lavender light (`#f8f7f9` / `#edeaf4` sidebar / `#7253b9` iris + `#a82c87` orchid action) & midnight violet dark (`#1d1929` / `#272139` sidebar / `#9d7df2` lavender + `#f099d8` rose action).
- **Custom & Community themes**: Authors can create/edit/duplicate/export themes directly (`CreateThemeDialog` with live preview) or install OSI-licensed VS Code themes from Open VSX (`/api/themes/openvsx/search` & `/api/themes/openvsx/import` with SHA-256 verification and ZIP-bomb guards) or local `.json`/JSONC files (`AddThemeDialog`). Custom themes persist under `papilot:custom-themes` and sync across devices via Settings Sync.

## 4. Component & Contrast Rules

- Always pair `background: var(--primary)` with `color: var(--primary-fg)` — never hardcode `#fff` — because dark themes like Grove (`#e3b34e`), Ocean (`#5bd0d6`), Ember (`#f78a7a`), and Iris (`#f099d8`) use bright luminous primary actions requiring dark foreground text (`contrastText()` uses the exact WCAG crossover relative luminance `0.179`).
- Switches use `var(--switch-on)` and `var(--switch-knob)`.
- Menus use `var(--menu-selection)` and `var(--menu-selection-fg)`.
- Run `npm run test:tokens` after any token or CSS update.

## 5. Motivated UI & Anti-AI-Smell Guardrails

Every box, badge, border, and line of copy must carry a real job — orienting the user, signaling a state change, or reducing real friction. If an element exists only to narrate what the interface already shows or to make a screen look "fuller", remove it:

1. **No self-narrating empty banners or tutorial walls**: When an empty state is already legible from zero counters, blank charts, or a visual preview, do not add a bordered prose banner explaining that nothing happened yet or that data will appear automatically. Reserve banners for errors, warnings, and blocking actions.
2. **Badges only for non-default or active states**: Do not place green `Ready` / `Active` / `Online` pills on healthy resting items. Use status pills only for actionable anomalies or in-flight work (`Missing`, `Incomplete`, `Checking…`, `Failed`, `Syncing…`, `Update available`). Healthy resting items show quiet factual metadata (version, path).
3. **No card inception**: Do not nest a filled status card inside a settings card just to announce a normal resting state (such as `Up to date`). Place quiet resting status inline with the heading or version, and expand a status block only when attention or action is required.
4. **No redundant, promotional, or leaky copy**:
   - Do not repeat a control's visible state (`Off by default` next to an off switch).
   - Do not write dictionary-definition subtitles (`Changelog` → `See what changed in each release`).
   - Do not stack overlapping marketing taglines inside an installed app.
   - Do not leak implementation or storage details (`saved in this browser`, `Zotero is never changed`) unless they change a user decision.
5. **No accent highlight on zero metrics**: Do not emphasize a `0` counter with primary/accent styling.
6. **No emoji as UI chrome**: Use the single-stroke icon set (`src/web/icons.tsx`) and brand marks (`src/web/brand-icon.tsx`) consistently; never use emoji as headings or control icons.
