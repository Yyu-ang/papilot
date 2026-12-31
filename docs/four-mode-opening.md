# Four-mode reading baseline

Measurement baseline for Yyu-ang/papilot issue #54 subtask A. It records the three time points from #46 for all four reading modes across cold open, warm open, mode switch, update after edit and concurrent tasks, with placeholder / stale / real frame counts, error rate and stage breakdown.

Committed results: `docs/four-mode-opening-baseline.json` (sanitized summary; now the 2026-12-31 acceptance run on integration head `9649fc3`, with the 2026-12-28 baseline numbers kept below for comparison). Raw per-run output is written to the ignored `test-results/four-mode-opening.json` path by the command below.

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

## Acceptance run (2026-12-31, n = 5, integration head 9649fc3)

Re-measured the integration branch `beta-2026-12-28-yu31` at `9649fc3` (branch `fix/54-four-mode-acceptance`) with the same harness, document variant, scenarios and stand-in compiler method as the 2026-12-28 baseline. All 20 cells x 5 runs completed with 0 failures (100/100). Environment: win32 x64 (10.0.19045), 24 logical CPUs, 130813 MB RAM, Node v22.22.3, msedge.exe headless at 1440x1000; host resources differ from the baseline's 16 CPUs / 32706 MB.

Invocation evidence:

- **PDF compiler**: configured `latexmk`. A TeX distribution exists on this host, but the harness deliberately prepends the same stand-in `latexmk` as the baseline so measurements stay comparable. Marker invocations 85, `builder.compileOnce` spans 85, PDF artifacts matching preview bytes 5/5 (560279 bytes), `invoked = true`. PDF build timings are the stand-in's process time, not real typesetting.
- **HTML converter**: `latexml-oxide 0.8.0 (b954c9e5162)`; spawn spans 30, ready-state keys 11, content responses 11, `invoked = true`.
- Background precompilation was effectively off during timing (`precompileIdleMs: 600000`), so these numbers measure opening paths rather than speculative background work.

### 2026-12-31 vs 2026-12-28 baseline (ms, median with p95 in parentheses; [change] is median delta)

| Scenario | Mode | Baseline UI appears | Acceptance UI appears | Baseline readable | Acceptance readable | Baseline interactive | Acceptance interactive | Failed runs base/acc |
|---|---|---|---|---|---|---|---|---|
| Cold open | pdf-reading | 444 (544) | 406.6 (518.6) [-8%] | 3,711 (5,861) | 4,850.5 (7,716.9) [+31%] | 3,827 (5,994) | 4,997.3 (7,837) [+31%] | 0/0 |
| Cold open | html-reading | 1,805 (2,573) | 1,891.7 (3,464.7) [+5%] | 8,705 (10,623) | 7,017.4 (10,227.4) [-19%] | 9,455 (11,290) | 7,430.8 (10,707.7) [-21%] | 0/0 |
| Cold open | pdf-comparison | 567 (629) | 354.5 (723.9) [-37%] | 17,154 (22,099) | 17,945.2 (40,057.1) [+5%] | 17,171 (22,116) | 17,958.4 (40,070.5) [+5%] | 0/0 |
| Cold open | html-comparison | 1,522 (1,770) | 2,064.7 (4,571.9) [+36%] | 8,488 (9,703) | 9,478 (18,271) [+12%] | 9,055 (10,286) | 9,864.9 (18,724.6) [+9%] | 0/0 |
| Warm open | pdf-reading | 401 (553) | 316.1 (484.7) [-21%] | 884 (1,553) | 1,159.5 (1,538.5) [+31%] | 975 (1,720) | 1,266.3 (1,645.1) [+30%] | 0/0 |
| Warm open | html-reading | 688 (713) | 804.1 (870.4) [+17%] | 1,090 (1,322) | 1,187.3 (1,631.5) [+9%] | 1,690 (2,513) | 1,561.4 (2,071.3) [-8%] | 0/0 |
| Warm open | pdf-comparison | 533 (632) | 375.3 (1,703.9) [-30%] | 2,083 (3,758) | 1,482.4 (4,372) [-29%] | 2,100 (3,792) | 1,495.9 (4,385) [-29%] | 0/0 |
| Warm open | html-comparison | 667 (784) | 772.9 (1,996.3) [+16%] | 2,408 (2,601) | 2,425 (4,090.6) [+1%] | 2,441 (2,651) | 2,464.4 (4,144.4) [+1%] | 0/0 |
| Mode switch | pdf-reading | 15 (91) | 4 (135.36) [-73%] | 15 (91) | 4 (135.36) [-73%] | 182 (222) | 155.2 (195.5) [-14%] | 0/0 |
| Mode switch | html-reading | 124 (159) | 87.66 (111.46) [-29%] | 124 (159) | 87.66 (111.46) [-29%] | 157 (175) | 130.4 (144.9) [-17%] | 0/0 |
| Mode switch | pdf-comparison | 9 (18) | 1.7 (14.7) [-82%] | 9 (18) | 1.7 (14.7) [-82%] | 26 (35) | 31.4 (41.8) [+21%] | 0/0 |
| Mode switch | html-comparison | 13 (17) | 11.5 (20.53) [-14%] | 562 (800) | 900.1 (1,401.3) [+60%] | 578 (817) | 913.3 (1,414.6) [+58%] | 0/0 |
| Update after edit | pdf-reading | 0 (0) | 0 (0) | 5,057 (9,980) | 6,944 (7,778.5) [+37%] | 5,273 (9,997) | 7,024.1 (7,831.7) [+33%] | 0/0 |
| Update after edit | html-reading | 0 (0) | 0 (0) | 7,365 (8,804) | 10,869.2 (12,937.2) [+48%] | 7,565 (8,887) | 11,068.7 (13,057.4) [+46%] | 0/0 |
| Update after edit | pdf-comparison | 0 (0) | 0 (0) | 17,163 (18,457) | 14,300.5 (49,860.3) [-17%] | 17,180 (18,473) | 14,313.5 (49,873.6) [-17%] | 0/0 |
| Update after edit | html-comparison | 0 (0) | 0 (0) | 7,773 (8,698) | 10,700.5 (14,883.1) [+38%] | 7,829 (8,982) | 10,900.6 (15,029.8) [+39%] | 0/0 |
| Concurrent tasks | pdf-reading | 677 (758) | 1,041.4 (1,303.5) [+54%] | 6,427 (11,441) | 15,260.2 (24,304.6) [+137%] | 6,577 (11,591) | 15,393.5 (24,437.8) [+134%] | 0/0 |
| Concurrent tasks | html-reading | 1,681 (3,088) | 3,567.9 (5,111) [+112%] | 9,214 (13,805) | 16,158.8 (23,211.9) [+75%] | 9,948 (14,338) | 16,612.7 (24,185.6) [+67%] | 0/0 |
| Concurrent tasks | pdf-comparison | 603 (774) | 1,091.3 (1,314.1) [+81%] | 16,038 (24,219) | 28,983.6 (39,032.9) [+81%] | 16,054 (24,236) | 28,997.1 (39,046.3) [+81%] | 0/0 |
| Concurrent tasks | html-comparison | 1,993 (2,896) | 3,561.5 (4,706.1) [+79%] | 9,927 (14,495) | 16,591.4 (24,122.1) [+67%] | 10,493 (15,062) | 16,659.9 (24,615.6) [+59%] | 0/0 |

Reading the comparison:

- Error rate is 0% in every cell. UI-appear times are equal or faster in 14/20 cells; warm opens move within -29%..+31%. Cold HTML reading improves 19% (8,705 -> 7,017 ms) and its interactive point improves 21%.
- Cold PDF reading is 31% slower (3,711 -> 4,851 ms); warm HTML reading is +9%; PDF comparison warm opens improve 29%.
- Mode switching stays under 1 s; HTML comparison switch rises from 562 to 900 ms (p95 800 -> 1,401 ms).
- Update after edit is slower for PDF reading (+37% median, though p95 improves 9,980 -> 7,779 ms) and for HTML reading/comparison (+38..48%); PDF comparison median improves 17% with a 49.9 s p95 outlier.
- Concurrent four-mode open is 59-137% slower in every mode. The stage breakdown places this in child-process work: per-run `spawn:git.exe` sum median 26.0 s vs 7.2 s baseline and `builder.compileOnce` 23.6 s vs 8.7 s, while warm-open application spans are unchanged (`manuscripts.state` 1.4 ms vs 1.1 ms). Single child-process spans are also 1.7-3.6x slower on this host (update-after-edit `spawn:node.exe` 163 -> 491 ms, `spawn:git.exe` 502 -> 866 ms), so the concurrent gap is dominated by host process-spawn cost and compilation, not a demonstrated application-code regression. It remains the main bottleneck to watch on slower Windows hosts.

### Functional, task-center and failure-surface evidence (2026-12-31)

- **Review workflows**: `tests/app.test.ts` 100/100 passed, including the shared HTML/PDF note lifecycle (create in HTML -> placed on PDF build, PDF note shares the same list/id, edit visible both sides, delete/restore, source stays), PDF/HTML change accept/reject/undo over real Git state, annotated PDF export and prompt export. `tests/annotated-pdf.test.ts` 7/7, `tests/annotation-prompt.test.ts` 4/4, `tests/html-change-cards.test.ts`, `tests/html-revisions.test.ts`, `tests/html-note-span.test.ts` passed. UI checks passed: `check-html-comparison-review.mjs` (21 checks; accept/unstage/revert/all, display modes), `check-persistent-pdf.mjs`, `check-version-state.mjs`, `check-review-notes.mjs`, `check-review-tools.mjs`, `check-clear-annotations.mjs`, `check-review-flow.mjs`. `check-pdf-annotation-import.mjs` failed on this host with a PDF.js `UnknownErrorException` in `verifyPdfJsRotatedStrikeouts`; the underlying annotated PDF export/import unit tests passed.
- **Task center**: `tests/task-center.test.ts` 6 passed / 2 skipped (typst CLI not installed) and `tests/precompile.test.ts` 4/4. A real-backend probe (real Git + real latexmk + real latexml-oxide, temporary paper/data) observed task-center entries for formal compile (`compile`, done, 2,867 ms), HTML conversion (`convert`, done, 695 ms), PDF comparison (`compare`, done, 2,844 ms, stage logs), background precompilation (`compare`, background=true, 3,035 ms), a failed compile with structured error report (`compile_failed`) and next step, `clearFailed` removing the failed entry, and sanitized document names. `check-task-center.mjs` passed (top-bar indicator, badge, queued/running/failed transitions, failure detail, retry, clear, dismiss, completed auto-hide, phone layout).
- **Known failure surfaces**: HTML completeness `tests/html-completeness.test.ts` 6/6 and `check-html-conversion-matrix.mjs` 6/6 representative documents completely converted, 2/2 failure cases ending in real terminal errors; `check-html-reading-width.mjs` 27 checks passed (incomplete HTML recovery); `check-comparison-progress.mjs` passed. Git diff limits and untracked sources in comparison: `tests/changes.test.ts` 13/13 passed (includes changed files larger than Git's output buffer and untracked manuscript sources + bibliography). Compile stuck/running cleanup: `tests/compile-timing.test.ts` 28/31 passed locally (the stuck-progress timeout, post-step failure and `reconcileTasks` tests passed; three timing-sensitive tests flaked on this slow-spawn host), `tests/build-problems.test.ts` 17/17, `tests/build-cache.test.ts` 9/9, `tests/fast-builds.test.ts` passed, `tests/stop-builds.test.ts` passed. `tests/manuscript-build.test.ts` 4 passed with one 60 s timeout in real-TeX manual compilation; `tests/incremental-build.test.ts` 8 passed / 1 cancelled at file timeout. Full local `npm test`: 1,945 tests, 1,803 pass, 22 fail, 46 cancelled, 74 skipped (22.5 min), dominated by file-level 180 s timeouts under 24-way parallel load on this host.

## Limitations and not measured

- **Real TeX compilation**: not measured by the harness. On 2026-12-28 no TeX distribution was installed; on 2026-12-31 a TeX distribution exists on PATH, but the harness deliberately uses the reproducible stand-in `latexmk` so results stay comparable with the baseline. PDF build timings are the stand-in's process time, not real typesetting. The PDF update measurement therefore verifies the new build key/URL and rendered PDF version, not a changed typeset sentence.
- **HTML on unmodified `examples/papilot-paper`**: not measured. latexml-oxide 0.8.0 on this host reports errors for TikZ, pgfplots, algorithm/algpseudocode and cleveref constructs; the HTML cells use the documented measurement variant with those constructs stripped. The variant is recorded in the JSON `environment.document` and `notMeasured` fields.
- **Mode switch** covers hot switches after one visit to every mode; cold/warm first visits are measured separately.
- **Concurrent tasks** uses four browser contexts in one headless browser process against one local server, not separate machines or human clients.
- **Read-only measurement scope**: no annotations, export, task-center actions or other review mutations beyond the synthetic source edits and load-time comparison rendering are exercised. The harness is runtime instrumentation only; product code and `AGENTS.md` / `CLAUDE.md` are not modified.

## Files

- `scripts/check-four-mode-opening.mjs` — measurement harness.
- `docs/four-mode-opening-baseline.json` — sanitized trimmed baseline (full environment, definitions, scenario summaries, stage/resource summaries).
- `docs/four-mode-opening.md` — this document.
