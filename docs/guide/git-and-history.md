## Stage, commit and AI commit messages

Select **Version Management** (the clock-rewind icon below **Manuscript** in the sidebar; **Git** tab on phones) to inspect diffs, stage files, commit, restore earlier versions or sync with a Git remote.

![Version Management and Git history](../assets/readme-showcase/why-record.png)

- **Inspect and stage changes**: click any file under **Changes** or **Staged changes** to read its line-numbered diff. Hover a row for **+** (stage), **−** (unstage) or discard.
- **Clean manuscript commits**: even with nothing staged, clicking **Commit** commits all modified manuscript files while automatically leaving out LaTeX build artifacts (`.aux`, `.log`, `.synctex.gz`, `_minted*`, `.DS_Store`); use **⋯ → Add to .gitignore** to record those patterns cleanly.
- **AI commit messages (`✨`)**: click `✨` in the commit box to draft a commit message from the diff, task titles and recent commit style in one read-only turn. Configure the model in **Settings → Git → Commit-message agent** and the language (**Auto** or a fixed language) in **Settings → Git → Commit message language**.

## Sync with a Git remote

Neither **Apply** nor **Commit** inside a task review pushes to a remote repository automatically. Once changes are committed locally, the main button in **Version Management** becomes **Sync**:

- Clicking **Sync** fetches, merges or fast-forwards incoming commits and pushes your local commits using your host's Git credentials (SSH keys, credential helper or GitHub CLI).
- When both sides match, the button shows **Synced**. Open the dropdown beside it anytime for **Commit and sync**.

## Version history and restore

- Expand any commit under **Version history** to inspect which files changed in that snapshot.
- Choose **Compare with current draft** to see that version beside the PDF of your saved working files, including uncommitted edits. Both sides use the selected root document and compiler. Use the arrows to move between highlighted differences. Closing the comparison stops any remaining PDF processing.
- If the configured source directory is identical in both versions, both sides show the current build. When the sources differ, Papilot compiles the saved version with project-specific latexmk rules (such as `.latexmkrc`) disabled. Older drafts that rely on those rules to generate input files may fail to compile. A warning above either PDF means LaTeX produced it with errors and some pages may be incomplete.
- Add a note on the **Current draft** PDF. It appears in the manuscript’s **My notes** panel and can be included in a task. If the manuscript changes while you are writing a note, choose **Refresh comparison**. Select the passage again to place your unsaved comment on the updated PDF.
- Choose **Restore this version** to create a new forward commit restoring that snapshot's contents — your existing commit history stays intact and never gets force-rewritten.

![A saved PDF highlights “gulls” and the current draft highlights “herons” with a note asking for the species.](../assets/readme-showcase/history-comparison.png)

## Advanced Git and merge conflicts

Enable **Settings → Git → Show advanced Git features** to display extra controls in **Version Management**:

- **Commit graph & Worktrees**: view the branch/task commit graph and active task worktrees (stored under `~/.papilot/worktrees` or `PAPILOT_WORKTREES` by default, overridable per paper in `.git/papilot/settings.json`).
- **Fine-grained Git actions**: exposes **Commit (Amend)**, **Fetch**, **Pull** / **Merge** and **Push**.
- **Resolving merge conflicts (`!`)**: if a merge stops with conflict markers, click **Resolve with** to let an agent reconcile the conflicted files for your review before **Commit merge** (configure a dedicated merge agent in **Settings → Git → Conflict-resolution agent**), or click **Abort merge** to return cleanly to the pre-merge state.

## Large figures with Git LFS

Papers whose figures are large can store them with [Git LFS](https://git-lfs.com): Git history keeps a small pointer per figure instead of every version of the image, so clones stay light and old figure versions can be pruned locally with `git lfs prune`.

1. Install Git LFS, then run `git lfs install` once.
2. In the paper folder, track the figure formats, for example `git lfs track "*.png" "*.pdf"`, and commit the resulting `.gitattributes`.
3. Existing figures already in history move with `git lfs migrate import --include="*.png,*.pdf"`; this rewrites history, so coordinate with coauthors first.

Papilot compiles, reviews and applies changes with the real figure content, while commits keep the LFS pointers. Overleaf sync also sends the real files. If git-lfs is missing or a figure cannot be downloaded, Papilot stops with an error naming the file instead of compiling a pointer; `papilot doctor --repo <folder>` checks the setup.
