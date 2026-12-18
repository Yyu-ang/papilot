## Choose and switch agents and models

Every task runs on one agent and model chosen from the **model picker below the chat composer**:

- **Supported roster**: built-in **Papilot Writer**, {{codingAgentCount}} external coding agents ({{codingAgentList}}), plus opt-in experimental **Collaboration mode** and **ChatGPT Pro (web)** ([Experimental Features](experiments.md)).
- **Favorites, search, thinking level, speed & visibility**: switch between the **Favorites** tab and connected agent tabs on the left rail, star models for quick access (`⌘1–⌘9` / `Ctrl+1–9` inside the picker or directly in the desktop app), and press `⌘⇧M` / `Ctrl+Shift+M` to open the picker (`⌘⇧A` / `Ctrl+Shift+A` for Permissions). Type to fuzzy-search across connected agents, pick a **Thinking level** on the right column, and select **Fast** or **Ultrafast** where supported. In **Settings → Agents**, toggle individual agents, star/reorder favorites, or hide models from menus (**Reset** restores all); set **Settings → General → Quick model** to pin a fast model for background jobs such as citation checks and task titles.
- **Seamless agent & model switching**:
  - Picking **another model from the same agent** applies it on the next turn in the same session.
  - Picking **a model from another agent** hands the same task over to the new agent — keeping your conversation, proposed changes, review decisions and unsent draft in place, and passing prior requests and replies to the new agent on the next turn.

![Switching agents and models below the chat composer](../assets/readme-showcase/why-agents.png)

## Set up an agent

Open **Settings → Agents** to see every supported agent, its live status, detected models and setup steps. Papilot never stores third-party CLI passwords; CLI agents use their own login on the host computer, and environment-variable keys are passed only to their own adapter.

> **Important**: after installing a CLI or signing in on the host, click **Reconnect** (or **Refresh**) in **Settings → Agents**. If you set or change environment variables (`ANTHROPIC_API_KEY`, `CURSOR_API_KEY`, proxy variables, or `PAPILOT_*_BIN`), **restart Papilot** so the server process inherits the new environment.

### Built-in paper agent

- **Papilot Writer** (`papilot`): included out of the box (powered by an embedded Pi SDK with paper-specific outline, reading-text search, reference lookup and `view_pages` tools; see [Papilot Writer architecture](../paper-agent.md)). Open **Settings → Agents → Papilot Writer** to sign in with a **ChatGPT Plus/Pro** or **GitHub Copilot** subscription via browser OAuth, enter an API key for **Anthropic**, **OpenAI**, **Google**, **OpenRouter**, **DeepSeek**, **xAI**, **Moonshot**, **Z.ai**, **Mistral** or **MiniMax** (`minimax.io` / `minimax.cn`) (Anthropic requires an API key), or connect a relay under **Custom API**. Enter its base URL and key, choose the wire protocol, and use **Fetch models** or type a model ID. **Model settings** shows any context window, output limit and reasoning levels the relay reports. You can edit the limits and pick a default effort, then override the effort for a task. With no reported limits or edits, Writer uses 32,768 context tokens and up to 4,096 output tokens. As the conversation approaches its window, Writer calls the model to summarize older turns and keeps recent messages. This uses API tokens. **Test connection** sends a short prompt with the selected effort before saving.
- **Papilot Writer vs Pi**: Papilot Writer is isolated in `PAPILOT_DATA/papilot-writer` and does not load `~/.pi` plugins. Selecting **Pi** runs your separately installed `pi` CLI (`1.5.1+`) with your own Pi providers, skills and extensions.

Leave the key blank to reuse it for the saved endpoint. Retyping the same address or adding a trailing slash keeps the model’s settings. Enter a key when you change the host or base path. Model discovery, connection tests and Writer requests honor the server’s environment proxy settings (`--use-env-proxy` or `NODE_USE_ENV_PROXY=1`) and additional trusted certificates (`NODE_EXTRA_CA_CERTS`).

![Custom API settings after a successful connection test](../assets/readme-showcase/writer-custom-api.png)

### Host CLIs and API-key agents

| Agent | How to set up on the Papilot host | Binary / key override | Notes & capabilities |
| --- | --- | --- | --- |
| **Codex** | Sign in via the Codex/ChatGPT app or `codex login` (`papilot codex login` on CLI). CLI `papilot` auto-installs Codex `0.164.0+` if absent; Desktop uses host `codex` or the bundled backend from macOS `Codex.app`/`ChatGPT.app` or Windows `OpenAI.Codex`. | `PAPILOT_CODEX_BIN` | Includes `view_pdf` so Codex can inspect typeset pages directly; shows ChatGPT plan usage windows when reported. |
| **Claude** | Install [Claude Code](https://code.claude.com) and run `claude auth login` (uses your Claude plan or key via `claude -p`), **or** set `ANTHROPIC_API_KEY` (uses the Claude Agent SDK; custom gateways use `ANTHROPIC_BASE_URL` + `ANTHROPIC_AUTH_TOKEN`). | `PAPILOT_CLAUDE_BIN`, `ANTHROPIC_API_KEY` | Sandboxed edits on macOS/Linux/WSL; native Windows uses `Accept edits` without a command sandbox. |
| **Cursor** | Export `CURSOR_API_KEY` from the Cursor dashboard before starting Papilot (does not use Cursor desktop login). | `CURSOR_API_KEY` | Sandboxed to worktree with network off by default (`Unrestricted` available in Permissions). |
| **GitHub Copilot** | Install standalone CLI (`npm install -g @github/copilot`), run `copilot login`, then **Reconnect**. | `PAPILOT_COPILOT_BIN` | Runs `copilot --acp --stdio` (`Default` or `Allow all`). |
| **Grok** | Install [Grok CLI](https://x.ai/cli), run `grok login` or set `XAI_API_KEY`, then **Reconnect**. | `PAPILOT_GROK_BIN`, `XAI_API_KEY` | Runs `grok` ACP (`Default` or `YOLO`). |
| **Antigravity** | Install the standalone [Antigravity CLI](https://antigravity.google/docs/getting-started/?app=antigravity&tab=cli) (`agy`). Sign in with `agy login` (or launch `agy` on versions before 1.5.28), then **Reconnect**. | `PAPILOT_AGY_BIN`, `PAPILOT_AGY_PROXY` | Shows 5-hour and weekly model quotas in the model picker ([details](../antigravity-usage.md)). |
| **Kimi** | Install Kimi Code CLI (`2.4.1+` recommended), run `kimi login`, then **Reconnect**. | `PAPILOT_KIMI_BIN` | Runs `kimi acp` with native thinking levels and image inputs. |
| **GLM** | Install Claude Code (or use the downloaded SDK) and set `ZHIPU_API_KEY` (`open.bigmodel.cn`) or `ZAI_API_KEY` (`api.z.ai`). | `ZHIPU_API_KEY`, `ZAI_API_KEY` | Exposes GLM models while isolating keys from Anthropic settings. |
| **ZCode** | Install [ZCode CLI](https://github.com/zai-org/ZCode/blob/v4.0.0/apps/zcode-cli/docs/usage/01-quickstart.md) (`0.18.0+`, or macOS `ZCode.app`), run `zcode login` or configure a provider, then **Reconnect**. | `PAPILOT_ZCODE_BIN` | Editing tasks (`Accept edits` or `YOLO`); read-only helpers use another compatible agent. |
| **DeepSeek** | Install DeepSeek Harness (`npm install -g @deepseek-ai/dsh`, Node 22.19+; on Windows also auto-detected from the DeepSeek Harness desktop app) and configure a key in `dsh`. | `PAPILOT_DSH_BIN` | Runs `dsh acp` pinned to `workspace-write`; text-only (no image inputs). |
| **Qwen** | Install [Qwen Code](https://github.com/QwenLM/qwen-code) and sign in by running `qwen` once. | `PAPILOT_QWEN_BIN` | Runs `qwen --acp` (`Auto edit` by default). |
| **OpenCode** | Install [OpenCode](https://opencode.ai) and connect providers with `opencode auth login`. | `PAPILOT_OPENCODE_BIN` | Runs `opencode acp` (`Default` or `Allow all`). |
| **Pi** | Install Pi `1.5.1+` (`npm install -g @earendil-works/pi-coding-agent`), run `pi` and `/login`, then **Reconnect**. | `PAPILOT_PI_BIN` | Uses your own Pi CLI providers, skills and trusted-project settings via RPC. |
| **Qoder** | Install [Qoder CLI](https://docs.qoder.com/cli/acp) (separate from the Qoder IDE launcher) and run `qoder login`. | `PAPILOT_QODER_BIN` | ACP editing tasks only; **no read-only mode** (see note below). |
| **CodeBuddy** | Install `@tencent-ai/codebuddy-code` and run `codebuddy` to sign in. | `PAPILOT_CODEBUDDY_BIN` | ACP editing tasks only; **no read-only mode** (see note below). |
| **Hermes** | Install [Hermes Agent](https://github.com/NousResearch/hermes-agent) (`%LOCALAPPDATA%\hermes\bin` or `%LOCALAPPDATA%\Programs\hermes\bin` on Windows, `~/.hermes/bin` or `~/.local/bin` elsewhere) and configure its model provider with `hermes setup`. | `PAPILOT_HERMES_BIN` | Runs `hermes acp` (`Default`, `Accept edits` or `Don't ask`). `Don't ask` auto-allows non-sensitive file edits; command approvals still apply, so new tasks start on `Default` rather than full access. No read-only mode (see note below). |
| **WorkBuddy** | Configure a compatible ACP launcher via `PAPILOT_WORKBUDDY_BIN` ([Windows example](../windows.md)) and sign in to that runtime. | `PAPILOT_WORKBUDDY_BIN` | ACP editing tasks only; **no read-only mode** (see note below). |

- **Check available Antigravity models.** In the same environment as Papilot, run `agy models` to see the models available to your account, or `agy --output-format json models` for JSON. On versions 1.5.28 and later, `agy login --status` checks whether you are signed in.
- **Read-only helper limitation (`Qoder`, `CodeBuddy`, `Hermes`, `WorkBuddy`, `ZCode`)**: these CLIs do not provide a verified read-only sandbox, so Papilot refuses `/ai-review` and read-only build diagnoses on them, and uses another connected read-only-capable agent (such as Papilot Writer, Codex or Claude) to generate task titles and `✨` commit messages.
- **Shared agent tools**: every editing task exposes local tools for searching/reading the manuscript PDF, managing annotations, inspecting cited PDFs in the Library, recording citation checks and updating writing memory ([Agent tools](../agent-tools.md)).

## Task permissions

Open the model picker and select **Permissions** before creating a task or sending its next message (pause a running task first). New tasks default to an agent's native **Auto** mode when offered, and otherwise **Full access** when offered:

- **Papilot Writer** defaults to **Full access** (read external folders and symlinks on the machine, and run every edit, copy, deletion and shell command in the task worktree without approval) and also offers **Supervised** (ask before every file change and shell command) and **Paper edits** (`.tex`, `.bib` and `.ltx` edits run freely; deletions, non-manuscript files and shell commands ask in Chat first).
- **Codex** defaults to **Auto** (`workspace-write` sandbox with `auto_review` approvals) and also offers **Supervised** (read-only sandbox with `untrusted` approvals), **Workspace access** (`workspace-write` sandbox with `on-request` user approvals), and **Full access**.
- **Claude** defaults to **Auto** (`auto` permission mode) and also offers **Supervised** (interactive approval for file changes and commands on the SDK backend), **Sandboxed edits** (or **Accept edits** on native Windows), and **Full access** (bypass mode). **GLM** omits Claude's native auto classifier and defaults to **Full access**, offering **Supervised**, **Sandboxed edits**, and **Full access**.
- **Grok** defaults to **Auto** (`autoMode`) and also offers **Workspace** and **YOLO** (`Full access`).
- **ACP and CLI agents** default to **Auto** when advertised by the agent, otherwise **Full access** when available, and expose all native modes (such as **Supervised**, **Default**, **Auto edit**, **Allow all** or **YOLO**), forwarding interactive tool approvals and questions directly into the task conversation.

Permission choices are remembered per agent in your browser or desktop app without affecting `/ai-review` tasks, which always run read-only. Next: customize instructions, memory and uploads in [Skills, Memory & Attachments](skills-and-memory.md).
