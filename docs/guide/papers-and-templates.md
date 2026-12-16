## Open or import a document

Click **New document** or **Import or open** (the document menu at the top of the sidebar lets you add and switch documents at any time). One dialog offers three tabs — **Blank**, **Import or open** and **Templates** — and preserves your typed name, save folder and link when switching tabs.

### Choosing how to bring in a document

| Route | Where files live | Ongoing remote connection? | Best when… |
| --- | --- | --- | --- |
| **Open existing folder** (`File › Open Document…`, `⌘O` / `Ctrl+O`) | Your original folder in place | Uses that folder's existing Git remote if any | You already have a local LaTeX or Typst repo (for example `~/documents/my-doc`) or Markdown file and want edits written there |
| **Import a copy** (folder, `.zip`, arXiv, GitHub, `.tar.gz`, or read-only Overleaf `/read/…`) | A new copy under Papilot's `papers/` folder | **No** — one-time source snapshot | You want to experiment safely, read/revise an arXiv paper (`https://arxiv.org/abs/1706.03762`), or pull a snapshot without touching the original |
| **Import Overleaf with sync** (**Keep in sync with Overleaf** on) | A new copy under Papilot's `papers/` folder | **Yes** — live two-way Overleaf sync while Papilot runs | Coauthors are actively editing in Overleaf and you want accepted changes exchanged in ~1 second ([Overleaf Sync](overleaf.md)) |

### Supported URLs and archive limits

- **Links and archives**: supports arXiv abstract/PDF/HTML/e-print URLs (including explicit versions like `v2`), Overleaf project and sharing links (`/project/…` and `/read/…`, keeping any `#…` fragment), public GitHub repository URLs (default branch snapshot; export private repos as ZIPs first), and public HTTPS `.zip`, `.tar` and `.tar.gz` archives. Local folder openings and local ZIP/folder uploads stream directly with no fixed size or file-count cap.
- **Remote browser picker**: when opening Papilot in a browser on another device (such as a phone over Tailscale), **Browse…** lists non-hidden folders on the host computer. The list follows the path as you type, so you can choose a save or document folder in the browser.
- **If the initial build fails**: the import dialog keeps your prepared files and offers main-file/engine selectors, **Help fix compilation** (using a connected agent, saved as uncommitted changes for inspection), **Continue later** and **Add and fix later**. See [Troubleshooting](troubleshooting.md#the-paper-does-not-compile).

## Start from a template

Open **New document → Templates** (or browse [papilot.ai/universe/](https://papilot.ai/universe/) and click **Open in Papilot** on any template):

- **Coverage**: switch between **LaTeX** (Papilot Universe) and **Typst** (Typst Universe) templates, covering university theses, conference and journal author kits, slides, posters, CVs and books, with **more than 400 conferences** (including NeurIPS, ICML, ICLR, CVPR and ACL) mapped to their official author kits.
- **Ready to compile**: enter a **Document name** and **Save in** parent folder, then click **Create document**. Papilot downloads the selected template version, verifies its SHA-256 checksum, initializes local Git history without needing a GitHub account, sets the template's main file (and LaTeX engine when applicable), and compiles the first PDF automatically. Existing folders are never overwritten.
- **Offline fallback**: the built-in **Example project** and **Blank** document work completely offline; if the online catalog is unreachable, **Retry** preserves your typed name and folder.

![Papilot Universe template gallery](../assets/readme-showcase/why-universe.png)

## Typst documents

Papilot also compiles documents written in [Typst](https://typst.app) with instant live preview as you edit. Install the `typst` command on the host (for example `brew install typst`, `winget install --id Typst.Typst` or `cargo install --locked typst-cli`); a TeX distribution is not needed for Typst documents.

- **Opening or creating from a template**: open or import a folder as usual, or open **New document → Templates** and switch the format selector from **LaTeX** to **Typst** to browse and create from [Typst Universe](https://typst.app/universe) templates. When a folder has no LaTeX root document, Papilot picks the Typst file that no other Typst file includes or imports, preferring `main.typ`; with several candidates it asks which one to compile. The **Files** list marks those files with **Compile this document**.
- **Notes, source editing and reviews**: Typst writes no SyncTeX, so Papilot maps the PDF back to the source by matching the printed text with the source text. Prose maps to its exact source line, including `#include`d files; formulas, tables and text a template generates may map to the nearest line or not at all. Reviews group Typst changes by heading (`=`, `==`, `#heading(...)`) across `#include`d files, and **Papilot Writer** maps Typst headings, figures, labels and references directly.
- **Library and citations**: Papilot discovers `#bibliography(...)` files (`.bib` and Hayagriva `.yml` / `.yaml`) and tracks `@key` and `#cite(<key>, ...)` citations across `#include`d files while ignoring internal `<label>` cross-references, so the **Library**, citation checks, evidence marks and review bibliography diffs work as for LaTeX documents.
- **Problems**: Typst's errors and warnings appear in the **Problems** list with their file and line. A Typst paper with an error has no new PDF, so the previous one stays on screen. **Fix with an agent…** starts a repair task directly; the build-settings diagnosis is for LaTeX papers only.

## Markdown documents

Open a single Markdown file (`.md` or `.markdown`) to read it as a page and let agents edit it. Nothing needs to be installed, and Papilot adds no Git repository or other files to the file's folder.

- **Opening**: choose **File › Open Markdown File…** in the desktop app, or enter the file's path under **Open existing folder** in the import dialog. Papilot keeps its own copy with version history in its data folder and keeps it in step with your file: saving in Papilot writes your file, and saving in another editor updates Papilot within a second or two. If both changed at once, your file wins. Opening the same file again brings back its tasks and history.
- **Reading**: the document shows as a formatted page with tables, task lists, `$…$` / `$$…$$` / `\(...\)` math and local images beside your file. Use the **Page style** menu in the toolbar to switch reading style (**Paper**, **GitHub**, or **HotCRP** rebuttal style with live word and character counts) and width (**Narrow**, **Standard**, **Wide**, **Full width**). Click a paragraph, heading or list item to open its lines in the source editor; saving updates the page. Use the print button in the toolbar (or **File › Print…**, `⌘P` / `Ctrl+P`) to print or save as PDF. Web links open in a new tab; links to other files are not followed and remote images show their description.
- **Notes on the page**: select text on the rendered page to add a note, mark a deletion/replacement, or highlight in a color group. Notes appear in **My notes**, follow your edits as lines move, and can be attached to any agent task with their quoted text, heading context and source lines.
- **Agent tasks and reviews**: tasks edit the document like any paper. The review shows each changed passage formatted, before and after, with changed words and inline formatting changes marked; accept, reject, comment and undo work as for a paper, and **Apply** writes the result to your file.
- **What is different**: AI review skills, annotated-PDF export, Version Management, the library and the file list are not available for Markdown documents. Removing a document from Papilot leaves your file untouched.

<a id="manage-papers-and-multi-document-repositories"></a>
## Manage documents and multi-document repositories

- **Switch root documents**: click the **folder** button beside the document name at the top of the sidebar to open **Files** (hovering it shows the active root file, such as `main.tex` or `main.typ`). Recognized root documents show a green play button (**Compile this document**), and hovering or focusing any other `.tex` or `.typ` file also reveals its compile button—useful for wrapper entry files or switching between an article, slides and a rebuttal letter in the same repository while keeping separate build settings and PDF reading positions per document.
- **Rename, relocate or remove a document**: open the document menu at the top of the sidebar and click the **pencil** icon beside a document. **Remove document** deletes only Papilot's task records, conversations and notes; your source files, Git commits and worktrees on disk are never deleted.
