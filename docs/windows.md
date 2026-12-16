# Windows setup

Windows support is available from Papilot 0.9.1. Install the desktop app with **Scoop**, **WinGet**, or a direct download from [GitHub Releases](https://github.com/PapilotAI/papilot/releases/latest):

```powershell
# Scoop (official Papilot bucket)
scoop bucket add papilot https://github.com/PapilotAI/scoop-bucket
scoop install papilot/papilot

# WinGet
winget install PapilotAI.Papilot
```

You can also download the Windows installer (`Papilot-VERSION-win-ARCH.exe`) or portable app (`Papilot-VERSION-win-ARCH-portable.exe`) directly. The installer lets you choose an installation folder and adds Start menu and desktop shortcuts; the portable app runs without installation. Both include Node.js and npm; install Codex yourself. Windows installers are unsigned. The desktop workflow builds and tests Windows x64 and ARM64 alongside macOS and Linux.

## Update Papilot

Open **Settings → Updates** (or choose **Papilot → Check for Updates…**) and click **Update now** when a newer version is available. Papilot uses a small app-only code update (~5 MB) whenever the desktop shell is unchanged.

When a release requires a new desktop shell, Papilot downloads the exact official `win-x64` or `win-arm64` installer inside the app with live download progress, cancellation and HTTP `Range` resume, verifies its size and SHA-256 against `desktop.json`, and waits for running tasks and PDF builds to finish:

- **Installed app (NSIS, Native Windows and WSL modes)**: closes Papilot, upgrades the registered per-user installation silently (`/S /currentuser`), verifies the upgraded version and reopens Papilot automatically. In WSL mode, the WSL runtime updates on the next launch.
- **Portable app**: replaces the writable portable executable after exit (with automatic rollback on error) and reopens it, or reveals the verified download if the folder is read-only.
- **Remote sessions**: link directly to the matching `.exe` asset instead of the GitHub Releases page. Your documents and settings stay in place.

## Choose an environment

The Windows desktop app recommends **WSL** on first launch. The setup screen detects installed distributions and checks Node.js/npm, Git and LaTeX in the selected environment. Missing tools get links to their official installation guides; **Check again** refreshes the results after installation. An existing environment selection is preserved. You can change it in **Settings → General → Environment**, or the **Environment** app menu.

- **Windows** uses the Windows installations of Git, TeX and agents, and stores app data under `%APPDATA%\Papilot`.
- **WSL** keeps the same Windows window but runs Papilot's backend, Git, TeX and agents inside the selected Linux distribution. Agent sign-ins stay in that distribution. App data is under `~/.local/share/papilot-desktop/data`, separate from Windows and from other distributions.

If WSL is missing, the setup screen offers a copyable `wsl --install -d Ubuntu` command and Microsoft's installation guide. Run it in an administrator PowerShell, restart if requested, then open Ubuntu to finish its first setup. Inside that distribution, install Linux Node.js LTS (22.22+), npm, Git and TeX Live. Windows tools do not count as Linux dependencies. Choose the distribution and click **Prepare WSL**. This installs Papilot's Linux dependencies in its own user directory, without using Windows `node_modules`. Install Codex inside the distribution too (`npm install -g @openai/codex`); a Windows Codex does not count. The first setup needs access to your npm registry from WSL; subsequent launches use the prepared copy. Failed or canceled setup can be retried, with details available in an expandable log.

The Windows runtime already includes Node.js and npm. Version Management is disabled when Git is missing in the selected backend environment, with a link to installation instructions. Normal workspace refreshes detect Git after installation and enable the entry; restoring a saved page cannot bypass the check. The example PDF can be read without Git or TeX, including after a restart. Installing Git initializes version management for the same example project while preserving its source edits and notes. An edited source is never marked as matching the bundled PDF; compiling edits requires Git and TeX. WSL preparation requires Linux Node.js and npm. Tool detection checks the TeX commands (`latexmk`, `synctex` and a LaTeX engine); a paper may need additional TeX packages. Agent sign-in is checked separately inside the workspace.

The folder picker starts in `\\wsl.localhost\DISTRIBUTION\home`. Prefer keeping WSL papers in the Linux filesystem. Windows drive folders are translated using that distribution's `wslpath`; folders in another distribution are rejected. Switching keeps each environment's paper list and tasks, and requires running tasks to finish or stop first. It does not move papers or copy agent credentials between environments.

WSL localhost forwarding must be enabled so the Windows window can reach the Linux backend. WSL uses its own proxy configuration. Use a packaged Windows app, including an unpacked `desktop:build -- --dir` build, for this mode; a development checkout needs the generated `.desktop/wsl` payload first.

## Build and run

Install an official Node.js distribution (22.22 or newer) and Git for Windows, then open a new PowerShell window. Install TeX Live for Windows to compile papers. Make sure `latexmk`, your LaTeX engine (`pdflatex`, `xelatex` or `lualatex`) and `synctex` are available. TeX Live includes the Perl runtime used by latexmk. With MiKTeX, install the latexmk package and make a Perl runtime available on `PATH`. MiKTeX can use the Perl bundled with Git for Windows when its `perl.exe` is on `PATH`. The desktop example PDF can be read without TeX.

If the first `perl.exe` on `PATH` is from Git for Windows or MSYS2, Papilot uses TeX Live's bundled Perl for `latexmk` so projects in non-ASCII paths compile and BibTeX can find their databases. The setting applies only to TeX Live's `latexmk` during a Papilot build.

```powershell
node --version
git --version
npm.cmd ci
npm.cmd run desktop
```

Use `npm.cmd` if PowerShell's execution policy prevents npm's `.ps1` launcher from running. No execution-policy change is needed. Build in a folder owned by your user, rather than inside `Program Files`.

```powershell
npm.cmd run desktop:build
# Or build just the unpacked app:
npm.cmd run desktop:build -- --dir
```

The installer is `release/desktop/Papilot-VERSION-win-ARCH.exe` (`x64` or `arm64`); the portable executable is `release/desktop/Papilot-VERSION-win-ARCH-portable.exe`, and the unpacked executable is `release/desktop/win-unpacked/Papilot.exe` on x64 or `release/desktop/win-arm64-unpacked/Papilot.exe` on ARM64. Build on Windows with a Node runtime matching the target CPU. Native release CI builds and smoke-tests both x64 and ARM64. The installer bundles Node and npm; Git, TeX, Codex and other agent CLIs are host tools. Unsigned development installers do not have a trusted publisher signature.

For the browser/server version from this checkout:

```powershell
npm.cmd run setup:review
npm.cmd run build
node bin/papilot.mjs doctor
node bin/papilot.mjs --data "$env:USERPROFILE\Papilot data"
```

Desktop data is under `%APPDATA%\Papilot`; CLI data defaults to `%USERPROFILE%\.papilot`. Use the desktop folder picker for local drive paths and UNC shares. Chinese characters and spaces in paths are supported. Paths in a paper's `.git/papilot/settings.json` are relative to the repository; either separator is accepted and stored paths use `/`. Do not put an absolute drive path in its `main` field.

Papilot discovers the usual npm, Git for Windows, TeX Live and MiKTeX locations in addition to PATH. Restart Papilot after installing host tools. Commands installed by npm are launched through their Node entry points so multiline prompts and shell characters remain literal arguments. Stopping a build terminates its process tree. Windows runs background builds without the Unix-only pause/resume optimization.

Native Windows also discovers the [Antigravity CLI](https://antigravity.google/docs/cli/install) in `%LOCALAPPDATA%\agy\bin`, the Hermes Agent CLI in `%LOCALAPPDATA%\hermes\bin` (or `%LOCALAPPDATA%\Programs\hermes\bin` for a `Programs` install) and the DeepSeek Harness desktop CLI in `%LOCALAPPDATA%\Programs\DeepSeek Harness\resources\runtime\cli\bin`. Windows lookup does not search PATH recursively, so these folders are checked directly. If Hermes is installed elsewhere, set `PAPILOT_HERMES_BIN` to its `hermes.cmd`. If Harness is installed elsewhere, Papilot checks its Windows installation record and finds the bundled `dsh.cmd` without requiring you to register the command or change PATH. Select **Reconnect** after installing; an installation already on PATH takes precedence. Antigravity's desktop app and IDE launchers do not replace the separate `agy` CLI. For a custom Antigravity installation, set `PAPILOT_AGY_BIN` to `agy.exe`. For a portable Harness copy without an installation record, or if Windows blocks the installation lookup, set `PAPILOT_DSH_BIN` to its `dsh.cmd`. Restart Papilot after setting either variable. The CLIs use their own saved login and provider configuration. These Windows paths do not apply to a WSL backend.

For a default per-user **[WorkBuddy 5.11.3](https://www.workbuddy.cn/)** installation, copy the tested [Node launcher](examples/workbuddy-acp.cjs) and [Windows command wrapper](examples/workbuddy-acp.cmd) into the same folder. Set `PAPILOT_WORKBUDDY_BIN` to that folder's `workbuddy-acp.cmd`, then restart Papilot. Node.js must be on PATH. This example uses WorkBuddy's bundled CLI 2.176.0, selects its shipped WorkBuddy bundle, and supplies the `--serve` flag required by that version for ACP. Each task binds a separate ephemeral port on `127.0.0.1` with password authentication; startup banners are excluded from the ACP stream. Other WorkBuddy versions or installation locations may need a different launcher.

The launcher uses `%USERPROFILE%\.workbuddy\papilot-acp` for its own configuration (`PAPILOT_WORKBUDDY_CONFIG_DIR` overrides it) and inherits explicitly configured provider environment variables. Configure a provider for that runtime before reconnecting. It does not copy the desktop application's or CodeBuddy CLI's saved credentials. Desktop-login reuse and interactive `/login` through this bundled runtime have not been verified. Native text, approved file edits, session restoration, cancellation and concurrent tasks were tested with an isolated local provider returning deterministic responses; hosted model generation still requires a working account or provider.

In the native Windows environment, Codex can also come from the installed Codex/ChatGPT desktop app. Papilot tries CLI installations first, then queries the current user's registered `OpenAI.Codex` package and runs its bundled `app/resources/codex.exe`. It does not launch the GUI or require an extra CLI installation. Select **Reconnect** after installing or updating that app; its versioned installation path is discovered again. `PAPILOT_CODEX_BIN` remains an explicit override. In WSL, install and sign in to the Linux Codex in the selected distribution; the Windows desktop backend is not used there.

Dependency links for downloaded app updates use Windows directory junctions and need no Developer Mode. Repositories containing actual symbolic links still require Windows symlink permissions when the engine exports those links (enable Developer Mode or use a repository without symbolic links).

## Claude permissions

Native Windows does not support Claude Code's command sandbox. Claude and GLM therefore offer **Accept edits**, with **No sandbox** shown in the permission details. This accepts file edits using Claude's native permission rules. Commands still follow those rules: with Claude Code (`claude -p`), requests that need approval are declined and reported in the conversation; through the Claude Agent SDK, they ask for approval in Papilot. **Bypass permissions** remains a separate, explicit choice. Existing tasks using the default permissions use **Accept edits** when resumed on native Windows. Read-only reviews still have tools disabled.

For sandboxed commands, select a WSL 2 backend and install Claude there. WSL, Linux and macOS retain **Sandboxed edits**, including refusal to run when their sandbox is unavailable.

## Codex approvals

Codex defaults to **Workspace access**, using the `workspace-write` sandbox and `on-request` approval policy. Selecting **Full access** in the agent settings explicitly disables the sandbox and uses `never`, subject to managed settings. Independently of that choice, Papilot reads the effective `approvals_reviewer` setting for the task directory before each turn and passes it to new threads, resumed threads and already loaded conversations. User, project and selected-profile reviewer settings remain authoritative; inheriting a reviewer does not change the selected permission mode or automatically accept requests. On Codex versions without the configuration API, the existing reviewer defaults are retained.

To use automatic review, configure `approvals_reviewer = "auto_review"` in the appropriate Codex environment. Windows and WSL have separate Codex configuration and sign-in state. Automatic review can still deny an action; it does not remove the filesystem sandbox. If a Windows sandbox cannot enter an otherwise writable worktree, inspect its ancestor directory traversal permissions and the Codex sandbox setup logs rather than disabling the sandbox.

## A new machine on a restricted network

The machine does not need a proxy just to receive files from another computer on the same LAN. Download official Node, Git and TeX installers on a machine with working access, then transfer them over the LAN. `node_modules` contains OS-specific binaries: do not copy a Mac's installed dependency tree to Windows. Run `npm.cmd ci` on Windows, or prepare a package with Windows-native dependencies.

For source builds, npm packages, Electron binaries and electron-builder's installer tools are separate downloads. Setting an npm registry alone does not redirect all of them. If needed, configure your own reachable proxy in the PowerShell session before installing dependencies:

```powershell
$env:HTTP_PROXY = 'http://YOUR_PROXY_HOST:PORT'
$env:HTTPS_PROXY = $env:HTTP_PROXY
$env:NO_PROXY = 'localhost,127.0.0.1,::1'
npm.cmd ci
```

The proxy must listen on a LAN interface if it runs on another computer. Agent sign-in and API calls also need access to that provider, independently of installing Papilot. A desktop launch uses the Windows system HTTP proxy when explicit proxy variables are absent.

## Verification

```powershell
npm.cmd run typecheck
node --import tsx --test tests/windows.test.ts tests/wsl.test.ts
$env:PAPILOT_DESKTOP_EXECUTABLE = "$PWD\release\desktop\win-unpacked\Papilot.exe" # win-arm64-unpacked\Papilot.exe on ARM64
npm.cmd run test:desktop
node scripts/check-desktop-environments.mjs
```

The focused tests check Unicode/spaces, drive and UNC path rejection where a relative path is required, npm `.cmd` launchers with multiline arguments, SyncTeX source lookup, dependency junctions, descendant process cleanup and a real SQLite backend startup/shutdown. The desktop smoke test checks the window, demo PDF, imports, persistence and app updates. On Windows it also uses `WM_NCHITTEST` to verify that all three window buttons receive client clicks in normal, maximized and compact layouts, including Version Management. Browser-simulated clicks alone bypass native drag regions and cannot catch buttons that Windows treats as title-bar drag handles (issue #152). Run the desktop smoke test in an interactive Windows desktop session; a background SSH session alone is not a substitute for GUI verification.

Initial validation used the 0.9.0 source base (`64afda0`) with these Windows changes on a native Chinese Windows 11 Home x64 machine (build 26200), using Node 24.22.2, Git 2.56.0 and TeX Live 2026 on 2026-11-06:

- All 10 Windows-focused tests and TypeScript checks passed.
- Real PDF compilation, revision rebuilds and cached PDF reuse passed in a directory containing Chinese characters, spaces and `&`, including SyncTeX source lookup after each build. Legacy GBK SyncTeX paths are handled without changing the compiler's encoding on disk.
- The packaged desktop smoke passed in an interactive desktop session, both from the unpacked build and after installing the NSIS installer: demo PDF, native folder opening, window controls, notifications, persistence, dependency junctions, downloaded app updates and rollback. Installed-app checks also passed for top-right Windows window controls, the 900px-wide layout and the Version Management workspace from 0.9.0.
- The first-launch environment chooser and switching from Settings passed with separate app data for each environment.
- WSL 2 with Ubuntu 24.04, Linux Node 24.22.2, Git 2.43.0 and TeX Live 2026 passed the Windows GUI integration: preparation, opening and compiling papers in both the Linux filesystem and a Windows drive, PDF display, backend shutdown and switching back to native Windows. Folder names included Chinese characters, spaces and `&`. Real Linux compilation, revision rebuilds, cached PDF reuse and SyncTeX source lookup also passed.
- The WSL bridge also passed downloaded update activation, Linux dependency links, restart persistence and fallback after an updated backend failed to start.

The integration based on PR #72 (`4896713`), including the changes from main (`5ae19cb`), also built the NSIS installer, portable executable and update layer on Windows. Its packaged app passed native launch, environment selection, WSL compilation, update activation and rollback checks.

After independent WSL device sign-in, the integrated app completed two real Codex editing turns in an isolated Linux paper with Chinese characters, spaces and `&` in its path. Restarting the Windows app resumed the same task and thread. Both rounds produced readable PDFs with the expected text, and the original manuscript stayed unchanged. Both turns inherited `auto_review` with `on-request` and the workspace-write sandbox; there were no manual approval requests. A separate harmless elevated print command also passed automatic review. These live checks used a real Codex, not a mock agent.

On 2026-11-14, the desktop-backend discovery change passed native Windows 11 build 26200 checks with the registered `OpenAI.Codex_26.1106.6628.0` app (`codex-cli 0.167.0-alpha.4.1`). Independent CLI paths and development Codex dependencies were excluded from the test environment. Papilot discovered the bundled backend, reused its existing sign-in, listed eight models, and completed three real editing turns with workspace permissions in an isolated paper whose path contained Chinese characters, spaces and `&`. Each round produced a PDF with the expected text and applied successfully; the manuscript stayed unchanged until application. The same task and thread resumed after both a Codex process restart and a complete Papilot backend restart. Restoring an independent CLI verified its priority over the desktop backend. These checks exercised the real backend HTTP API over SSH; they did not repeat interactive desktop-window verification.

Agent authentication and provider API calls require the user's account and a working connection to the provider; these are separate from the offline launch and compilation checks. ARM64 and UNC network-share compilation have not been validated on hardware.
