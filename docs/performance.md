# Compilation performance

Papilot should compile about as fast as running `latexmk` (or `make`) in the paper's folder. Each build still gets its own folder, because reviews compare immutable versions and SyncTeX has to point to the version being shown. The goal is that this isolation costs about a second, not a clean rebuild.

## How a build runs

1. **Snapshot.** The working tree is recorded as a Git tree with a private index, `.git/papilot/working-index`. It starts from the previous snapshot, or from the repository's own index, so Git rehashes only files whose size or modification time changed.
2. **Export.** The new build folder starts as a clone of a recent completed build: of the last 16 with the same chapters, the one whose sources differ from the new version in the fewest files, preferring the newer. After a task is reviewed or applied this is often not the manuscript's previous build but the task's own, which already has the edit's references and page numbers. On APFS, `cp -c` clones the whole folder in one step. Files outside the new tree are removed, files with a different Git object or size are streamed from Git, and nothing else is read. Other systems clone or copy file by file. The first build of a paper exports the whole tree from Git, streaming one blob at a time.
3. **LaTeX state.** latexmk's database, auxiliary files, minted cache, PDF, SyncTeX data and log carry over from the build the new one starts from, including across days. latexmk then decides what to run, exactly as in the author's folder: nothing if no input changed, usually one pass after an edit. Paths in kept SyncTeX data and logs are rewritten in place for the new folder; build folders differ only in their equal-length key. Opening an unchanged paper on a new day reuses its cached PDF. To refresh `\today` without changing the paper, use **Recompile PDF**. An explicitly set `SOURCE_DATE_EPOCH` remains a build input, so changing it invalidates the cache.
4. **First build.** When the author has compiled the paper with latexmk into `<main folder>/build`, that job's auxiliary state and minted cache seed the first build. Other editions and subfolders in that directory are ignored. The author's PDF and SyncTeX data are not reused: their paths have a different length, and SyncTeX records byte offsets.
5. **Review builds.** A review compiles only the changed chapters (`\includeonly`), before and after the change, on top of a full build of the task's base (the seed). The two versions compile at the same time. A comparison fixes one date for both versions and any indirect-change variants, even if compilation crosses midnight. Its cache includes that date, so a cached baseline cannot show yesterday's `\today` beside today's revision. Older auxiliary state still carries over, while the ordinary full-paper preview and seed remain reusable across days. Each set of chapters continues from its own latest build in the same way, so a chapter that was compiled before needs one pass, not a clean build. The first build of a set of chapters continues from the seed itself, with latexmk's record of it and the state packages keep in the build folder, such as minted's cache, so it reruns only what leaving out the other chapters changes. The other chapters' auxiliary files come from the seed every time, so their cross-references stay current.
6. **Passes on screen.** An edit that moves page numbers, references or the bibliography needs more than one TeX pass. After every pass, latexmk (4.84 or later) runs a hook that copies the pass's output aside. Once latexmk starts more work after a pass, such as BibTeX or another pass, that pass's pages replace the previous PDF in the manuscript view (an `.xdv` is converted with `xdvipdfmx`, which takes under a second for a 324-page paper), with their own SyncTeX data. The edit shows after one pass; the later passes only settle numbers. If the build then fails, the previous PDF comes back.
7. **Fallbacks.** A build that fails on leftover state, with an error located in a generated file under `build/` (for example a stale `.aux` or `.bbl`), is retried once from a clean folder. **Recompile PDF** always starts clean. A successful refresh becomes the preferred result for those inputs through a persistent pointer, independent of the 16 recent build candidates. A failed refresh leaves it intact. If its output is later cleaned up, reopening builds a fresh PDF instead of falling back to a superseded one retained for an older review.

## When builds start

The manuscript compiles after a task is committed or applied, or after a Git action changes the paper. Individual task decisions and notes do not trigger a manuscript refresh. Older tasks that write accepted changes directly to the manuscript refresh once the last pending change is decided. A build started meanwhile is followed right away by one of the newest files. The view learns that a build started or finished from the server's event stream and reloads at once; edits saved in another editor are noticed within five seconds while the manuscript is open, and immediately when Papilot's window regains focus.

A task that waits to be applied (the default) saves each acceptance, rejection and undo without refreshing the manuscript. Once every change is decided, Papilot predicts the manuscript with the final choices in the background. Applying the result starts one manuscript refresh, which reuses that prediction or joins it if it is still building. Generating a new comparison after an agent revision or an explicit source edit remains a separate operation.

## The review's full paper

For a task that waits to be applied, the review's **PDF** view shows the paper with the decisions made so far. The engine compiles this preview in the background after each decision; opening the view reads its latest result. The previous pages stay visible while the next version loads, and a text selection keeps those pages in place until the author finishes it. This preview does not refresh the manuscript or apply the task.

Other review PDF views, including prepared static demos, show the published round. A round may compile only the changed chapters, so its whole new version is a separate build requested when that view is opened. A round that already compiled the whole paper can reuse that PDF.

When a published round's full paper is opened before that PDF is complete, it does not wait for it. It first shows the PDF the round itself compiled (`build` in the round's details): the changed chapters, with each change exactly where its strips come from. Then it shows each TeX pass of the whole paper once latexmk follows it with more work, and finally the complete PDF (`passes` in the round's details: `?after=N` answers with the next version, and the PDF route serves it with `?pass=N`). Each version replaces the previous one keeping the change being reviewed at the same place on screen, and pages already painted stay until the new version's replace them.

## Priorities

Builds have a priority: the manuscript the author is looking at first, then review builds, then predictions. While a build of higher priority compiles in the same process, a prediction's compiler is stopped (`SIGSTOP`) and continues afterwards. On macOS a prediction also yields to TeX running anywhere else, such as the review engine compiling another task: meanwhile its processes run at background priority (`taskpolicy -b`: efficiency cores, throttled disk), and once nothing else compiles they get normal priority back (`taskpolicy -B`), so on an idle machine a prediction runs at full speed. Unlike a nice value, both can be undone, so when someone starts waiting for a build that is running as a prediction, it takes the higher priority at once. A build runs at the highest priority among everyone in the process waiting for it, and shows its passes to all of them, also to those who asked before its compiler started. Someone who waits for a build already under way in the same process awaits it directly, so the result arrives the moment it is ready; the lock file, which a waiter polls every 100–500 ms, is only for builds in other processes.

## Event loops

Neither server waits for Git, the file system or a compiler on its event loop while it builds or changes a review: snapshots, exports, cloning LaTeX state, rewriting SyncTeX paths, reading logs and writing results all run asynchronously, so the PDF view, the review page and the task list keep answering. The review engine's snapshots of a task's worktree also start from a saved index (`papilot/snapshot-index` in that worktree's Git directory) with `read-tree -m`, which keeps each file's size and modification time, instead of a fresh index that made Git rehash every tracked file twice per snapshot.

Accepting, rejecting and undoing changes, applying or committing a task, preparing a merge review and finishing a task run Git asynchronously as well (accepting took ten Git commands in a row, committing thirty-five). They used to be atomic because they never yielded; the engine now runs every write through one queue (`App.exclusive`), publishing takes its turn for the snapshot it compares and for recording the new round, and writes interrupted by a restart finish before the server listens.

Before the server listens it also loads what would otherwise stall the first requests: the agent SDKs already installed (evaluating the Cursor SDK takes about 300 ms) and the PDF engine, run once on the example paper to compile its WebAssembly and set up color conversion. Placing compilation problems reads a page's text only to search it for a missing reference or citation; every other problem needs only the page's size. When Papilot quits it stops the compilers it started, paused ones included.

Preparing an AI review reads and hashes the PDF and extracts its text in a worker thread, so a long paper does not hold up the server's HTTP requests or agent messages. The extraction keeps the original line IDs, text and highlight rectangles, without computing the glyph appearances needed for visual diffs. It retains the same text-extraction flags: removing vector information can merge lines around mathematical overbars and change the annotation anchors. Pages are released as they are read. One PDF is extracted at a time per server; each worker exits after its result or failure, releasing its WebAssembly heap, and shutdown rejects queued work and stops the active worker. Saving the review's PDF copy is asynchronous, with writes to the same task serialized so retries retain the original. This isolates review preparation; it does not move every PDF operation to a worker.

`tests/review-snapshot.test.ts` compares snapshots against the previous extraction path, including a paper with mathematical notation and pages with rotation and cropping. It also gates a real synchronous text walk on an HTTP response from the host: the request must finish while extraction is still waiting. The tests cover the CLI's programmatic TypeScript loader, failed PDFs, queued work, shutdown, and concurrent PDF preservation. `tests/ai-review.test.ts` checks that manuscripts beyond 180,000 characters remain intact, and that a thesis with more PDF text than Codex accepts in one message (1 MiB) reaches the reviewer as a file in its task copy.

## Measurements

Paper used for testing: 2,239 tracked files (240 MB), XeLaTeX, BibTeX with back-references, minted and `\include`d chapters. Measured on an Apple Silicon MacBook on 2026-11-02, compared with `latexmk -norc -r latexmkrc` on the main file in a copy of the same commit. Both columns in each table were run alternately under the same load. Other sessions kept the load average at 7–9, which is why one pass took 69 s here, compared with 43–51 s on an idle machine.

| Change | `latexmk` in the folder | Papilot, before | Papilot, now |
|---|---|---|---|
| Open or import the paper | 0.2 s, nothing to do | 230 s: 5 XeLaTeX passes, 4 BibTeX runs | 71.3 s: 1 pass |
| Edit a chapter | 69.2 s: 1 pass | 230 s: clean build | 71.2 s: 1 pass |
| Edit a file TeX does not read | 0.2 s, nothing to do | 230 s: clean build | 1.9 s, no TeX run |
| Clean build | 253 s: 5 passes, 4 BibTeX runs | 230 s | 230 s, only for **Recompile PDF** |

The same TeX pass costs the same in both folders. With the folder and `SOURCE_DATE_EPOCH` varied separately, the times were 51.4 s (author's folder), 44.4 s (Papilot folder), 42.7 s and 44.5 s (both with Papilot's date variables). All runs were single passes, and the spread is noise.

Papilot's own work per build, outside latexmk:

| Step | Before | Now |
|---|---|---|
| Snapshot of the working tree | 2.1 s (rehashes 240 MB) | 0.1 s |
| Export of the build folder | 240 MB per build, kept for three days | 0.76 s, copy-on-write |
| Copy LaTeX state | not done | 0.06 s |

Review builds of one chapter of the same paper, measured on 2026-11-02 at a load average of about 9, for a commit that revised the chapter's framing and title:

| Build | Before | Now |
|---|---|---|
| Chapter, the first build for this set of chapters | 88.5 s: 3 passes, 2 BibTeX runs | 2 passes, 1 BibTeX run, from the seed |
| Chapter, every later build | 68.7–88.5 s: 3 passes, 2 BibTeX runs | 25.8 s: 1 pass |

The first build was measured again on 2026-11-09 on a copy of the paper, for both sides of a task's first round that revised one paragraph of the conclusion: each side ran 3 XeLaTeX passes and 2 BibTeX runs when it started clean, and 2 passes and 1 BibTeX run from the seed, with the same text, auxiliary files, contents and lists. The second pass remains because leaving out the other chapters changes the page count, the contents and minted's index.

Several tasks' reviews refresh after a commit, so these clean builds used to run side by side with the manuscript's own build.

When the import dialog compiled a paper, it used to force a clean build under a one-off key, so opening the paper afterwards compiled it a second time. Now it builds under the normal key, and the paper view reuses that PDF.

### Committing a reviewed task

The paper's seven commits of 2026-11-02, each built by continuing from the previous one as the manuscript does, needed 4, 2, 1, 1, 3, 4 and 2 XeLaTeX passes (330, 98, 88, 65, 163, 183 and 92 s at a load average of 5–25). These counts are LaTeX's own: an edit that moves a label, a cited page (back-references) or the bibliography needs another pass for each round of changes, exactly as with latexmk in the author's folder. What Papilot controls is when that work starts and when its pages appear.

End to end with `scripts/profile-commit.ts` on a copy of the paper: a deferred task adds a paragraph to chapter 4, its round is published, everything is accepted after a review, and 15 s later the task is committed to the manuscript. Measured on 2026-11-03 on an Apple M1 at a load average of 11–26; the manuscript's build after the commit took two passes in every run.

| | Before | Now |
|---|---|---|
| Round ready after the agent's edit | 108.7 s, 46.5 s | 23.1–47.2 s |
| PDF after the commit, after a 150 s review | 94.4 s, and only if the manuscript was open | 0.8 s |
| PDF after the commit, after a 30 s review | 94.3 s, 94.4 s | 51.8–65.1 s; the new pages after 18.3 s |
| First new pages when nothing was predicted | 113 s, the whole build | 55.2 s, the first pass |
| Review engine's slowest answer while a task is created | 4.1 s | 35 ms |
| Review engine's slowest answer while a round is published | 2.4 s | 16–35 ms |
| Review engine's slowest answer while the task is committed | 0.33 s | under 60 ms (it was 0.25–0.28 s until accepting and committing ran Git asynchronously too) |

Before, the manuscript started compiling when its view next asked, and "before" here assumes it was open the whole time. A 30 s review gives the prediction a 45 s head start on a 90–110 s build; the commit then promotes it, and the waiting view takes over its passes.

#### Through a running server

The same flow through two Papilot servers, the previous version and this one, each started on its own data folder with the agent SDKs installed, driven only through the HTTP routes the web app uses: publish the task's round, accept it on the review page after 60 s, commit it 15 s later, then open the manuscript as the app does. Meanwhile `/api/state`, which the app polls, and the review engine's `/api/info` were asked every 100 ms how long they take to answer, and a 2 ms timer preloaded into the server recorded every gap in its event loop over 50 ms. Four runs each, alternated, at a load average of 6–9 on 2026-11-03, the event-loop timer in the last two; the manuscript's build after the commit took two passes every time.

| | Before | Now |
|---|---|---|
| New pages after the commit | 95.0–99.6 s | 2.6–2.7 s |
| The whole PDF after the commit | 95.0–99.6 s | 21.6–26.7 s |
| Gaps in Papilot's event loop over 50 ms, publish to PDF | 4–5, up to 276 ms | 0–1, at most 80 ms |
| Review engine's slowest answer while the round is published | 2,408–2,736 ms | 10–84 ms |
| Review engine's slowest answer while the task is committed | 193–284 ms | 5–58 ms |

Papilot's own event loop, measured as the longest gap between ticks of a 2 ms timer while the manuscript compiles an edit of the paper (one pass, 47–49 s): 106 ms before, with seven gaps over 50 ms, and 34 ms now, with none. Placing a text note from an earlier version on the new PDF searches every page's text; on the 324-page paper that held the event loop for 1,076 ms after every build, and now for at most 42 ms at a time.

## Reproducing

`node --import tsx scripts/profile-commit.ts COPY FILE LINE [--review S] [--think S]` runs the whole flow above on a copy of a paper and prints the timings as JSON; it commits to the copy's repository. Run it from an older checkout to measure that version. `tests/fast-builds.test.ts` checks the snapshot index, continuing from the closest build, pass previews, background priorities, predicted builds and delivery previews on small papers.

`tests/incremental-build.test.ts` checks pass counts on a small paper: one pass when continuing from the author's latexmk output, one pass after an edit, no TeX run after an unrelated change, a clean retry after stale auxiliary state, and a clean manual recompile. It also checks that a chapter's review build needs one pass the second time and takes renumbered references from a new seed. `engine/tests/ts/chapter-builds.test.ts` checks that a round's first chapter builds continue from the seed in fewer passes than clean builds and typeset the same pages. To time a real paper, clone it outside its folder, run `latexmk` there for reference, then build the same commits with `Builder` from `engine/src/core/build.ts` and compare the `Running '…latex'` lines in each build's `latexmk.log`.

## End-to-end tracing baseline

`node --import tsx scripts/check-e2e-tracing.mjs [--runs 5] [--paper DIR] [--out test-results/e2e-tracing-baseline.json] [--compiler auto|real|stub] [--browser EXE|edge|chromium] [--only edit,http,browser,mcp]` measures where an edit's end-to-end time goes on one real paper (`examples/papilot-paper`). It is instrumentation only: it wraps existing methods at runtime (the pattern of `scripts/check-note-preview-performance.mjs`) and never changes scheduling. The per-span raw run is written to the output path; a trimmed baseline lives in `docs/e2e-tracing-baseline.json`.

What is recorded, with monotonic `node:perf_hooks` timings in the Node process and the browser's Performance API plus CDP metrics in the page:

- **Edit → round ready**: `Builder.resolve/cached/build/buildSeed/compileOnce/completed`, `Publisher.submit/enqueue/work/publish/insertNow/renderRound/renderComparison/renderCached/compile`, and every child process (`spawn:*`, with only the executable basename and allow-listed flag names; argument values are never recorded).
- **Compile queue and TeX**: `publisher.compile` scope, `builder.compileOnce` (snapshot export + latexmk run), and stand-alone `latexmk` process time; parallel baseline/revised builds overlap and are not added together.
- **Diff/SVG/page pairing**: the render worker process and `publisher.renderCached`.
- **HTTP**: time to first byte, total time and bytes for `/api/info`, `/api/tasks/:name/state`, `/api/tasks/:name/rounds/1` and `/`.
- **Frontend**: navigation → `.change` visible with the comparison no longer pending → two animation frames (`reviewReady`/`visualReady`/`interactive`), resource timing (TTFB, transfer size, per-path), CDP `TaskDuration`, `ScriptDuration`, `LayoutDuration`, `RecalcStyleDuration`, `JSHeapUsedSize`, plus a direct PDF.js run on the paper PDF (parse, first-page draw, text layer).
- **MCP**: local stdio (`bin/papilot-mcp.mjs` → loopback `/tools` bridge → `PaperTools.call`) and, on a base that has it, remote MCP (`POST /mcp` JSON-RPC → `RemoteMcpService.handle`) over loopback HTTP. Model thinking time is excluded: edits are applied straight to the task worktree, and MCP spans cover transport plus tool execution only.

Baseline recorded on 2026-12-23 on Windows 11 x64 (16 logical CPUs, 32 GB RAM, Node 22.23.3) with `--runs 5`; the base commit is `9f88d335`. No TeX distribution is installed on that host, so the build scenarios used the stand-in compiler that copies the example paper's `preview/main.pdf`; `texProcessMs` is the stand-in's process time (mostly Node startup), not real TeX typesetting. Cold = first publish of a new task in a fresh state folder; warm = second edit in the same task (continues from the previous build folder); repeat = republishing the unchanged task (round cache hit). Medians with ranges in brackets:

| Scenario | Wall | Largest spans (median) | CPU / peak RSS |
|---|---|---|---|
| Edit, cold | 4,673 ms [4,625–4,891] | insertNow (snapshot + round) 1,563 ms; renderCached 2,562 ms (render worker 2,547 ms); compile 696 ms (compileOnce 557 ms, stand-in TeX 203 ms); 42 git child processes ≈ 2,428 ms total, nested across phases | 0.99 s / 98 MB |
| Edit, warm | 5,135 ms [5,127–5,156] | insertNow 2,034 ms; renderCached 2,552 ms (worker 2,538 ms); compile 531 ms (compileOnce 400 ms, stand-in TeX 94 ms) | 1.09 s / 104 MB |
| Edit, repeat | 1,058 ms [1,056–1,069] | insertNow 1,053 ms (no compile, no render worker) | 0.36 s / 99 MB |
| HTTP | `/api/info` TTFB 1.6 ms (262 B); state 1.6 ms (579 B); rounds/1 55.5 ms (3,153 B); `/` 1.1 ms (726 B) | rounds/1 is the only route above 10 ms | — |
| Review page | ready 219 ms [219–269], interactive 239 ms [237–271], 7 requests | CDP TaskDuration 0.12 s, ScriptDuration 0.06 s, JS heap 4.8 MB | — |
| PDF.js on paper PDF (26 pages) | parse 77 ms [77–80], first page draw 54 ms [48–55], text layer 16 ms | ready 172 ms [170–174], first paint 164 ms | — |
| Local MCP | steady median 5.7 ms, p95 6.7 ms; tool execution 3.4 ms; MCP overhead 2.2 ms | first call 102 ms (stdio child start + module import) | — |

Local vs remote MCP on the same paper and tool (`annotations_list`, 10 calls): local stdio MCP steady median 5.6 ms (p95 7.6 ms; first call 195 ms) on `perf/mcp-asset-transport` (`3ff84cdb`, the beta.yu.17 remote-MCP code base); remote MCP over loopback HTTP `POST /mcp` steady median 1.4 ms (p95 3.0 ms; first call 17 ms), with handler time 0.09 ms and the rest loopback HTTP/JSON. Both transports spend a few milliseconds in the tool itself on the first call and sub-millisecond to single-digit milliseconds after warm-up, so MCP transport is not the dominant cost in an edit-to-review run; the Windows per-`git` child process cost (about 50 ms each, 42 launches in a cold edit) and the comparison render worker dominate on this host. On the main base, remote MCP is not present (`src/server/remote-mcp.ts` exists only on the beta line), which the script reports explicitly.

The baseline JSON contains only span names, durations, counts and cache outcomes; paper text, tokens, raw command-line argument values and absolute paths are never written. `scripts/e2e-tracing-privacy.mjs` provides the allow-list and redaction used for spawn metadata and error text, and `tests/e2e-tracing-privacy.test.ts` enforces that tokens/passwords, Windows drive paths, UNC paths, Unix home paths and private URLs never appear in generated JSON (including error paths) or in the checked-in baseline. To time real TeX passes, run with `--compiler real` on a machine whose PATH has `latexmk`; the same scenarios then record actual TeX process spans (expected to dominate cold and warm builds on a full paper).
