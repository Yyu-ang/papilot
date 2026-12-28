# Four-mode reading baseline

Measurement baseline for Yyu-ang/papilot issue #54 subtask A. It records the three time points from #46 for all four reading modes across cold open, warm open, mode switch, update after edit and concurrent tasks, with placeholder / stale / real frame counts, error rate and stage breakdown.

Committed results: `docs/four-mode-opening-baseline.json` (sanitized summary). Raw per-run output is written to the ignored `test-results/four-mode-opening.json` path by the command below.

## What is measured

Modes are the product's mode keys: `pdf` = PDF reading, `html` = HTML reading, `changes` = PDF comparison, `html-changes` = HTML comparison.

Scenarios:

- **Cold open**: fresh paper fixture, server, data directory and browser context. The server and HTML conversion cache start empty.
- **Warm open**: fresh browser context against the same fixture/server after the cold open (build and HTML conversion caches are warm).
- **Mode switch**: hot switch in one page after all four views have been visited once (the warm-up cycle is discarded). First-visit behavior is covered by cold and warm open.
- **Update after edit**: starting from a warm page in the mode under test, a marker paragraph is appended to `sections/07-geometry.tex` and the observer starts at the edit; it waits for the new version to be readable and interactive.
- **Concurrent tasks**: four browser clients (one per mode) open the same fresh paper simultaneously against one server; a trial contributes one sample per mode. PDF build, HTML conversion and comparison work overlap.

Time points (browser `performance.now`, relative to navigation start for opens or to the measured click/edit for mode switch and update):

- **UI appears**: first animation frame where the mode switch is pressed for the target mode and the target view container is visible.
- **Content readable**: first frame where readable content of the expected version is visible. PDF reading checks loaded page text/canvas and the loaded PDF build key; HTML reading checks the iframe body and expected HTML source key; PDF comparison checks rendered change units without pending/waiting/pairing overlays; HTML comparison checks the iframe body, changed marks and expected key. For update measurements, PDF requires the new build key, HTML requires the new key and the appended marker token, PDF comparison requires a new change count and the edited section, HTML comparison requires changed marks, the token and refreshed change cards.
- **Interactive**: readable content plus enabled review controls (and, for HTML comparison, the visible change cards) for two consecutive animation frames.

Frame classification (one sample per animation frame from measurement start until interactive-ready or timeout):

- **Placeholder**: the target view has no readable content yet (loading/empty view).
- **Stale**: older content is visibly displayed while a newer version is expected or being built, or the product's stale banner/carried marker is shown.
- **Real**: current-version content is visibly displayed.

Error rate is the fraction of runs with a failure (timeout, missing control, page/HTTP error on measured routes). The summary reports `n` per field as the number of finite measured values, and `cell.n` as runs attempted. Percentiles use the nearest-rank definition from the #34 harness (`min`, `median`, `p95`, `max`, `mean`); with `--runs 5` the p95 equals the maximum.

Stage breakdown is recorded per run as monotonic Node spans (runtime monkey-patches around existing engine methods and child processes, no product changes) and as browser resource timing for measured API/review paths (query strings are stripped). Summaries aggregate span durations per run (median/p95) and resource duration/TTFB per path.

## Reused versus new

Reused from the existing measurement work:

- Monotonic `node:perf_hooks` spans, prototype monkey-patching and child-process wrapping from `scripts/check-e2e-tracing.mjs` (#34).
- Privacy allow-lists and sanitization from `scripts/e2e-tracing-privacy.mjs` (#34/#42): executable basenames, allow-listed spawn flags, sanitized error text, a final sensitive-data scan, and no document text/tokens/paths in output (#42).
- `summarize` nearest-rank percentile convention and trimmed-baseline JSON style from the #34 baseline.
- Stand-in `latexmk` arrangement from #34 when no TeX distribution is present (copies the checked-in preview PDF).
- Server fixture wiring (`buildApp`, `Manuscripts`, `Updates`, inert agents, Playwright from `engine/node_modules`) following `scripts/check-manuscript-source.mjs` and `scripts/check-history-comparison.mjs`.
- Three time points, placeholder/old/real separation, stage breakdown and sample-size conventions requested in #46.

New in this harness:

- Four-mode page observer and rAF frame classifier for placeholder/stale/real content, with version/token checks for updates.
- Scenarios for cold/warm open, hot mode switch, edit-pending update and simultaneous four-mode clients.
- Compiler-invocation evidence: configured `latexmk` is exercised through the stand-in, with marker-file invocations, `builder.compileOnce` span count, child-process spans and produced PDF byte comparison against the preview artifact.
- HTML converter evidence (configured latexml-oxide version, spawn spans, ready state keys, content responses) and a documented measurement variant of the example paper for HTML conversion.

## Document, compiler and converter

- **Document**: `examples/papilot-paper` copied into a temporary fixture. For HTML modes the measurement variant strips TikZ/pgfplots/algorithm/algpseudocode/cleveref constructs because latexml-oxide 0.8.0 on the measuring host reports undefined macros/errors for them; this is the only source transformation besides the synthetic edits below. PDF modes use the same fixture and the stand-in compiler copies the repository preview PDF.
- **Synthetic edits**: one sentence appended in `sections/06-building.tex` before measurement (uncommitted comparison change); one marker paragraph appended in `sections/07-geometry.tex` per update measurement. Marker text and document body text are never written to results; only booleans/counts/lengths are recorded.
- **Configured PDF compiler**: `latexmk` (default from `readCompiler()`; no compiler override). No TeX distribution is installed on the measuring host, so the #34 stand-in `latexmk` is used. Evidence in this run: marker invocations = 85, `builder.compileOnce` spans = 85, PDF artifacts matching preview bytes = 5/5 (sample 560279 bytes vs preview match), `invoked` = true.
- **Configured HTML converter**: `latexml-oxide` latexml_oxide 0.8.0 (revision b954c9e5162), available = true. Evidence: converter spawn spans = 41, ready state keys = 11, content responses = 8, `invoked` = true.

## Reproduce

Requirements: Node >= 22.22, dependencies and builds from `npm ci` / `npm run build` in root and `npm --prefix engine run build`, a latexml-oxide 0.8.0 binary via `PAPILOT_LATEXML_OXIDE` or PATH, and Edge/Chrome (auto-detected; override with `PAPILOT_MEASURE_BROWSER`). No TeX installation is required for the stand-in baseline.

```
node --import tsx scripts/check-four-mode-opening.mjs --runs 5 --out test-results/four-mode-opening.json
```

Optional time-box flags: `--cold-timeout`, `--warm-timeout`, `--update-timeout`, `--switch-timeout` (milliseconds). The script prints progress to stderr, writes the sanitized full result JSON to `--out`, and exits non-zero if the privacy scan finds sensitive patterns or no cells were collected. A run is scored as failed rather than retried; timeouts remain in the raw output with the point where the observer stopped.

## Baseline (2026-12-28, n = 5)

Environment recorded by the run: win32 x64 (10.0.19045), 16 logical CPUs, 32706 MB RAM, Node v22.23.3, browser msedge.exe headless at 1440x1000, git `35a9d700`.

### Time points (ms, median with p95 in parentheses)

| Scenario | Mode | n (ok) | UI appears | Content readable | Interactive | Failed runs (error rate) |
|---|---|---|---|---|---|---|
| Cold open | pdf-reading | 5 (5 ok) | 444 (544) | 3,711 (5,861) | 3,827 (5,994) | 0/5 (0%) |
| Cold open | html-reading | 5 (5 ok) | 1,805 (2,573) | 8,705 (10,623) | 9,455 (11,290) | 0/5 (0%) |
| Cold open | pdf-comparison | 5 (5 ok) | 567 (629) | 17,154 (22,099) | 17,171 (22,116) | 0/5 (0%) |
| Cold open | html-comparison | 5 (5 ok) | 1,522 (1,770) | 8,488 (9,703) | 9,055 (10,286) | 0/5 (0%) |
| Warm open | pdf-reading | 5 (5 ok) | 401 (553) | 884 (1,553) | 975 (1,720) | 0/5 (0%) |
| Warm open | html-reading | 5 (5 ok) | 688 (713) | 1,090 (1,322) | 1,690 (2,513) | 0/5 (0%) |
| Warm open | pdf-comparison | 5 (5 ok) | 533 (632) | 2,083 (3,758) | 2,100 (3,792) | 0/5 (0%) |
| Warm open | html-comparison | 5 (5 ok) | 667 (784) | 2,408 (2,601) | 2,441 (2,651) | 0/5 (0%) |
| Mode switch | pdf-reading | 5 (5 ok) | 15 (91) | 15 (91) | 182 (222) | 0/5 (0%) |
| Mode switch | html-reading | 5 (5 ok) | 124 (159) | 124 (159) | 157 (175) | 0/5 (0%) |
| Mode switch | pdf-comparison | 5 (5 ok) | 9 (18) | 9 (18) | 26 (35) | 0/5 (0%) |
| Mode switch | html-comparison | 5 (5 ok) | 13 (17) | 562 (800) | 578 (817) | 0/5 (0%) |
| Update after edit | pdf-reading | 5 (5 ok) | 0 (0) | 5,057 (9,980) | 5,273 (9,997) | 0/5 (0%) |
| Update after edit | html-reading | 5 (5 ok) | 0 (0) | 7,365 (8,804) | 7,565 (8,887) | 0/5 (0%) |
| Update after edit | pdf-comparison | 5 (5 ok) | 0 (0) | 17,163 (18,457) | 17,180 (18,473) | 0/5 (0%) |
| Update after edit | html-comparison | 5 (5 ok) | 0 (0) | 7,773 (8,698) | 7,829 (8,982) | 0/5 (0%) |
| Concurrent tasks | pdf-reading | 5 (5 ok) | 677 (758) | 6,427 (11,441) | 6,577 (11,591) | 0/5 (0%) |
| Concurrent tasks | html-reading | 5 (5 ok) | 1,681 (3,088) | 9,214 (13,805) | 9,948 (14,338) | 0/5 (0%) |
| Concurrent tasks | pdf-comparison | 5 (5 ok) | 603 (774) | 16,038 (24,219) | 16,054 (24,236) | 0/5 (0%) |
| Concurrent tasks | html-comparison | 5 (5 ok) | 1,993 (2,896) | 9,927 (14,495) | 10,493 (15,062) | 0/5 (0%) |

### Frame samples (total across runs, median per run in parentheses)

Each sample is one animation frame classified during the measurement window. Real-content samples are short because the observer stops once interactive-ready is reached.

| Scenario | Mode | Placeholder | Stale | Real | Total |
|---|---|---|---|---|---|
| Cold open | pdf-reading | 1091 (203) | 0 (0) | 10 (2) | 1101 (205) |
| Cold open | html-reading | 2118 (498) | 0 (0) | 14 (3) | 2132 (501) |
| Cold open | pdf-comparison | 4524 (1,006) | 0 (0) | 10 (2) | 4534 (1,008) |
| Cold open | html-comparison | 2020 (445) | 0 (0) | 20 (4) | 2040 (450) |
| Warm open | pdf-reading | 216 (37) | 0 (0) | 10 (2) | 226 (39) |
| Warm open | html-reading | 216 (42) | 0 (0) | 14 (3) | 230 (45) |
| Warm open | pdf-comparison | 532 (103) | 0 (0) | 10 (2) | 542 (105) |
| Warm open | html-comparison | 213 (48) | 0 (0) | 37 (8) | 250 (56) |
| Mode switch | pdf-reading | 2 (0) | 0 (0) | 10 (2) | 12 (2) |
| Mode switch | html-reading | 0 (0) | 0 (0) | 10 (2) | 10 (2) |
| Mode switch | pdf-comparison | 3 (1) | 0 (0) | 10 (2) | 13 (3) |
| Mode switch | html-comparison | 3 (1) | 0 (0) | 175 (35) | 178 (36) |
| Update after edit | pdf-reading | 57 (13) | 1980 (289) | 12 (2) | 2049 (304) |
| Update after edit | html-reading | 5 (1) | 2184 (433) | 84 (10) | 2273 (444) |
| Update after edit | pdf-comparison | 0 (0) | 4494 (1,030) | 10 (2) | 4504 (1,032) |
| Update after edit | html-comparison | 2 (0) | 2204 (433) | 54 (2) | 2260 (454) |
| Concurrent tasks | pdf-reading | 2063 (357) | 0 (0) | 10 (2) | 2073 (359) |
| Concurrent tasks | html-reading | 2578 (526) | 0 (0) | 13 (2) | 2591 (529) |
| Concurrent tasks | pdf-comparison | 4539 (933) | 0 (0) | 10 (2) | 4549 (935) |
| Concurrent tasks | html-comparison | 2576 (530) | 0 (0) | 22 (4) | 2598 (534) |

### Stage breakdown (largest span medians and slowest measured HTTP paths)

| Scenario | Mode | Largest spans (median) | Main HTTP paths (median duration, TTFB) |
|---|---|---|---|
| Cold open | pdf-reading | builder.build 900 ms; manuscripts.state 752 ms; builder.compileOnce 683 ms | /api/projects/paper/manuscript 236 ms (TTFB 235); /api/projects/paper/manuscript/words 190 ms (TTFB 190) |
| Cold open | html-reading | htmlReading.waitForBuild 4,903 ms; spawn:latexml_oxide.exe 4,490 ms; builder.build 2,021 ms | /api/projects/paper/manuscript/html 512 ms (TTFB 489); /api/runtime/requirements 236 ms (TTFB 235) |
| Cold open | pdf-comparison | spawn:node.exe 11,751 ms; builder.build 9,127 ms; builder.compileOnce 8,116 ms | /api/runtime/requirements 230 ms (TTFB 229); /api/projects/paper/skills 161 ms (TTFB 160) |
| Cold open | html-comparison | spawn:latexml_oxide.exe 5,401 ms; htmlReading.waitForBuild 4,941 ms; spawn:git.exe 2,886 ms | /api/projects/paper/manuscript/html/changes 846 ms (TTFB 846); /api/projects/paper/manuscript/html 448 ms (TTFB 388) |
| Warm open | pdf-reading | manuscripts.state 1 ms; htmlReading.prewarm 0 ms; manuscripts.documentOf 0 ms | /api/runtime/requirements 123 ms (TTFB 122); /api/projects/paper/manuscript 50 ms (TTFB 49) |
| Warm open | html-reading | htmlReading.state 284 ms; spawn:git.EXE 248 ms; htmlReading.content 18 ms | /api/projects/paper/manuscript/html 302 ms (TTFB 302); /api/runtime/requirements 273 ms (TTFB 272) |
| Warm open | pdf-comparison | changes.state 1,057 ms; spawn:git.exe 762 ms; spawn:git.EXE 384 ms | /api/runtime/requirements 343 ms (TTFB 342); /api/projects/paper/manuscript 53 ms (TTFB 52) |
| Warm open | html-comparison | spawn:git.exe 485 ms; htmlReading.state 355 ms; spawn:git.EXE 301 ms | /api/projects/paper/manuscript/html/changes 744 ms (TTFB 744); /api/projects/paper/manuscript/html 428 ms (TTFB 428) |
| Mode switch | pdf-reading | spawn:git.EXE 83 ms | /api/state 14 ms (TTFB 13) |
| Mode switch | html-reading | — | — |
| Mode switch | pdf-comparison | spawn:git.EXE 83 ms | — |
| Mode switch | html-comparison | spawn:git.exe 612 ms; htmlReading.state 247 ms; spawn:git.EXE 181 ms | /api/projects/paper/manuscript/html/changes 524 ms (TTFB 524); /api/projects/paper/manuscript/html 291 ms (TTFB 291) |
| Update after edit | pdf-reading | builder.build 938 ms; builder.compileOnce 822 ms; spawn:git.EXE 776 ms | /api/projects/paper/manuscript 319 ms (TTFB 319); /api/projects/paper/manuscript/words 131 ms (TTFB 130) |
| Update after edit | html-reading | spawn:latexml_oxide.exe 4,578 ms; htmlReading.waitForBuild 2,226 ms; builder.build 2,013 ms | /api/projects/paper/manuscript/html 481 ms (TTFB 480); /api/projects/paper/manuscript 325 ms (TTFB 324) |
| Update after edit | pdf-comparison | spawn:node.exe 10,793 ms; spawn:git.exe 9,072 ms; changes.state 6,697 ms | /api/projects/paper/manuscript 355 ms (TTFB 354); /api/state 14 ms (TTFB 13) |
| Update after edit | html-comparison | spawn:latexml_oxide.exe 3,874 ms; htmlReading.waitForBuild 2,274 ms; spawn:git.exe 1,593 ms | /api/projects/paper/manuscript/html/changes 886 ms (TTFB 885); /api/projects/paper/manuscript 556 ms (TTFB 555) |
| Concurrent tasks | pdf-reading | builder.build 9,344 ms; builder.compileOnce 8,698 ms; spawn:git.exe 7,151 ms | /api/runtime/requirements 362 ms (TTFB 361); /api/projects/paper/skills 246 ms (TTFB 246) |
| Concurrent tasks | html-reading | htmlReading.waitForBuild 9,658 ms; builder.build 9,344 ms; builder.compileOnce 8,698 ms | /api/projects/paper/manuscript/html 963 ms (TTFB 742); /api/runtime/requirements 273 ms (TTFB 273) |
| Concurrent tasks | pdf-comparison | spawn:node.exe 9,862 ms; htmlReading.waitForBuild 9,658 ms; builder.build 9,344 ms | /api/runtime/requirements 422 ms (TTFB 421); /review/paper/ 302 ms (TTFB 302) |
| Concurrent tasks | html-comparison | htmlReading.waitForBuild 9,658 ms; builder.build 9,344 ms; builder.compileOnce 8,698 ms | /api/projects/paper/manuscript/html 1,086 ms (TTFB 840); /api/projects/paper/manuscript/html/changes 846 ms (TTFB 845) |

## Limitations and not measured

- **Real TeX compilation**: not measured on this host (no TeX distribution). The configured `latexmk` is invoked through the stand-in that copies the preview PDF; PDF build timings are the stand-in's process time, not real typesetting. The PDF update measurement therefore verifies the new build key/URL and rendered PDF version, not a changed typeset sentence.
- **HTML on unmodified `examples/papilot-paper`**: not measured. latexml-oxide 0.8.0 on this host reports errors for TikZ, pgfplots, algorithm/algpseudocode and cleveref constructs; the HTML cells use the documented measurement variant with those constructs stripped. The variant is recorded in the JSON `environment.document` and `notMeasured` fields.
- **Mode switch** covers hot switches after one visit to every mode; cold/warm first visits are measured separately.
- **Concurrent tasks** uses four browser contexts in one headless browser process against one local server, not separate machines or human clients.
- **Read-only measurement scope**: no annotations, export, task-center actions or other review mutations beyond the synthetic source edits and load-time comparison rendering are exercised. The harness is runtime instrumentation only; product code and `AGENTS.md` / `CLAUDE.md` are not modified.

## Files

- `scripts/check-four-mode-opening.mjs` — measurement harness.
- `docs/four-mode-opening-baseline.json` — sanitized trimmed baseline (full environment, definitions, scenario summaries, stage/resource summaries).
- `docs/four-mode-opening.md` — this document.
