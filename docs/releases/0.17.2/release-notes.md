# Papilot 0.17.2

Papilot **0.17.2** replaces MuPDF with a permissive PDF stack (**PDFium**, **hayro-svg** WASM, and **pdf-lib**), adds an on-demand **Lightweight Git** fallback for machines without system Git, speeds up Side-by-Side PDF reviews with background pre-compilation, and fixes `Cmd/Ctrl+Z` undo focus isolation across review decisions and annotations.

## How to update

- **Desktop 0.17.0 or 0.17.1** — Open **Settings → Updates** and choose **Update now**. Because the PDF engine and desktop environment chooser changed, Papilot downloads and verifies the full **0.17.2** installer directly in the app.
- **Desktop 0.16.0 or earlier** — Quit Papilot and install the matching **0.17.2** package from the [release assets](https://github.com/PapilotAI/papilot/releases/tag/v0.17.2). Your documents, tasks and settings stay in place.
- **Mac installers** — Download the DMG for [Apple Silicon](https://github.com/PapilotAI/papilot/releases/download/v0.17.2/Papilot-0.17.2-mac-arm64.dmg) or [Intel](https://github.com/PapilotAI/papilot/releases/download/v0.17.2/Papilot-0.17.2-mac-x64.dmg) and replace Papilot in Applications.
- **Package managers** — Update through Homebrew, WinGet, Scoop, APT or your AUR helper when the new package reaches your channel.
- **CLI or web server** — With Node.js 22.22 or newer, run `npm install -g papilot@0.17.2` and restart Papilot.
- **VS Code** — Update [Papilot Workspace](https://marketplace.visualstudio.com/items?itemName=PapilotAI.papilot-vscode) from the Marketplace.

## What's new in 0.17.2

### Permissive PDF review and export stack

- **PDFium + hayro-svg + pdf-lib.** Papilot now extracts text, computes paint and glyph diffs, renders vector SVG review strips, and exports annotated PDFs using `@embedpdf/pdfium`, `hayro-svg` WASM, and `pdf-lib`, removing `mupdf` and all GPL/AGPL runtime dependencies from the application. ([#473](https://github.com/PapilotAI/papilot/pull/473))
- **Exported note fonts.** Exported PDF notes render in TeX Gyre Pagella X and draw additional scripts—including Chinese, Japanese and Korean—from fonts installed on the Papilot host. ([#473](https://github.com/PapilotAI/papilot/pull/473))

### On-demand Lightweight Git

- **Zero-setup Git fallback.** When system Git is missing, download a verified Lightweight Git package (`dugite-native`) on demand from **Settings → Git** or the Windows desktop environment chooser, with live download progress, cancellation, CDN mirror fallback, live switching between System Git and Lightweight Git without restarting, and one-click removal. ([#472](https://github.com/PapilotAI/papilot/pull/472))

### Faster Side-by-Side review and cleaner workspace controls

- **Background PDF pre-compilation.** After a review round finishes, Papilot speculatively pre-compiles the complete before/after PDFs in the background (and reuses full baseline seeds on partial chapter builds) so opening **Side-by-Side** review does not wait for a cold build. ([#474](https://github.com/PapilotAI/papilot/pull/474))
- **Focus-scoped undo and redo.** Pressing `Cmd/Ctrl+Z` or `Cmd/Ctrl+Shift+Z` now acts strictly on the focused panel: undoing in Task Review reverses Accept/Reject decisions without accidentally undoing draft annotations, unrelated chat tabs or manuscript notes, and auto-advancing between changes no longer steals focus into Task Source. ([#475](https://github.com/PapilotAI/papilot/pull/475))
- **Sidebar and dialog polish.** Removed redundant horizontal dividers in the sidebar, moved **Files** to a dedicated folder button next to the document switcher, right-aligned the Manuscript note count, and refreshed modal dialogs and mobile bottom sheets. ([#471](https://github.com/PapilotAI/papilot/pull/471))

### Papilot Connect and online demo

- **Papilot Connect.** Free accounts now include one remote host computer by default (previously linked computers can still reconnect, and phones/browsers accessing a host do not count toward the limit), and online host computers can be removed directly with clean tunnel disconnect checks. ([#466](https://github.com/PapilotAI/papilot/pull/466), [#467](https://github.com/PapilotAI/papilot/pull/467))
- **Browser LaTeX demo.** The [online demo](https://papilot.ai/demo/) compiles the example LaTeX manuscript directly in the browser, warms up the compiler on desktop page load, and shows cold-start download progress on the compile button. ([#468](https://github.com/PapilotAI/papilot/pull/468), [#469](https://github.com/PapilotAI/papilot/pull/469), [#470](https://github.com/PapilotAI/papilot/pull/470))

## Known notes

- **Desktop runtime update:** Because 0.17.2 updates the PDF runtime dependencies and desktop Git chooser, upgrading from 0.17.0 or 0.17.1 downloads the full platform installer rather than the ~5 MB code layer.
- **Host fonts for CJK note export:** Characters outside Latin/TeX Gyre Pagella X in exported PDF notes rely on fonts installed on the host operating system.

[Full changelog](https://github.com/PapilotAI/papilot/blob/v0.17.2/CHANGELOG.md) · [Compare 0.17.1 to 0.17.2](https://github.com/PapilotAI/papilot/compare/v0.17.1...v0.17.2)
