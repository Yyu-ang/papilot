# Typst and Markdown documents

Papilot compiled only LaTeX papers. This design adds Typst projects and single Markdown files while keeping the core loop the same for all three: open, read, let an agent edit, review the change. Typst papers compile to a PDF like LaTeX papers. Markdown documents are read and reviewed as pages instead, with nothing to install.

## Format

The format follows from the root document's extension. No new setting stores it.

| Root | Format | Compile |
| --- | --- | --- |
| `*.tex` | LaTeX | latexmk or PhiTeX, as today |
| `*.typ` | Typst | `typst compile --diagnostic-format short --deps <file> --deps-format json` |
| `*.md`, `*.markdown` | Markdown | none: the build keeps a snapshot of the source, which the page renders |

- The engine's `detectMain` falls back to `.typ` when a folder has no TeX root document: a file no other `.typ` file `#import`s or `#include`s, preferring `main.typ`. A Markdown root is chosen explicitly (see below), never detected, since most repositories contain unrelated `.md` files.
- `Builder.compile` branches on the format next to the existing PhiTeX branch. Typst and Markdown builds are always full builds (`choose()` returns `["full"]`). Typst builds report progress as one step and turn Typst's short diagnostics (`file:line:col: error: message`) into the same problems the LaTeX log parser produces. Typst writes no PDF when the document has an error, so a failed build keeps the previous PDF on screen.
- A Markdown build compiles nothing: its output (`BuildInfo.pdf`) is the document's source in the build snapshot. Going through the builder keeps build keys, the preview state and the review rounds working unchanged.
- `typst` is an external tool the user installs, like latexmk; a missing one fails the build with an install hint. Markdown needs nothing installed. The onboarding requirements check still covers Git and TeX only; making it format-aware is follow-up work.

## Source map

SyncTeX is the only link between PDF positions and source lines, and Typst does not produce it. Every consumer goes through `SynctexIndex` (`view(file, line)`, `edit(page, x, y)`, `baseline`), uses line precision, and recovers character spans by matching PDF text against the source.

For Typst the build writes a `<job>.papilot-map.json` sidecar next to the PDF, made by aligning text:

1. Extract words and their bounding boxes with PDFium, joining words hyphenated across lines.
2. Read the source files the compile used (Typst's `--deps` list) in reading order from the root document, reading each `#include`d file where it is included. Comments and Typst rule lines (`#set`, `#show`, `#import`, `#let`, `#include`) contribute no words; other markup produces words that simply find no partner.
3. Align the two word streams with patience alignment (words unique in both ranges as anchors, recursively) and an exact LCS for small gaps, then record one run `{page, box, baseline, file, line}` per printed line and source line.

The implementation is `engine/src/render/text-map.ts`.

`SynctexIndex` opens the sidecar when there is no `.synctex.gz`, and answers `view` and `edit` from it (`baseline` returns nothing, which its consumer treats as unknown). Prose maps exactly; math, tables and generated text map to the nearest prose line or not at all, which every consumer already handles as "unmapped". The review's `.tex`-only gates (`locate.ts`, `round.ts`, `carry.ts`) accept Typst files, and the files a document's body reads come from `engine/src/core/markup.ts`. For Typst documents, `outline.ts` parses Typst headings (`=`, `==`, `#heading(...)`) and `<label>`s across `#include` files (ignoring comments and raw blocks) so PDF reviews group changes by section and citations report their section; `bib.ts` discovers `#bibliography(...)` files (`.bib` and Hayagriva `.yml`/`.yaml`) and extracts `@key` and `#cite(<key>, ...)` citations while excluding internal `<label>` cross-references and emails, powering Library, evidence marks, citation checks and review bibliography diffs. TeX-only build features (chapter builds, beamer frames) stay LaTeX-only.

## Markdown pages

A Markdown document is read as a page, not a PDF. The page renders with the same react-markdown, GFM and KaTeX stack as agent replies (raw HTML stays text, only web, mail and in-page links are followed), and a rehype plugin marks every block with the source lines it came from (`data-line="6-7"`). Clicking a block opens those lines in the source editor; saving re-renders the page. YAML front matter is blanked, not removed, so line numbers stay true. Relative local images resolve beside the author's file through an authenticated image-only asset route (`X-Content-Type-Options: nosniff` and sandboxed CSP for SVGs) that rejects path traversal and symlinks outside that folder; remote images stay text. The toolbar includes a **Page style** menu to switch reading style (**Paper** academic serif, **GitHub** GFM, or **HotCRP** conference rebuttal style with live word and character counts excluding YAML front matter) and width (**Narrow**, **Standard**, **Wide**, **Full width**), persisted per document with a global fallback. The page prints cleanly to PDF via `@media print` and the toolbar's **Print or save as PDF** button (or **File › Print…** / `⌘P` in the desktop app). The helpers both bundles share are in `engine/src/web/markdown-source.ts`.

Readers can select text on the Markdown page to leave notes, deletion/replacement marks, or color-group highlights. Notes anchor to the selected source lines and quoted text rather than PDF coordinates, render as non-destructive highlight overlays with margin badges, assign themselves to enclosing Markdown headings, reanchor through line diffs when the document is edited, and go to agents with their Markdown source excerpt and line range.

A task's review uses the engine's source-only round (`sourceComparison`, already used when a baseline does not compile) instead of a PDF comparison. The round records `summary.markdown`, and its detail carries the document's text before and after. The viewer shows each change as the whole blocks it touches, rendered (hiding front matter unless edited, normalizing math, and resolving local images), before and after, with edited words and inline formatting changes marked (`MarkdownChange.tsx`, which maps word-diff ranges onto text nodes and inline formatting wrappers). Accepting, rejecting, commenting and undo are the existing source-level machinery.

PDF-only features are off for Markdown documents: AI review skills (they annotate a PDF), the agents' `view_pdf` tool, annotated-PDF export, and the PDF comparison/marking controls in the review frame.

## Single Markdown files

A Markdown file is usually one file in a folder with other things, often without Git, and the user does not want a repository created there. Papilot keeps Git to itself instead (`src/server/documents.ts`):

- Opening a `.md` file (**File › Open Markdown File…** in the desktop app, or its path in the import dialog) makes a mirror at `PAPILOT_DATA/documents/<id>/paper/`: a Git repository holding a copy of the file under its own name, beside an `origin.json` naming the original and the content last synced. The paper points at the mirror; opening the same file again finds the mirror and its history.
- Every existing feature (task worktrees, review, applying a task) runs on the mirror unchanged, because it is a real repository.
- Papilot keeps the two copies the same by polling both paths (which follows editors that save by replacing the file). Whichever changed since they last matched is copied to the other; the original is written in place, so it keeps its owner, mode and links. If both changed, the original wins, and Papilot's version is kept as a Git stash in the mirror. The mirror is not written while Papilot writes the paper itself (applying a task, committing, a review action), and a write that fails, such as to a locked file, is retried. A moved or deleted original is not recreated.
- Changes stay uncommitted in the mirror, as edits do in a paper's folder.
- The interface hides what a single file does not need: Version Management, the library and the file list.
- Removing the document from Papilot leaves both the original and the mirror; opening the file again restores its history.

## Agents

- Prompts that only said "LaTeX" say "paper" or "markup" instead. A task on a paper in another format also gets one line naming the format and root document (`src/server/paper-format.ts`); LaTeX prompts are unchanged.
- Papilot Writer treats `.typ` and `.md` as prose files. For Typst projects, its paper map, `paper_outline`, `read_file(section: ...)`, `search_text` and `find_references` read the Typst source outline, `#figure` captions, `<label>` definitions, `@key` / `#cite(...)` / `#ref(...)` uses, `#let` bindings and bibliography entries directly. For single Markdown files, the paper map tells the agent to read the file directly.
- Skills may declare `formats:` in their front matter; `latex-warnings` declares `latex` and is hidden elsewhere.

## Delivery

1. Typst projects: format detection, compile, diagnostics, source map, Typst Universe templates in **New document → Templates** (format selector defaulting to LaTeX, `.tar.gz` starter extraction from `packages.typst.org/preview`), agent and review gates, editor highlighting, docs, tests with a real `typst` (skipped when missing) and CI installing a pinned Typst release.
2. Markdown: single-file mirrors with two-way sync, the rendered page with click-to-source, style and width presets (**Paper**, **GitHub**, **HotCRP** with word/character counts), local images, print to PDF, page annotations with line-based reanchoring and heading sections, reviews of agent edits as rendered blocks (with front-matter hiding, math normalization, local images and formatting-edit marks), and tests.
3. Typst bibliography, outline and Writer support: `#bibliography(...)` (`.bib` and Hayagriva `.yml`/`.yaml`), `@key` / `#cite(...)` citation parsing and Library/review checks (excluding internal `<label>` cross-references), Typst heading outline and section grouping in PDF reviews, and Papilot Writer paper map / `paper_outline` / `search_text` / `find_references`.
4. Follow-up: version history and comparison for single-file documents, format-aware system requirements, and citation checks for Markdown.
