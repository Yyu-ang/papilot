# Papilot 0.17.1

If you're upgrading from **0.16.0**, go straight to **0.17.1**. You can now access your computers with Papilot Connect, write and review Typst and Markdown documents, and upload entire folders from the workspace.

If you already installed **0.17.0**, this update fixes two delays that could make a restored workspace feel frozen.

## How to update

- **Desktop 0.16.0** — Quit Papilot and install the matching **0.17.1** package from the [release assets](https://github.com/PapilotAI/papilot/releases/tag/v0.17.1). The desktop runtime changed, so this upgrade needs the full installer. You can skip 0.17.0.
- **Desktop 0.17.0** — Open **Settings → Updates** and choose **Update now**. Papilot downloads only the application code. If the window isn't responding, quit and install 0.17.1 from the release assets.
- **Mac installers** — Download the DMG for [Apple Silicon](https://github.com/PapilotAI/papilot/releases/download/v0.17.1/Papilot-0.17.1-mac-arm64.dmg) or [Intel](https://github.com/PapilotAI/papilot/releases/download/v0.17.1/Papilot-0.17.1-mac-x64.dmg) and replace Papilot in Applications. Your documents, tasks and settings stay in place.
- **Package managers** — Update through Homebrew, WinGet, Scoop, APT or your AUR helper when the new package reaches your channel.
- **CLI or web server** — With Node.js 22.22 or newer, run `npm install -g papilot@0.17.1` and restart Papilot.
- **VS Code** — Update [Papilot Workspace](https://marketplace.visualstudio.com/items?itemName=PapilotAI.papilot-vscode) from the Marketplace.

## Fixed in 0.17.1

- **Clicks after reopening a project.** Papilot used to build a hidden list of files and folders while restoring a document or task. Large projects could leave the window visible but unresponsive. Papilot now reads the list when you open **Files** and removes the rows when you close it. Loading the manuscript or opening **Files** for the first time in a large project can still take several seconds.
- **Startup and refresh delays.** In 0.17.0, checking the version of the Papilot Connect helper, `cloudflared`, could stall the workspace even if you had never used Connect. Papilot now checks the helper on demand and continues serving other requests during the check.

[Fix and regression tests in #461](https://github.com/PapilotAI/papilot/pull/461) · [Compare 0.17.0 to 0.17.1](https://github.com/PapilotAI/papilot/compare/v0.17.0...v0.17.1)

## New since 0.16.0

These features first shipped in 0.17.0 and are included in 0.17.1.

### Papilot Connect

- **Remote access.** Sign in under **Settings → Papilot Connect** to link a computer. Switch between local and linked computers from the sidebar. The desktop app includes `cloudflared`, and CLI installations can download and verify it through a proxy. ([#435](https://github.com/PapilotAI/papilot/pull/435), [#455](https://github.com/PapilotAI/papilot/pull/455), [#459](https://github.com/PapilotAI/papilot/pull/459))
- **Settings Sync.** Choose which preferences to sync across devices, including appearance, reading and review settings, quick notes, agent defaults, skills, memory and activity statistics. ([#435](https://github.com/PapilotAI/papilot/pull/435))
- **Headless servers.** Use `papilot --headless` on a machine without a display and `papilot connect login` to sign in from a terminal. Manage background services with `papilot service` on Linux and macOS. ([#449](https://github.com/PapilotAI/papilot/pull/449))

### Typst and Markdown

- **Typst.** Open a `.typ` project or choose a Typst Universe template under **New document → Templates**. After installing the `typst` CLI, you can preview the PDF as you edit, jump back to the source, review by section and check citations and bibliographies. ([#422](https://github.com/PapilotAI/papilot/issues/422), [#424](https://github.com/PapilotAI/papilot/pull/424), [#430](https://github.com/PapilotAI/papilot/pull/430), [#446](https://github.com/PapilotAI/papilot/pull/446))
- **Markdown.** Open a single file without adding Git or extra files to its folder. Read in Paper, GitHub or HotCRP style, annotate text, review formatted changes and print to PDF. Math, local images and live word and character counts are supported. ([#424](https://github.com/PapilotAI/papilot/pull/424), [#446](https://github.com/PapilotAI/papilot/pull/446))

### Workspace and review

- **Files.** Drop files or entire folders into the project or a subfolder. Create folders, rename or move entries, preview images and PDFs, and reveal files on your computer. Papilot also removes fixed limits on attachments, archive imports and editor drafts. ([#431](https://github.com/PapilotAI/papilot/pull/431))
- **Editing permissions.** New editing tasks use the agent's native **Auto** mode when available, or **Full access** when offered. Saved per-agent preferences still apply. ([#431](https://github.com/PapilotAI/papilot/pull/431))
- **Welcome screen and tabs.** Start a document, open a project or connect to Overleaf from the new welcome screen. Browse chats in one reusable preview tab. Double-click it or choose **Keep open** to keep a conversation beside the next one. ([#454](https://github.com/PapilotAI/papilot/pull/454), [#458](https://github.com/PapilotAI/papilot/pull/458))
- **Review.** See which changes address each annotation, including across files and review rounds. In Side-by-Side review, view linked annotations and use **Comment** to add feedback to your chat draft. ([#445](https://github.com/PapilotAI/papilot/pull/445), [#456](https://github.com/PapilotAI/papilot/pull/456))
- **Interface.** Collaboration settings and the Windows setup window have simpler layouts. Queued task tabs use a steady amber dot. ([#424](https://github.com/PapilotAI/papilot/pull/424), [#433](https://github.com/PapilotAI/papilot/pull/433))

### Desktop updates

Starting with 0.17.0, Papilot can download and verify full desktop updates in the app. You can track progress, cancel a download and resume it later. Supported Windows installations and writable Linux AppImages can replace themselves and reopen. On macOS, automatic replacement requires a writable app signed with a Developer ID and running from its installed location. Otherwise, Papilot downloads the DMG and shows it in Finder. ([#343](https://github.com/PapilotAI/papilot/pull/343), [#432](https://github.com/PapilotAI/papilot/pull/432), [#447](https://github.com/PapilotAI/papilot/pull/447))

### Reliability and security

- Improved how Papilot handles project files, links, archives, PDF uploads and web content. Updated 22 dependencies. ([#429](https://github.com/PapilotAI/papilot/pull/429), [#436](https://github.com/PapilotAI/papilot/pull/436), [#437](https://github.com/PapilotAI/papilot/pull/437), [#438](https://github.com/PapilotAI/papilot/pull/438), [#441](https://github.com/PapilotAI/papilot/pull/441), [#442](https://github.com/PapilotAI/papilot/pull/442), [#444](https://github.com/PapilotAI/papilot/pull/444), [#450](https://github.com/PapilotAI/papilot/pull/450), [#451](https://github.com/PapilotAI/papilot/pull/451))
- Fixed review and Git problems involving reverts, merge conflicts and overlapping builds. Improved source draft recovery, pop-out editors, tab focus, folder browsing and VS Code review performance. ([#427](https://github.com/PapilotAI/papilot/pull/427), [#439](https://github.com/PapilotAI/papilot/pull/439), [#440](https://github.com/PapilotAI/papilot/pull/440), [#448](https://github.com/PapilotAI/papilot/pull/448), [#452](https://github.com/PapilotAI/papilot/pull/452))
- Improved Overleaf sync with self-hosted servers. Refreshing Codex now picks up updates without interrupting active turns, and Antigravity retries a temporary model catalog timeout. ([#421](https://github.com/PapilotAI/papilot/issues/421), [#423](https://github.com/PapilotAI/papilot/pull/423), [#434](https://github.com/PapilotAI/papilot/pull/434), [#443](https://github.com/PapilotAI/papilot/pull/443), [#453](https://github.com/PapilotAI/papilot/pull/453))

## Thanks

- [@chengluyu](https://github.com/chengluyu) improved file handling, security, Git, review, desktop updates, document support and workspace reliability. ([#436](https://github.com/PapilotAI/papilot/pull/436), [#437](https://github.com/PapilotAI/papilot/pull/437), [#438](https://github.com/PapilotAI/papilot/pull/438), [#439](https://github.com/PapilotAI/papilot/pull/439), [#440](https://github.com/PapilotAI/papilot/pull/440), [#441](https://github.com/PapilotAI/papilot/pull/441), [#442](https://github.com/PapilotAI/papilot/pull/442), [#443](https://github.com/PapilotAI/papilot/pull/443), [#444](https://github.com/PapilotAI/papilot/pull/444), [#446](https://github.com/PapilotAI/papilot/pull/446), [#447](https://github.com/PapilotAI/papilot/pull/447), [#448](https://github.com/PapilotAI/papilot/pull/448), [#450](https://github.com/PapilotAI/papilot/pull/450), [#451](https://github.com/PapilotAI/papilot/pull/451), [#452](https://github.com/PapilotAI/papilot/pull/452))
- [@jiangsy](https://github.com/jiangsy) fixed Overleaf sync and added Side-by-Side review comments. ([#423](https://github.com/PapilotAI/papilot/pull/423), [#445](https://github.com/PapilotAI/papilot/pull/445))
- [@YJW2000](https://github.com/YJW2000) improved Antigravity model discovery and proposed in-app updates for Windows. ([#434](https://github.com/PapilotAI/papilot/pull/434), [#343](https://github.com/PapilotAI/papilot/pull/343))
- [@Mornedusk](https://github.com/Mornedusk) fixed the folder browser and improved Windows test portability. ([#427](https://github.com/PapilotAI/papilot/pull/427), [#428](https://github.com/PapilotAI/papilot/pull/428))
- [@measureer](https://github.com/measureer) reported a sync issue with self-hosted Overleaf. ([#421](https://github.com/PapilotAI/papilot/issues/421))
- [@hexinzgca](https://github.com/hexinzgca) requested Typst support. ([#422](https://github.com/PapilotAI/papilot/issues/422))

[Full changelog](https://github.com/PapilotAI/papilot/blob/v0.17.1/CHANGELOG.md) · [All changes since 0.16.0](https://github.com/PapilotAI/papilot/compare/v0.16.0...v0.17.1)
