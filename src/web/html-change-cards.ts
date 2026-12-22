// One changed passage from the working tree diff, shown as a card; deciding
// it (stage/revert) stays in Changes mode, which owns those actions.
export interface HtmlChangeCard { file: string; lines: [number, number]; before: string; after: string }
// Paragraph-level cards from a unified diff: one card per hunk that removes
// or adds text, with the removed and added lines as the before/after. The
// line range names the added lines in the working file (the hunk's start
// for a pure deletion), so a card can mark its passage in the reading view.
export function changeCards(path: string, diff: string): HtmlChangeCard[] {
  const cards: HtmlChangeCard[] = [];
  let start = 0, at = 0, first = 0, last = 0, before: string[] = [], after: string[] = [], open = false;
  const flush = () => {
    if (open && (before.length || after.length)) {
      const text = (lines: string[]) => lines.join('\n').trim().slice(0, 1200);
      cards.push({ file: path, lines: first ? [first, last] : [start, start], before: text(before), after: text(after) });
    }
    before = []; after = []; first = 0; last = 0; open = false;
  };
  for (const line of diff.split('\n')) {
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (hunk) { flush(); open = true; start = at = Number(hunk[1]); continue; }
    if (!open) continue;
    if (line.startsWith('-') && !line.startsWith('---')) before.push(line.slice(1));
    else if (line.startsWith('+') && !line.startsWith('+++')) {
      after.push(line.slice(1));
      if (!first) first = at;
      last = at++;
    } else if (!line.startsWith('\\')) at++;
  }
  flush();
  return cards;
}
