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

A task turn is not the only way to reach a paper. Papilot also serves the streamable HTTP MCP protocol at `POST /mcp`, so a model outside this computer—ChatGPT through a connector, Claude, Grok or any MCP client—can work on one paper across many requests. Where the tools above belong to one turn, these sessions are long-lived bearer tokens scoped to one project (or every project), created and revoked in Settings → MCP, or apart from the server:

```sh
npm run mcp -- create --project <projectId> [--label "ChatGPT"] [--days 90]
npm run mcp -- list [--project <projectId>]
npm run mcp -- revoke <sessionId>
```

Settings → MCP also has the two switches: local MCP tools for agents on this computer (on by default) and the remote endpoint (off by default; while off, every `/mcp` request is refused). The token is shown once and stored only as a SHA-256 digest in `.papilot/remote-mcp-sessions.json`. Send it as `Authorization: Bearer <token>`; there is no browser session, CSRF token or Connect sign-in involved. `GET /mcp` answers `405`: the endpoint is stateless JSON-RPC over `POST`, and batch arrays are accepted.

Its tools cover the same reading and writing a local agent does, without a task's unaccepted edits: `project_list`, `compile` (rebuild and report the build key, status and problems), `paper_search`, `source_read`, `source_write`, `source_replace`, `source_locate`, `source_place`, `annotations_list`, `git_status` and `git_diff`. `source_write` replaces a whole file and `source_replace` replaces a zero-based line range `[start, end)`, both only while the file is still at the revision `source_read` returned; they take the Git write under the same queue and exclusive commit as the app and repeat safely under the same `id`. Set `PAPILOT_MCP_READONLY=1` to refuse both writes for a read-only connector, and every mutation is appended to `.papilot/remote-mcp-audit.jsonl`. The checks run at three depths: `tests/remote-mcp.test.ts` (protocol and token store), `tests/remote-mcp.integration.test.ts` (a real throwaway Git repository for the revision lock, idempotency, replace and Git reads), and `node scripts/remote-mcp-e2e.mjs` against a running server with `MCP_E2E_URL` and `MCP_E2E_TOKEN`, which also compiles the paper. A paper is reached by the project ID and, when the repository holds more than one document, an optional `document`.

Expose `/mcp` through Papilot Connect like the rest of the workspace: the Cloudflare Tunnel forwards it, and a production deployment should sit behind Cloudflare Access or an equivalent OAuth gateway so the token is the second factor rather than the only one. Treat the token as a password, keep sessions on one project, and revoke one when a device or connector goes away.
