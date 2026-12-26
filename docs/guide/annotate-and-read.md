## Mark what should change on the PDF

Open **Manuscript** to read your compiled paper. Papilot extracts exact word geometry from the PDF and pairs it with **SyncTeX**, so dragging over printed text selects whole words cleanly and maps every note back to the exact `.tex` file and line range — even in multi-file theses or equations where raw PDF text would be garbled.

![Annotating text and equations directly on the compiled PDF](../assets/readme-showcase/notes-app.png)

### Marking tools and shortcuts

The **Marking tools** rail sits beside the PDF on desktop and floats along the bottom on phones (press the arrow or swipe down on a phone to collapse it; press `Escape` to return to **Select**):

| Tool | Shortcut | When to use it |
| --- | --- | --- |
| **Magic pen** | `Q` | Drag over text or click a spot to apply a one-tap quick note (such as *Polish*, *Shorten* or *Verify*; customize presets in **Settings → Quick notes**, or press a number key to lock a preset). |
| **Note** | `T` | Drag across text and write a comment immediately. Click **Note** again to assign a color group (`yellow`, `green`, `purple`, `orange`, `red`). |
| **Region** | `M` | Draw a box around an equation, figure, algorithm or table that cannot be selected as plain words. |
| **Sticky note** | `P` | Click any spot on the page to leave a point comment anchored to the nearest line. |
| **Delete** | `D` | Strike through text you want removed; click the mark to optionally specify replacement wording. |
| **Edit source** | `E` | Click a passage on the manuscript PDF to open and edit its `.tex` lines directly without an agent. |
| **Select** | `V` | Copy text normally, or click **Add note** beside a selection. Hold `Space` with any tool (or press `H` on desktop) to pan. |

### Organize and send notes

- **Shared `My notes` list**: all saved annotations are stored on your Papilot host, shared across devices on the same server, and listed in **My notes** with their mapped LaTeX source. Sort them by **Original order**, **PDF position** or **Newest first**.
- **Quote single notes or whole sections**: click the right arrow on any note to quote it into **New task**, or use **Add to task** in the **My notes** header to select all notes in a specific paper section (and its subsections) at once.
- **Export PDF with notes** writes your highlights, strikeouts, regions, sticky notes and comments as standard PDF annotations without changing page dimensions, so coauthors can read and reply in macOS Preview, Adobe Acrobat, Zotero, GoodNotes, PDF Expert and other PDF viewers that support standard annotations (including Unicode, CJK and emoji).
- **Import notes from PDF…** (in **My notes**) imports standard PDF annotations (highlights, underlines, strikeouts, regions, sticky notes, free text and threaded replies) from annotated PDFs — including round-tripped Papilot exports — back onto your manuscript with automatic quote extraction, SyncTeX source anchoring, reply updates and duplicate detection.
- **Clear safely**: **Clear all annotations…** (trash icon) clears unsent annotations on the active document with confirmation and one-click **Undo**.

## Reading helpers

- **Peek at references** by hovering over an internal PDF link for 400 ms, Option-clicking (Alt-clicking), or focusing the link with the keyboard. Hovering over the author or year highlights the whole linked citation, even across a line break. For a single-column `hyperref` bibliography, Papilot shows the cited entry when the PDF identifies its boundaries. Other links show the area around the destination. Click **Context** in the preview header to scroll around the destination on that page. Click the header again to collapse it. From a focused link, press Tab and then Enter to expand. Hover over another link to switch previews, or press Escape to close without losing your place.
- **Return after a jump.** Click the left arrow in the PDF toolbar to go back, even after a short jump to a rule on the same page. The right arrow appears when you can go forward. The reader remembers the last 50 stops across links, Contents, notes, anchors, page entries and search matches. You can also use `⌘[` / `⌘]` (macOS), `Alt+←` / `Alt+→`, or the side buttons on your mouse.
- **Reading anchors**: click **+** at the end of the tool rail (or press `Shift+B`) to bookmark a passage; jump with numbered buttons or `[` and `]`. Anchors follow their `.tex` source even when edits move the passage to another page.
- **Crop margins**: trim white page margins per device so two-column or wide margins fill narrow laptop or phone screens without altering your `.tex` geometry.
- **HTML reading mode**: for LaTeX papers, switch the manuscript view from **PDF** to **HTML** to read the paper as one reflowed column — adjustable text size, formulas as MathML, wide equations and tables scroll sideways, figures tap to enlarge. The host converts the source with [latexml-oxide](https://github.com/dginev/latexml-oxide) in the background — starting when the paper opens, once its PDF build is no longer running and after a short startup delay, one paper at a time (a conversion already running is not stopped if a PDF build starts afterwards) — and caches the result per source revision, so HTML may be ready when you switch to it and later source changes refresh it automatically; the previous HTML stays readable while a new conversion runs. Papilot Desktop bundles the converter on supported platforms, so HTML reading works out of the box there; on other hosts (including Windows on ARM and WSL) install latexml-oxide on the host (`latexml_oxide` on PATH, or set `PAPILOT_LATEXML_OXIDE` to its full path). Without a converter the HTML view explains what to install and the PDF stays available. You can annotate and review agent changes in HTML mode with the same marking tools and note sheet as the PDF: notes are shared between the two views, so a note made in one can be read, edited and deleted in the other, and both views try to highlight the selected words when the match is unambiguous. Repeated text without context and formulas may stay approximate or unplaced. Two differences are inherent to the reflowed view: region and whole-passage marks highlight the passage rather than individual words, and passages the converter does not stamp with source lines — bibliography entries, the contents list and generated furniture — anchor approximately (bibliography notes attach to their `.bib` entry) with the quoted text naming the target; a note that only has a source anchor may not appear on the PDF page and is located in HTML instead. The PDF remains the exact printed layout.

**Custom HTML converters**

If you use `PAPILOT_LATEXML_OXIDE` or a converter on `PATH`, make sure it accepts `--dest=<path>` and honors `--log=<path>`. Papilot sends the log to the system null device. Rejecting `--log` stops HTML conversion. Ignoring it can overwrite a file such as `main.latexml.log` in the paper folder and trigger an unnecessary PDF build. If you use a wrapper, forward both arguments unchanged. The bundled latexml-oxide 0.8.0 supports both options.

## AI review and agent-created notes

- **Read-only `/ai-review`**: run `/ai-review` in **New task** (with a read-only-capable agent such as Codex, Claude, GLM or Papilot Writer) to get short, line-anchored suggestions under **AI suggestions** without editing any files; click **Keep on manuscript** (bookmark icon) on any finding you want to keep as a manuscript note.
- Antigravity can read the current review's PDF and its line-anchored text. If a command needs approval, ask Antigravity to continue using the supplied text, or switch agents in the review.
- **Agent-placed annotations**: ask an ordinary task to read external feedback (for example from a pasted referee report or `comments.txt`) and place anchored annotations directly onto your manuscript PDF.
- **Voice notes (macOS)**: enable the optional **Settings → Experiments → Typeless voice notes** integration to trigger your configured Typeless dictation shortcut when creating a PDF note ([Experimental Features](experiments.md#typeless-voice-notes-macos)).

Once your notes are quoted into a task and the agent finishes its turn, continue to [Review & Save](review-and-save.md).
