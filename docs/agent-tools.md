# Agent tools

Papilot gives the agent of every editing task the same set of tools for the paper's PDF, its notes, its cited works and the author's writing memory. They work on the manuscript PDF and Papilot's own data, not on the task's unaccepted edits, and only during the agent's turn. AI review tasks do not get them.

## How agents reach them

| Agent | Transport |
| --- | --- |
| Papilot Writer | Built-in tools. |
| Codex and Collaboration mode | Dynamic tools on the thread, when the Codex version offers them. |
| Claude, and ACP agents such as DeepSeek, Kimi, Qwen and OpenCode | A `papilot` MCP server (`bin/papilot-mcp.mjs`) the agent starts with its session. Claude may use its tools without asking. |
| Every agent with a shell | A JSON client, `node bin/paper-tools.mjs SESSION TOOL JSON`, named in each turn's instructions; `help` lists the schemas, and `@FILE` or `-` passes arguments without shell quoting. |

Each task has one private session file holding a local address and a token. The token changes every turn and stops working when the turn ends, so a tool server started with the session reaches every later turn of that task and nothing else. Calls go only to `127.0.0.1`.

## Tools

**Manuscript PDF.** `paper_search` finds literal text across line breaks and returns line anchors; `paper_read` reads a small range by anchor, page or cursor. Results carry the PDF's key, and a changed PDF asks the agent to search again.

**Notes on the manuscript.** `annotations_list`, `annotation_read`, `annotation_create`, `annotation_update`, `annotation_delete` and `annotation_restore` list, read and change the author's notes on the PDF, with optional color groups and quick-note stamps. Revisions protect against concurrent changes, and notes already sent to a task cannot be changed.

**Cited works.** `library_list` lists the works the paper cites and whether the Library has each PDF; `library_search` and `library_read` search and read those PDFs by line anchors; `library_add` adds a missing PDF from an openly available copy, which Papilot downloads and keeps only when its first page shows the work.

**Citation checks.** `citations_list` lists the sentences citing works, with the verdicts recorded so far; `citation_record` records whether a cited work supports a sentence, with the work's lines as evidence, which Papilot quotes from the PDF.

**Writing memory.** `memory_list` lists the author's saved writing preferences by scope (`paper`, `shared`, `personal`) with each file's revision; `memory_add`, `memory_update` and `memory_remove` change one preference when the author asks. See [Writing memory](guide.md#writing-memory).

Outputs are kept small for the agent's context, with cursors to continue; they never limit how long a paper, a note or a library can be.

## Remote MCP for a cloud model

A task turn is not the only way to reach a paper. Papilot also serves the streamable HTTP MCP protocol at `POST /mcp`, so a model outside this computer—ChatGPT through a connector, Claude, Grok or any MCP client—can work on one paper across many requests, the way a local agent does: the paper folder is its workspace.

Authorization follows the herdr-mcp pattern. An outside connector uses OAuth 2.1 with dynamic client registration, and registration alone grants nothing: the authorize page shows a 6-digit code, and the owner approves the connector in Settings → MCP by entering that code and choosing the paper it may work on. Only then does it receive tokens (one-hour access token, rotating 30-day refresh token, PKCE S256 required). Approved connectors are listed and revoked in Settings → MCP, and one with no use for 30 days is removed automatically. A static bearer token created in Settings (or with `npm run mcp -- create`) and unauthenticated loopback access work only from this computer itself, never through the local-network or Connect forwards. Settings → MCP also has the two switches: local MCP tools for agents on this computer (on by default) and the remote endpoint (off by default; while off, every `/mcp` request is refused). `GET /mcp` answers `405`: the endpoint is stateless JSON-RPC over `POST`, and batch arrays are accepted.

The tools are the paper tools plus a workspace toolset modeled on herdr-mcp's local tools, all scoped to the approved paper's folder (the workspace root): `inspect`, `fs_read`, `fs_list`, `fs_grep`, `fs_write`, `fs_edit`, `fs_patch`, `fs_delete`, `fs_mkdir`, `fs_move`, `git`, and a terminal — `exec` for one command, `exec_start` / `exec_read` / `exec_kill` for a background one — alongside `project_list`, `compile`, `paper_search`, `source_read`, `source_write`, `source_replace`, `source_locate`, `source_place`, `annotations_list`, `git_status` and `git_diff`. File tools cannot leave the paper folder: absolute paths, `..` and symlinks that escape it are refused, as is writing inside `.git`. The terminal runs in the paper folder with the same reach a local agent has; like herdr-mcp's `herdr_exec`, it is not a sandbox, so an approved connector effectively holds full control of that folder. That is why approval happens on this computer and the endpoint is off by default. Set `PAPILOT_MCP_READONLY=1` to refuse writes, deletes, Git and terminal execution, and every mutation or command is appended to the audit log `remote-mcp-audit.jsonl` in the data directory. A paper is reached by the project ID and, when the repository holds more than one document, an optional `document`.

Expose `/mcp` through Papilot Connect or the local-network address like the rest of the workspace; the OAuth endpoints under `/mcp-oauth/` and the discovery documents under `/.well-known/oauth-*` travel the same way, so a cloud connector can register, be approved, and connect without any paired-device cookie.
