# Changelog

Notable changes to Papilot, newest first. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow [Semantic Versioning](https://semver.org/).

## [Unreleased]

### Added

- **Figure preview over MCP**: the remote and local MCP endpoint now offers `figure_preview`, returning PDF pages (with 1-based page selection, dpi, automatic downsampling and normalized crop) and project PNG, JPEG and SVG figures as MCP image content, or a page of the compiled manuscript PDF without naming build files. Paths stay inside the project, and errors name the failing step, cause and next action.

### Fixed

- **Desktop Local MCP port stays stable across restarts and upgrades**: the desktop listener keeps its saved Local MCP port preference. If another process already owns that port, Papilot leaves that process untouched, keeps the saved preference, starts on an OS-assigned port for this launch, and reports the configured-vs-active conflict with a next step in Settings → Connections and the log. The LAN port (`7275`) and ephemeral CLI RPC port remain separate.

## [0.18.0-beta.yu.16] - 2026-12-22

### Fixed

- **Selection actions over hyperlinks**: while the floating annotation buttons are up, PDF and document hyperlinks under them no longer take the click aimed at the buttons (the link layer is inert until the actions go away), the note layer sits higher, and the buttons keep a small invisible margin so clicks in the gap beside them cannot fall through to a citation or section link. The same guard covers HTML reading and comparison, and the comparison selection menu floats higher; ordinary link clicks work as before once no selection actions are showing.

## [0.18.0-beta.yu.15] - 2026-12-22

### Fixed

- **Startup no longer fans out all at once**: the server binds and answers before agent SDKs load, agents connect three at a time instead of every installed agent spawning its resident process and account/model/usage queries together, agent detection is asked once per process (Reconnect and Refresh still look again), and DeepSeek's Windows registry lookup runs asynchronously with its answer cached instead of blocking startup on a synchronous PowerShell spawn. Review refreshes after a restart skip finished and archived tasks and run two projects at a time, and HTML prewarming waits out the startup rush and converts one paper at a time server-wide, while opening HTML reading still converts at once.
- **HTML reading resized tables and figures**: a table or figure wrapped in `\resizebox`, `\scalebox` or `\rotatebox` converts to a box that reserves the size TeX measured and scales the content into it; at reading size the real table is far taller than that reservation, so it rendered on top of the surrounding paragraphs and a scaled figure could land outside the column. Resized tables and figures now take their natural size in the flow — wide tables scroll sideways — and a resized figure keeps its aspect ratio instead of being squashed by its inline height.

## [0.18.0-beta.yu.14] - 2026-12-22

### Fixed

- **HTML reading tables and vector figures**: a table wider than the reading column was centred with auto margins, so it overflowed on both sides and its left half could never be scrolled into view; wide tables now scroll from their left edge and narrow ones still centre. PDF/EPS figures convert to SVG `<object>` elements, which the sanitizer dropped entirely, so those figures never appeared; they now render as images through the asset route.

## [0.18.0-beta.yu.13] - 2026-12-21

### Added

- **HTML reading width**: HTML reading and HTML comparison now share one content-width preference — Narrow (44 rem), Balanced (64 rem), Full width, or any width from 16 to 120 rem. Set it in Settings → Reading, drag either edge of the manuscript (mouse, touch or arrow keys), or use the Fit width button for full width. Dragging previews live without reloading the document or repainting annotation marks, and the PDF layout is unchanged.
- **Remote MCP can resolve annotations**: `annotations_list` now shows unresolved notes by default, and after editing the paper to address a note the connector must call `annotation_resolve` so the note leaves the author's list. Resolving only marks the note handled — it never deletes it — and `annotation_unresolve` brings it back. Both need the note's current revision and are refused in read-only mode.

## [0.18.0-beta.yu.12] - 2026-12-21

### Changed

- **Approve remote MCP connectors inside Papilot**: a pending connector request now appears in Settings → MCP with its name and request time; entering the 6-digit code from its approval page approves it there with this computer's enrolled-device credential, and Reject cancels it. The operator CLI (`papilot connector approve <request-id>`) remains as an alternative. The Edge approval page now points at Settings first.

## [0.18.0-beta.yu.11] - 2026-12-21

### Changed

- **Remote MCP reaches all papers by default**: Settings → MCP now has an All papers option, on by default, so an approved remote session can list and work on every paper without checking each one. The workspace-roots whitelist is an optional restriction — turn All papers off and check a subset to limit the session. Papers with unsafe folders (HOME, secret paths, macOS TCC folders) stay excluded.

## [0.18.0-beta.yu.10] - 2026-12-21

### Changed

- **Remote MCP now replicates herdr-mcp's Cloudflare device registration**: OAuth lives on a Cloudflare Edge Worker (`edge/cloudflare/`, deploy it to your own account), this computer enrolls as a registered device through one-time pairing, and a new connector gets nothing until an enrolled device approves it with `papilot connector approve <request-id>` and the 6-digit code. Scope is the single `mcp`, access tokens last 24 hours, refresh tokens rotate for 30 days, connectors unused for 30 days are recycled with an audit record, and revocation is per connector or per client. The local endpoint no longer runs its own OAuth server: loopback and the single static bearer work only on this computer and only inside the workspace roots selected in Settings → MCP.

## [0.18.0-beta.yu.9] - 2026-12-21

### Changed

- **Remote MCP follows herdr-mcp**: outside connectors now authorize with OAuth 2.1 and dynamic client registration, and registration alone grants nothing — the connector shows a 6-digit code and the owner approves it in Settings → MCP, choosing the paper it may work on. Approved connectors are listed and revoked there, and one unused for 30 days is removed. A static token and loopback access work only from this computer.
- **Remote workspace tools**: an approved connector gets the paper folder as its workspace, like a local agent — `inspect`, `fs_read/list/grep/write/edit/patch/delete/mkdir/move`, `git`, and a terminal (`exec`, `exec_start/read/kill`) running in that folder, alongside the existing paper tools. File tools cannot leave the folder; absolute paths, `..` and escaping symlinks are refused.

## [0.18.0-beta.yu.8] - 2026-12-21

### Added

- **MCP settings**: Settings now has an MCP page with independent switches for the local MCP tools agents use during a task (on by default) and the remote MCP endpoint for outside models (off by default). Remote authorization is managed there too: create a token for one paper or all papers with a label, copy the endpoint addresses, and revoke tokens; a token is shown only once.

### Fixed

- The VS Code extension build ships pdf.js's own worker file, fixing PDFs never rendering in VS Code 1.119 webviews.

## [0.18.0-beta.yu.7] - 2026-12-20

### Fixed

- Chinese stored arguments such as `\abstracttitle{摘要}` no longer render as Latin-1 mojibake in HTML reading when the converter raw-loads a local ctex; existing conversions are repaired when served, no reconversion needed.

## [0.18.0-beta.yu.6] - 2026-12-19

### Added

- **HTML comparison mode**: the manuscript modes are now **PDF**, **HTML**, **PDF comparison** and **HTML comparison**. HTML reading stays clean; the HTML comparison mode shows uncommitted changes inline in the single HTML column with the change list open, to stage, unstage, or revert change by change with the same decisions as the PDF comparison.

## [0.18.0-beta.yu.5] - 2026-12-19

### Added

- **Decide uncommitted changes in the HTML reading view**: each change is shown inline in the HTML column with removed words struck through and added words highlighted; tapping a change opens the list to stage, unstage, or revert it, individually or all at once, through the same code path as the PDF comparison so both views always agree. The change list is computed from source alone, without compiling either PDF version.

## [0.18.0-beta.yu.4] - 2026-12-19

### Changed

- The manuscript preview watches the paper for edits made in other editors when the platform watcher is available and falls back to snapshot polling otherwise. Watched edits compile after a short debounce with a bounded maximum wait; a compile still running for an older tree is superseded when a newer tree is detected. The uncommitted-changes comparison pins one build date for both sides and reuses its dated builds on the same day, so date-dependent commands do not create false PDF differences; ordinary preview caches keep their existing undated keys.
- HTML reading conversion is prewarmed in the background when a paper opens, so switching to HTML view no longer waits for the first conversion.
- Scroll-fade masks are skipped on WebViews without standard `mask-image` support, fixing solid black blocks in Settings on older WebViews.

### Added

- **Copy notes as an AI prompt**: the note list header copies every unresolved note on the paper to the clipboard as one ready-to-paste prompt — page (or section and source anchor for HTML notes), quoted text, and the note or suggested change — in the interface language.

## [0.18.0-beta.yu.3] - 2026-12-18

### Fixed

- Privacy and delivery audit fixes: the Android launcher no longer ships a preset server address (and removes the old preset on upgrade), its file-download bridge only answers pages from servers you saved, the launcher is bilingual and can save an address that did not answer the health check; client geometry diagnostics are off unless `PAPILOT_CLIENT_DIAGNOSTICS=1`; local network access shows a plain-HTTP warning, locks pairing globally after repeated wrong codes, lists private addresses only, and is reachable without Connect; Git LFS fetch failures retry after a cooldown and `papilot doctor` sees LFS rules in subfolders; the HTML converter is part of the desktop shell fingerprint; remote MCP project listing no longer sends absolute paths.

## [0.18.0-beta.yu.2] - 2026-12-18

### Added

- **Remote MCP endpoint** (`POST /mcp`): cloud models can open a session (`npm run mcp`) and call Papilot tools over HTTP with a revocable session.
- **Custom task worktrees folder**: choose per-repository or a global default folder for task worktrees in Settings.
- **Hermes Agent** in the local ACP agent settings.
- **Local network access** in **Settings → Papilot Connect** (or **Settings → Local network access** when Connect is unavailable): turn it on to open Papilot from a phone or another computer on the same network, without a Connect account. The settings page lists this computer's private network addresses and a one-time pairing code (valid 10 minutes); each device pairs once and stays paired until you revoke it in Settings. The port defaults to 7275 and can be changed. Local network access is off by default, runs beside Papilot Connect, and its settings can only be changed from this computer. Traffic is plain HTTP, not encrypted, so only enable it on a network you trust; a paired device has full access to all your workspaces. Repeated wrong pairing codes lock pairing for a few minutes, and generating a new code does not reset that lockout.

### Fixed

- Papilot Desktop now bundles the pinned latexml-oxide converter, so HTML reading works out of the box without installing anything or setting environment variables.
- The review server falls back to a random port when its recorded port is refused (for example by a Windows reserved port range), instead of retrying the dead port.

## [0.18.0-beta.yu.1] - 2026-12-18

Personal beta combining legacy WebView compatibility, HTML reading mode, the Android shell/PWA, and Git LFS figure support on top of upstream main.

### Added

- Read LaTeX papers as a single reflowed HTML column with the new **HTML** manuscript mode, made for phones: adjustable text size, MathML formulas, sideways-scrolling wide equations and tables, and tap-to-enlarge figures. The host converts the source in the background with latexml-oxide and caches the result per source revision; Papilot Desktop bundles the pinned converter on supported platforms so HTML reading works out of the box, while other hosts install it so `latexml_oxide` is on PATH or set `PAPILOT_LATEXML_OXIDE`; the same note tools and cards work in HTML, and notes are shared with the PDF view.
- Install Papilot as an app on your phone: the workspace now ships a web app manifest and a service worker that caches only the static shell (never `/api/` data), and **Settings → About Papilot** offers **Install Papilot on your phone** when the browser allows it. Installation requires a secure context, so it works over Papilot Connect (HTTPS) or localhost, but not over plain HTTP on a LAN address, where Papilot keeps running as a normal web page.
- Open Papilot from an Android home-screen icon with the new Capacitor shell in `android/`: enter the server address once (private-network http or Connect https) and the app loads that server fullscreen in a WebView, with the Android back key, file picking, and downloads. The Papilot frontend is not bundled into the APK, so server updates need no new app build; see `android-shell/README.md`.
- Papers can store large figures with **Git LFS**: compilation, review, applying changes and Overleaf sync use the real figure content while Git history keeps only LFS pointers, and a missing git-lfs or undownloadable figure stops with an error naming the file instead of compiling a pointer. `papilot doctor --repo <folder>` checks the LFS setup. See [Large figures with Git LFS](docs/guide/git-and-history.md#large-figures-with-git-lfs).

### Added

- Install Papilot as an app on your phone: the workspace now ships a web app manifest and a service worker that caches only the static shell (never `/api/` data), and **Settings → About Papilot** offers **Install Papilot on your phone** when the browser allows it. Installation requires a secure context, so it works over Papilot Connect (HTTPS) or localhost, but not over plain HTTP on a LAN address, where Papilot keeps running as a normal web page.
- Open Papilot from an Android home-screen icon with the new Capacitor shell in `android/`: enter the server address once (private-network http or Connect https) and the app loads that server fullscreen in a WebView, with the Android back key, file picking, and downloads. The Papilot frontend is not bundled into the APK, so server updates need no new app build; see `android-shell/README.md`.

### Fixed

- Improve PDF reader compatibility with older Android WebViews (Chrome 117 and similar): shim the newer JavaScript APIs pdf.js 6 calls unguarded (`Promise.withResolvers`, `Iterator`, `URL.parse`, and friends), load pdf.js's legacy build, scope its stylesheet by selector prefix instead of the `@scope` rule those WebViews drop wholesale, and size pages in plain pixels where CSS `round()` is missing, so pages no longer collapse to zero height and note marks stay on their page. Automated checks simulate those missing browser features, including note creation, save, reopen and zoom geometry; they do not cover every older WebView on real devices. A dropped lazy chunk or a slow compile no longer white-screens the app, content-hashed assets are cached immutably while the app shell and fixed-name files are never cached, and phone readers always reopen fit-width instead of a trapped numeric zoom. ([#507](https://github.com/PapilotAI/papilot/pull/507))
- Make the reader's geometry diagnostics opt-in: reports are sent and accepted only when the server runs with `PAPILOT_CLIENT_DIAGNOSTICS=1`, keep only whitelisted viewport/page measurements under the normal CSRF check, rotate under a size cap, and are readable only from the same computer. ([#507](https://github.com/PapilotAI/papilot/pull/507))
- Read LaTeX papers as a single reflowed HTML column with the new **HTML** manuscript mode, made for phones: adjustable text size, MathML formulas, sideways-scrolling wide equations and tables, and tap-to-enlarge figures. The host converts the source in the background with latexml-oxide — starting when the paper opens, once its PDF build settles — and caches the result per source revision, so switching to HTML usually finds it ready instead of waiting for the converter; Papilot Desktop bundles the pinned converter on supported platforms so HTML reading works out of the box, while other hosts install it so `latexml_oxide` is on PATH or set `PAPILOT_LATEXML_OXIDE`. Annotate and review agent changes right in the HTML view: notes are shared with the PDF, word selections can highlight the marked words in both views when the match is unambiguous, and passages the converter does not stamp with source lines (such as bibliography entries) anchor approximately by quote instead. Uncommitted changes show inline in the HTML view — removed words struck through, added words highlighted under their passage — and can be staged or reverted there, individually or all at once, with the same decisions as the PDF comparison and without waiting for either version to compile.

## [0.18.0] - 2026-12-17

Browse academic publishers inside Papilot Desktop with a **Built-in Browser**, **Academic Readers**, institutional Library PDF import, and webpage element picking; navigate everywhere with the global **Command Palette** (`⌘K` / `Ctrl+K`); unify the workspace under a cohesive design language with custom / VS Code themes, a conversation timeline minimap, and follow-up message **Queue / Steer**; export and round-trip standard ISO 32000 PDF annotations; speed up writing with LaTeX/Typst autocomplete, focus-scoped Chat Search & Annotations, CLI composer history, OpenAlex API keys, a redesigned agent/model picker with **Supervised** permissions, and true 1:1 two-column inline PDF reviews. See the [release notes](docs/releases/0.18.0/release-notes.md) for update instructions.

### Added

- Browse academic portals and literature directly inside Papilot Desktop with a **Built-in Browser** ([#491](https://github.com/PapilotAI/papilot/pull/491), [#492](https://github.com/PapilotAI/papilot/pull/492), [#493](https://github.com/PapilotAI/papilot/pull/493), [#501](https://github.com/PapilotAI/papilot/pull/501)):
  - **Top-level browser tabs & persistent institutional logins**: open browser tabs directly in the workspace tab bar (horizontally scrollable and dockable/splittable with chat and source panels), keep a single persistent login session across papers while preserving per-project live tabs, start from an academic shortcut grid (Google Scholar, arXiv, OpenReview, Semantic Scholar, IEEE Xplore, ACM DL), and use the unified `browser` tool in **Papilot Writer** with instant manual takeover.
  - **Academic identifier navigation & Academic Readers**: enter 16 academic identifier schemes directly in the address bar or agent tool (DOI, arXiv, OpenReview, IEEE, ACM, ACL Anthology, PubMed, PMC, Semantic Scholar, DBLP, bioRxiv/medRxiv, SSRN, HAL, Zenodo, ORCID), and extract structured metadata, abstracts, sections, BibTeX, PDF links, peer reviews, and paywall/CAPTCHA signals across 11+ academic platforms via `academic_snapshot`.
  - **Institutional PDF import, Browser Resources & interactive picker**: import verified PDFs downloaded through authenticated institutional sessions straight into **Library** (**Find PDFs via Built-in Browser…**), clip structured **Browser Resources** (**Import reviews** for OpenReview/HotCRP rebuttals, **Send to paper**, and multimodal figure/region cards with `<dialog>` preview), hover or drag-select any webpage element/figure/region with the interactive overlay picker, and use native webpage right-click actions.
- Open the global **Command Palette** with `⌘K` (macOS) or `Ctrl+K` (Windows/Linux) from anywhere in the workspace (including the embedded PDF review viewer) to search and launch high-frequency writing actions, skills, recent and archived tasks, documents, theme/appearance submenus, and any Settings page, or prefix with `>` to filter actions only. ([#499](https://github.com/PapilotAI/papilot/pull/499))
- Queue or steer follow-up prompts while an agent turn is running: manage queued messages directly above the composer (edit, reorder, send now, or delete) and choose **Queue** or **Steer** follow-up behavior in **Settings → General**. ([#498](https://github.com/PapilotAI/papilot/pull/498))
- Create custom color themes and import VS Code / Open VSX themes in **Settings → Appearance**, with live preview and sync across the workspace and PDF review viewer. ([#498](https://github.com/PapilotAI/papilot/pull/498))
- Jump quickly between user turns in long conversations with a right-edge timeline minimap rail and hover preview popover. ([#498](https://github.com/PapilotAI/papilot/pull/498))
- Search inside the active conversation with focus-scoped **Chat Search** (`⌘F` / `Ctrl+F`), select any excerpt in user or assistant replies to add structured **Chat Message Annotations** to your follow-up draft, copy fenced Markdown code blocks in Chat with one click, and step through persisted CLI-style prompt history in composers with `ArrowUp` / `ArrowDown`. ([#481](https://github.com/PapilotAI/papilot/pull/481), [#483](https://github.com/PapilotAI/papilot/pull/483), [#484](https://github.com/PapilotAI/papilot/pull/484))
- Autocomplete LaTeX and Typst syntax in the CodeMirror source editor (both docked and pop-out windows): `\cite` / `@key` bibliography keys, `\ref` labels, `\includegraphics` figures, `\input` / `\include` files, `\begin` / `\end` environments, project macros, and Typst `#` functions. ([#485](https://github.com/PapilotAI/papilot/pull/485))
- Expand **Context** in a PDF link preview to scroll around a citation, equation, figure or other destination without moving the main document. A left arrow returns to the original position even for short same-page links. The right arrow appears only when you can go forward. ([#494](https://github.com/PapilotAI/papilot/pull/494))
- Navigate back and forward across PDF jumps (internal links, Contents outline, page entry, Find matches, anchors, notes, and source-to-PDF jumps) with toolbar buttons, `⌘[` / `⌘]` (macOS), `Alt+←` / `Alt+→`, and mouse Back/Forward side buttons across all PDF viewers. ([#486](https://github.com/PapilotAI/papilot/pull/486))
- Import standard ISO 32000 PDF annotations (highlights, underlines, strikeouts, regions, sticky notes, free text, and `/IRT` reply threads) from annotated PDFs back onto the manuscript via **My notes → Import notes from PDF…**, with automatic quote extraction, SyncTeX source anchoring, round-trip reply updates, and duplicate/page-range reporting. ([#487](https://github.com/PapilotAI/papilot/pull/487))
- Configure an **OpenAlex API key** in **Settings → Library** (showing daily remaining budget and reset time) to raise OpenAlex lookup limits and fall back to OpenAlex Content API cached open-access PDFs when publishers block direct downloads. ([#490](https://github.com/PapilotAI/papilot/pull/490))
- Compile any regular `.tex` or `.typ` file in the repository directly from **Files** and automatically detect wrapper or split LaTeX root documents. ([#479](https://github.com/PapilotAI/papilot/pull/479))

### Changed

- Unified the workspace, Settings, review viewer, and desktop environment dialog under a cohesive neutral-zinc and flat-cobalt design language (`docs/design-language.md`), with compact 2-line task cards and muted agent icons in the sidebar, aligned provider brand icons, an aligned 2-column **Papilot Writer** API key and **Custom API** form, a neutral monochrome tunnel meter in **Papilot Connect**, and a refined composer toolbar with circular send/stop actions and `Enter` / `⌘/Ctrl+Enter` send-key support. ([#498](https://github.com/PapilotAI/papilot/pull/498), [#500](https://github.com/PapilotAI/papilot/pull/500))
- Removed the legacy inline LaTeX source card (`SourceEditor` / `LatexInput`) from PDF review cards. Source inspection now routes all non-binary changes—including `.tex` files under `figures/`, whole-file edits, `.bib` files, CRLF files, and earlier rounds—to the workspace CodeMirror source panel across desktop, mobile (with a touch Save bar), and the interactive demo, while hiding unavailable source buttons in standalone viewer mode. ([#495](https://github.com/PapilotAI/papilot/pull/495))
- Opening **Library** now stays read-only and does not automatically fetch online PDFs or metadata; start lookups on demand with **Find PDFs** (or per-work **Find PDF**), while keeping **Ask an agent to find…** as a backup. **Settings → Zotero** is unified into a card-based **Settings → Library** page covering both OpenAlex and Zotero. ([#490](https://github.com/PapilotAI/papilot/pull/490))
- **Export PDF with notes** now writes standard ISO 32000 PDF annotations (translucent `/Highlight`, `/StrikeOut`, `/Square`, `/Text`, `/Popup`, and UTF-16BE `/Contents`) without altering page dimensions, text, links, or bookmarks. ([#487](https://github.com/PapilotAI/papilot/pull/487))
- Redesigned the composer model picker with a left provider rail, synced favorite models (`Cmd/Ctrl+1–9` shortcuts), ranked cross-agent fuzzy search, a dedicated Thinking Level column, and a bottom Speed + Permissions footer. ([#488](https://github.com/PapilotAI/papilot/pull/488))
- Expanded agent permissions with **Supervised** and **Auto** tiers alongside **Workspace access** and **Full access**, defaulting to **Auto** when available and otherwise **Full access**, while rejecting unavailable saved modes instead of silently escalating them. ([#488](https://github.com/PapilotAI/papilot/pull/488))
- Redesigned **Settings → Agents** with a full-bleed master-detail layout, grouped Favorites / All / Hidden model lists, inline favorite ordering, and readable ACP model slugs, removing the redundant Default model and Default reasoning effort rows from **Settings → General**. ([#488](https://github.com/PapilotAI/papilot/pull/488))
- Moved active task status above the Papilot Connect computer switcher in the sidebar and allowed short landscape sidebars to scroll cleanly. ([#482](https://github.com/PapilotAI/papilot/pull/482))

### Fixed

- Fixed inline full-paper review on two-column manuscripts: changes inside a column now expand strictly within their own column track at true 1:1 PDF scale without splitting the opposite column, reversing left-then-right reading order, or overlapping `Before`/`After` labels, while spanning titles, figures (`figure*`), tables (`table*`), and footers stay full-width. ([#497](https://github.com/PapilotAI/papilot/pull/497))
- Highlight a whole `hyperref` citation when hovering over its author or year, even across a line break. The preview stays clear of the highlight, hides the duplicate browser tooltip and focuses on the cited entry in single-column bibliographies. ([#494](https://github.com/PapilotAI/papilot/pull/494))
- Restored side-by-side PDF annotations and unchanged-slice marking, vector SVG page rendering in Side-by-Side review, left rail review tools (`Find in PDF`, `Crop margins`, `Anchors`), and SyncTeX LaTeX line resolution for review notes instead of page PNG attachments. ([#478](https://github.com/PapilotAI/papilot/pull/478))
- Scoped speculative side-by-side PDF compilation slots per task with 3-tier priority scheduling and incremental warm-up for pre-existing reviewing tasks so parallel tasks do not cancel each other's pre-builds. ([#480](https://github.com/PapilotAI/papilot/pull/480))
- Retried transient Windows sharing violations (`EPERM`, `EBUSY`, `EACCES`) on atomic repository file uploads and renames, and eliminated UI/test timing races. ([#496](https://github.com/PapilotAI/papilot/pull/496))

### Contributors

Thanks to [@chengluyu](https://github.com/chengluyu) for building the desktop Built-in Browser, academic identifier navigation, agent-oriented Academic Readers, institutional Library PDF import, Browser Resources, and interactive webpage element/region picker ([#491](https://github.com/PapilotAI/papilot/pull/491), [#492](https://github.com/PapilotAI/papilot/pull/492), [#493](https://github.com/PapilotAI/papilot/pull/493)); and [@jiangsy](https://github.com/jiangsy) for wrapped PDF citation highlighting, single-entry bibliography previews, expandable link **Context**, and PDF Back/Forward navigation polish ([#494](https://github.com/PapilotAI/papilot/pull/494)).

### Updates

Upgrading the desktop app from 0.17.x uses the full 0.18.0 desktop installer because the desktop shell changed to add the Built-in Browser (`desktop/browser/`, `desktop/main.ts`, `desktop/preload.cts`, and updated environment dialog styles). Desktop 0.17.0–0.17.2 can download and install 0.18.0 directly from **Settings → Updates**; earlier versions can install the matching 0.18.0 package from GitHub Releases or Homebrew, Scoop, WinGet, APT, or AUR. CLI/server installations update with `npm install -g papilot@0.18.0`.

## [0.17.2] - 2026-12-15

Switch the PDF review and export stack from MuPDF to permissive libraries (PDFium, hayro-svg, and pdf-lib), download an on-demand **Lightweight Git** fallback when system Git is missing, pre-compile Side-by-Side review PDFs in the background, scope `Cmd/Ctrl+Z` undo cleanly to the focused panel, and refine workspace navigation, Papilot Connect, and the browser LaTeX demo. See the [release notes](docs/releases/0.17.2/release-notes.md) for update instructions.

### Added

- Download a verified **Lightweight Git** fallback (`dugite-native`) on demand from **Settings → Git** (or the Windows desktop environment chooser) when system Git is missing, with live download progress, cancellation, CDN mirror fallback, live switching between System Git and Lightweight Git without restarting, and one-click removal. ([#472](https://github.com/PapilotAI/papilot/pull/472))
- Speculatively pre-compile complete before/after PDFs in the background after a review round publishes (and reuse full baseline seeds for partial chapter rounds) so switching to **Side-by-Side** review opens without waiting for a cold build. ([#474](https://github.com/PapilotAI/papilot/pull/474))
- The [online demo](https://papilot.ai/demo/) now compiles LaTeX in your browser, warms up the compiler on desktop page load, and shows cold-start TeX download progress on the compile button. Edit the example source, jump between the PDF and source, and inspect errors and the raw build log. ([#468](https://github.com/PapilotAI/papilot/pull/468), [#469](https://github.com/PapilotAI/papilot/pull/469), [#470](https://github.com/PapilotAI/papilot/pull/470))

### Changed

- Replace `mupdf` (AGPL-3.0-or-later) with `@embedpdf/pdfium`, `hayro-svg` WASM, and `pdf-lib` across PDF diffing, vector SVG review strips, and note export, removing all GPL/AGPL runtime dependencies from Papilot. Exported notes use TeX Gyre Pagella X and draw additional characters, including Chinese, Japanese and Korean, from fonts installed on the Papilot host. ([#473](https://github.com/PapilotAI/papilot/pull/473))
- Refined the workspace sidebar header, files menu trigger, and modal dialogs: removed redundant horizontal divider lines in the sidebar, moved the **Files** trigger to a dedicated folder button beside the document switcher, right-aligned the Manuscript note count, and updated dialogs with borderless headers, inset filled inputs, and flush mobile bottom sheets. ([#471](https://github.com/PapilotAI/papilot/pull/471))
- Papilot Connect now includes one remote host computer per account by default. Previously linked computers can still reconnect. Phones and browsers used to access a host do not count toward the limit. ([#466](https://github.com/PapilotAI/papilot/pull/466))

### Fixed

- Scope `Cmd/Ctrl+Z` and `Cmd/Ctrl+Shift+Z` undo/redo strictly to the focused panel so undoing inside Task Review reverses Accept/Reject decisions without leaking into draft annotations, unrelated chat tabs, or manuscript notes, and keep Task Source from stealing focus when auto-advancing between changes. ([#475](https://github.com/PapilotAI/papilot/pull/475))
- You can remove a computer from Papilot Connect while it is online. If tunnel cleanup fails, Papilot checks whether the computer is still linked before asking you to retry. ([#467](https://github.com/PapilotAI/papilot/pull/467))

### Updates

Upgrading the desktop app from 0.17.0 or 0.17.1 uses the full 0.17.2 desktop installer because the PDF runtime dependencies and desktop environment chooser changed. Desktop 0.17.0 and 0.17.1 can download and install 0.17.2 directly from **Settings → Updates**; earlier versions can install the matching 0.17.2 package from GitHub Releases or Homebrew, Scoop, WinGet, APT, or AUR. CLI/server installations update with `npm install -g papilot@0.17.2`.

## [0.17.1] - 2026-12-14

### Fixed

- Restoring a manuscript or task in a large project could leave the workspace visible but slow to respond to clicks. Papilot now lists project files only when you open **Files** and removes the rows when you close it. See the [release notes](docs/releases/0.17.1/release-notes.md) for update instructions.
- Opening or refreshing a workspace no longer waits for Papilot Connect to check the version of its remote access helper, `cloudflared`. In 0.17.0 a slow check could stall the workspace for several seconds even if you had never used Connect.

## [0.17.0] - 2026-12-14

Access your Papilot computers remotely and sync settings with **Papilot Connect**, write and review **Typst** and **Markdown** documents alongside LaTeX, upgrade the desktop app automatically in place across Windows, macOS and Linux, upload project files and folders directly in **Files**, start faster from the redesigned welcome screen, and rely on broad security, review-engine, and workspace stability fixes. See the [release notes](docs/releases/0.17.0/release-notes.md) for update instructions.

### Added

- Sign in with **Papilot Connect** in **Settings → Papilot Connect** to access your Papilot computers remotely and sync preferences across devices ([#435](https://github.com/PapilotAI/papilot/pull/435), [#449](https://github.com/PapilotAI/papilot/pull/449), [#455](https://github.com/PapilotAI/papilot/pull/455), [#459](https://github.com/PapilotAI/papilot/pull/459)):
  - **Remote access**: link a computer through a managed Cloudflare Tunnel (`cloudflared` bundled directly in desktop builds, with proxy-aware verified downloads on npm/CLI installs) authenticated with Ed25519 Relay JWTs and DPoP-bound sessions, track active tunnel usage against the per-account tunnel limit, and switch seamlessly between this computer and linked remote computers directly from the sidebar switcher without leaving the window.
  - **Settings Sync**: optionally sync workspace preferences (appearance, reading and review settings, quick notes, agent defaults, skills, memory, and activity statistics) across your signed-in devices with per-category toggles, automatic background sync, and manual sync controls.
  - **Account & security**: sign in via browser OAuth or Clerk, manage profile details, email addresses, connected accounts, and security settings directly inside Settings, and keep Connect disabled cleanly whenever Connect public configuration is unset or in hosted/playground modes.
  - **Headless servers & CLI**: run Papilot on headless Linux servers and SSH-only workstations with `papilot connect login|status|link|unlink|logout` (terminal OAuth device flow, automatic `cloudflared` setup, and persisted opt-in config in `~/.papilot/connect/config.json`), `papilot --headless` / `PAPILOT_HEADLESS=1` (auto-detected on displayless Linux hosts with built-in web folder browsing), and cross-platform `papilot service install|stop|restart|status|logs` (`systemd --user` on Linux alongside macOS `launchd`, integrated with `papilot doctor` and self-update restarts).
- Upgrade the desktop app directly inside Papilot across Windows, macOS and Linux when a release changes the desktop shell, with live download progress, cancellation, HTTP `Range` resume and exact SHA-256 verification from `desktop.json` (no rate-limited GitHub API calls). Compatible ~5 MB code-layer updates remain the fast path and now avoid false invalidations from packaging-only artwork and builder config. ([#432](https://github.com/PapilotAI/papilot/pull/432), [#447](https://github.com/PapilotAI/papilot/pull/447))
  - **Windows (`x64` and `arm64`, Native and WSL)**: registered per-user NSIS installs upgrade silently and reopen automatically once tasks and PDF builds finish; writable portable builds replace themselves and reopen automatically.
  - **macOS (`arm64` and `x64`)**: Developer ID-signed writable `.app` installs verify and swap atomically from the release `.zip` and reopen; unsigned or read-only installs download the exact `.dmg` directly inside Papilot and open it in Finder.
  - **Linux AppImage (`x64`)**: writable AppImage installs verify and replace themselves atomically before reopening.
  - **App menu & manual fallback**: **Papilot → Check for Updates…** opens **Settings → Updates** in place, and manual fallback links point straight to the matching platform installer file (with a secondary **Release notes** link) rather than the GitHub Releases page.
- Upload and manage project files directly inside the **Files** menu: upload single or multiple files, upload entire folders, or drag-and-drop files and folders into the document root or any subfolder (for example `figures/`) with no file size, count or type limits; create folders, rename/move or delete entries, preview images and PDFs inline, and open the folder locally with **Show in folder**. ([#431](https://github.com/PapilotAI/papilot/pull/431))
- Open and compile **Typst** documents with instant live PDF preview as you edit, or create one directly from **Typst Universe** in **New document → Templates** by switching the format selector from **LaTeX** (default) to **Typst**. Papilot finds the root `.typ` file, compiles it with the `typst` command you install, lists Typst's errors and warnings with their file and line, maps the PDF back to the source by matching printed and source text, parses Typst headings (`=`, `==`, `#heading(...)`) across `#include`d files for section-grouped PDF reviews and **Papilot Writer** outlines/reference lookups, and tracks `#bibliography(...)` (`.bib` and Hayagriva `.yml`/`.yaml`) with `@key` / `#cite(...)` citations in the **Library**, evidence marks and review bibliography checks. LaTeX-only skills and Overleaf sync are hidden for Typst documents. See [Typst documents](docs/guide/papers-and-templates.md#typst-documents). ([#422](https://github.com/PapilotAI/papilot/issues/422), [#424](https://github.com/PapilotAI/papilot/pull/424), [#430](https://github.com/PapilotAI/papilot/pull/430), [#446](https://github.com/PapilotAI/papilot/pull/446))
- Open a single **Markdown** file as a document, without adding Git or other files to its folder. Papilot keeps a versioned copy in step with your file, shows the document as a live-updated formatted page with switchable reading styles (**Paper**, **GitHub**, and **HotCRP** rebuttal style with live word/character counts) and widths (**Narrow**, **Standard**, **Wide**, **Full width**), math, local images, click-to-source, page annotations (reanchored across edits and sendable to agents) and clean print-to-PDF output, and reviews agent edits as formatted passages before and after with changed words and inline formatting marked; applying a task writes your file. See [Markdown documents](docs/guide/papers-and-templates.md#markdown-documents). ([#424](https://github.com/PapilotAI/papilot/pull/424), [#446](https://github.com/PapilotAI/papilot/pull/446))
- Redesign the empty workspace welcome screen into a two-column **Start** and **Connect & sync** hub with direct shortcuts for **New document**, **Templates**, **Import or open**, **Example project**, **Papilot Connect**, and **Sync with Overleaf**. ([#458](https://github.com/PapilotAI/papilot/pull/458))
- Broaden user-facing workspace, website, and guide terminology from **paper** to **document** so LaTeX, Typst, and Markdown documents feel first-class throughout Papilot. ([#424](https://github.com/PapilotAI/papilot/pull/424))

### Changed

- Open task chats in a single italic preview tab (like an editor's preview tab) instead of adding a permanent tab on every sidebar click. Switching tasks replaces the preview tab in place; double-clicking the tab, dragging or splitting it, choosing **Keep open** from its context menu, or interacting with the chat promotes it so later tasks open beside it. Right-clicking any tab also offers **Close** and **Close other tabs**, and unpromoted preview tabs are not accumulated across browser reloads. ([#454](https://github.com/PapilotAI/papilot/pull/454))
- Default new editing tasks to each agent's native **Auto** permission mode when supported (such as **Claude**, **Grok**, and ACP agents advertising `auto`), and otherwise **Full access** when offered, while keeping per-agent permission choices and read-only `/ai-review` / helper turns unchanged. ([#431](https://github.com/PapilotAI/papilot/pull/431))
- Remove artificial file size, count, and draft-quota limits across chat attachments (streaming uploads to disk and falling back to on-disk paths when an image exceeds vision API payload limits), archive imports, and the source editor; allow **Papilot Writer** to read, list, and search external folders and symlinks on the machine and copy external files into the task worktree with `copy_file`, and allow **Antigravity** to read all attached file types in workspace mode. ([#431](https://github.com/PapilotAI/papilot/pull/431))
- Flatten **Settings → Collaboration** cards, align the Windows environment setup window with Papilot's main design system, show queued task tabs with a static amber indicator instead of pulsing, and remove internal protocol/implementation phrasing from user-facing descriptions. ([#433](https://github.com/PapilotAI/papilot/pull/433))

### Fixed

- Associate manuscript annotations reliably with the review changes that resolve them across LaTeX, Markdown, Typst, and bibliography files (including cross-file edits, deletions, and multi-round follow-ups), and surface linked annotations in Side-by-Side review with a toolbar toggle and compact popover. ([#456](https://github.com/PapilotAI/papilot/pull/456))
- Fix review engine and Git state reliability across revert, merge conflicts, index updates, and build coalescing; preserve UTF-8 BOM offsets across review diffs and source edits; and fix workspace pop-out editor, source draft persistence, tab focus, compile polling, and cross-project race issues. ([#439](https://github.com/PapilotAI/papilot/pull/439), [#448](https://github.com/PapilotAI/papilot/pull/448), [#452](https://github.com/PapilotAI/papilot/pull/452))
- Harden server, file, archive, and tool boundaries: block external symlink reads in raw repository file downloads, enforce streaming decompression bounds on remote and template archives, bound Fastify body limits while streaming library PDF uploads, harden Writer `read_webpage` against SSRF and unbounded responses, resolve dangling symlinks in Writer worktree checks, block Windows `.git` aliases and short names in project paths, guard `git push` against leading-dash remotes/branches, terminate `osascript` options in the macOS folder picker, and update 22 minor/patch dependencies. ([#429](https://github.com/PapilotAI/papilot/pull/429), [#436](https://github.com/PapilotAI/papilot/pull/436), [#437](https://github.com/PapilotAI/papilot/pull/437), [#438](https://github.com/PapilotAI/papilot/pull/438), [#441](https://github.com/PapilotAI/papilot/pull/441), [#442](https://github.com/PapilotAI/papilot/pull/442), [#444](https://github.com/PapilotAI/papilot/pull/444), [#450](https://github.com/PapilotAI/papilot/pull/450), [#451](https://github.com/PapilotAI/papilot/pull/451))
- Fix Typst and Markdown document lifecycle, parsing, annotation anchoring, and preview edge cases, and keep `pdfBefore` lazy in VS Code review asset mapping. ([#440](https://github.com/PapilotAI/papilot/pull/440), [#446](https://github.com/PapilotAI/papilot/pull/446))
- Keep the New document dialog open when a text selection ends outside it, and update the folder browser as the author types a path. ([#427](https://github.com/PapilotAI/papilot/pull/427))
- Restart an idle Codex process when refreshing **Settings → Agents → Codex** (or reconnecting) so newly upgraded Codex CLIs and updated model catalogs appear without restarting Papilot, while leaving active turns and helpers uninterrupted; stop `papilot service install` from freezing an auto-detected `PAPILOT_CODEX_BIN` and keep checkout `node_modules/.bin` behind host `PATH` and Homebrew in background services. ([#453](https://github.com/PapilotAI/papilot/pull/453))
- Let **Comment** in the side-by-side review add an overall comment on the selected change to the chat draft, with the change's place and text, instead of doing nothing. ([#445](https://github.com/PapilotAI/papilot/pull/445))
- Link papers to Overleaf servers that refuse overlapping document joins with `joinLeaveEpoch mismatch`, and guard Overleaf live sync events against case-insensitive path collisions. Papilot still opens several documents at once, and on such a server opens the rest one at a time. ([#421](https://github.com/PapilotAI/papilot/issues/421), [#423](https://github.com/PapilotAI/papilot/pull/423), [#443](https://github.com/PapilotAI/papilot/pull/443))
- Load **Antigravity** models from the CLI's structured catalog. Retry a transient catalog timeout once, give `papilot doctor` more time for the lookup, and report an empty catalog as a connection error. ([#434](https://github.com/PapilotAI/papilot/pull/434))

### Contributors

Thanks to [@chengluyu](https://github.com/chengluyu) for extensive security hardening, review-engine, Git state, Typst/Markdown, desktop auto-update, Overleaf, VS Code, and workspace race fixes ([#436](https://github.com/PapilotAI/papilot/pull/436), [#437](https://github.com/PapilotAI/papilot/pull/437), [#438](https://github.com/PapilotAI/papilot/pull/438), [#439](https://github.com/PapilotAI/papilot/pull/439), [#440](https://github.com/PapilotAI/papilot/pull/440), [#441](https://github.com/PapilotAI/papilot/pull/441), [#442](https://github.com/PapilotAI/papilot/pull/442), [#443](https://github.com/PapilotAI/papilot/pull/443), [#444](https://github.com/PapilotAI/papilot/pull/444), [#446](https://github.com/PapilotAI/papilot/pull/446), [#447](https://github.com/PapilotAI/papilot/pull/447), [#448](https://github.com/PapilotAI/papilot/pull/448), [#450](https://github.com/PapilotAI/papilot/pull/450), [#451](https://github.com/PapilotAI/papilot/pull/451), [#452](https://github.com/PapilotAI/papilot/pull/452)); [@jiangsy](https://github.com/jiangsy) for sequential Overleaf document joins ([#423](https://github.com/PapilotAI/papilot/pull/423)) and Side-by-Side review comments ([#445](https://github.com/PapilotAI/papilot/pull/445)); [@YJW2000](https://github.com/YJW2000) for resilient Antigravity model discovery ([#434](https://github.com/PapilotAI/papilot/pull/434)) and the initial Windows in-app installer update proposal ([#343](https://github.com/PapilotAI/papilot/pull/343)); [@Mornedusk](https://github.com/Mornedusk) for keeping the New document folder browser in sync with typed paths ([#427](https://github.com/PapilotAI/papilot/pull/427)) and portable Windows test fixtures ([#428](https://github.com/PapilotAI/papilot/pull/428)); [@measureer](https://github.com/measureer) for reporting Overleaf `joinLeaveEpoch mismatch` sync failures ([#421](https://github.com/PapilotAI/papilot/issues/421)); and [@hexinzgca](https://github.com/hexinzgca) for requesting Typst document support ([#422](https://github.com/PapilotAI/papilot/issues/422)).

### Updates

Upgrading the desktop app from 0.16.0 requires a new 0.17.0 desktop installer/package because the desktop shell changed (`desktop/desktop-update.ts`, `desktop/main.ts`, `desktop/wsl.ts`, bundled `cloudflared`, and updated dependencies). Starting with 0.17.0, future desktop shell upgrades can download and install directly inside Papilot across Windows, macOS, and Linux AppImage. Download the matching 0.17.0 release asset, open the release link from **Settings → Updates**, or update through Homebrew, Scoop, WinGet, APT, or AUR; your existing documents, tasks, and settings remain intact. CLI/server installations update with `npm install -g papilot@0.17.0`.

## [0.16.0] - 2026-12-10

Arrange workspace panels into draggable tab groups and detached windows, compare any saved version with your current manuscript PDF, discover and test custom Writer APIs or connect directly to MiniMax (`minimax.io` / `minimax.cn`), install native Windows ARM64 desktop builds, and rely on faster SyncTeX jumps, `\import` PDF diffs, and signed Git commits. See the [release notes](docs/releases/0.16.0/release-notes.md) for update instructions.

### Added

- Arrange the side panels like an editor's tabs ([#336](https://github.com/PapilotAI/papilot/issues/336), [#384](https://github.com/PapilotAI/papilot/issues/384), [#372](https://github.com/PapilotAI/papilot/pull/372), [#391](https://github.com/PapilotAI/papilot/pull/391), [#406](https://github.com/PapilotAI/papilot/pull/406)): New task, the source editor and task chats are tabs in groups around the PDF or a task's review. Starting a task opens its chat beside New task, so its answer shows with the source one tab away; each task opened from the list adds its chat as a tab, and tabs narrow, then scroll, when they no longer fit. Drag a tab onto another group, onto a group's lower part to split it, near the page's left, right or bottom edge to dock it in a group of its own, or onto the page to float it; the position button at the end of each group's tabs docks it on the right, left or bottom, floats it, fills the window with it, opens it in a window of its own for another display, or moves a tab to a new group. **Hide panels** gives the page the whole area. Groups remember their place and sizes in this browser, and **Reset panel layout** restores one group on the right. In the desktop app a floating group is a window of its own, which moves anywhere and reopens where it was last closed and at the interface size.
- Edit LaTeX on another display: **Open in a new window** on the source editor's tab moves the editor, with its unsaved text, undo history and a task's review cards, into a window of its own. Saving there compiles as usual, and **Move back here**, or closing the window, returns it to its tab. ([#372](https://github.com/PapilotAI/papilot/pull/372))
- Compare a saved version with the current draft from **Version history**. The two PDFs highlight changed passages and figures, including uncommitted edits. Each PDF shows a warning if LaTeX produced it with errors. Notes added to the current draft are available for manuscript tasks. Closing the comparison cancels its PDF work. ([#379](https://github.com/PapilotAI/papilot/issues/379), [#397](https://github.com/PapilotAI/papilot/pull/397))
- Connect **Papilot Writer** directly to **MiniMax (`minimax.io`)** and **MiniMax (`minimax.cn`)** in **Settings → Agents → Papilot Writer**, discovering regional models from `/v1/models` and routing M3+ models through MiniMax's native OpenAI Chat Completions endpoint with 1M context, image input and reasoning effort controls. ([#419](https://github.com/PapilotAI/papilot/pull/419))
- Fetch available models and test a selected model in Writer's Custom API settings. Choose OpenAI Chat Completions, OpenAI Responses, Anthropic Messages or Google Gemini. Custom models can use advertised or manually entered token limits and a default reasoning effort. Retyping an equivalent endpoint URL preserves those settings. Custom requests honor the server's proxy and trusted CA settings. ([#395](https://github.com/PapilotAI/papilot/pull/395))
- Publish native **Windows ARM64** desktop installers (`Papilot-VERSION-win-arm64.exe` and `Papilot-VERSION-win-arm64-portable.exe`) and WinGet ARM64 manifest entries, built and smoke-tested on native `windows-11-arm` CI runners. ([#408](https://github.com/PapilotAI/papilot/issues/408), [#416](https://github.com/PapilotAI/papilot/pull/416))
- Refresh connected agents' model catalogs on demand in **Settings → Agents** (and on reconnect) without losing the cached model list if a probe fails, and recover from failed conversation steps with **Retry** and **Refresh** actions directly on the step error card. ([#376](https://github.com/PapilotAI/papilot/pull/376))
- Add self-hosted managed web host options for an agent allowlist, single-paper mode, simplified single-agent chrome, and faster startup. ([#370](https://github.com/PapilotAI/papilot/pull/370), [#373](https://github.com/PapilotAI/papilot/pull/373))

### Changed

- A task's **Review**, **Split** and **Chat** switch on the desktop is replaced by **Hide panels** in the review toolbar and **Fill the window** in the chat's group menu; choosing the open task again in the list brings back a closed chat. Phones keep their **Review** and **Chat** tabs. ([#391](https://github.com/PapilotAI/papilot/pull/391))

### Fixed

- Honor `commit.gpgsign=true` when creating restore, task-delivery, and GitHub snapshot commits, and surface commit-signing errors during Git sync instead of reporting a zero-conflict merge. ([#417](https://github.com/PapilotAI/papilot/pull/417))
- Keep signed commits readable in the Git panel and **Version history** when Git is configured to display signature verification in logs. ([#411](https://github.com/PapilotAI/papilot/pull/411))
- **Edit source (`E`)** opens the clicked passage in the editor promptly on long manuscripts. The editor no longer waits while the passage is marked on the page, and repeated jumps within one build reuse its SyncTeX data instead of parsing it again. ([#414](https://github.com/PapilotAI/papilot/issues/414), [#415](https://github.com/PapilotAI/papilot/pull/415))
- In the desktop app, **⌘W** / **Ctrl+W** closes the active chat or source tab before the window, including in detached tab groups. **⌘⇧W** / **Ctrl+Shift+W** closes the focused window. Source drafts are kept. ([#399](https://github.com/PapilotAI/papilot/issues/399), [#400](https://github.com/PapilotAI/papilot/pull/400))
- Show typeset review changes for LaTeX files loaded with `\import{directory}{file}`. ([#380](https://github.com/PapilotAI/papilot/pull/380))
- Fix **Edit source (`E`)**, source-to-PDF navigation, build problem placement, and TeX log attribution on Windows when project folders or filenames contain non-ASCII characters under legacy ANSI code pages (such as Simplified Chinese CP936/GBK), including byte sequences that also decode as valid UTF-8. ([#375](https://github.com/PapilotAI/papilot/issues/375), [#378](https://github.com/PapilotAI/papilot/pull/378))
- Let Antigravity read the current AI review's PDF on the first turn and when continuing, including after moving the paper. When a tool needs approval during AI review, Papilot reports the permission error. ([#374](https://github.com/PapilotAI/papilot/issues/374), [#377](https://github.com/PapilotAI/papilot/pull/377))
- Saving a task's LaTeX file, or committing a file open in the source editor, no longer occasionally stops the editor with “Field is not present in this state”. The bars beside changed lines and their marks along the scrollbar now stay in place and follow the new text they compare with. ([#371](https://github.com/PapilotAI/papilot/pull/371))
- Harden CI dependency supply-chain checks and upgrade `cross-spawn` to `7.1.2` (addressing Windows command injection advisories) along with `@fastify/static` and `glob`. ([#382](https://github.com/PapilotAI/papilot/pull/382), [#385](https://github.com/PapilotAI/papilot/pull/385), [#387](https://github.com/PapilotAI/papilot/pull/387), [#389](https://github.com/PapilotAI/papilot/pull/389), [#392](https://github.com/PapilotAI/papilot/pull/392), [#401](https://github.com/PapilotAI/papilot/pull/401), [#402](https://github.com/PapilotAI/papilot/pull/402), [#403](https://github.com/PapilotAI/papilot/pull/403))

### Contributors

Thanks to [@jiangsy](https://github.com/jiangsy) for dockable/floating workspace panels ([#372](https://github.com/PapilotAI/papilot/pull/372)), side-panel tab groups ([#391](https://github.com/PapilotAI/papilot/pull/391)), tab-closing shortcuts ([#400](https://github.com/PapilotAI/papilot/pull/400)), faster PDF-to-source jumps ([#415](https://github.com/PapilotAI/papilot/pull/415)), and source-editor change bar stability ([#371](https://github.com/PapilotAI/papilot/pull/371)); [@Zhong0118](https://github.com/Zhong0118) for saved-version vs. current-draft PDF comparison ([#397](https://github.com/PapilotAI/papilot/pull/397)) and Writer Custom API discovery, configuration, and connection testing ([#395](https://github.com/PapilotAI/papilot/pull/395)); [@octo-patch](https://github.com/octo-patch) for regional MiniMax integration in Papilot Writer ([#419](https://github.com/PapilotAI/papilot/pull/419)); [@iyuzhang](https://github.com/iyuzhang) for keeping signed Git commits readable in the Git panel and Version history ([#411](https://github.com/PapilotAI/papilot/pull/411)); [@Sigewinne-330](https://github.com/Sigewinne-330) for rendering PDF diffs across LaTeX `\import` files ([#380](https://github.com/PapilotAI/papilot/pull/380)); [@marslicy](https://github.com/marslicy) for requesting native Windows ARM64 releases ([#408](https://github.com/PapilotAI/papilot/issues/408)); [@Zi-Shen](https://github.com/Zi-Shen) for reporting slow PDF-to-source jumps on long manuscripts ([#414](https://github.com/PapilotAI/papilot/issues/414)); [@choucaicai](https://github.com/choucaicai) for requesting side-panel tabs and tab-first `⌘W` closing ([#384](https://github.com/PapilotAI/papilot/issues/384), [#399](https://github.com/PapilotAI/papilot/issues/399)); [@xiang1234-bit](https://github.com/xiang1234-bit) for reporting Windows non-ASCII SyncTeX lookup and Antigravity AI-review PDF access issues ([#374](https://github.com/PapilotAI/papilot/issues/374), [#375](https://github.com/PapilotAI/papilot/issues/375)); and [@b-burton](https://github.com/b-burton) for requesting movable/left-docked manuscript editor panes ([#336](https://github.com/PapilotAI/papilot/issues/336)).

## [0.15.0] - 2026-11-28

Manage cited PDFs and check claims in the new Library, compare whole review pages side by side, use Papilot directly inside VS Code, orchestrate any connected agents in Collaboration Mode v2, install via Homebrew, Scoop, WinGet, and signed APT, and browse the new searchable documentation site. See the [release notes](docs/releases/0.15.0/release-notes.md) for update instructions.

### Added

- Compare a task's changes **side by side**, as in Draftable's comparison export: the new two-page button in the review toolbar shows the old version's whole pages beside the new version's, paired by their content with blank pages where one version has more, removed words in red and added words in green. A bar between the pages marks each change with its number; selecting it shades the change's lines on both pages and opens its decisions, copy reference and LaTeX source. The page, contents, zoom and find controls work as in the full PDF, and switching layouts keeps your page. The review remembers the choice; narrow windows keep the stacked layout. Thanks to [@CatIIIIIIII](https://github.com/CatIIIIIIII) for proposing a side-by-side review in [#40](https://github.com/PapilotAI/papilot/pull/40). ([#358](https://github.com/PapilotAI/papilot/pull/358))
- Use **ChatGPT Pro (web)** manually inside standard Papilot tasks via **Settings → Experiments**. Send PDF annotations from the Manuscript like any other agent, copy the prepared prompt (or sync a non-destructive task snapshot branch to your paper's GitHub remote for full-repository context through ChatGPT Pro's GitHub connector), paste any free-form reply back into the same chat, and choose a local agent, model and reasoning effort to apply edits and build the PDF comparison. ([#359](https://github.com/PapilotAI/papilot/pull/359))
- Use Papilot in VS Code 1.96.4 or later with native LaTeX editors, a separate conversation sidebar, PDF and review tabs, compilation diagnostics, and Git staging. Open conversation attachments and page thumbnails in editor tabs. The extension discovers multiple papers in workspace repositories and bundles the shared Papilot runtime and Node.js. Install it from the [VS Code Marketplace](https://marketplace.visualstudio.com/items?itemName=PapilotAI.papilot-vscode), or see [the extension guide](vscode/README.md). ([#67](https://github.com/PapilotAI/papilot/issues/67), [#193](https://github.com/PapilotAI/papilot/pull/193), [#362](https://github.com/PapilotAI/papilot/pull/362), [#363](https://github.com/PapilotAI/papilot/pull/363), [#365](https://github.com/PapilotAI/papilot/pull/365))
- Distribute desktop builds through official package managers: macOS **Homebrew** tap (`PapilotAI/tap`), Windows **Scoop** bucket (`PapilotAI/scoop-bucket`), **WinGet** (`PapilotAI.Papilot`) manifest automation, and a live self-hosted signed Debian/Ubuntu **APT** repository (`https://papilot.ai/apt`), with a package-manager install selector in the README. ([#339](https://github.com/PapilotAI/papilot/issues/339), [#360](https://github.com/PapilotAI/papilot/pull/360), [#361](https://github.com/PapilotAI/papilot/pull/361))
- Build a searchable bilingual user documentation site at `/guide/` and `/zh-CN/guide/` with 5 structured sections (13 focused guides), persistent sidebar navigation, instant `⌘K` search, and live version/agent counts synced from source; streamline `docs/guide.md` and `docs/guide.zh-CN.md` into anchor-preserving hubs and move developer internals to [docs/development.md](docs/development.md). ([#258](https://github.com/PapilotAI/papilot/issues/258), [#368](https://github.com/PapilotAI/papilot/pull/368))
- Add opt-in self-hosted deployment helpers: `GET /api/health?busy=1` (`computing` / `waitingForUser`) for supervisors and idle-sleep scripts, shared frontend/review route classifiers, path-independent preview cache keys with variable-length SyncTeX relocation, and an environment-configured unified model gateway provider for Papilot Writer. ([#366](https://github.com/PapilotAI/papilot/pull/366))
- Choose **Ultrafast** in the Codex model picker when your account and model offer it. Papilot remembers the selected speed per model and marks Fast with one lightning bolt and Ultrafast with two. ([#351](https://github.com/PapilotAI/papilot/pull/351))
- Choose **ZCode** for manuscript tasks. Papilot uses your local ZCode CLI and its default model, streams replies and tool activity, and resumes the same conversation on follow-up turns. ([#338](https://github.com/PapilotAI/papilot/issues/338), [#348](https://github.com/PapilotAI/papilot/pull/348))
- Use a third-party OpenAI-compatible Chat Completions API with **Settings → Runtime → Agents → Papilot Writer → Custom API**. Save the provider's base URL, model ID and API key, then choose that model for a task. ([#338](https://github.com/PapilotAI/papilot/issues/338), [#342](https://github.com/PapilotAI/papilot/pull/342))
- Set the LaTeX source editor's font size on its own with **Editor font size** in **Settings → Appearance** (10–24 px). The PDF and the rest of the interface keep their size, and the choice is remembered in this browser. ([#345](https://github.com/PapilotAI/papilot/issues/345), [#347](https://github.com/PapilotAI/papilot/pull/347))
- Choose an **Interface size** from 100% to 200% in **Settings → Appearance** in the desktop app. It zooms text, controls, the editor, PDF and review viewer together, follows **View → Zoom In / Zoom Out / Actual Size**, and is restored after a restart. Browsers keep using their own page zoom. ([#314](https://github.com/PapilotAI/papilot/issues/314), [#335](https://github.com/PapilotAI/papilot/pull/335))
- Keep a PDF for every cited work in the new **Library** (**Research Tools → Library**), which replaces **Reference check**. PDFs come from your local Zotero library (matched by citation key, DOI, arXiv identifier or title, and read where Zotero keeps them), from arXiv and open-access copies listed by OpenAlex, or from PDFs you drop on the library or on an entry. Copies found by DOI or title are kept only when their first pages show the entry's DOI or full title. Works without an open copy link to their publisher page. With online lookups on, the library checks entries and looks for missing PDFs as soon as it opens, where **Reference check** waited for **Check online**. PDFs are stored once for all papers in Papilot's data folder, never in the paper's repository. The bibliography's problems, online record checks and **Ask an agent to look into** remain in the library. ([#337](https://github.com/PapilotAI/papilot/pull/337))
- Check whether the works a paper cites say what it says of them with a citation check, a task of its own started from **Check** in the Library with the quick model; its page checks again with another model. For each citing sentence, Papilot picks the passages of the cited work's PDF that share its words and asks the model for a verdict (supported, partly supported, not supported, cannot tell) with its reason and the lines that show it; Papilot quotes those lines from the PDF itself, and a quote opens the PDF there. The check's page shows its progress, then what needs you first; **Check again** runs it once more and deleting it takes its findings with it. The Library, now in the sidebar below **Version Management**, opens on what needs you, with each work's citing sentences as rows that open for the reason and the quotes. ([#337](https://github.com/PapilotAI/papilot/pull/337))
- See a check's findings in the paper's PDF when you turn on **Show in the paper** on its page: a bar in the margin beside each paragraph, one segment per citation in reading order, coloured by its verdict. Its card lists the paragraph's sentences with each verdict, why and the quotes, and a quote opens the cited work's PDF at those lines in the Library. There, each passage the paper relies on has its own bar, whose card shows the citing sentences and goes back to them in the paper with **Show in paper**. ([#337](https://github.com/PapilotAI/papilot/pull/337))
- Find sources for sentences that cite nothing: the same check ranks the library's passages for each uncited sentence and asks the quick model whether a work states its claim. Suggestions show as dashed segments in the paper's PDF, under **Could cite** in the Library and on each work's page, with **Ask an agent to cite it** to draft the change and **Dismiss**. ([#337](https://github.com/PapilotAI/papilot/pull/337))
- Search the words of the cited works' PDFs from the Library's search box. Each passage shows its work, page and a thumbnail of the page with the passage marked, and opens the PDF there. ([#337](https://github.com/PapilotAI/papilot/pull/337))
- Choose a **Quick model** in **Settings → General** for quick background jobs: checking citations and naming tasks. **Automatic** keeps each job on the small model of the agent it would use anyway; a chosen model, such as DeepSeek V4.1 Flash UltraFast, does all of them, saved on the Papilot host. ([#337](https://github.com/PapilotAI/papilot/pull/337))
- Connect a Zotero account in **Settings → Zotero** with an API key, for a computer without Zotero such as a server opened from a phone. Papilot syncs the items of your library and the groups the key can read, and downloads a cited work's PDF from Zotero's online storage when an entry needs one. The key stays on the server and is sent only to Zotero's web API. ([#337](https://github.com/PapilotAI/papilot/pull/337))
- Let agents list the works a paper cites and search and read their PDFs with the `library_list`, `library_search` and `library_read` paper tools, so they can check what a cited work says before describing it, and list the citing sentences and record what each work says of them with `citations_list` and `citation_record`. ([#337](https://github.com/PapilotAI/papilot/pull/337))
- Ask an agent to remember, reword or forget a writing preference: agents read and change saved preferences with the new `memory_list`, `memory_add`, `memory_update` and `memory_remove` tools, only when you ask or confirm, and say what they saved and where. ([#337](https://github.com/PapilotAI/papilot/pull/337))
- Claude and ACP agents such as DeepSeek, Kimi, Qwen and OpenCode now get Papilot's tools natively through a `papilot` MCP server started with their session, instead of only through a command-line client. [Agent tools](docs/agent-tools.md) lists every tool. ([#337](https://github.com/PapilotAI/papilot/pull/337))
- Ask an agent to find the PDFs the Library could not, with **Ask an agent to find N PDFs** under **Without PDF**. The agent looks for openly available copies and adds them with the new `library_add` paper tool; Papilot downloads each one itself and keeps it only when its first page shows the work's DOI or full title. ([#337](https://github.com/PapilotAI/papilot/pull/337))
- Add WeChat group links to the Simplified Chinese homepage and README. ([#364](https://github.com/PapilotAI/papilot/pull/364))

### Changed

- List the VS Code extension as **Papilot Workspace** in the Marketplace. ([#365](https://github.com/PapilotAI/papilot/pull/365))
- Replace Codex-only **Collaboration mode** with a universal multi-agent orchestrator that works with any connected agent and model. A fast router classifies each annotation into configurable **Task lanes** (built-in **Simple edits**, **Prose & polish**, **Math & rigorous**, **Layout & LaTeX**, plus custom lanes with editable icons and routing rules). Single-model lanes run directly while lanes with 2–4 models race in parallel with deterministic LaTeX/citation fidelity checks and a blind rigorous judge selecting the default proposal (or synthesizing a combined one) while showing competing proposals and rigor cautions inline inside each PDF change card. A live **Routing & dispatch** card in the chat timeline shows which agent is handling, racing, or judging each annotation in real time. Configure teams visually in **Settings → Experiments**. See [Collaboration mode](docs/annotation-routing.md). ([#355](https://github.com/PapilotAI/papilot/pull/355))
- On Linux, the desktop app's window buttons follow your desktop's button layout: the buttons it shows, their order and their side, read from GNOME, Cinnamon, MATE, KDE Plasma or Xfce settings when the app starts. GNOME's default, for example, shows a single close button on the right. Windows keeps its buttons on the right and macOS its traffic lights on the left. ([#344](https://github.com/PapilotAI/papilot/issues/344), [#349](https://github.com/PapilotAI/papilot/pull/349))
- Ctrl/⌘ +, − and 0 now always zoom the whole interface (desktop **Interface size**, or the browser's zoom), including when a PDF or review is shown. Zoom the PDF itself with its toolbar, a pinch or Ctrl/⌘ + scroll. ([#345](https://github.com/PapilotAI/papilot/issues/345), [#347](https://github.com/PapilotAI/papilot/pull/347))
- Rename **Settings → Check references online** to **Look up references online**. It now also controls PDF downloads. A new **Settings → Zotero** page shows the Zotero library Papilot found on this computer, with its data directory and how many items have a PDF and a citation key, lets you choose another data directory, and holds the **Use PDFs from Zotero** switch; turned off, PDFs from Zotero are no longer used. ([#337](https://github.com/PapilotAI/papilot/pull/337))

### Fixed

- Fix false delivery and commit conflicts on Windows when CRLF working-tree files are paired with LF Git blobs under `core.autocrlf=true`, and preserve CRLF bytes when initializing imported repositories. ([#352](https://github.com/PapilotAI/papilot/issues/352), [#367](https://github.com/PapilotAI/papilot/pull/367))
- Keep changed PDF text and highlights readable in the VS Code extension's dark theme. ([#193](https://github.com/PapilotAI/papilot/pull/193))
- Keep VS Code review navigation in its tab, resolve task source paths after preparation, protect unsaved files opened through symlinks, and translate native commands and prompts. ([#193](https://github.com/PapilotAI/papilot/pull/193))
- Use VS Code's display language in review tabs and protect unsaved task source when applying reviewed changes. ([#193](https://github.com/PapilotAI/papilot/pull/193))
- In VS Code, wait for the current manuscript PDF when jumping from LaTeX source, and open the task's own PDF when jumping from a task worktree. ([#193](https://github.com/PapilotAI/papilot/pull/193))
- Identify the `.tex` file the manuscript source editor could not open, with guidance for invalid UTF-8 and null bytes. ([#352](https://github.com/PapilotAI/papilot/issues/352), [#354](https://github.com/PapilotAI/papilot/pull/354))
- Fix LaTeX compilation and PDF reviews on Windows when TeX Live or MiKTeX passes LaTeX code through the Perl bundled with Git for Windows. ([#340](https://github.com/PapilotAI/papilot/pull/340), [#346](https://github.com/PapilotAI/papilot/issues/346))
- On Windows, the toolbar divider extends beneath the window buttons to the right edge. ([#356](https://github.com/PapilotAI/papilot/pull/356))
- The PDF zoom menu keeps one width across percentages, so the toolbar no longer shifts between 90% and 100%. ([#347](https://github.com/PapilotAI/papilot/pull/347))
- The `papilot` command uses the Codex it downloads on the same launch, even when an older copy is on `PATH`. ([#341](https://github.com/PapilotAI/papilot/pull/341))
- Fix TeX Live builds on Windows that fail in non-ASCII directories or miss BibTeX databases when Git for Windows' Perl is on `PATH`. ([#350](https://github.com/PapilotAI/papilot/pull/350))

### Contributors

Thanks to [@RIvance](https://github.com/RIvance) for building the **Papilot Workspace** VS Code extension ([#67](https://github.com/PapilotAI/papilot/issues/67), [#193](https://github.com/PapilotAI/papilot/pull/193)); [@jiangsy](https://github.com/jiangsy) for side-by-side whole-page PDF review ([#358](https://github.com/PapilotAI/papilot/pull/358)), desktop interface size scaling ([#335](https://github.com/PapilotAI/papilot/pull/335)), unified interface zoom and LaTeX editor font size ([#347](https://github.com/PapilotAI/papilot/pull/347)), and Linux native window button layout ([#349](https://github.com/PapilotAI/papilot/pull/349)); [@KESAI-LAB](https://github.com/KESAI-LAB) for diagnosing and fixing Windows TeX Live / MiKTeX preamble compilation ([#340](https://github.com/PapilotAI/papilot/pull/340)); [@CatIIIIIIII](https://github.com/CatIIIIIIII) for proposing side-by-side PDF review ([#40](https://github.com/PapilotAI/papilot/pull/40)); [@lbq789](https://github.com/lbq789) for requesting app-wide text size controls ([#314](https://github.com/PapilotAI/papilot/issues/314)); [@czhhbp](https://github.com/czhhbp) for requesting ZCode and custom OpenAI-compatible APIs ([#338](https://github.com/PapilotAI/papilot/issues/338)); [@he-linyun](https://github.com/he-linyun) for requesting a macOS Homebrew cask ([#339](https://github.com/PapilotAI/papilot/issues/339)); [@penguinway](https://github.com/penguinway) for raising Linux/Windows window button customization ([#344](https://github.com/PapilotAI/papilot/issues/344)); [@Guihua-Yu](https://github.com/Guihua-Yu) for requesting adjustable LaTeX editor font size ([#345](https://github.com/PapilotAI/papilot/issues/345)); [@chaoshengt](https://github.com/chaoshengt) for reporting the Windows LaTeX build failure ([#346](https://github.com/PapilotAI/papilot/issues/346)); and [@NanFeng683](https://github.com/NanFeng683) for reporting and helping diagnose Windows CRLF delivery conflicts and source encoding errors ([#352](https://github.com/PapilotAI/papilot/issues/352)).

### Updates

Upgrading the desktop app from 0.14.1 requires a new 0.15.0 desktop installer/package because the desktop shell changed (`desktop/`, `bin/`, and bundled dependencies). Download the matching release asset, open the release link from **Settings → Updates**, or update through Homebrew, Scoop, WinGet, APT, or AUR; your existing papers, tasks, and settings remain intact. CLI/server installations update with `npm install -g papilot@0.15.0`.

## [0.14.1] - 2026-11-23

Choose among a note's alternatives without holding up the review, let the conflict-resolution agent prepare merge suggestions, and select text anywhere on a review's whole PDF. See the [release notes](docs/releases/0.14.1/release-notes.md) for update instructions.

### Changed

- **The conflict-resolution agent prepares merge suggestions too.** When saving a task finds that the manuscript changed in overlapping passages, the agent chosen under **Settings → Git → Conflict-resolution agent** now prepares the merge suggestion instead of the task's own agent. It takes over the task's conversation for the merge and can ask about passages it cannot settle. The merge waits until that agent is connected; if it cannot take the task, the merge ends with an error instead of running on another agent. Once the merge is saved, the task returns to its own agent and settings. With **Follow current conversation**, the task's agent prepares it as before. ([#331](https://github.com/PapilotAI/papilot/pull/331))
- **Accepting a note's alternative no longer holds up the rest of the review.** Accepting an alternative used to wait for its PDF, then compile the whole task into a new round while every other note stayed locked, and the new round discarded the PDFs prepared for the other notes' alternatives. Now it takes effect at once in the current review, like accepting any change, even before the alternative's PDF is ready, and Undo reverses it. The change's card shows the alternative's PDF once it is compiled. The other notes stay open and keep their prepared PDFs, which show the rest of the round as proposed. ([#329](https://github.com/PapilotAI/papilot/pull/329))
- **"Preparing the full PDF…" no longer floats over the review's pages.** While the complete PDF compiles and an earlier version shows, a small progress indicator beside the page count says so, with the elapsed time on hover. ([#332](https://github.com/PapilotAI/papilot/pull/332))

### Fixed

- **Comparing PDFs with gradient fills no longer fails or misses drawing changes at random.** Comparing the drawings of a PDF with a shading, such as a TikZ or Beamer gradient, released the shading while the PDF reader still used it once memory was reclaimed. The PDF comparison could then fail with "Rendering the PDF comparison failed." or leave out a changed drawing. ([#328](https://github.com/PapilotAI/papilot/pull/328))
- **Typing a paper name right away no longer clears where the paper is saved.** In **New paper**, the default folder arrives just after the dialog opens; typing the name at that moment could put back the empty folder from before it arrived. The import dialog's fields update the same safe way. ([#330](https://github.com/PapilotAI/papilot/pull/330))
- **A review's toolbar no longer jumps between one and two rows when the comparison rebuilds.** The PDF controls left the toolbar while the round's comparison rendered again, so on a narrow window the toolbar changed rows and moved the pages. They now stay in place, disabled, until the whole paper is back. ([#332](https://github.com/PapilotAI/papilot/pull/332))
- **Text can be selected anywhere on a review's whole-paper PDF.** Only the changes' before and after rows could be selected, because the rest of each page was drawn as an image. The pages now carry a text layer, as the manuscript's PDF does, and a drag through the margin stops at the line's end. ([#332](https://github.com/PapilotAI/papilot/pull/332))

### Updates

The desktop app updates from 0.14.0 in **Settings → Updates** without a new installer, because the desktop shell is unchanged. CLI/server installations update with `npm install -g papilot@0.14.1`; APT, AUR, and other managed installations update through their package manager.

## [0.14.0] - 2026-11-23

Teach agents your writing preferences across tasks, switch task agents in place without losing context, curate which agents and models appear in menus, and inspect local workspace activity statistics. See the [release notes](docs/releases/0.14.0/release-notes.md) for update instructions.

### Added

- Turn agents on and off in **Settings → Agents**, and choose which of each agent's models the model menus offer. An agent that is off is not started and leaves every model menu, including the agent choices in **Settings → Git**; a task already on it can still continue and starts it for that turn. Hidden models leave the menus and are not picked for automatic helpers such as commit messages, and hiding every model of an agent turns the agent off. **Reset** turns every agent back on and shows every model. The choices are saved on the Papilot host, so the desktop app and every browser show the same menus. ([#326](https://github.com/PapilotAI/papilot/pull/326))
- Remember writing preferences across tasks. As you save a task, the task's agent reads your review feedback across the paper with its light model, beside the commit message, and may suggest a preference below the save step with the edits it is based on; remember it for this paper or all papers, or share it with coauthors through `.papilot/memory.md`. Papilot does not suggest what your saved preferences already cover. Editing agents, AI reviews and Collaboration mode workers follow saved preferences, and **Settings → Memory** lists, edits and moves them and sets the language suggestions are written in. See [Writing memory](docs/guide.md#writing-memory). ([#313](https://github.com/PapilotAI/papilot/issues/313), [#321](https://github.com/PapilotAI/papilot/pull/321))
- Add **Settings → Statistics**, which shows what Papilot has done for you across all papers or per paper. Big figures for accepted and rejected changes, agent working time, and tasks started sit above an activity calendar with active days and streaks that pages back through history. Cards follow with your acceptance rate, token usage and provider-reported or API-equivalent spend, a weekday-by-hour heatmap of active hours, and agents and models. **Share** turns the figures and recent activity into an image to save or copy. Activity records are stored locally in SQLite, backfilled from existing workspace history on upgrade, and preserved when tasks or papers are removed. ([#319](https://github.com/PapilotAI/papilot/pull/319))

### Changed

- Settings groups review preferences, quick notes, skills and memory under **Writing and review**, Overleaf under **Runtime**, and statistics under **Application**. ([#321](https://github.com/PapilotAI/papilot/pull/321))
- Switch a task to another agent without leaving it. Choosing another agent's model in the menu below the chat keeps the conversation, changes, review and unsent drafts in the same task, instead of rerunning the first request in a new task. The next turn starts that agent's session with the conversation so far, so it continues from where the previous agent stopped. A turn in progress stops first, and instructions queued behind it go to the new agent. A task whose repository moved also hands its conversation to the next session. ([#322](https://github.com/PapilotAI/papilot/pull/322))
- Lead the homepage with the README's reasons to use Papilot, in its order, in place of the three-eras comparison. Live Overleaf sync gets a section of its own: Papilot and a coauthor's Overleaf editor side by side, with a committed change travelling through the pipe between them into Overleaf and the coauthor's sentence travelling back into the PDF. A new window shows another agent's model picked below the chat partway through a task, with the conversation carrying on to the new agent, and every supported agent listed beside it. Phone review and Universe templates are features of their own too: changes accepted with taps on a phone, and a conference's template found and created in the New paper dialog. Each reason links to the demo, the guide or Universe. ([#259](https://github.com/PapilotAI/papilot/issues/259), [#320](https://github.com/PapilotAI/papilot/pull/320))

### Fixed

- **DeepSeek is found on macOS when only the DeepSeek Harness app is installed.** Papilot now looks for the `dsh` command inside the app when it is not on `PATH`, as it already did on Windows. ([#323](https://github.com/PapilotAI/papilot/issues/323), [#325](https://github.com/PapilotAI/papilot/pull/325))
- **A step no longer keeps spinning after its turn ended.** When an agent disconnected, a turn failed or was interrupted, or Papilot restarted during a turn, a tool step that was still running showed as running indefinitely, and the task looked stuck. It now shows as stopped. ([#324](https://github.com/PapilotAI/papilot/issues/324), [#325](https://github.com/PapilotAI/papilot/pull/325))

### Updates

Upgrading the desktop app from 0.13.0 requires a new desktop installer/package because the desktop shell changed (`bin/agent-paths.mjs`). Download the matching release asset or use **Settings → Updates** to open the release downloads; your existing papers, tasks, and settings remain intact. CLI/server installations update separately with `npm install -g papilot@0.14.0`; APT, AUR, and other managed installations update through their package manager.

## [0.13.0] - 2026-11-22

Review changes directly in place on the full PDF, decide individual annotations that share a paragraph, sort and organize manuscript notes, and choose a dedicated Git conflict-resolution agent. See the [release notes](docs/releases/0.13.0/release-notes.md) for update instructions.

### Added

- Review individual annotation edits directly on the PDF when annotations divide a single change block, using numbered per-group chips (`1 #5`, `2`, `3`, `4 #6`) with distinct pending, active, accepted, rejected, and commented states, horizontal overflow scrolling, and LaTeX source sync. Unannotated blocks and single-annotation blocks remain one-click decisions. Once every edit in a split block is decided with a mix of accepts and rejects, the review compiles that block once and shows the resulting clean PDF in place. ([#316](https://github.com/PapilotAI/papilot/pull/316), [#317](https://github.com/PapilotAI/papilot/pull/317))
- Sort annotations in **My notes** by **Original order**, **PDF position**, or **Newest first** across color groups and individual notes. Notes whose positions need confirmation stay visible at the end in PDF position order, and note numbers continue matching their PDF markers. ([#291](https://github.com/PapilotAI/papilot/issues/291), [#311](https://github.com/PapilotAI/papilot/pull/311))
- Support optional color `group` (`yellow`, `green`, `purple`, `orange`, `red`) and quick-note `stamp` labels in the agent `annotation_create` and `annotation_update` tools, including setting, changing, or clearing (`null`) either field without resending `comment`, and show stamps on grouped notes in **My notes** and colored marks on the PDF. ([#292](https://github.com/PapilotAI/papilot/issues/292), [#312](https://github.com/PapilotAI/papilot/pull/312))
- Prepare automatic signed APT distribution for stable amd64 desktop releases. Debian packages use system-managed app upgrades and retain agent setup. ([#268](https://github.com/PapilotAI/papilot/issues/268), [#284](https://github.com/PapilotAI/papilot/pull/284))
- Add an Arch Linux package recipe for the official x86_64 desktop build and automate validation and publication from stable releases after maintainer setup. ([#267](https://github.com/PapilotAI/papilot/issues/267), [#283](https://github.com/PapilotAI/papilot/pull/283))
- Choose a dedicated agent in **Settings → Git** for conflict resolution, with the current conversation as the default. Review the resolution before committing the merge. ([#269](https://github.com/PapilotAI/papilot/issues/269), [#285](https://github.com/PapilotAI/papilot/pull/285))

### Changed

- Show review changes directly in place on the full PDF with a single-row review toolbar, top-bar change navigator, and full-paper ChangeMap scrollbar, removing the `PDF | Changes` toggle and intermediate `AppliedPaper` compilations — built on the full-document review prototype and discussion by [@RIvance](https://github.com/RIvance). ([#263](https://github.com/PapilotAI/papilot/pull/263), [#310](https://github.com/PapilotAI/papilot/pull/310))
- Consolidate linked annotations and alternative-option previews inline inside each change card beneath its header, removing the separate bottom note drawer and scope switcher while routing the card's single Accept/Reject/Comment controls directly to the active option. ([#316](https://github.com/PapilotAI/papilot/pull/316))
- Keep the Typeless microphone at the mouse's release point when creating a PDF note. Once the draft has text, its quote arrow uses the same position, so stopping dictation and confirming the note need no mouse movement. Transcription still requires explicit confirmation; touch and keyboard entry retain the regular controls. See [Typeless voice notes](docs/typeless.md). ([#253](https://github.com/PapilotAI/papilot/pull/253))
- Store new task worktrees under `~/.papilot/worktrees` by default. Existing tasks retain their stored paths, and project-specific overrides still apply. ([#273](https://github.com/PapilotAI/papilot/issues/273), [#288](https://github.com/PapilotAI/papilot/pull/288))
- Refresh the website's GitHub star count with a 15-minute edge cache. Keep the last successful count during GitHub failures and show the deployment-time count without JavaScript. ([#257](https://github.com/PapilotAI/papilot/issues/257), [#276](https://github.com/PapilotAI/papilot/pull/276))

### Fixed

- Consolidate heavily rewritten prose passages into clean review units, exclude running headers and page numbers from body diffs and crops unless directly edited, and sort merged strips in reading order. ([#317](https://github.com/PapilotAI/papilot/pull/317))
- Fix PDF/source diff alignment across hyphenated words, prose line rewraps, and split-word boundaries, and merge consecutive word highlights smoothly across justified LaTeX spaces without overlapping math and prose marks. ([#310](https://github.com/PapilotAI/papilot/pull/310), [#316](https://github.com/PapilotAI/papilot/pull/316))
- Allow wheel scrolling over annotation cards and inline editors in **My notes** and **Notes in this task**, while keeping overscroll contained inside the list and floating PDF note popovers. ([#293](https://github.com/PapilotAI/papilot/issues/293), [#294](https://github.com/PapilotAI/papilot/pull/294))
- Generate initial task-review commit drafts in the selected commit-message language instead of copying the task title. Manual edits and preserved reconciliation messages remain intact. ([#255](https://github.com/PapilotAI/papilot/issues/255), [#274](https://github.com/PapilotAI/papilot/pull/274))
- Keep PDF reference previews aligned with their links as the PDF scrolls, zooms or resizes. Previews stay inside the visible viewport and close when the reference leaves view. ([#260](https://github.com/PapilotAI/papilot/issues/260), [#277](https://github.com/PapilotAI/papilot/pull/277))
- Open Settings from the macOS Papilot menu or with Command–Comma. Repeating the shortcut keeps the current settings page and edits. ([#262](https://github.com/PapilotAI/papilot/issues/262), [#279](https://github.com/PapilotAI/papilot/pull/279))

### Contributors

Thanks to [@RIvance](https://github.com/RIvance) for the full-document review prototype and discussion ([#263](https://github.com/PapilotAI/papilot/pull/263)) and [@iyuzhang](https://github.com/iyuzhang) for fixing wheel scrolling in **My notes** and **Notes in this task** ([#294](https://github.com/PapilotAI/papilot/pull/294)).

### Updates

Upgrading the desktop app from 0.12.1 requires a new desktop installer/package because the desktop shell and bundled dependencies changed. Download the matching release asset or use **Settings → Updates** to open the release downloads; your existing papers, tasks, and settings remain intact. CLI/server installations update separately with `npm install -g papilot@0.13.0`; APT, AUR, and other managed installations update through their package manager.

## [0.12.1] - 2026-11-21

Return annotations to the manuscript, undo review decisions and color changes, and pin the tasks you use most. See the [release notes](docs/releases/0.12.1/release-notes.md) for update instructions.

### Added

- Return a submitted annotation from Chat or PDF Review. Rejecting an edit returns the original annotations linked to it, with the scope limited to the selected annotation in a focused review. The original comment, mark, and color remain available for editing and reuse. Undo a manual return or undo a rejection and its automatic returns together. ([#264](https://github.com/PapilotAI/papilot/issues/264), [#290](https://github.com/PapilotAI/papilot/pull/290))
- Pin several tasks directly in the task list. Pins keep their order across task activity, reloads, and connected clients. ([#265](https://github.com/PapilotAI/papilot/issues/265), [#290](https://github.com/PapilotAI/papilot/pull/290))
- Edit grouped comments with the pencil and change the color of one annotation or a whole group. Choose **Individual notes** to remove a color. Undo restores the entire group in one step. ([#290](https://github.com/PapilotAI/papilot/pull/290))
- Clear annotations from the current manuscript document with confirmation and batch undo. ([#261](https://github.com/PapilotAI/papilot/issues/261))

### Fixed

- Keep the PDF marking toolbar in place when selecting the Note tool or opening a note. ([#256](https://github.com/PapilotAI/papilot/issues/256))
- Keep small ACM review changes near the edit in single- and two-column layouts with line rulers. ([#266](https://github.com/PapilotAI/papilot/issues/266), [#272](https://github.com/PapilotAI/papilot/issues/272))
- Link notes through citations, inline math, hyperlinks, headings, and captions. Link follow-ups to pending proposals when the underlying source range can still be identified. ([#270](https://github.com/PapilotAI/papilot/issues/270))
- Keep internal note-option data out of live and saved Chat replies, including when the agent emits bare JSON. ([#271](https://github.com/PapilotAI/papilot/issues/271), [#290](https://github.com/PapilotAI/papilot/pull/290))

### Updates

Official Desktop 0.12.0 installations can update in place from **Settings → Updates**. The update keeps your papers, tasks, and settings.

## [0.12.0] - 2026-11-20

Turn feedback into PDF notes, keep track of passages being revised, and preview references without leaving the page. See the [release notes](docs/releases/0.12.0/release-notes.md) for setup and update instructions.

### Added

- **Let agents manage manuscript notes.** Ordinary tasks can search and read the current PDF, then create, update, delete or restore annotations at real PDF locations. Feedback can come from files or conversation; no import mode or manuscript rewrite is required. Notes are saved incrementally and survive interrupted turns. Codex and Papilot Writer have native tools; other supported agents need command and local-network access. A current compiled PDF with selectable text is required, and the tools do not annotate unaccepted task edits. ([#250](https://github.com/PapilotAI/papilot/pull/250))
- **Keep sent notes visible while their tasks are unfinished.** Faint dashed marks and status dots show running and ready tasks on the manuscript; click a mark or use its keyboard-accessible dot to open the review. Paused and failed tasks remain visible. Marks clear after completion, application, commit or deletion; confirmed relocation preserves their positions after recompilation. ([#248](https://github.com/PapilotAI/papilot/pull/248))
- **Preview internal PDF references in place.** Hover an embedded link for 400 ms, Alt-click it (Option-click on macOS), or focus it with the keyboard to see an equation, table, figure or citation excerpt without changing the page, zoom or reading position. Escape dismisses it; ordinary clicks and touch taps retain navigation. Large objects can extend beyond the excerpt. ([#249](https://github.com/PapilotAI/papilot/pull/249))
- Choose generated commit-message language in **Settings → Git**, independently of interface language. **Auto** follows recent commits; an explicit choice applies to Git, staged commits and task commits. ([#244](https://github.com/PapilotAI/papilot/pull/244))
- Add the default-off **Typeless voice notes** experiment to the macOS desktop app. New PDF notes and their microphone button send Typeless's configured shortcut. The success icon confirms delivery, not recording state; closing a note does not stop dictation or cancel late insertion. Wait for transcription before leaving the note. Requires Typeless setup and Papilot Accessibility permission. See [setup and limitations](docs/typeless.md). ([#242](https://github.com/PapilotAI/papilot/pull/242), [#231](https://github.com/PapilotAI/papilot/issues/231))

### Changed

- **Check Antigravity quotas from either task composer.** The model menu shows reported five-hour and weekly usage, reset times and model groups, with automatic and manual refresh. Missing quota data stays unavailable without delaying conversations. ([#237](https://github.com/PapilotAI/papilot/pull/237), [#229](https://github.com/PapilotAI/papilot/issues/229))
- **Choose the commit-message agent in Settings → Git.** By default, generation follows the current conversation's agent, model, reasoning effort and Fast mode; papers without conversation context use the new-task agent. Save an explicit choice with the task model picker. The setting applies to task commits too and reports unavailable selections instead of silently switching. ([#238](https://github.com/PapilotAI/papilot/pull/238), [#233](https://github.com/PapilotAI/papilot/issues/233))
- Redesign the README around illustrated writing workflows and installation choices, add workflow and typeset-review articles, and show GitHub stars and clearer repository links on the website and demo. ([#230](https://github.com/PapilotAI/papilot/pull/230))

### Fixed

- Remember reasoning effort and Fast mode per model, and editing permissions per agent, when switching models or starting another task. Choices survive reloads; cross-agent restarts restore supported settings. Existing tasks retain their settings until edited, failed saves do not replace remembered choices, and rapid queued changes preserve the intended selection. Preferences remain local to this browser or desktop app. ([#247](https://github.com/PapilotAI/papilot/pull/247))
- Replace automatically opened inline LaTeX diff cards with compact PDF-review status notices and explicit **Show LaTeX source** and **Retry comparison** actions when changes have no visible PDF difference or comparisons are unavailable or fail. Preserve pending decisions, support retrying the same round, and route explicit desktop source inspection to the workspace editor. ([#246](https://github.com/PapilotAI/papilot/pull/246), [#234](https://github.com/PapilotAI/papilot/issues/234))
- Prepare annotation alternatives earlier, prioritize the option being inspected and reuse unfinished comparisons under cache pressure. Optional PDFs still do not hold up the main review, application or commit. ([#239](https://github.com/PapilotAI/papilot/pull/239), [#228](https://github.com/PapilotAI/papilot/issues/228))
- Keep PDF anchors usable at saved positions while source relocation is pending or fails, with a retry for failed lookups and no overlapping native/custom tooltips. ([#243](https://github.com/PapilotAI/papilot/pull/243))
- Let successful Antigravity turns proceed to review when the CLI repeats an earlier model-capacity error after switching models; new errors and unfinished replies still fail. ([#240](https://github.com/PapilotAI/papilot/pull/240))
- Find DeepSeek Harness on Windows when installed in a custom folder without `dsh` on PATH. Explicit paths and existing PATH commands keep priority. ([#241](https://github.com/PapilotAI/papilot/pull/241))
- Preserve the full five-stripe Papilot logo throughout the app and in the app, website and demo browser icons. ([#232](https://github.com/PapilotAI/papilot/pull/232), [#245](https://github.com/PapilotAI/papilot/pull/245), [#226](https://github.com/PapilotAI/papilot/issues/226))
- Keep successful task statuses green, including completed answers without manuscript changes; use gray for results applied or committed to the manuscript. ([#235](https://github.com/PapilotAI/papilot/pull/235), [#227](https://github.com/PapilotAI/papilot/issues/227))
- Show “Creating your paper…” only after **Create paper**, not while choosing a save folder. ([#225](https://github.com/PapilotAI/papilot/pull/225), [#224](https://github.com/PapilotAI/papilot/issues/224))
- Stabilize development checks: pin the Git-sync conflict fixture's style independently of user settings, and close the source-review browser page before its fixture server to avoid teardown-only HTTP errors. ([#217](https://github.com/PapilotAI/papilot/pull/217), [#251](https://github.com/PapilotAI/papilot/pull/251))

### Contributors

Thanks to @chengluyu for the Git-sync regression fix ([#217](https://github.com/PapilotAI/papilot/pull/217)).

### Updates

Upgrading the desktop app from 0.11.0 requires a new desktop installer/package. Use **Settings → Updates** or the matching release asset and retain your existing data and paper folders. CLI/server installations update separately with `npm install -g papilot@0.12.0`; managed deployments use their deployment system. Experiments remain off unless enabled.

## [0.11.0] - 2026-11-18

Write with Papilot Writer, sync with Overleaf, and annotate and review on a redesigned PDF canvas.

### Added

- **Papilot Writer.** Use the built-in writing agent with manuscript search, outline and reference tools, a paper map derived from compilation, and a breakdown of the context sent to the model. Review file edits inline and locate changes by section or PDF passage. Connect ChatGPT or GitHub Copilot through sign-in, or add a model provider's API key in Writer's setup. Writer keeps its credentials separate from the native Pi CLI; Claude in Writer requires an Anthropic API key. Model access and usage remain with your provider. ([#166](https://github.com/PapilotAI/papilot/pull/166), [#180](https://github.com/PapilotAI/papilot/pull/180))
- **Select comments by section.** In **My notes → Add to task**, choose a section to collect its comments and nested subsections into a new task. Existing selections stay selected, and individual comments can still be removed before sending. Section choices require a compiled outline or PDF bookmarks. ([#176](https://github.com/PapilotAI/papilot/pull/176))
- **Compile with PhiTeX (experimental).** Turn on **Compile with PhiTeX** in **Settings → Experiments** to compile papers with [PhiTeX](https://phitex.org), an incremental TeX compiler that writes pdfLaTeX's PDF and rebuilds only what an edit affects. Papilot keeps a working folder per paper so each build continues from PhiTeX's state of the previous one: on a 26-page example paper, a build after a one-word edit took 1.0 s instead of 3.7 s with latexmk. SyncTeX, diagnostics and the paper map work as with latexmk. Install PhiTeX on the computer running Papilot; LuaLaTeX papers keep using latexmk. See [limitations](docs/guide.md#compile-with-phitex-experimental).
- **Sync papers with Overleaf in real time.** Link a paper to an Overleaf project, or import one with **Keep in sync with Overleaf** on, and Papilot keeps the folder and the project in step while it runs: your applied changes reach coauthors within about a second through Overleaf's real-time editing service, and theirs arrive in your files and PDF, merged character by character when both edit at once. New, renamed, moved and deleted files and folders follow both ways, binary files sync whole, and reconnecting replays what both sides did meanwhile. After time apart, files merge from the version both sides last shared; where both changed the same passage, Overleaf's text stays and **Use mine** puts yours back. Sign in through Overleaf's own page in the desktop app (Google and institutional logins included) or with a session cookie in a browser; free accounts and self-hosted servers work, and sharing links join the project. The Overleaf panel names the project at the top, and **Change…** beside it moves the paper to another project after the same comparison. An **Overleaf** row under Version Management shows the state and who is on Overleaf now, with the file each person is in; the source editor marks the words each coauthor wrote since your last commit in their colour, with their name on hover, and shows their cursors. Imports use Overleaf's main document and compiler, edits follow Overleaf's track-changes mode, build output, hidden files, secrets and Git-ignored new files stay local, and syncing pauses while Git merges or when the paper folder is missing. Unreadable folders never trigger remote deletions, binary edits made during downloads are saved for **Use mine**, expired sign-ins recover in place, and changing accounts reconnects linked papers with the new permissions.
- Add the hidden **Collaboration mode** experiment in **Settings → Experiments**. Codex coordinates annotation edits: it sends quick edits, polishing, and checks and reasoning to the worker chosen for each role, from any Codex, Antigravity or OpenCode model on the host, with its reasoning effort. Default-model workers honor the selected effort, and OpenCode workers retain custom provider settings. Papilot automatically merges isolated edits; the coordinator resolves conflicts and a separate Codex audit checks every annotation before publishing. Each delegation in the chat shows its worker's steps as they happen and what it changed, and a running worker can be stopped on its own until its result is integrated. See [setup and limitations](docs/annotation-routing.md).
- **Archive or delete tasks in bulk.** The task-list menu can archive or delete all current tasks in a paper, and clear all archived tasks from the archive view. Confirmations show the scope and count, processing shows progress, and failed tasks can be retried without repeating successful operations.
- **Crop PDF margins for mobile reading.** Choose **Crop margins** near the end of the PDF tool rail, drag the four edges in the page-shaped preview, then apply the crop to every page. The preview fills the available screen space. **Fit width** fits the remaining area, and each document remembers its crop on this device across reopening and recompilation. **Reset** restores the full page. Notes and source locations stay aligned, and exported PDFs keep their original margins. ([#194](https://github.com/PapilotAI/papilot/issues/194))
- **Save reading anchors in a PDF.** Desktop anchors appear as numbered buttons at the end of the tool rail; phones keep a compact bookmark list. Use **Shift+B** to add, **B** to focus anchors, and **[** / **]** to jump between them. Rename anchors in place. Manuscript anchors follow their TeX source after recompilation, updating page numbers when content moves. Deleted or ambiguous source is marked unavailable. Anchors persist separately for each document in the current browser and can be renamed or deleted. See [Reading with anchors](docs/guide.md#reading-with-anchors).

- Support the native Pi CLI as a separate agent alongside Papilot Writer, using existing Pi providers, skills and extensions, with streamed tools and replies, image attachments, extension dialogs and resumable task sessions ([discussion #192](https://github.com/PapilotAI/papilot/discussions/192)). Requires Pi 1.5.1 or newer.

- **Import paper source from a link.** Paste or drop an arXiv paper URL, an Overleaf sharing link, a public GitHub repository link, or a public HTTPS source archive URL in **Import**. A single entry in the paper menu and empty screen handles links, folders and ZIPs; the dialog uses its close button instead of a duplicate Cancel action. Papilot downloads and checks the source, detects the main TeX file and opens the usual compilation flow. Import, compilation and open actions pair icons with text labels; arXiv, Overleaf and GitHub marks identify the supported services. arXiv links keep the requested version; ZIP, TAR, TAR.GZ and single-file arXiv sources are supported. Overleaf imports the current source snapshot from both `/read/…` and `/project/…/share#…` view links; copy the complete link, including the fragment. Private project URLs require a view link or an exported ZIP. ([#74](https://github.com/PapilotAI/papilot/issues/74))
- **Browse the repository and compile any of its documents.** **Manuscript** in the sidebar names the document it compiles; select the name to list the paper's repository, where any text file opens in the source editor beside the PDF. When a repository holds several root documents, such as a thesis, its slides and a response letter, the play button on a document's row compiles it instead of the current one. Each document keeps its own build settings, notes and reading position, and a task keeps compiling the document it was started on. ([#188](https://github.com/PapilotAI/papilot/pull/188))
- **Run Papilot from an installation that pins its version.** Container images, server deployments and system packages can set `PAPILOT_INSTALL_METHOD=managed` to get the behavior the Nix package already has: Papilot never checks for or installs updates, ignores releases that earlier in-app updates installed, and never downloads Codex or agent SDKs at runtime. **Settings → Updates** shows the current version with a note that updates are managed outside Papilot, without the unavailable **Check for updates** button (Nix installations too). A missing SDK names the package to install, and `papilot doctor` suggests installing Codex and SDKs with the installation. Under Nix, `papilot doctor` now finds the agent SDKs the package includes. See [Updates](docs/guide.md#updates). ([#190](https://github.com/PapilotAI/papilot/pull/190))
- **Start a paper from a template.** **Templates** opens a gallery of [Papilot Universe](https://papilot.ai/universe/) templates (university theses, conference and journal author kits, slides, posters, CVs and books, plus more than 400 conferences, each pointing at the template its call for papers asks for) with type filters and search. Papilot downloads the chosen version, verifies its checksum, creates the folder with Git history and sets the template's main file and engine. **Open in Papilot** on a template's Universe page opens the desktop app with that template chosen. Blank and example projects are available offline.

- Add Qoder and CodeBuddy CLI integrations and an explicitly configured WorkBuddy ACP launcher to agent settings, model selection and diagnostics. CodeBuddy and WorkBuddy run a separate process in each task worktree; retries preserve unsent initial instructions and wait for the previous process and its tools to exit. Native permission requests are forwarded, and unsupported read-only tasks are refused. Task titles and commit messages use another connected agent with read-only support. On Windows, also discover the default Antigravity CLI and DeepSeek Harness desktop CLI directories without requiring a fresh PATH.

### Changed

- Shorten the **Delete task** dialog to one line. It says what is lost and what stays: unaccepted edits and comments are lost, accepted changes stay in your manuscript.
- Show the Mac app icon beside the name at the top of the README, and link the Discord server from the homepage header and footer.
- Redraw the homepage's app windows, the README showcase and the social preview in the canvas interface: the PDF on a grey canvas with the marking tools in a floating bar, a change outlined in blue with its count, history and PDF buttons in the toolbar, notes numbered in the page margin, full-width chat messages and the composer's agent and model.
- **A new Papilot icon.** Navy and blue capsules split by a coral line replace the pen nib in the desktop app, browser tabs, the home-screen icon, the workspace, Settings, Papilot Writer's agent icon (now in full colour), the Mac installer and the website. In the dark theme the workspace and Settings draw the navy capsules light, and at 16 to 32 px a three-stripe cut keeps the mark legible.
- Continue compiling after recoverable LaTeX errors and show the resulting PDF with its diagnostics in task reviews, full and retained PDFs, accepted PDFs, Git comparisons and agent reviews. Diagnostics follow the PDF actually displayed, including errors found only during a full-document build after a clean chapter comparison. Fatal errors still fail the build, including when XeLaTeX leaves a truncated PDF. Set `"halt_on_error": true` in the document's `.git/papilot/settings.json` to stop at the first error. Stale generated list and navigation files still trigger an automatic clean rebuild in either mode.
- Refresh the Mac installer with a minimal PDF diff and annotation: a blue connector guides the Papilot icon from the selected paper region into Applications inside its note. Use the current “Next-Generation AI LaTeX Editor” tagline.

- Add a folder button (**Browse…**) inside folder path fields in the browser, for opening an existing paper or choosing where to save a new one. On the computer running Papilot it opens the system folder picker; on other devices, such as a phone over Tailscale, it lists that computer's folders. When several TeX files are found, choose the main file from a themed list showing each file's folder.
- Clarify **Import or open**: opening an existing folder edits its original files, while **Import a copy** keeps originals unchanged. The original-folder option is visible immediately. Folder and ZIP uploads stream to disk without the former 64 MiB / 5,000-file caps.

- **A canvas-style interface.** The PDF lies on a light grey canvas between white panels joined by thin rules, like a design tool's canvas. Interface text is 12px and reading text 13px; buttons and fields are 28px and filled; menus, tooltips and dialogs float as white surfaces with rounder corners. Blue marks selection, focus and primary actions; other colours only carry meaning, such as changes, warnings and stamps. The marking tools float as a vertical tool bar beside the pages. Settings, dialogs, version control, notes and the review viewer use the same controls, in light and dark themes.
- Mark a task's PDF before it has a review: until the agent's changes are ready, the task view offers every marking tool, and the marks go to the agent with the next follow-up, like comments. **Accept all** and **Reject all** are separate action buttons beside the view switches. The gallery's **Example project** shows its first page. **Open review in new tab** is gone; the review stays in the workspace. **Share** moved into the PDF toolbar, and **Remove all from task** is a text button beside the panel's tabs, one row higher; the tab shows how many notes the task has as a badge.
- Selecting text in **Changes** works as it does in the PDF: a drag can cross lines and blank space without jumping to the end of the passage, a double-click selects a word and a triple-click a line, and the selection reads as one band per line.
- Simplify PDF reading controls: remove back/forward history buttons and their separator, align the outline bookmark, anchor numbers and **+** in one compact column, and show a corner delete button on hover or keyboard focus. Phones also show **+** for direct anchor creation. Deletion keeps the current reading position and moves keyboard focus to the next anchor or **+**. Contents, page controls and internal links remain available.
- Start the PDF toolbar expanded each time the view opens and keep its collapse control at the top. Collapsing leaves a single floating arrow in the same place to reopen it, clear of review headings and change controls. Research Tools uses a book icon.
- Highlight newly sent tasks with a soft row background, removing the left accent stripe and flashing outline.
- Show **Sync with Overleaf** with its logo on the empty opening page’s second action row and in the paper menu. The opening-page shortcut imports an Overleaf project with syncing enabled.

- Show common AI conference templates before theses, with conference cards, compact search and a GitHub **Contribute** link. Retry catalog failures without losing a draft; **Blank** stays available, and late template links respect an explicit choice.
- Simplify the PDF toolbars with one separator before Undo and Redo, keeping the other tools together.
- Add a [Universe](https://papilot.ai/universe/) template-library link with a blue planet icon beside the homepage logo, visible on desktop and phones. Simplify the left navigation to Universe and Blog, and add translated template links below the downloads and in the footer. The orbit turns once on hover or keyboard focus and respects reduced motion; the online demo uses a play icon in narrow headers.
- Choose any agent’s model from the existing model menu below the chat. A restart icon marks models that start a new task. Models from the current agent keep the conversation; choosing another agent automatically stops the current task and reruns its original request in a linked replacement task, preserving unsent drafts.
- **One dialog for new papers.** **Blank**, **Import** and **Templates** share a single panel with preserved drafts, compact inline actions, and a built-in example project. **Templates** directly opens the full Universe gallery with type filters and search. Desktop save locations use a folder summary and **Change…** system picker. Word and Markdown conversion are not included.

- **New paper and Import.** The paper menu and empty screen offer **New paper** and **Import**, and the desktop File menu says **Open Paper…**, replacing the easily confused *Create a new paper* and *Add paper…*. The new-paper dialog shows the folder it will create in place of explanatory text. **Choose folder** in the desktop import dialog opens the system picker and uses the original folder in place. ([#182](https://github.com/PapilotAI/papilot/pull/182))
- The README's contributor avatars now update by themselves: every deploy of papilot.ai redraws them from merged pull requests and commits, so new contributors appear without a README change. The Star History link opens the linear chart, matching the image. ([#216](https://github.com/PapilotAI/papilot/pull/216))

### Fixed

- **MiKTeX source locations work on Windows.** Match Windows paths in SyncTeX output so edits map to the PDF instead of appearing unmapped after a successful compilation. ([#172](https://github.com/PapilotAI/papilot/pull/172), [#171](https://github.com/PapilotAI/papilot/issues/171))
- **PDF navigation survives applied edits.** Refresh Contents, page counts and search when an agent's changes replace the manuscript PDF, while preserving zoom and reading position. ([#181](https://github.com/PapilotAI/papilot/pull/181), [#178](https://github.com/PapilotAI/papilot/issues/178))
- **Save a fully reviewed paused task.** Apply and commit remain available without restarting the agent once every change is reviewed; unfinished merge reviews still need to be resolved. ([#173](https://github.com/PapilotAI/papilot/pull/173))
- Finish preparing a review as soon as its main PDF comparison is ready. Alternative wording previews load in the background without delaying review, application or commit; obsolete preview errors no longer interfere with later decisions.
- Keep new PDF notes and their TeX locations responsive while grouping comments by section. Reuse the outline and existing assignments for each PDF version, and read only pages containing new or moved marks.
- Keep the Overleaf project-picker heading on one line beside search, including Chinese labels; let controls wrap when space is limited.
- Keep space above task search while the workspace loads or no paper is open, so the field does not touch the sidebar divider.
- Move keyboard focus into a skill after its details finish rendering, so opening it on a busy device does not leave focus on a hidden list item.
- Align Overleaf sign-in fields, import switches and sidebar spacing with the workspace controls, including larger touch inputs and consistent labels on phones. Long settings category lists scroll without hiding the heading, search or footer.
- Keep reasoning sliders visible while focused: the input no longer covers the track, knob and keyboard focus ring. Collaboration role headings use ordinary text spacing and cursors; the enable switch retains its touch target.
- Keep pdfLaTeX selected when Unicode package or class examples appear only in comments, including comments inside multiline package lists. Escaped percent signs no longer hide active XeLaTeX hints during import or compilation. ([#123](https://github.com/PapilotAI/papilot/pull/123))

- **Long lines no longer widen the chat.** A diff in the chat with a long source line, such as a LaTeX paragraph, now scrolls inside its box instead of stretching the conversation past the screen.
- **AI review works on long theses.** The review used to put the whole PDF's text in its first message, and Codex refused it once the text passed 1 MiB, failing with `Input exceeds the maximum length of 1048576 characters`. Papilot now saves the text, one PDF line per row, in the review's task copy, and the reviewer reads the parts the request covers. A review focused on one chapter no longer sends the whole thesis to the model. Send a new message to a review that failed this way to continue it. ([#189](https://github.com/PapilotAI/papilot/pull/189))
- **Claude starts with default permissions on native Windows.** Claude and GLM use **Accept edits** with an explicit **No sandbox** explanation instead of requiring an unavailable command sandbox. Native permission checks remain active: the CLI declines requests needing approval, while the SDK asks in Papilot. Sandboxed edits remain enforced on macOS, Linux and WSL. ([#167](https://github.com/PapilotAI/papilot/issues/167))
- **Codex tasks can be deleted on native Windows.** While a task's conversation stays loaded, Codex keeps programs such as MCP servers running inside the task folder, and Windows cannot delete a folder another program is using. Deleting a task now archives its Codex conversation first, which stops them. If another program still holds the folder, the error shows its path, and **Retry deletion** finishes the cleanup once that program closes it, including for tasks already stuck at **Deleting task**. ([#179](https://github.com/PapilotAI/papilot/issues/179))
- **Task titles and commit messages generate on native Windows with MCP servers configured.** Codex runs your MCP servers, such as the Codex app's `node_repl`, in the folder of each one-off conversation that writes a title or commit message, and Papilot never ended those conversations. Windows could not remove the folder, so task titles failed to generate and **Generate commit message** reported `EPERM`. Papilot now ends each one-off conversation when it finishes, so on every platform those MCP servers stop instead of running until Codex restarts. ([#186](https://github.com/PapilotAI/papilot/pull/186))

- Keep PDF page jumps when a pending panel resize reapplies Fit width, instead of restoring the page shown before the jump. ([#195](https://github.com/PapilotAI/papilot/pull/195))

## [0.10.4] - 2026-11-14

Keep PDF selection buttons from triggering links underneath, and discover Codex backends installed with desktop apps.

### Fixed

- **Floating PDF buttons keep their click targets in place.** The Add note and Edit source buttons now fade in without moving. Clicking a newly appeared icon or button edge no longer exposes a PDF link beneath it and jumps to another page. Ordinary PDF links still navigate normally. ([#163](https://github.com/PapilotAI/papilot/pull/163))
- **Find Codex without a separate CLI installation.** On native Windows, Papilot discovers the current user's registered Codex desktop package; on macOS, it checks Codex and ChatGPT apps in the standard Applications folders. Startup and diagnostics use the same discovery, and reconnect checks again after a desktop app is installed or updated. Existing CLI installations and explicit binary overrides keep their priority. ([#162](https://github.com/PapilotAI/papilot/pull/162))

### Changed

- Refresh the homepage, README showcase and social preview to reflect the current interface. Add contributor avatars and Star History across all README translations. ([#141](https://github.com/PapilotAI/papilot/pull/141))

## [0.10.3] - 2026-11-14

Correct Antigravity task completion after historical API errors or denied operations, and honor explicit author authorization in task prompts.

### Fixed

- **Resumed Antigravity tasks no longer fail on an old API error.** Antigravity can return an earlier turn's failed request even after the current turn finishes successfully. Papilot now recognizes the completed final reply and generates the PDF comparison; new errors and unfinished work still report a failure. ([#158](https://github.com/PapilotAI/papilot/pull/158))
- **Antigravity permission denials stay actionable.** When the agent stops at a denied operation without a final reply, the task now needs attention instead of appearing completed. The conversation identifies the declined operation, and translated guidance explains how to continue. ([#161](https://github.com/PapilotAI/papilot/pull/161))
- **Task prompts honor explicit manuscript and Git authorization.** An author's explicit request to write to the manuscript, commit or push is no longer contradicted by blanket instructions. Normal task edits still use the isolated task directory, and the selected runtime permissions remain enforced. ([#159](https://github.com/PapilotAI/papilot/pull/159))

## [0.10.2] - 2026-11-13

Fix Windows window controls and MiKTeX compilation, improve recovery from LaTeX build failures, and answer PDF-note questions without editing the manuscript.

### Changed

- **Tasks follow recent activity.** Continuing an older conversation moves it to the top of the sidebar, matching its displayed timestamp and preserving the order after reload. ([#150](https://github.com/PapilotAI/papilot/pull/150))
- Update the Hono and Node server adapter dependencies. ([#149](https://github.com/PapilotAI/papilot/pull/149), [#151](https://github.com/PapilotAI/papilot/pull/151))

### Fixed

- **Windows window buttons respond to mouse clicks.** Minimize, maximize/restore and close no longer behave as title-bar drag handles, including in compact windows and Version Management. ([#154](https://github.com/PapilotAI/papilot/pull/154))
- **MiKTeX builds start correctly on Windows.** Preview hooks no longer lose their quotes in the latexmk launcher and fail with a Perl syntax error before TeX starts. Foreground previews and background builds keep the paper's own hooks. ([#156](https://github.com/PapilotAI/papilot/pull/156))
- **PDF-note questions get an answer in chat.** Editing remains the default, but questions and requests for explanation or discussion no longer direct the agent to rewrite the manuscript unless an edit is also requested. Mixed notes are handled individually. ([#157](https://github.com/PapilotAI/papilot/pull/157))
- **Recover from LaTeX build failures.** Compilation Problems can diagnose a failure with the selected agent, test proposed build settings and retain settings that work. Nested output and TikZ checksum directories are handled correctly, and a repaired revision remains available for source review when the original manuscript produced no PDF. Task PDFs stay tied to their published build. ([#148](https://github.com/PapilotAI/papilot/pull/148))
- **Find desktop Codex installations managed by Volta on Windows.** The probe and app-server start from the user's home directory so the host installation resolves outside the packaged app. ([#148](https://github.com/PapilotAI/papilot/pull/148))

## [0.10.1] - 2026-11-12

Review and edit a task's changes in the source editor, the part of the source editor meant for 0.10.0, and drag the desktop window from every toolbar.

### Added

- **Review and edit a task's changes in the source editor.** In a task's review, LaTeX on a change opens its whole file in the source editor, in a tab beside the chat, at that change. The round's changes show in the text as the review's cards: each under a header with its title and Accept, Reject and Comment, the lines before, with struck words marked, over the lines after. They act through the review itself, and the editor and the review follow each other. ⌘S saves the file into the task and reviews it in a new round, where the review keeps its place. On phones and in the demo, for an earlier round, and for changes the editor cannot show (a new file, a bibliography entry, a file with CRLF line endings), LaTeX still shows inline in the review. ([#146](https://github.com/PapilotAI/papilot/pull/146))

### Changed

- **The PDF highlight gives way to your edit.** When the source editor opens from the PDF, the passage is highlighted on the PDF too, until you start typing. ([#146](https://github.com/PapilotAI/papilot/pull/146))

### Fixed

- **Drag the desktop window from any toolbar.** Empty toolbar space over a task's changes now moves the window, as it does elsewhere, while the review's buttons still take clicks. Toolbars side by side now share one height, so their lines meet. ([#143](https://github.com/PapilotAI/papilot/pull/143))
- **A source save too large to read back is refused before writing.** A save within the character limit could exceed the file limit once encoded, as Chinese text or CRLF line endings do; it wrote the file, then reported a failed save that every retry repeated. ([#146](https://github.com/PapilotAI/papilot/pull/146))

## [0.10.0] - 2026-11-12

Open a passage's LaTeX straight from the PDF, review without waiting for compilation, and use Papilot comfortably on a phone.

### Added

- **Edit the LaTeX straight from the PDF.** Pick the new Edit source tool (E) in the marking tools, then click a passage or drag over text: its file opens in a code editor in a tab beside New task, scrolled to the passage with the clicked lines highlighted and flashing, and the selected or clicked word marked. Bars beside the line numbers show what changed since the last commit. Unsaved changes show as a mark; ⌘S saves the file, without an agent, and compiles the manuscript: the new PDF and the editor then flash the saved lines, or the tab shows the compile errors on its lines and the last PDF stays. In Changes, picking a change opens its lines in the editor, and moving to a changed line in the editor shows its change. Edits made elsewhere since the PDF was compiled are followed to the current file, a save is refused if the file changed while you typed, and unsaved drafts are kept. ([#119](https://github.com/PapilotAI/papilot/pull/119))
- **DeepSeek task permissions.** Choose sandboxed editing or bypass permissions for each task. Papilot applies the selected native Harness preset to new, resumed and continuing sessions; read-only remains enforced for restricted tasks. ([#111](https://github.com/PapilotAI/papilot/pull/111))

- **Refresh a lost Codex sign-in.** When another Codex on the computer signs in again or replaces its sign-in, Papilot's Codex tasks no longer fail with "Please sign in again" while Codex still shows Ready. Codex now shows as signed out and queued tasks wait; **Refresh**, in the composer's notice or in **Settings → Agents → Codex**, restarts Codex with the computer's current sign-in, and turns in progress can be resumed. If the computer itself is signed out, the notice says to run `papilot codex login` there first. ([#137](https://github.com/PapilotAI/papilot/pull/137))

### Changed

- **Paper settings stay out of the paper.** Papilot keeps a paper's main file, engine and other settings in `.git/papilot/settings.json`, beside its review state in `.git/papilot/` and its task history in `refs/papilot/`, so opening a folder no longer adds a file to it or to its first commit. A paper's tasks, reviews, compiled PDFs and settings move there the first time this version opens it, and review shortcuts, preferences and drafts carry over. The `.latex-review.json` in your repository is no longer read and can be deleted. Once this version has opened a paper, an older Papilot cannot work with its tasks. ([#134](https://github.com/PapilotAI/papilot/pull/134))
- **Compilation never holds up review.** Accepting or rejecting a change takes effect at once, and the next comparison is already loaded. Each decision starts compiling the paper as decided in the background; the next decision replaces that build, as latexmk's live mode does, and unchanged work is reused. The PDF view shows that paper, or the previous one while it compiles, and nothing locks meanwhile. ([#112](https://github.com/PapilotAI/papilot/pull/112))
- **Comparisons are ready when the agent finishes.** While the agent edits, Papilot compiles and renders the round it will publish, so only the last edit's incremental build can remain when the turn ends. Accepting works while the agent edits; rejections are queued until its turn ends. Apply finds the manuscript PDF already compiled once the decisions settle, and starting a task returns at once. ([#112](https://github.com/PapilotAI/papilot/pull/112))
- **Background TeX runs at full speed.** Builds no longer run at background priority, which on Apple silicon moved them to efficiency cores and made each pass about four times slower. At most two TeX runs share the machine, in the order of what the author is reading, across tasks. ([#112](https://github.com/PapilotAI/papilot/pull/112))
- **Changes are located more precisely.** Edits join one change only where they print on the same line; blank space, running heads and page numbers no longer become changes of their own; and one change no longer appears as several cards. The Moved label is gone, and a change that genuinely shares an edit with another names it and says why. ([#112](https://github.com/PapilotAI/papilot/pull/112))
- **Shorter change locations.** A change shows its file's name and line span; hovering shows the full path, every line and the page. ([#112](https://github.com/PapilotAI/papilot/pull/112))
- **Note alternatives are off until chosen.** Pick a count in Review preferences to have edits prepare them; a saved choice is kept. ([#112](https://github.com/PapilotAI/papilot/pull/112))
- **Smoother review scrolling.** The review scrolls natively, and selectable PDF text is laid out once scrolling rests. ([#112](https://github.com/PapilotAI/papilot/pull/112))
- **A much smaller desktop installer.** The desktop app no longer includes Codex: it uses the Codex installed on the computer, and **Settings → Runtime → Agents** says when none is found or none runs, so you can install it and select **Reconnect**. The review engine also no longer carries its own copy of dependencies the app already has. ([#110](https://github.com/PapilotAI/papilot/pull/110))
- **Quicker with a long history.** Each streamed agent message updates one task and one message instead of reading every task and the whole conversation again, and the app's state poll gets an empty answer when nothing changed instead of every task again. ([#110](https://github.com/PapilotAI/papilot/pull/110))
- **Note review stays continuous.** After a confirmed decision the drawer stays open and moves to the next pending note; the last note stays open to inspect or undo. Each change's "Other options" button opens at once, and a note's alternative PDFs load only when it is shown. While another option loads, the previous comparison stays in place, dimmed, and cannot be accepted. ([#115](https://github.com/PapilotAI/papilot/pull/115))
- **A phone layout built for touch.** On phones the paper fills the screen under a slim translucent bar. The PDF and review toolbars fit on one row with a page indicator, the marking tools float in a bottom bar that a swipe collapses, My notes, agent settings and menus open as bottom sheets, and Settings and Version Management are laid out for a small screen. ([#118](https://github.com/PapilotAI/papilot/pull/118))
- **The manuscript PDF stays during task reviews.** A task with no published changes, or whose comparison is loading or failed, keeps the paper readable instead of switching to the chat or a placeholder, and a published task PDF stays while the next comparison loads. ([#116](https://github.com/PapilotAI/papilot/pull/116))
- **A simpler Version Management view.** The branch, its sync state and Fetch, Pull and Push share one toolbar; the commit message, AI-written message and Commit share one box; and staging or discarding a whole group is one click. ([#117](https://github.com/PapilotAI/papilot/pull/117))
- **A simpler Add a paper dialog.** Open a folder, import a ZIP or type a folder path from the first screen; compilation shows as a compact list of steps, and the actions share one footer. ([#120](https://github.com/PapilotAI/papilot/pull/120))
- **Clearer note selection.** The change a note preview refers to is highlighted, a change's note numbers share one compact row, and an agent that is starting normally shows a small spinner instead of a warning card. ([#108](https://github.com/PapilotAI/papilot/pull/108))

### Removed

- **Tasks that write accepted changes straight into the manuscript**, created by Papilot 0.1–0.6, lose their own commit form. They still open, and Papilot refuses to apply them; tasks created since 0.7 are unaffected. ([#128](https://github.com/PapilotAI/papilot/pull/128))
- **The standalone review skill and its command line.** The review engine now serves only Papilot. ([#127](https://github.com/PapilotAI/papilot/pull/127))
- **Updating in place from Papilot 0.8.2 or earlier.** Those installs need one reinstall: `npm install -g papilot@latest`. Papilot 0.8.3 and later and the desktop app update as usual. ([#132](https://github.com/PapilotAI/papilot/pull/132))

### Fixed

- **Antigravity tasks no longer fail after a recovered API error.** When a Gemini request failed (for example `API error (attempt 2): INTERNAL (code 500)`), agy retried it and the agent finished its work, but agy still reported the error, so the task stopped with "This step needs attention" and no PDF comparison. Papilot now sees that the agent replied after the last failed request, and the comparison is built as usual. A request that still fails after agy's retries is reported as before. ([#129](https://github.com/PapilotAI/papilot/pull/129))
- **A stopped task can build its PDF comparison again.** Since the manuscript PDF stays visible during tasks, a turn that stopped on an error before its first comparison had no way to build one. The PDF toolbar now has Generate PDF comparison in that state, as it has Regenerate PDF comparison once a comparison exists, and with only the chat in view the error card offers it. View details appears only while the chat is hidden, and opens it beside the review instead of hiding the review. ([#129](https://github.com/PapilotAI/papilot/pull/129))
- **Tasks open side by side.** Papilot starts with the review and chat side by side. A view chosen in the switcher lasts until Papilot is closed, so a single switch, such as the old View details button that changed to Chat only, no longer becomes the view at every start. ([#129](https://github.com/PapilotAI/papilot/pull/129))
- **Tasks that fix a compilation error can be reviewed.** When the text a task starts from does not compile, as when you ask the agent to fix the problems of the last compilation, the PDF comparison no longer fails. The Before pages show what LaTeX typeset after skipping the errors, a note above the changes lists them, and the agent's version must still compile cleanly. ([#121](https://github.com/PapilotAI/papilot/pull/121))
- **Apply reuses the final selection's compilation.** Intermediate decisions no longer refresh the manuscript. Older tasks that write accepted changes directly compile once their last pending change is decided, and Apply or Commit compiles only once the changes are in the manuscript. ([#115](https://github.com/PapilotAI/papilot/pull/115))
- **A lost file lock no longer stops the app.** When another process took over or removed a lock Papilot held, for example while an earlier app's review engine shut down, the server crashed. Now the review engine that lost its lock stops, and Papilot continues with the engine that holds it, so two never write a paper's review state at once. ([#115](https://github.com/PapilotAI/papilot/pull/115))
- **"No visible change" describes only changes that show nothing.** A change with visible edits is no longer labelled so because one of its edits only swapped a space for a line break. ([#115](https://github.com/PapilotAI/papilot/pull/115))
- **Notes on an older PDF are kept.** A note written while a newer PDF compiles is saved and placed in the current source, and a new PDF arriving leaves an open note box as it is. ([#112](https://github.com/PapilotAI/papilot/pull/112))
- **Saving a PDF note no longer waits for SyncTeX.** The note appears at once and its source fills in afterwards. ([#112](https://github.com/PapilotAI/papilot/pull/112))
- **Saving is offered after rejecting changes.** Rejections no longer hide Apply and Commit; sending them to the agent stays optional. ([#112](https://github.com/PapilotAI/papilot/pull/112))
- **Decisions made on an iPhone survive locking or switching apps.** They are kept in the browser and sent once the page reopens. ([#112](https://github.com/PapilotAI/papilot/pull/112))
- **My notes shows how many notes it holds**, and each edit's buttons in the LaTeX view match the change's own. ([#112](https://github.com/PapilotAI/papilot/pull/112))
- **Codex workspace tasks start on Windows.** Every Codex task with Workspace access failed with "Codex could not apply workspace permissions." When no Windows sandbox is configured, Papilot now gives Codex its unelevated sandbox, which needs no administrator setup; a sandbox you configured is kept. ([#135](https://github.com/PapilotAI/papilot/pull/135))
- **Requests no longer time out while the server is still working.** Slow imports, uploads, Git actions and AI reviews no longer report a timeout after 15 or 30 seconds. ([#106](https://github.com/PapilotAI/papilot/pull/106))
- **Notes around an edited LaTeX environment stay separate.** Editing a display formula or removing a list no longer joins every change in its file into one, so accepting one note no longer applies unrelated edits, and each alternative opens at its own passage. ([#107](https://github.com/PapilotAI/papilot/pull/107))
- **Cancelling keeps a PDF TeX already finished.** A build cancelled while TeX's output was still closing no longer discards the PDF it produced. ([#133](https://github.com/PapilotAI/papilot/pull/133))
- **PDF notes stay recognized when their LaTeX excerpt contains a code fence.** ([#130](https://github.com/PapilotAI/papilot/pull/130))
- **The note-alternatives labels no longer overlap on phones**, as Spanish "Desactivado" and "Pocas" did. ([#136](https://github.com/PapilotAI/papilot/pull/136))
- **Typing right after switching views reaches the composer.** Choosing Split, Review or Chat no longer moves focus back to the switcher once you have clicked into the composer, so the first keys are no longer lost. ([#144](https://github.com/PapilotAI/papilot/pull/144))
- **Focus returns to a note after you save it from the keyboard.** ([#144](https://github.com/PapilotAI/papilot/pull/144))
- **A magic-pen tap on a touch screen opens the instruction wheel reliably**, instead of sometimes writing a plain note or leaving the wheel unable to close. ([#144](https://github.com/PapilotAI/papilot/pull/144))

## [0.9.4] - 2026-11-09

Review edits by PDF note, compare prepared alternatives in context, and choose how many alternatives future requests should prepare.

### Added

- **Note-focused review and prepared alternatives.** Select a sent PDF note to focus its exact changes while keeping the surrounding PDF visible. A bottom drawer compares the main proposal with prepared alternatives, including their reasons and LaTeX source. Accept, reject and comment act on the selected note. Alternatives are prepared with the editing request, and their PDF previews are cached across restarts. ([#90](https://github.com/PapilotAI/papilot/pull/90), [#93](https://github.com/PapilotAI/papilot/pull/93))
- **An illustrated, multilingual blog.** Read about PDF-first human–AI writing on the website, and reset the interactive demo from its visible banner button. ([#96](https://github.com/PapilotAI/papilot/pull/96), [#98](https://github.com/PapilotAI/papilot/pull/98), [#99](https://github.com/PapilotAI/papilot/pull/99))

### Changed

- **One compact control for note alternatives.** In Review preferences, choose Off, Few (1–2), Balanced (2–3), or More (3–5). Counts exclude the main proposal and guide future requests; existing review choices remain available when preparation is off. ([#101](https://github.com/PapilotAI/papilot/pull/101))
- **Clearer setup and installation guidance.** Startup tool detection handles missing tools more consistently, settings explain the required tools, and the README groups installation instructions by platform. ([#88](https://github.com/PapilotAI/papilot/pull/88), [#100](https://github.com/PapilotAI/papilot/pull/100))

### Fixed

- **Workspace switching stays responsive after saving a PDF note.** Decorative note animations no longer block the keyboard switcher. Interrupted view transitions no longer leave uncaught browser errors.
- **Embedded alternative previews follow the workspace language.** Shared PDF components no longer reset the page's language on reload, and their accessible page labels update with the selected language.
- **Switching away while a PDF opens cleans up the pending load.** Rapid manuscript and task navigation no longer leaves uncaught PDF transport errors.
- **Windows diagnostics identify stalled tool checks correctly.** Timed-out probes are reported as timeouts rather than generic process failures.
- **Rejecting a note restores its original source immediately.** The undoable operation affects only that note's edits and invalidates stale alternative previews. ([#93](https://github.com/PapilotAI/papilot/pull/93))
- **AI PDF review preparation keeps the server responsive.** Expensive PDF work runs outside the server's event loop. ([#97](https://github.com/PapilotAI/papilot/pull/97))
- **Short PDF changes keep their labels readable.** Before/After labels no longer overflow short comparison strips. ([#89](https://github.com/PapilotAI/papilot/pull/89))
- **Interrupted uploads and oversized downloads are cleaned up safely.** Failed attachment uploads remove partial files, and update downloads stop as soon as their size limit is exceeded. ([#95](https://github.com/PapilotAI/papilot/pull/95), [#92](https://github.com/PapilotAI/papilot/pull/92))

## [0.9.3] - 2026-11-08

Papilot shows complete PDF comparisons for Beamer slides and documents without sections, brings the manuscript's PDF controls into task reviews, and simplifies the app to a single-user workspace.

### Changed

- **The same PDF controls in the manuscript and task reviews.** Contents, page navigation, zoom and search now share one interface. Each reader keeps its own place and zoom, searches survive PDF updates, and Fit page accounts for expanded inline changes. Review actions remain usable in narrow panes. ([#83](https://github.com/PapilotAI/papilot/pull/83))

### Removed

- **Multi-user collaboration.** Sharing settings, invitations, passkey sign-in, paper access permissions and the separate public account server have been removed. Papilot now runs as a single-user workspace. Existing papers, tasks, conversations, notes and the host's preferences are preserved; old accounts, invitations and sessions are removed on upgrade. Personal Tailscale access remains available. ([#85](https://github.com/PapilotAI/papilot/pull/85))

### Fixed

- **PDF review for Beamer slides and documents without sections.** Reviews no longer require section headings to discover the document body. Beamer comparisons retain full slide layouts, keep the correct before-and-after pages for inserted or deleted content, and follow PDF page order across source files. Frame wrappers, included text and literal TeX examples are handled without losing the changed slide. ([#86](https://github.com/PapilotAI/papilot/pull/86))
- **OpenCode reasoning effort choices.** OpenCode now discovers reasoning effort levels for models other than its default, so their controls are available before starting a task. Model changes retry stale responses and stop if OpenCode cannot confirm the selected model. ([#84](https://github.com/PapilotAI/papilot/pull/84))
- **Repeated LaTeX setup checks share ongoing detection.** Concurrent requests reuse the same probe, and repeated requests are rate-limited. ([#85](https://github.com/PapilotAI/papilot/pull/85))

## [0.9.2] - 2026-11-07 — Faster previews and a live demo

Papilot reuses unchanged PDFs across days, adds keyboard switching between recent tasks and the manuscript, and offers a live product demo without installation.

### Added

- **Try Papilot in your browser.** The [live demo](https://papilot.ai/demo/) uses the application's PDF and review interface, with prepared tasks, annotations, PDF comparisons, AI review suggestions and version management. Notes and preferences stay in the browser; custom requests guide you to the installed app. No local LaTeX installation or connected agent is needed to explore it. ([#80](https://github.com/PapilotAI/papilot/pull/80))
- **Switch between recent tasks and the manuscript from the keyboard.** Hold Ctrl and press the grave-accent key (`) to cycle through the current paper's recently visited views, then release Ctrl to switch. Shift reverses the order and Escape cancels. PDF annotation editors retain unsaved drafts, and delayed saves respect newer navigation. The shortcut uses Ctrl on macOS too, where Command + grave accent switches application windows. ([#81](https://github.com/PapilotAI/papilot/pull/81))

### Changed

- **Unchanged papers keep their compiled PDFs across days.** Opening a paper on a new day no longer triggers a full recompilation just to refresh its date. Explicit recompilation refreshes the preview, while comparisons use one fixed date for their baseline and revision. Successful manual refreshes remain preferred across cache eviction, and missing cached output is rebuilt without replacing PDFs used by existing reviews. ([#79](https://github.com/PapilotAI/papilot/pull/79))

## [0.9.1] - 2026-11-07 — Windows Desktop

Papilot now runs on Windows, with x64 installers, a portable app and guided Windows or WSL setup. This release also brings the PDF marking tools into Review and improves PDF comparisons, compilation progress and agent permissions.

### Added

- **Windows desktop and WSL.** Install the Windows x64 app or use the portable executable. The first-launch setup recommends WSL and lets you choose native Windows or a Linux distribution, checks its tools, and guides installation. The Windows app bundles Node.js, npm and Codex; Git, TeX and agent sign-in belong to the selected environment. Switch environments from Settings while keeping their papers, tasks and credentials separate. ([#72](https://github.com/PapilotAI/papilot/pull/72))
- **PDF marking tools in Review.** The collapsible Tools rail now offers Magic pen, colored notes, region and sticky notes, deletion marks, selection, Hand, Undo and Redo beside proposed changes. Marks enter the feedback draft with their review round and location, and deletion marks can be sent without a typed comment. Mouse, keyboard and touch controls are supported. ([#76](https://github.com/PapilotAI/papilot/pull/76))
- **Guided Git and LaTeX setup.** Missing tools get installation guidance and a way to check again. The bundled example PDF remains readable before setup is complete, and installing Git enables version management while preserving the example's edits and notes. ([#77](https://github.com/PapilotAI/papilot/pull/77), [#72](https://github.com/PapilotAI/papilot/pull/72))
- **Permissions in the model menu.** Editing tasks show each agent’s native access modes, including Kimi, Qwen, Copilot, Grok, Cursor, Antigravity and OpenCode. Modes apply to the next turn and can be reduced without losing the conversation. DeepSeek displays its fixed ACP preset. ([#69](https://github.com/PapilotAI/papilot/pull/69))

### Changed

- **Chapter reviews reuse more of the existing build.** Compatible baseline auxiliary files are reused across days, speculative full-paper compilation waits during pending reviews, and every waiting task sees live comparison progress. An incompatible auxiliary cache triggers one baseline rebuild and retry. ([#68](https://github.com/PapilotAI/papilot/pull/68))
- **Review appearance can follow the PDF or be chosen separately.** Keep original PDF colors, or choose light or dark review colors independently of the interface. ([#70](https://github.com/PapilotAI/papilot/pull/70))

### Fixed

- **PDF comparisons preserve reading order and visible content.** Before-and-after crops now follow one whole-document comparison, retain text across physical lines and columns, preserve faint colored ink and moved content, and keep unchanged context readable. Long comparisons no longer stop at a wall-clock deadline; indirect effects require sufficient edit combinations before attribution. ([#58](https://github.com/PapilotAI/papilot/pull/58))
- **Review controls stay usable while selecting and scrolling.** The floating selection menu remains visible outside cropped strips, Find keeps precise selections, and review controls fit narrow localized panes. ([#75](https://github.com/PapilotAI/papilot/pull/75))
- **Claude replies no longer repeat after thinking blocks.** ([#71](https://github.com/PapilotAI/papilot/pull/71))
- **Windows paths, processes and updates work across native Windows and WSL.** Fixes cover paths containing spaces and Chinese characters, command wrappers, SyncTeX lookup, temporary file-sharing failures, process cleanup and update rollback. ([#72](https://github.com/PapilotAI/papilot/pull/72), [#58](https://github.com/PapilotAI/papilot/pull/58))

### Thanks

- [@kilbertert](https://github.com/kilbertert) for the native Windows contribution ([#72](https://github.com/PapilotAI/papilot/pull/72)).
- [@CatIIIIIIII](https://github.com/CatIIIIIIII) for task permissions, review appearance and the Claude reply fix ([#69](https://github.com/PapilotAI/papilot/pull/69), [#70](https://github.com/PapilotAI/papilot/pull/70), [#71](https://github.com/PapilotAI/papilot/pull/71)).

## [0.9.0] - 2026-11-05 — A desktop workspace for your papers

Papilot 0.9.0 brings quicker PDF markup, review comments in the chat composer, a dedicated Version Management workspace, Nix packages and AI reviews with any connected, supported agent. For the full **0.8.0 → 0.9.0** overview, including the desktop apps, compilation improvements, PDF exports and language support delivered in the intervening releases, read the [0.9.0 release introduction](https://github.com/PapilotAI/papilot/blob/v0.9.0/docs/releases/0.9.0/release-notes.md). The entries below describe changes since 0.8.9.

### Added

- **Mark up the PDF with a full set of tools.** A collapsible rail puts text notes, region marks, sticky notes, deletion marks and a hand tool beside the paper. The **Magic pen** opens a wheel of reusable instructions: polish, shorten, fix a short last line, connect or verify. Choose one with a click or number key, or customize its name, instruction and icon in **Settings → Quick notes**. Undo and Redo cover creating, deleting and editing annotations, with familiar keyboard shortcuts. ([#53](https://github.com/PapilotAI/papilot/pull/53), [#60](https://github.com/PapilotAI/papilot/pull/60))
- **Version Management has its own workspace.** Open it from the sidebar to stage files, inspect source diffs, commit, sync and browse version history. Restoring an earlier version creates a new commit and keeps the existing history. Long diffs scroll efficiently, incoming changes are visible, and advanced Git controls remain available in Settings. Returning to the manuscript restores your reading position. ([#51](https://github.com/PapilotAI/papilot/pull/51), [#64](https://github.com/PapilotAI/papilot/pull/64))
- **Edit LaTeX directly while reviewing.** Open a change's **LaTeX** view and edit its proposed source in place, with syntax highlighting and a saved draft. **Save and update PDF** rebuilds the comparison for another review; the manuscript changes only when you apply or commit the task. ([#48](https://github.com/PapilotAI/papilot/pull/48))
- **Native desktop notifications.** Opt in to task alerts, click one to open its task, and preview delivery with a test notification. macOS offers optional notification sounds; Linux follows the desktop environment's sound settings. ([#55](https://github.com/PapilotAI/papilot/pull/55))
- **Install with Nix.** The flake packages the CLI, browser interface and review engine with Node, Git and TeX Live, plus the Electron desktop on Linux. Nix installations stay under package-manager control and discover separately installed agent CLIs. See the [Nix guide](https://github.com/PapilotAI/papilot/blob/main/docs/nix.md) for platforms and setup. ([#45](https://github.com/PapilotAI/papilot/pull/45))

### Changed

- **AI reviews can use any connected, supported agent, with full-length feedback.** Reviews use the agent's normal tools and approval flow. Papilot no longer rejects a paper above its former 180,000-character threshold or silently truncates instructions, skills, comments and findings to its old application limits. Long requests keep their retry IDs across reloads. PDF anchors are still validated, and manuscript changes still need your explicit approval. Provider context windows and service limits still apply. ([#65](https://github.com/PapilotAI/papilot/pull/65))
- **Send review feedback from the chat composer.** Quote text from either the before or after PDF, or comment on a whole change, then send feedback together with instructions, attachments and skills. Drafts survive reloads and keep their original round and location; links take you back to the passage. Empty comments remain drafts without blocking a message or saving accepted changes. ([#46](https://github.com/PapilotAI/papilot/pull/46), [#61](https://github.com/PapilotAI/papilot/pull/61))
- **Edit included notes without starting over.** Correct a note inside the New task panel, save or cancel the edit, or delete it from the task and PDF with Undo. Removing a note from the task still keeps its PDF annotation. Unsaved edits are preserved when switching views and must be resolved before sending the task. ([#36](https://github.com/PapilotAI/papilot/pull/36))
- **Look up references during editing.** Codex editing tasks can use live web search and sandbox networking; Claude and GLM editing tasks can use WebSearch and WebFetch. Configured sandbox restrictions and other tool approvals still apply. ([#54](https://github.com/PapilotAI/papilot/pull/54))
- **Indirect changes are optional work.** **Settings → Review preferences → Track indirect changes** is off by default. Ordinary comparisons skip the whole-document attribution and its extra compilations. Turn it on to see where an edit affects other passages; attribution may require up to 16 additional builds. ([#57](https://github.com/PapilotAI/papilot/pull/57))
- **Choose from 48 searchable skill icons.** Search by English name, translated name or icon ID, and navigate the grid with the keyboard on desktop or mobile. ([#63](https://github.com/PapilotAI/papilot/pull/63))
- **More room for the paper.** Contents moves into a compact PDF-toolbar menu, the redundant section title is removed, note buttons use a compact included-state control, and the sidebar's tools menu is named **Research Tools**. ([#44](https://github.com/PapilotAI/papilot/pull/44), [#56](https://github.com/PapilotAI/papilot/pull/56), [#59](https://github.com/PapilotAI/papilot/pull/59), [#62](https://github.com/PapilotAI/papilot/pull/62), [#64](https://github.com/PapilotAI/papilot/pull/64))

### Fixed

- **Changes with dingbat symbols show in the review again.** When a page used a symbol from the ZapfDingbats font, such as the ✗ and ✓ of `pifont`'s `\ding{55}` and `\ding{51}`, the review showed a broken image for every part of the page with that symbol, often the "after" side of the change itself. The PDF renderer wrote those symbols' text as characters an SVG image may not contain, so the browser refused the whole image. Papilot now leaves that unused text out of the images, which also makes them about 8% smaller.
- **Model selectors match the model a task runs.** Default choices follow the configured runtime, resumed ACP sessions retain their model, and an existing task cannot reset to an unknown default. ([#47](https://github.com/PapilotAI/papilot/pull/47))
- **Antigravity can read selected image attachments.** Each invocation receives access to the chosen image files without granting access to their whole folder. ([#52](https://github.com/PapilotAI/papilot/pull/52))
- **Updates and shutdown recover more reliably.** Prepared updates resume once requests finish, cold desktop update checks have time to initialize, and late agent events after workspace shutdown are ignored. Pasting attachments no longer conflicts with the PDF viewer's native editor. ([#45](https://github.com/PapilotAI/papilot/pull/45))
- **Website demos follow dark mode consistently.** The homepage also has a bilingual privacy notice and a statistics opt-out. ([#39](https://github.com/PapilotAI/papilot/pull/39))

### Security

- Updated KaTeX, glob and related runtime dependencies, overrode affected minimatch versions, and replaced ambiguous whitespace parsing in task captions and skill metadata. ([#41](https://github.com/PapilotAI/papilot/pull/41), [#42](https://github.com/PapilotAI/papilot/pull/42), [#50](https://github.com/PapilotAI/papilot/pull/50))

### Thanks

- [@chengluyu](https://github.com/chengluyu) for the conversation rendering, incremental timeline polling and Git-status caching improvements ([#24](https://github.com/PapilotAI/papilot/pull/24), [#25](https://github.com/PapilotAI/papilot/pull/25), [#26](https://github.com/PapilotAI/papilot/pull/26), [#27](https://github.com/PapilotAI/papilot/pull/27), [#28](https://github.com/PapilotAI/papilot/pull/28)), and the consistent choice lists across the app ([#32](https://github.com/PapilotAI/papilot/pull/32)), introduced in 0.8.8 and carried forward into this release.
- [@CatIIIIIIII](https://github.com/CatIIIIIIII) for editing and deleting included PDF notes ([#36](https://github.com/PapilotAI/papilot/pull/36)) and enabling online lookup in editing tasks ([#54](https://github.com/PapilotAI/papilot/pull/54)).
- [@RIvance](https://github.com/RIvance) for contributing the Nix packaging that grew into the CLI and NixOS desktop support ([#45](https://github.com/PapilotAI/papilot/pull/45)).

## [0.8.9] - 2026-11-04

Papilot 0.8.9 displays CJK text from PDFs whose fonts lack Unicode maps and removes the global two-task concurrency limit.

### Fixed

- **Tasks no longer wait for a global slot.** Papilot ran at most two tasks at a time, counted across all agents and papers, so a third task stayed queued with "Waiting for an available Codex session" even when that agent was idle. Connected, signed-in agents can now start every eligible queued task. Each task still waits for its own active turn, build, review work or delivery, and PDF builds retain their worker limit.
- **Chinese, Japanese and Korean text shows in the PDF view.** Text in fonts that a PDF embeds without a Unicode map, such as the Fandol fonts xeCJK uses by default, was blank in the manuscript and in a review's full paper, while the changes view showed it. Papilot now ships the character maps that pdf.js needs to read these fonts and loads only the one a PDF uses.

## [0.8.8] - 2026-11-04

Papilot 0.8.8 keeps conversations responsive, brings consistent choice lists and comment cards to the workspace, starts AI reviews without waiting for the manuscript preview, and introduces a redesigned website with interactive demos.

### Changed

- **Choices open Papilot's own list.** Theme, accent, language, notifications, update channel, PDF appearance and zoom, the default model, and the LaTeX engine, main file and skill location fields no longer open the system's picker. The list matches Papilot's menus in light and dark mode, marks the current choice, shows theme and accent colours beside their names, groups models by agent, and becomes a sheet on a phone. Arrow keys, Home, End, typed letters, Enter and Escape work as in a system list.
- **Conversations do less work while you type and wait.** Typing no longer renders the conversation again, unchanged replies keep their rendered Markdown, and a running task fetches only new or changed timeline items. Polls that find no changes leave the workspace alone, and the manuscript reuses its Git status while its files and Git state stay unchanged.
- **Review comments match the chat composer.** The comment card has a compact heading, a close button, a field that grows with its text and a round send button. It follows the workspace's light and dark themes and keeps touch-sized controls on a phone.
- **Try the review workflow on the website.** The redesigned landing page opens with an interactive review and shows three animated feature windows, with dark mode and eleven languages. Demo annotations stay aligned while you scroll or resize, and note cards and translated content fit inside the paper view on desktop and mobile.

### Fixed

- **Start an AI review while the preview is compiling.** AI review compiles and reads its own copy of the manuscript, so a stale, running or failed preview no longer prevents it from starting. If that copy cannot compile or be read, it is discarded so retrying after a fix uses the corrected manuscript. The request also allows time for a full compilation.

## [0.8.7] - 2026-11-03

Papilot 0.8.7 prepares the manuscript's PDF while you review, keeps long builds responsive, exports PDFs with notes and makes adding notes to a task feel like sending a message.

### Added

- **Export the PDF, with or without your notes.** The paper's Open PDF button is now a Share menu: open the PDF, export it, or export it with your notes. With notes, every highlight and marked region keeps its colour, and each comment sits in a numbered card in a margin beside the page, joined to its mark. Chinese, Japanese and Korean comments are included. The paper's text, links and bookmarks still work. When a page has more comments than its margin can hold, the cut-off ones are printed in full at the end of the PDF and linked to and from their cards.
- **Delete a finished task in one click.** Once a task's changes are in your manuscript, applied or committed, its review offers Delete beside Archive. It removes the task with its conversation and worktree right away, without asking first; the changes stay in your manuscript. On a narrow phone the two buttons move below the result instead of squeezing it.

### Changed

- **The manuscript's PDF is ready when you commit a task.** A reviewed task changes the manuscript only when you commit or apply it, and its PDF then compiled only once the manuscript was opened: one to four TeX passes, which on a 324-page paper took one and a half to three minutes. Papilot now compiles what committing the task will produce in the background, as soon as its round is ready and again after each decision, so the PDF is usually there the moment you commit: on that paper, 0.8 s after the commit instead of 94 s. Committing, applying a task, a Git action or a review decision starts the build right away, also when the manuscript is not open, and the PDF view updates as soon as a build starts or ends.
- **An edit shows after one TeX pass.** When an edit moves page numbers, references or the bibliography, LaTeX needs several passes. The manuscript now shows the pages of each pass as soon as the next one starts, so the edit appears after the first pass while the numbers settle, at the same place and zoom.
- **The PDF you are waiting for compiles first.** A compilation made ahead of time pauses while the manuscript you look at compiles, and on macOS drops to background priority while other TeX runs, so it takes little from your PDF or a review. When you start waiting for it, it gets full priority, and you see its passes. A build also continues from whichever recent build has the most similar sources, not only the newest one, so it keeps LaTeX's state from the closest version.
- **Papilot keeps responding while it compiles.** Neither Papilot nor the review engine waits for Git, the disk or a compiler while it compiles, so the task list, review page and PDF view stay responsive. After each build, moving your notes from the previous PDF searched every page's text in one go, which on a 324-page paper froze Papilot for about a second; it now lets other requests through between pages. On a 324-page paper the review engine stopped answering for over two seconds whenever a round was published, because each snapshot of the task rehashed all of its files twice, and for up to four seconds whenever a task was created, while its worktree was checked out; accepting a change, committing a task and removing a task also held it, for up to a quarter of a second. It now answers within a few tens of milliseconds throughout, and so does Papilot: from publishing a round to the committed manuscript's PDF, its event loop never waited more than 80 ms.
- **Review rounds are ready sooner.** A round compiles the text before and after the change at the same time, and so does the comparison of uncommitted changes.
- **The whole paper in a review shows at once.** A review shown in the whole paper waited, with only a timer on screen, until the complete new version had compiled, which on a 324-page paper took one to two and a half minutes after the round was ready. That build now starts as soon as the round starts compiling, not after it, and the review shows the round's own chapters with the changes in place right away, then each TeX pass of the whole paper, then the complete PDF, keeping the change you are looking at in place. On that paper the changes appeared 1.2–2.5 s after opening the review.
- **Adding a PDF note to a task works like sending a chat message.** A new note is one line that grows as you type, with a blue send arrow beside it like the chat box's; Enter sends it too. The note flies into the **New task** panel, or onto the **New task** tab when another panel is open, and its popover closes. A note already in the task shows **Included ×** at the bottom right, wherever it appears: in its popover, in **My notes** and in the **New task** panel. Clicking it takes the note back out, and the note flies back. **Clear selection** is now **Remove all from task**. Your own notes no longer show a separate close button; Escape or a click elsewhere closes them, and a new note shows its delete button once it has text.

### Fixed

- **A decided change no longer offers Accept, Reject and Comment.** In a task's review, a change that was already accepted or rejected, also after the task was applied, still showed buttons that did nothing. It now shows the way to the next undecided change, or that the review is complete; Undo changes a decision back.
- **Quitting the desktop app leaves nothing running.** After ⌘Q, the review server of each paper you had worked on kept running for up to 12 hours, so macOS listed Papilot under background activity. The desktop app now owns the review servers it starts, and they stop with it, even if it crashes. A PDF build that was still running is retried when you next open Papilot. In `ps` it is now called "Papilot review server" instead of `node`. Closing the window still keeps the app open, as on any Mac app.

## [0.8.6] - 2026-11-02

Papilot 0.8.6 compiles review builds of a chapter incrementally, so a commit no longer leaves several clean compilations running beside the manuscript's.

### Fixed

- **Review builds no longer recompile chapters from scratch.** A review compiles the changed chapters on their own (`\includeonly`), before and after the change. Those builds started clean every time: about three TeX passes and two BibTeX runs each, which on a thesis kept several compilations running for minutes after a commit and slowed the manuscript's own build. Now each set of chapters continues from its previous build, as full builds already did, and usually needs one pass. The other chapters' cross-references still come from the latest full build.

## [0.8.5] - 2026-11-02

Papilot 0.8.5 brings the Dev channel to the desktop app with small in-place updates, returns you to where you left off, recovers PDF comparisons after a lost connection and lays out the Git panel like Cursor's.

### Added

- **Dev channel and small in-place updates in the desktop app.** Settings → Updates in the desktop app now offers **Stable** and **Dev (GitHub main)**, like the web server. When a new version was built for the installer you have, **Update now** downloads only Papilot's own code, about 5 MB instead of a 330 MB installer, checks that it starts, and restarts when tasks and PDF builds are idle; if it does not start, the previous version and database are restored. A version that needs a newer Electron, Node, Codex or dependencies links to its installer. A nightly build of main is published to the `desktop-dev` prerelease when main has changed, with new installers only when the app shell changed.

### Fixed

- **A PDF whose word positions fail to load no longer freezes the tab.** Papilot falls back to the PDF's own text once instead of retrying forever, which also blocked reloading while a manuscript or review PDF was still opening.
- **Come back to where you left off.** Returning to the manuscript from a task, or to a task from anywhere, opens it where you were instead of at the top: the PDF on the same page and spot, the **PDF / Changes** choice, a task's chat scrolled back through its history, the review within its current change and its PDF / Changes view, an AI review's PDF and the reference check. A chat that was following the latest messages keeps following them. Places survive a reload.
- **Sandboxed Cursor tasks run again.** When Papilot had fetched the Cursor SDK on first use, every sandboxed Cursor run failed with "sandboxing is not supported in this environment", because the SDK could not find its sandbox helper. It finds it now, and the sandbox stays on.
- **Recover PDF comparisons after a lost connection.** Papilot retries brief connection failures, resumes saved builds after a restart, and offers **Check status** when the service remains unavailable. Completed comparisons are recovered without rerunning the agent. Build submissions are deduplicated across retries; a build interrupted by a review-service restart is retried once.

### Changed

- **A Git panel like Cursor's.** The panel now has three views that fold away. **Changes** starts with the commit message and **✓ Commit**, whose arrow also offers **Commit and push**, and lists **Staged changes** and **Changes** with each file's status letter. Hovering over a file shows **+** to stage, **−** to unstage, and an undo arrow that discards its unstaged changes after asking. **Commit graph** shows the history in single rows with branch, remote and tag badges and HEAD as an open circle; its header names the branch, how far it is ahead or behind, and fetch, pull and push. **Worktrees** lists the tasks' checkouts. The tick boxes, the build-output banner (now in the **⋯** menu) and the **Git details** section are gone.
- **Enter sends a PDF note to the chat.** In the note popover, Enter now saves the note and quotes it in the chat, as the arrow does. A note already in the chat just saves, and the note library keeps Enter for saving edits.
- **Notes fly back to My notes.** Clearing the selection or removing a note in the new-task panel sends the cards along an arc into **My notes**, which shows +N for a moment; on a phone they land on the PDF view button, and reduced motion skips the flight. The note library is tighter: the region note and **Add all to task** share a row, and each card's buttons sit beside its location.

## [0.8.4] - 2026-11-02

Papilot 0.8.4 opens folders in the desktop app the way an editor does, starts reviews on the changed sections and keeps the commit step in view.

### Changed

- **The desktop app opens folders like an editor.** **Open a folder** in the paper menu, or **File › Open Folder…** (⌘O), goes straight to the system folder picker, and the chosen folder opens as a paper. There is no import window to fill in: Papilot detects the main file and engine, prepares Git history when needed, and compiles the PDF in the paper's own view. Only a folder with several possible main files asks which one to compile, and a folder that is already a paper opens again. The desktop app no longer offers ZIP imports or typed folder paths, and **Edit paper** shows the paper's folder, with **Change…** to pick another.
- **Reviews open on the changed sections.** The whole paper takes longer to show, so reviews now start on **Changes**. **Settings → Review preferences → Open reviews on** chooses **PDF** instead, and the switch in the review toolbar changes only the review in front of you.
- **The commit step stays in view.** Once every change is decided, the card with Papilot's next step, such as the commit message and **Commit**, floats at the top of the review while you scroll, instead of a bar that only jumped back to it.
- **A calmer Updates page in the desktop app.** **Download desktop updates** appears only when a newer desktop release exists, as the main action beside its version. An up-to-date app shows just its status; **Papilot › Download Updates…** in the app menu still opens the releases page.

## [0.8.3] - 2026-11-02

### Added

- **Review changes in the whole paper.** The review opens on the full paper: the new PDF's pages, with each change shown in place as before, old lines above new, and accepted, rejected or commented on with the same controls. **Changes only** in the review toolbar switches back to the changed sections. Pages are drawn only near where you read, so a 300-page thesis scrolls like a short paper. Reviews rendered by earlier releases open in the whole paper too.
- **Compilation progress while adding a paper.** The import window shows LaTeX's current pass, the pages typeset so far against the paper's page count, and the elapsed time, so a long first compile no longer looks stuck.

### Changed

- **PDF comparisons of long papers in seconds.** Placing each change in the PDF used to parse the paper's whole SyncTeX file once per source line, which on a 324-page thesis meant 2,910 parses and six and a half minutes. The file is now read once per build and every lookup answered from its index, so the same comparison takes about 11 seconds, with identical results.
- **A tidier repository.** Translated READMEs live in `docs/readme/`, community policies in `.github/`, and requirements in `docs/`. Documentation links, the website and translation generators follow the new locations.

### Fixed

- **Separate desktop and web updates.** Desktop checks only published GitHub releases with an uploaded installer for the current OS and CPU, and links to that exact release. It always runs its bundled server, ignores legacy npm activation records, and keeps its update status separate from the web server. Existing desktop installers are directed to a new installer instead of installing future web packages. The web server retains its npm Stable and GitHub Dev channels, startup checks, idle restart and rollback.

## [0.8.2] - 2026-11-02

Papilot 0.8.2 opens local paper folders in place, compiles as fast as latexmk, updates the desktop app in place and speaks eleven languages.

### Added

- **Desktop updates in place.** Like Obsidian, the desktop app now installs newer Papilot releases itself instead of sending you to GitHub Releases. It downloads the release, checks that it starts, and restarts on it when tasks and PDF builds are idle; if it does not start, the previous version and database are restored. A new installer is needed only when a release changes what the app itself provides, and the update notice says so. Settings → Updates shows the installer version next to the running version.
- **Eleven interface languages.** The workspace, the review viewer and error messages read in English, Simplified Chinese, Traditional Chinese, Japanese, Korean, German, French, Spanish, Portuguese, Italian and Swedish. Papilot follows the browser's first supported language until you choose one in **Settings → Language**, and dates and numbers follow it. The website and README are available in the same languages. Prompts and note locations sent to agents stay in English.
- **Change the model during a task.** The model, reasoning effort and fast mode can be changed between turns of a task. Changes apply to the next turn; a turn already running keeps its settings.

### Changed

- **Open local paper folders in place.** In the desktop app, choose or drag in a folder and only its path is used: there are no upload size or file count limits, and existing configuration and main files are detected without scanning caches or reference material. Importing keeps the author's `.latex-review.json` unchanged unless the main file or engine changes. ZIP imports still create a separate copy.
- **Compilation as fast as latexmk in the paper's folder.** Each build continues from the previous one: unchanged files are cloned, latexmk keeps its auxiliary state and decides what to rerun, and a change to a file TeX does not read finishes in about two seconds without running TeX. On a 240 MB thesis, an edit now takes one XeLaTeX pass instead of a five-pass clean build, and opening or importing a paper continues from the author's own latexmk output when present. Working-tree snapshots rehash only changed files, large figures stream to disk, and opening a newly imported paper no longer compiles it again. **Recompile PDF** starts clean, and a build broken by leftover auxiliary files retries clean automatically. See [Compilation performance](docs/performance.md).
- Collapsing the manuscript panel puts its expand button at the far right of the PDF toolbar and hides **Open PDF** until the panel returns.

## [0.8.1] - 2026-11-01 — Desktop Apps and Agent Support

Papilot 0.8.1 adds desktop apps for macOS and Linux, an editable demo paper, and support for Copilot and Grok. It also fixes saving accepted changes to the manuscript while preserving other work in progress.

### Added

- **macOS and Linux desktop apps.** Electron reuses Papilot's React interface and local server, bundling Node, npm, Codex and the review engine. Window controls blend into the sidebar without a separate title bar, and first launch includes an editable example paper with a prebuilt PDF. Native CI builds and tests Apple Silicon/Intel DMG/ZIP and Linux x64 AppImage/deb packages, attaching them to each version release. Branch builds provide downloadable installers and screenshots. Desktop data and updates are separate from the CLI installation.
- **Grok Build CLI support.** Papilot connects through ACP with the CLI’s saved login or configured API credentials. It disables automatic approvals in new and restored sessions and supports streamed replies, tool approvals, images and model selection. Setup guidance and `papilot doctor` include Grok; use `PAPILOT_GROK_BIN` for a custom executable.
- **GitHub Copilot CLI support.** Papilot detects `copilot` and connects through ACP using its local login or configured provider. Tasks support streamed replies, tool approvals, images and session recovery. Papilot selects Agent mode and turns off allow-all for each new or resumed session. Settings and `papilot doctor` include setup guidance; use `PAPILOT_COPILOT_BIN` for a custom CLI path.

### Changed

- Fix task saving: **Commit to manuscript** creates one task-only commit on the current manuscript branch; **Apply to workspace** leaves accepted edits uncommitted. Both update the manuscript, including tasks previously saved to task branches, while preserving unrelated staged and unstaged edits. Conflicts are resolved automatically by AI before PDF review, retaining the save action and commit message; AI asks the author only when the intended content is unclear. When a final passage includes earlier uncommitted edits, preview and confirm **Commit together** instead of receiving a Git error. Worktree details are collapsed under **Git details**.

## [0.8.0] - 2026-11-01 — AI Review and PDF Notes

Papilot 0.8.0 adds AI reviews on task copies of your paper, with concise suggestions beside the relevant PDF passages. Keep selected suggestions on the main manuscript, write private reading notes, and decide which notes to send to an agent. This release also adds reference checks, more agents and a reorganized Settings interface.

### Added

- **AI review on a task copy.** Choose the **AI review** skill to ask Codex, Claude or GLM for short, specific comments without changing the manuscript. Each task preserves its own PDF and anchors suggestions to the reviewed passages. Use the bookmark action to keep selected comments on the main manuscript; the manuscript text stays unchanged. Ignore and restore suggestions, and use the left and right arrow keys to move between them. Reviews use extracted text, equations and captions; they do not inspect figure images.
- **Private PDF notes.** Reading notes stay on the PDF until you explicitly quote them into a task. Create and edit notes in the same compact card, click the text to edit, and save and close with Escape or a click outside. The notes library shares these controls and preserves drafts if saving fails.
- **A development update channel.** Choose **Dev (GitHub main)** in Settings → Updates to install a specific development build, or return to **Stable** for npm releases. Both channels preserve your data and retain the previous installation for rollback.

- **Codex can see the PDF.** New Codex tasks get a `view_pdf` tool: Codex asks for the pages where source lines or printed page numbers appear, in its worktree or in the accepted text, and Papilot compiles them and draws the pages as images that Codex opens with its image viewer. Codex uses it when the look of the page matters, such as line breaks and spacing, and the conversation shows each look. Only the chapters needed are compiled, and the review after the turn reuses the build.

- **Compilation problems beside Recompile.** A quiet log icon counts the last build's undefined references and citations, duplicate labels, missing files and errors; overfull lines and package remarks are listed but never counted. Open it to see each problem with its file, line and page, jump to the exact spot on the PDF (SyncTeX places it, down to the `??`), read the raw log, or prefill a Fix LaTeX warnings task. A failed rebuild keeps the last PDF and says so in one line.

- **One model menu for every agent.** The agent buttons and model list become one searchable menu, like OpenCode's: every available agent's models, grouped by agent with recent choices first, so one choice sets both the agent and the model. Type to search, or use the arrow keys and Enter; reasoning effort and fast mode follow the chosen model. An agent that cannot be used yet says why in its group.

- **Claude on your Claude plan.** With Claude Code installed and signed in, Claude tasks run `claude -p` on that login, so a Claude plan works without an API key. Edits in the worktree are accepted, commands run in Claude Code's sandbox, anything that would need approval is declined and noted, and each task resumes its session. Without Claude Code, Claude still runs through the Agent SDK with an API key.

- **More agents, found automatically.** Cursor (through the Cursor SDK, with `CURSOR_API_KEY`), GLM (Claude Code on Zhipu's Anthropic-compatible endpoint, with `ZHIPU_API_KEY` or `ZAI_API_KEY`), DeepSeek (`dsh acp` from DeepSeek Harness), Qwen Code (`qwen --acp`) and OpenCode (`opencode acp`) join the agent menu. Papilot offers only the agents it finds on the host, looks again on **Reconnect**, and names the rest in Settings → Runtime & diagnostics. DeepSeek keeps its workspace sandbox, Qwen runs in Auto Edit mode, and OpenCode asks before commands and anything outside the worktree. `papilot doctor` checks each of them and lists agents that are not set up for information only.
- **Bibliography checks.** A change to a `.bib` file is reviewed entry by entry, with every field and where the paper cites each entry; hunks of one entry are decided together. Papilot looks up added and modified entries in Crossref, DBLP and arXiv (DOIs through doi.org) and marks each as verified, differing from its record or not verified, with the record beside it. Accepting an entry that is not verified asks first, and **Accept all** leaves it for you. Removed entries the paper still cites, duplicate keys and new citations without an entry are flagged too, and agents are told never to invent references. Turn the lookups off in **Settings → Check references online**.
- **Reference check.** Under **More** in the sidebar, check the whole bibliography: citations without an entry, duplicate keys, the same work under two keys, uncited entries, and each entry against Crossref, DBLP and arXiv. Mark an entry no source knows as **I checked it myself**, which reviews then honour, and ask an agent to find out what happened with the rest, in a new task you can edit first; it reports and changes nothing.
- **Kimi Code support.** Choose Kimi for paper-editing tasks using your local Kimi Code CLI login. The ACP adapter supports model and thinking-level selection, streamed replies, image inputs, tool approvals, cancellation and session recovery. Diagnostics include Kimi CLI availability; set `PAPILOT_KIMI_BIN` for a custom executable path.

### Changed

- **Tasks stay available until you archive them.** Leaving a finished task or restarting Papilot keeps it in the task list, including AI reviews and conversations without manuscript edits. After applying or committing, the saved status offers **Archive**; it only archives when you click it, and the conversation and review remain available.
- **Settings organized by purpose.** Appearance, notifications, sharing, updates, skills and runtime setup have dedicated pages. Agent details show availability and setup instructions, LaTeX settings show the detected installation, shortcuts have an interactive keyboard overview, and custom skills can choose their own icons.
- **Quieter review navigation.** Indirect PDF changes start collapsed, with a preference to expand them. Scrolling and change navigation stay inside the review, and sending a task animates it into the sidebar while keeping the manuscript open.

### Fixed

- Jumping to a section from the contents no longer moves keyboard focus into the PDF later, the next time that page redraws, for example after collapsing the side panel.
- Unsaved note edits are saved before navigating away; failed saves keep the draft visible for retry.
- AI review annotation changes synchronize across browsers, and restoring a suggestion cannot create a duplicate during a simultaneous refresh.
- Preserved review PDFs remain available after moving a paper and updating its repository path. Keeping a suggestion on the manuscript verifies its current location and avoids duplicate copies.

## [0.7.0] - 2026-10-31 — Fully Modernized UI and Interactions

Papilot 0.7.0 brings a fully refreshed workspace for reading, annotating, revising and reviewing papers. Compact controls, clearer navigation and smoother transitions keep the manuscript at the center, with new ways to organize feedback and save accepted changes.

### Changed

- **A modernized workspace.** A simpler sidebar, compact search and archive controls, two-line task titles, clearer status indicators and consistent menus make tasks easier to scan. Agent, model and reasoning-effort controls use the provider's own labels.
- **View switches that feel like switches.** PDF / Changes and Review / Split / Chat use compact segmented controls. Workspace layouts transition smoothly, preserve keyboard focus and respect reduced-motion preferences. The new-tab action stays at the far right of the whole workspace.
- **More room for the paper.** Resize the PDF and conversation panels, or collapse the manuscript side panel while keeping its tab, draft and width. Resizing can restore fit-to-width, and narrow layouts keep review actions and navigation available instead of hiding them too early.
- **One place to compose a task.** PDF notes, group instructions, skills, attachments and the revision prompt share the task composer. Starting a task keeps the manuscript open; task titles are generated from prompts and annotations, with pending and retry states.
- **Clearer review controls.** Review progress, history, source display, batch decisions and navigation have a more compact presentation. Tasks that finish with an answer and no manuscript changes show a completed conversation without an empty review.
- **Choose where accepted changes go.** For new tasks, accepting an edit keeps it inside the task until review is complete. Choose **Apply to working directory** to leave the accepted changes uncommitted, or **Commit to task branch** to save them on a separate `papilot/…` branch. The inline commit editor offers an agent-generated message that you can edit, and preserves the draft across view changes. Existing tasks retain their original delivery behavior; later rounds of a new task use its chosen destination.

### Added

- **Color-grouped PDF annotations.** Mark passages with a compact pen and color palette, collect related notes into collapsible groups and give each group its own instructions. Select individual notes or whole groups for a task; unsent notes stay available for later work.
- **Editable, more precise notes.** Quotes show the selected words separately from your instructions in compact cards. Edit a note in place, undo note edits or deletion from the keyboard, and follow links between sent notes and the resulting review changes.
- **Files and images in conversations.** Add files, drag them onto the composer or paste images into new tasks and follow-up messages. Image previews, upload retries and persistent attachment drafts keep supporting material with the task.
- **A skill library in Settings.** Search and preview skills, create or edit global and paper-specific skills, and copy built-in skills to customize them. Saved skills become available in the composer immediately.
- **Guided paper imports.** Open a local LaTeX folder or drop a ZIP, detect the main document and compiler, prepare Git history and try compilation. A failed build can be retried, repaired with an assistant or saved to resume later.
- **Paper management from the picker.** Edit a paper's name and repository path, or remove it from Papilot while preserving its files and Git history on disk.
- **A compact Git overview.** See task worktrees and commit history alongside file changes, making it easier to follow revisions across tasks and branches.
- **Customizable review shortcuts.** Change or clear shortcut bindings in Settings, with conflict detection and a way to restore defaults.
- **Diagnostics inside Settings.** Check the host and a selected paper, inspect failures, retry checks and copy a report with sensitive details redacted. Settings also includes project, contribution, changelog and third-party license links.
- **In-app updates.** A new-version indicator offers installation from the browser. Papilot waits for active work to finish, restarts and reconnects, while retaining the previous installation for rollback.

### Fixed

- PDF annotations survive recompilation when their text can be placed again. Notes whose locations cannot be confirmed are flagged instead of silently moved to the wrong passage.
- Compilation controls distinguish building, successful and failed states, with clearer retry behavior and preserved notes and drafts.
- The selected paper and manuscript view return after reload, and creating a task no longer unexpectedly replaces the manuscript view.
- Review controls, long paths and comment editors fit narrow panels and phone screens; toolbar wrapping keeps actions accessible.
- Conversation, annotation and commit drafts survive layout changes, feedback submission and recoverable loading failures.
- The review's own bar stays under Papilot's PDF tools. When something scrolled the whole review page rather than its paper, the bar slid away and the tools sat over the PDF.

## [0.6.0] - 2026-10-30

### Added

- The PDF review lists the places an edit changes away from its own lines under that edit: the uses of a redefined macro, equations and references renumbered after an inserted equation, a new bibliography entry. The first three are shown and **Show N more** renders the rest. The places have no buttons; deciding the edit decides them. When a round has several edits, Papilot compiles the accepted text with some of them to tell which edit causes each change, so such a round can take longer to build.

### Changed

- On touch screens, the review and the PDF view select text with Papilot's own highlight, handles and **Add note** menu instead of the system's, which covered Papilot's: a long press picks a word, dragging extends it, and the handles move its ends.
- Every PDF build of a day prints the same date: Papilot sets TeX's `SOURCE_DATE_EPOCH` to the local date, unless you set it, so `\today` shows today and `\time` shows 12:00. A build kept from an earlier day is rebuilt rather than compared with today's.

### Fixed

- On phones, a long file path no longer widens the review past the screen, which cut the diff in half and put its buttons under the PDF tools.
- On phones, notes and comments are written in a card under the review toolbar, which the keyboard never covers. A note closed before it is written no longer blocks the next selection, and one left half-written reopens after a reload.

## [0.5.0] - 2026-10-29

### Added

- **Changes** beside **PDF** on the PDF page shows what changed since the last commit as a typeset diff, like a task's review. Each change can be staged, unstaged or reverted on its own (**Undo revert** puts a revert back), so one revision can become several commits.

### Changed

- The Git panel's checkboxes are the Git index: a ticked file is staged, a half-ticked one partly staged. **Commit** takes what is staged, or with nothing staged, every file but build output as before.

## [0.4.0] - 2026-10-29

### Added

- **People**: invite an advisor or co-authors to chosen papers. They sign in with a passkey at a public HTTPS address (`PAPILOT_ACCOUNT_ORIGIN`, for example Tailscale Funnel on port 10000), see only the papers you share, and can work in them as you do. Their messages and notes show their name. You can unshare a paper, remove a device or a person at any time, and get your own passkey to use the public address. Invite only people you would trust with access to the computer Papilot runs on: agents and builds can read any file on it.

### Changed

- Commit messages are written by the agent's small model (GPT Luna, Claude Haiku or Gemini Flash, when the agent offers one), and a finished review's message is written as soon as you decide the last change, so **Commit…** usually opens with it ready. The generate button writes a new one.

### Fixed

- Mathematical letters such as 𝐹 no longer turn into Hangul syllables in PDF note quotes, marked regions and review diffs.
- The **Language** setting uses the same menu as the model picker, instead of the browser's plain list with a different size and arrow.

## [0.3.0] - 2026-10-29

### Added

- A finished review offers an optional **Commit…**: the task's agent writes the message, and **Commit and push** pushes too. Accepted changes are still in the manuscript without it.
- The Git panel's ✨ button writes the commit message, like Cursor's: the agent you chose reads the ticked files' changes and follows the style of your recent commits.
- When your branch and its upstream have both changed, the Git panel offers **Merge**; an agent resolves the conflicts, and you read the diffs, then **Commit merge** or **Abort merge**.
- Untracked build output (LaTeX's `.aux`, `.log` and the like, minted's cache, `.DS_Store`) gets **Add to .gitignore**, which adds one pattern per kind of file.

### Fixed

- A task no longer stops at **This step needs attention** when the agent's own edits stop the PDF build, for example by also editing a project note outside the paper's source folder. The agent gets the error and fixes it in one more turn, and its instructions now say which files the review covers.
- Build output in the Git panel is unticked from the moment it appears, so a quick commit cannot include it.
- **Accept all** and **Reject all** no longer break onto two lines or slide under the PDF tools in a narrow review panel or on a phone. Their count is a badge, and the toolbar makes room in steps, down to each button's icon and count.

## [0.2.0] - 2026-10-29

### Added

- Skills: type `/` in any prompt, or pick a suggestion on the new-task page, to run **Polish**, **Proofread**, **Shorten**, **Check math**, **Consistency**, **Fix LaTeX warnings** or **Address reviewers** without writing the prompt. Add your own as Markdown files in `~/.papilot/skills` or a paper's `.papilot/skills`.
- **Settings** in the sidebar holds **Appearance** (light, dark or the system setting, for the workspace and the review viewer; in dark, PDF pages turn dark too), **Language** (English or Simplified Chinese, following the browser by default) and **Notifications** (a browser notification when a task needs your reply, its review is ready, or it stops with an error while Papilot is in the background).
- **Notes** in the PDF review: select any text, including accepted or unchanged text, or mark a region, and send the notes to the task's agent together.
- Agent replies typeset LaTeX mathematics.
- `papilot doctor` checks the environment and suggests fixes without installing software or changing papers; `--repo` checks a paper and `--json` outputs a report for scripts.

### Changed

- The chat shows what you did rather than the prompt the agent receives: a skill by name with your words, and sent review feedback as its decisions and comments.
- **Send feedback** asks only for comments, or for a round you rejected entirely; accepted and rejected decisions reach the agent with your next message.
- Decided changes leave the current review and become clean PDF text. **History** holds earlier diffs and **Undo last decision**; sending feedback shows the agent's progress until new changes arrive.
- The PDF's contents sit in the side panel beside Notes and Git.

### Fixed

- **Send feedback** includes accepted and rejected review decisions, so a round without comments can still be sent to the agent. Queued or delivered feedback no longer prompts another send.
- Claude is available with `ANTHROPIC_AUTH_TOKEN`, the key a gateway or another service's Anthropic-compatible `ANTHROPIC_BASE_URL` uses, instead of asking for an Anthropic API key. The guide shows how to map the model menu onto that service's models.
- The macOS background service keeps the tool search path of the shell it was installed from, and `PAPILOT_SERVICE_PATH` picks a particular TeX or Python installation for it.
- KOMA-Script papers build and review correctly.
- Build errors show the TeX diagnostic together with any Python helper exception, such as one from `latexminted`.

## [0.1.1] - 2026-10-27

### Changed

- Papilot listens on port 7274 by default, which spells PAPI on a phone keypad. Use `--port 4317` or `PAPILOT_PORT=4317` to keep the old port.

## [0.1.0] - 2026-10-27

The first release on npm.

### Added

- `npm install -g papilot` and the `papilot` command. `papilot demo` adds a 26-page example paper, and `papilot codex login` signs in to Codex.
- An existing Codex of the tested version or newer is used as it is; otherwise Codex is installed once on first start. The Claude Agent SDK is downloaded the first time Claude is used with an API key.
- Tasks run on Codex, Claude or Antigravity, each in its own Git worktree, with up to two at once.
- Every change comes back as a typeset PDF diff to accept, reject or comment on. Each decision can be undone, and Accept all and Reject all act only on undecided changes.
- A PDF reader with contents, search, zoom and exact text selection. Notes on a passage or a marked region reach the agent with their LaTeX lines.
- A Git panel to diff files, commit the chosen ones, and fetch, pull or push.
- Remote access through Tailscale, and a background service on macOS.

[Unreleased]: https://github.com/PapilotAI/papilot/compare/v0.18.0...HEAD
[0.18.0]: https://github.com/PapilotAI/papilot/compare/v0.17.2...v0.18.0
[0.17.2]: https://github.com/PapilotAI/papilot/compare/v0.17.1...v0.17.2
[0.17.1]: https://github.com/PapilotAI/papilot/compare/v0.17.0...v0.17.1
[0.17.0]: https://github.com/PapilotAI/papilot/compare/v0.16.0...v0.17.0
[0.16.0]: https://github.com/PapilotAI/papilot/compare/v0.15.0...v0.16.0
[0.15.0]: https://github.com/PapilotAI/papilot/compare/v0.14.1...v0.15.0
[0.14.1]: https://github.com/PapilotAI/papilot/compare/v0.14.0...v0.14.1
[0.14.0]: https://github.com/PapilotAI/papilot/compare/v0.13.0...v0.14.0
[0.13.0]: https://github.com/PapilotAI/papilot/compare/v0.12.1...v0.13.0
[0.12.1]: https://github.com/PapilotAI/papilot/compare/v0.12.0...v0.12.1
[0.12.0]: https://github.com/PapilotAI/papilot/compare/v0.11.0...v0.12.0
[0.11.0]: https://github.com/PapilotAI/papilot/compare/v0.10.4...v0.11.0
[0.10.4]: https://github.com/PapilotAI/papilot/compare/v0.10.3...v0.10.4
[0.10.3]: https://github.com/PapilotAI/papilot/compare/v0.10.2...v0.10.3
[0.10.2]: https://github.com/PapilotAI/papilot/compare/v0.10.1...v0.10.2
[0.10.1]: https://github.com/PapilotAI/papilot/compare/v0.10.0...v0.10.1
[0.10.0]: https://github.com/PapilotAI/papilot/compare/v0.9.4...v0.10.0
[0.9.4]: https://github.com/PapilotAI/papilot/compare/v0.9.3...v0.9.4
[0.9.3]: https://github.com/PapilotAI/papilot/compare/v0.9.2...v0.9.3
[0.9.2]: https://github.com/PapilotAI/papilot/compare/v0.9.1...v0.9.2
[0.9.1]: https://github.com/PapilotAI/papilot/compare/v0.9.0...v0.9.1
[0.9.0]: https://github.com/PapilotAI/papilot/compare/v0.8.9...v0.9.0
[0.8.9]: https://github.com/PapilotAI/papilot/compare/v0.8.8...v0.8.9
[0.8.8]: https://github.com/PapilotAI/papilot/compare/v0.8.7...v0.8.8
[0.8.7]: https://github.com/PapilotAI/papilot/compare/v0.8.6...v0.8.7
[0.8.6]: https://github.com/PapilotAI/papilot/compare/v0.8.5...v0.8.6
[0.8.5]: https://github.com/PapilotAI/papilot/compare/v0.8.4...v0.8.5
[0.8.4]: https://github.com/PapilotAI/papilot/compare/v0.8.3...v0.8.4
[0.8.3]: https://github.com/PapilotAI/papilot/compare/v0.8.2...v0.8.3
[0.8.2]: https://github.com/PapilotAI/papilot/compare/v0.8.1...v0.8.2
[0.8.1]: https://github.com/PapilotAI/papilot/compare/v0.8.0...v0.8.1
[0.8.0]: https://github.com/PapilotAI/papilot/compare/v0.7.0...v0.8.0
[0.7.0]: https://github.com/cu1ch3n/papilot/compare/v0.6.0...v0.7.0
[0.6.0]: https://github.com/cu1ch3n/papilot/compare/v0.5.0...v0.6.0
[0.5.0]: https://github.com/cu1ch3n/papilot/compare/v0.4.0...v0.5.0
[0.4.0]: https://github.com/cu1ch3n/papilot/compare/v0.3.0...v0.4.0
[0.3.0]: https://github.com/cu1ch3n/papilot/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/cu1ch3n/papilot/compare/v0.1.1...v0.2.0
[0.1.1]: https://github.com/cu1ch3n/papilot/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/cu1ch3n/papilot/releases/tag/v0.1.0
