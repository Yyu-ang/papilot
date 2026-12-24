// Line endings. Git may store a text file with LF (under `core.autocrlf` or a
// `.gitattributes` `text`/`eol` rule) while the file on disk has CRLF, so the
// same text reaches Papilot in both forms: from Git (blobs, snapshots, build
// copies, task worktrees) and from disk or editors. Comparisons between the
// two ignore line endings, and text written to a file takes that file's.
import { same } from "./files.ts";
import { textEdits } from "./text-edits.ts";

/** LF and CRLF counts and the dominant line ending; null without line breaks. */
export function eolInfo(data: Buffer) {
  let lf = 0, crlf = 0;
  for (let i = 0; i < data.length; i++) {
    if (data[i] === 0x0a) {
      lf++;
      if (i > 0 && data[i - 1] === 0x0d) crlf++;
    }
  }
  return { lf, crlf, style: lf === 0 ? null : crlf * 2 >= lf ? ("\r\n" as const) : ("\n" as const) };
}
export function stripCrlf(data: Buffer): Buffer {
  if (!data.includes("\r\n")) return data;
  const out = Buffer.allocUnsafe(data.length);
  let len = 0;
  for (let i = 0; i < data.length; i++) {
    if (data[i] === 0x0d && i + 1 < data.length && data[i + 1] === 0x0a) continue;
    out[len++] = data[i];
  }
  return out.subarray(0, len);
}
// Called only on LF-normalized buffers from `stripCrlf`, so inserting CR before
// every LF also preserves a bare CR immediately before CRLF (`\r\r\n`).
export function toCrlf(data: Buffer): Buffer {
  let extra = 0;
  for (let i = 0; i < data.length; i++) if (data[i] === 0x0a) extra++;
  if (extra === 0) return data;
  const out = Buffer.allocUnsafe(data.length + extra);
  let len = 0;
  for (let i = 0; i < data.length; i++) {
    if (data[i] === 0x0a) out[len++] = 0x0d;
    out[len++] = data[i];
  }
  return out;
}
/** Text that differs at most in its line endings. Binary content must match exactly. */
export function sameWithoutCrlf(a: Buffer, b: Buffer) {
  return !a.includes(0) && !b.includes(0) && same(stripCrlf(a), stripCrlf(b));
}
/** Equal content, or equal text up to line endings; a missing file equals only a missing file. */
export function sameText(a: Buffer | null, b: Buffer | null) {
  return a === null || b === null ? a === b : same(a, b) || sameWithoutCrlf(a, b);
}
/** `data` with the line endings of `like`, the file it is written over.
 *  Binary content, and text over a file without a dominant CRLF, stay as they are. */
export function withEolOf(data: Buffer, like: Buffer | null): Buffer {
  if (!like || data.includes(0) || like.includes(0) || eolInfo(like).style !== "\r\n") return data;
  return toCrlf(stripCrlf(data));
}
/** A string's lines, as `splitLines` or `split("\n")` gives them, without their
 *  line endings: only endings are dropped, so line numbers stay the same. */
export const comparableLines = (lines: string[]) => lines.map((line) => line.replace(/\r?\n?$/, ""));
export const sameLines = (a: string[], b: string[]) => a.length === b.length && a.every((line, index) => line === b[index]);
/** The dominant line ending of a string, as `eolInfo` decides it for bytes. */
function styleOf(text: string) {
  let lf = 0, crlf = 0;
  for (let at = text.indexOf("\n"); at >= 0; at = text.indexOf("\n", at + 1)) {
    lf++;
    if (text[at - 1] === "\r") crlf++;
  }
  return lf === 0 ? null : crlf * 2 >= lf ? "\r\n" : "\n";
}
/** `text` with the line endings of `like`, the text it is matched in or written into. */
export function textWithEolOf(text: string, like: string) {
  const plain = text.replace(/\r\n/g, "\n");
  return like.includes("\r\n") && styleOf(like) === "\r\n" ? plain.replace(/\n/g, "\r\n") : plain;
}
/** `text` without the CR of each CRLF, and where a position in it falls in
 *  `text`: a position before an LF that had a CR falls before that CR. Only
 *  the CRLF line breaks are recorded, and text without any is used as it is. */
function lfView(text: string) {
  if (!text.includes("\r\n")) return { plain: text, at: (position: number) => position };
  const breaks: number[] = []; // positions in `plain` of the LFs that had a CR
  const plain = text.replace(/\r\n/g, (_, offset: number) => (breaks.push(offset - breaks.length), "\n"));
  return {
    plain,
    at: (position: number) => {
      let low = 0, high = breaks.length;
      while (low < high) { const mid = (low + high) >> 1; if (breaks[mid] < position) low = mid + 1; else high = mid; }
      return position + low;
    },
  };
}
/** Occurrences of `find` in `text`, compared without the CR of each CRLF,
 *  stopping at the second. A trailing CR in `find` is the CR of a CRLF that
 *  the passage stops before, so it matches only at a line end. */
function occurrences(text: string, find: string) {
  const lf = find.replace(/\r\n/g, "\n"), crlfAfter = lf.endsWith("\r"), needle = crlfAfter ? lf.slice(0, -1) : lf;
  const view = lfView(text), found: { start: number; end: number }[] = [];
  if (needle)
    for (let at = view.plain.indexOf(needle); at >= 0 && found.length < 2; at = view.plain.indexOf(needle, at + 1)) {
      const start = view.at(at), end = view.at(at + needle.length);
      if (!crlfAfter || text[end] === "\n" || text.startsWith("\r\n", end)) found.push({ start, end });
    }
  return found;
}
/** Where `find`, from a model or another file that may use other line
 *  endings, occurs in `text`. Both are compared without the CR of each CRLF,
 *  as someone who read the file without its CRs sees them, so passages that
 *  differ only in line endings, even within themselves, count alike, and no
 *  match splits a CRLF pair. `at` lists the occurrences in `text`, stopping
 *  at the second, which makes the match ambiguous. With one, `find` is the
 *  passage as it is in `text`, and `replace` is that passage with only the
 *  changed text replaced: unchanged text keeps its line endings and new text
 *  takes the passage's, or `text`'s where the passage has none. */
export function eolMatch(text: string, find: string, replace = "") {
  const found = occurrences(text, find), at = found.map((match) => match.start);
  if (found.length !== 1) return { find, replace: textWithEolOf(replace, text), at };
  const passage = text.slice(found[0].start, found[0].end), local = lfView(passage);
  const target = replace.replace(/\r\n/g, "\n").replace(/\r$/, "");
  const style = styleOf(passage) ?? styleOf(text) ?? "\n";
  let result = passage;
  for (const [, i, j, x, y] of textEdits(local.plain, target).sort((p, q) => q[1] - p[1]))
    result = result.slice(0, local.at(i)) + target.slice(x, y).replace(/\n/g, style) + result.slice(local.at(j));
  return { find: passage, replace: result, at };
}
/** Whether `text` holds `part`, as given or in other line endings. */
export const includesText = (text: string, part: string) => occurrences(text, part).length > 0;
