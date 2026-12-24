# Papilot 0.18.0

Papilot **0.18.0** brings a **Built-in Desktop Browser** with academic identifier navigation, agent-oriented **Academic Readers**, institutional Library PDF import, and interactive webpage element picking; adds a global **Command Palette** (`⌘K` / `Ctrl+K`), custom & VS Code / Open VSX themes, follow-up message **Queue / Steer**, and a conversation timeline minimap; upgrades PDF annotations to standard **ISO 32000** export and round-trip import; and delivers LaTeX/Typst source autocomplete, Chat Search & Annotations, OpenAlex API key support, a redesigned agent/model picker with **Supervised** permissions, and true 1:1 two-column inline PDF reviews.

## How to update

- **Desktop 0.17.0–0.17.2** — Open **Settings → Updates** and choose **Update now**. Because 0.18.0 adds the Built-in Desktop Browser to the Electron shell, Papilot downloads and verifies the full **0.18.0** installer directly in the app.
- **Desktop 0.16.0 or earlier** — Quit Papilot and install the matching **0.18.0** package from the [release assets](https://github.com/PapilotAI/papilot/releases/tag/v0.18.0). Your documents, tasks, and settings stay in place.
- **Mac installers** — Download the DMG for [Apple Silicon](https://github.com/PapilotAI/papilot/releases/download/v0.18.0/Papilot-0.18.0-mac-arm64.dmg) or [Intel](https://github.com/PapilotAI/papilot/releases/download/v0.18.0/Papilot-0.18.0-mac-x64.dmg) and replace Papilot in Applications.
- **Package managers** — Update through Homebrew (`brew upgrade --cask PapilotAI/tap/papilot`), WinGet (`winget upgrade PapilotAI.Papilot`), Scoop (`scoop update papilot`), APT, or your AUR helper (`papilot-bin`) when the new package reaches your channel.
- **CLI or web server** — With Node.js 22.22 or newer, run `npm install -g papilot@0.18.0` and restart Papilot.
- **VS Code** — Update [Papilot Workspace](https://marketplace.visualstudio.com/items?itemName=PapilotAI.papilot-vscode) from the Marketplace.

## What's new in 0.18.0

### Built-in Desktop Browser & Academic Workflows

- **Top-level browser tabs & persistent institutional logins.** Open web pages directly in Papilot Desktop's workspace tab strip (dockable, splittable, and horizontally scrollable) with an academic shortcut start page (Google Scholar, arXiv, OpenReview, Semantic Scholar, IEEE Xplore, ACM DL). Institutional logins stay signed in across papers while each project keeps its own live tabs, and **Papilot Writer** can use the unified `browser` tool with instant manual takeover whenever you interact with the page. ([#491](https://github.com/PapilotAI/papilot/pull/491), [#501](https://github.com/PapilotAI/papilot/pull/501))
- **Academic identifier navigation & Academic Readers.** Type 16 academic identifier schemes directly into the address bar or agent tool (DOI, arXiv, OpenReview, IEEE, ACM, ACL Anthology, PubMed, PMC, Semantic Scholar, DBLP, bioRxiv/medRxiv, SSRN, HAL, Zenodo, ORCID). `academic_snapshot` extracts structured titles, authors, abstracts, sections, BibTeX, PDF links, peer reviews, and paywall/CAPTCHA signals across 11+ academic platforms. ([#492](https://github.com/PapilotAI/papilot/pull/492))
- **Institutional PDF import, Browser Resources & element picker.** Attach verified PDFs downloaded through authenticated institutional sessions straight to your paper's **Library** (**Find PDFs via Built-in Browser…**), clip structured **Browser Resources** (**Import reviews** for OpenReview/HotCRP rebuttals, **Send to paper**, and figure/region cards with modal preview), and hover or drag-select any webpage element or region with the interactive overlay picker or native right-click menu. ([#493](https://github.com/PapilotAI/papilot/pull/493))

### Command Palette, Design Language, Themes & Message Queue/Steer

- **Global Command Palette (`⌘K` / `Ctrl+K`).** Launch writing actions, skills, recent and archived tasks, documents, theme/appearance submenus, and Settings pages from anywhere in the workspace (including inside the embedded PDF review viewer), or prefix with `>` to filter actions only. ([#499](https://github.com/PapilotAI/papilot/pull/499))
- **Unified design language & custom / VS Code themes.** Refreshed the workspace, Settings, review viewer, and desktop environment dialog with a cohesive neutral-zinc and flat-cobalt system, compact 2-line sidebar cards, aligned provider brand icons, and a refined composer with `Enter` / `⌘/Ctrl+Enter` send-key support. Create custom color themes or import VS Code / Open VSX themes in **Settings → Appearance** with live preview and review-viewer sync. ([#498](https://github.com/PapilotAI/papilot/pull/498), [#500](https://github.com/PapilotAI/papilot/pull/500))
- **Follow-up message Queue & Steer + timeline minimap.** Queue or steer follow-up prompts while an agent turn is running (edit, reorder, send now, or delete items above the composer, and choose **Queue** or **Steer** in **Settings → General**), and jump across long conversations using the right-edge timeline minimap rail. ([#498](https://github.com/PapilotAI/papilot/pull/498))

### Agent Picker, Permissions & Chat Productivity

- **Redesigned agent/model picker & Settings → Agents.** Pick models faster with a left provider rail, synced favorites (`Cmd/Ctrl+1–9`), ranked cross-agent fuzzy search, a Thinking Level column, and a Speed + Permissions footer, backed by a full-bleed master-detail **Settings → Agents** page and readable ACP model slugs. Added a **Supervised** permission mode alongside **Auto**, **Workspace access**, and **Full access**. ([#488](https://github.com/PapilotAI/papilot/pull/488))
- **Chat Search, Chat Annotations, Code Copy & Input History.** Search the active chat with focus-scoped `⌘F` / `Ctrl+F`, select excerpts from any message to add structured **Chat Message Annotations** to your follow-up draft, copy Markdown code blocks with one click, and step through persisted composer prompt history with `ArrowUp` / `ArrowDown`. ([#481](https://github.com/PapilotAI/papilot/pull/481), [#483](https://github.com/PapilotAI/papilot/pull/483), [#484](https://github.com/PapilotAI/papilot/pull/484))

### Standard PDF Annotations, Reading, Library & Source Editing

- **Standard ISO 32000 PDF annotation export & import.** **Export PDF with notes** now writes standard PDF annotations (`/Highlight`, `/StrikeOut`, `/Square`, `/Text`, `/Popup`) without altering page dimensions or links, and **My notes → Import notes from PDF…** imports external and round-tripped annotations (including `/IRT` reply threads) back onto the manuscript with automatic quote extraction and SyncTeX anchoring. ([#487](https://github.com/PapilotAI/papilot/pull/487))
- **PDF jump history & wrapped citation previews.** Navigate Back/Forward across PDF jumps via toolbar buttons, `⌘[` / `⌘]` (macOS), `Alt+←` / `Alt+→`, and mouse side buttons. Hovering any fragment of a wrapped `hyperref` citation now highlights the complete citation, previews the cited bibliography entry cleanly, and offers an expandable **Context** view for citations, equations, and figures. ([#486](https://github.com/PapilotAI/papilot/pull/486), [#494](https://github.com/PapilotAI/papilot/pull/494))
- **OpenAlex API key & unified Settings → Library.** Opening **Library** stays read-only until you click **Find PDFs** (or per-work **Find PDF**). Configure an **OpenAlex API key** in the unified **Settings → Library** page to raise lookup limits and fall back to OpenAlex Content API cached open-access PDFs when publishers block direct downloads. ([#490](https://github.com/PapilotAI/papilot/pull/490))
- **LaTeX & Typst source autocomplete + compile any file.** Autocomplete `\cite` / `@key`, `\ref`, `\includegraphics`, `\input` / `\include`, `\begin` / `\end`, custom macros, and Typst `#` functions in the source editor; compile any repository `.tex` or `.typ` file directly from **Files** with automatic wrapper-root detection. ([#479](https://github.com/PapilotAI/papilot/pull/479), [#485](https://github.com/PapilotAI/papilot/pull/485))

### Two-Column Inline Review, Side-by-Side Review & Reliability

- **True 1:1 two-column inline review.** Single-column edits in two-column manuscripts now stay inside their own column track at true 1:1 PDF scale in proper left-then-right reading order while spanning titles, `figure*`, `table*`, and footers stay full-width. ([#497](https://github.com/PapilotAI/papilot/pull/497))
- **Unified workspace source inspection & Side-by-Side restoration.** Removed the legacy inline LaTeX card drawer so all non-binary source edits (including `figures/*.tex`, `.bib`, whole-file edits, CRLF, and historical rounds) open in the workspace CodeMirror editor; restored Side-by-Side PDF annotations, vector SVG pages, left rail tools (`Find in PDF`, `Crop margins`, `Anchors`), SyncTeX line resolution for review notes, and per-task speculative PDF pre-compilation queues. ([#478](https://github.com/PapilotAI/papilot/pull/478), [#480](https://github.com/PapilotAI/papilot/pull/480), [#495](https://github.com/PapilotAI/papilot/pull/495))
- **Sidebar & Windows reliability.** Moved active task status above the Papilot Connect computer switcher in the sidebar and retried transient Windows sharing violations during atomic file uploads/renames. ([#482](https://github.com/PapilotAI/papilot/pull/482), [#496](https://github.com/PapilotAI/papilot/pull/496))

## Known notes

- **Desktop runtime update:** Because 0.18.0 adds the Built-in Desktop Browser to the Electron shell, upgrading from 0.17.x downloads the full platform installer rather than the ~5 MB code layer.
- **Built-in Browser scope:** The Built-in Browser, interactive element/region capture, and native webpage context menus require the Electron desktop app; standalone web/server and WSL sessions omit desktop-only browser controls while still rendering existing Browser Resource cards in chat history.

## Thanks

Thank you to the community contributors who helped build Papilot 0.18.0:

- [@chengluyu](https://github.com/chengluyu) — built the desktop Built-in Browser, academic identifier navigation, agent-oriented Academic Readers, institutional Library PDF import, Browser Resources, and interactive element/region picker ([#491](https://github.com/PapilotAI/papilot/pull/491), [#492](https://github.com/PapilotAI/papilot/pull/492), [#493](https://github.com/PapilotAI/papilot/pull/493))
- [@jiangsy](https://github.com/jiangsy) — implemented wrapped PDF citation highlighting, single-entry bibliography previews, expandable link **Context**, and short same-page PDF Back/Forward navigation polish ([#494](https://github.com/PapilotAI/papilot/pull/494))

[Full changelog](https://github.com/PapilotAI/papilot/blob/v0.18.0/CHANGELOG.md) · [Compare 0.17.2 to 0.18.0](https://github.com/PapilotAI/papilot/compare/v0.17.2...v0.18.0)
