import { canonicalGroup, GROUP_INSTRUCTIONS, GROUP_NAMES, NOTE_GROUPS, type GroupInstructions } from './note-groups.ts';
import type { Annotation, NoteAnchor, NoteSummary } from './shared.ts';
export type { NoteSummary } from './shared.ts';

// PDF and Markdown notes reach the agent as one plain-text message. The chat
// shows that message as the notes again, so the format and its reader live together.
const PREAMBLE = 'Revise the manuscript according to these notes the author marked on the compiled PDF.';
const MARKDOWN_PREAMBLE = 'Revise the document according to these notes the author marked on the rendered Markdown page.';
const CHAT_PREAMBLE = 'Respond to these annotated excerpts from the conversation.';
const NOTE_INTENT = 'Treat each note as a request to edit the manuscript by default. If a note asks a question or requests an explanation or discussion, answer it in chat without editing unless the author also asks for a manuscript change. Handle mixed notes individually and keep edits within the requested scope.';
const QUOTE = '   PDF text: "', MARKDOWN_QUOTE = '   Marked text: "', CHAT_QUOTE = '   Chat excerpt: "', POINT = '   Marked point (‸) in this PDF line: "', REGION = '   Marked region: a figure, equation or other non-text area', NOTE = '\n   Note: ';
const DELETE = 'Delete the marked text.', REPLACE = 'Replace the marked text with: ';
const MARKS = 'A note headed "Delete" or "Replace" asks you to remove exactly the marked text, or to put the given text in its place; change nothing else beyond what grammar and LaTeX then require. A marked point is a place rather than a passage: ‸ shows where it falls in that line.';
const MARKDOWN_MARKS = 'A note headed "Delete" or "Replace" asks you to remove exactly the marked text, or to put the given text in its place; change nothing else beyond what grammar and Markdown formatting then require.';
const MARKDOWN_FILE = /\.(?:md|markdown)$/i;
export const isMarkdownAnnotation = (note: Pick<Annotation, 'document' | 'source'>) => Boolean((note.document && MARKDOWN_FILE.test(note.document)) || (note.source && MARKDOWN_FILE.test(note.source.file)));
const marks = (notes: Pick<NoteSummary, 'kind'>[], markdown = false) => notes.some(note => note.kind) ? ` ${markdown ? MARKDOWN_MARKS : MARKS}` : '';
// A note's heading ends with its color group, quick note name and kind, in that order.
const heading = (note: NoteSummary) => `${note.where}${note.group ? ` · Color group: ${GROUP_NAMES[note.group]}` : ''}${note.stamp ? ` · Quick note: ${note.stamp}` : ''}${note.kind === 'delete' ? note.comment.trim() ? ' · Replace' : ' · Delete' : ''}`;
const isChatSummary = (note: Pick<NoteSummary, 'chat' | 'where'>) => Boolean(note.chat) || /^Chat (?:·|-) /i.test(note.where);
const indentContinuation = (value: string) => value.replace(/\n/g, '\n    ');
const indentContext = (line: string) => `   ${indentContinuation(line)}`;
const marked = (note: Pick<NoteSummary, 'kind' | 'quote'> & Partial<Pick<NoteSummary, 'chat' | 'where'>>, markdown = false) => note.kind === 'point' ? `${POINT}${note.quote}"` : note.quote ? isChatSummary({ chat: note.chat, where: note.where ?? '' }) ? `${CHAT_QUOTE}${indentContinuation(note.quote)}"` : `${markdown ? MARKDOWN_QUOTE : QUOTE}${note.quote}"` : REGION;
const comment = (note: Pick<NoteSummary, 'kind' | 'comment'>) => (note.kind === 'delete' ? note.comment.trim() ? REPLACE + note.comment.trim() : DELETE : note.comment.trim()).replace(/\n/g, '\n   ');

const noteWhere = (note: Annotation) => {
  const markdown = isMarkdownAnnotation(note);
  const source = note.source ? `${note.source.file} ${note.source.lines[0] === note.source.lines[1] ? `line ${note.source.lines[0]}` : `lines ${note.source.lines[0]}–${note.source.lines[1]}`}` : '';
  return [markdown ? (source ? '' : 'Document') : `Page ${note.page + 1}`, source, note.author ? `from ${note.author.name}` : ''].filter(Boolean).join(' · ');
};
export const summarizeNotes = (notes: Annotation[]): NoteSummary[] => notes.map(note => ({ ...(note.group ? { group: note.group } : {}), ...(note.kind ? { kind: note.kind } : {}), ...(note.stamp ? { stamp: note.stamp } : {}), ...(note.context?.length ? { context: note.context } : {}), id: note.id, where: noteWhere(note), quote: note.quote, comment: note.comment, anchor: { sources: note.source ? [{ file: note.source.file, lines: note.source.lines }] : [] } }));

// Also recover anchors from older messages, whose locations were only text.
export function noteAnchor(note: NoteSummary): NoteAnchor {
  if (note.anchor) return note.anchor;
  const round = note.where.match(/^Round (\d+)\b/), sources: NoteAnchor['sources'] = [];
  for (const place of note.where.split(/ · |; /)) {
    const match = place.match(/^(.+?)(?::| lines? )(\d+(?:[–-]\d+)?(?:,\s*\d+(?:[–-]\d+)?)*)$/);
    if (!match) continue;
    for (const range of match[2].split(/,\s*/)) {
      const [start, end] = range.split(/[–-]/).map(Number);
      sources.push({ file: match[1], lines: [start, end ?? start] });
    }
  }
  return { sources, ...(round ? { round: Number(round[1]) } : {}) };
}

export function reviewNotesInstructions(notes: NoteSummary[], request = '') {
  const allChat = notes.length > 0 && notes.every(isChatSummary);
  const hasChat = notes.some(isChatSummary);
  const items = notes.map((note, index) => `${index + 1}. ${heading(note)}\n${note.context?.length ? note.context.map(line => `${indentContext(line)}\n`).join('') : ''}${marked(note)}${NOTE}${comment(note)}`);
  if (allChat) {
    return `${CHAT_PREAMBLE} ${NOTE_INTENT}${request.trim() ? ` Overall request: ${request.trim()}\n\n` : ''}\n\n${items.join('\n\n')}`;
  }
  return `${PREAMBLE} ${NOTE_INTENT}${notes.some(note => note.group) ? ` ${GROUP_INSTRUCTIONS}` : ''}${marks(notes)}${request.trim() ? ` Overall request: ${request.trim()}\n\n` : ''} These notes refer to the displayed review round and its Before, After or Unchanged text. Region coordinates are percentages of the displayed PDF strip (left, top, right, bottom); any quoted text for a region is nearby context. If an edit is requested, read the current source before changing it. Preserve accepted changes and do not reintroduce rejected edits unless a note explicitly asks for it.${notes.some(note => note.paper && !note.paper.noImage) ? ' A note on a "PDF page" was made on the paper as the author read it rather than on a review strip; its attached page image shows where.' : ''}${hasChat ? ' A note headed "Chat · …" quotes an earlier message in this conversation rather than the PDF.' : ''}\n\n${items.join('\n\n')}`;
}

// How exact a note's anchor is, when it is not the marked passage's own
// source: a bibliography note is edited in its .bib entry, and a
// generated, section or quote anchor only starts the search the quoted
// text finishes.
const anchorLine = (note: Annotation) => {
  if (note.anchorPrecision === 'bib')
    return note.source && /\.bib$/i.test(note.source.file)
      ? 'Anchor: bibliography entry — edit the .bib entry named above; the quoted text is the entry as printed.'
      : 'Anchor: bibliography entry — find this entry in the project\'s .bib files and edit it there; the quoted text is the entry as printed.';
  if (note.anchorPrecision === 'generated' || note.anchorPrecision === 'section' || note.anchorPrecision === 'quote')
    return 'Anchor: approximate — locate the passage by the quoted text; the file and lines are a starting point, not the exact source.';
  return '';
};

export function notesInstructions(notes: Annotation[], request = '', groupInstructions: GroupInstructions = {}) {
  const markdown = notes.length > 0 && notes.every(isMarkdownAnnotation);
  const items = notes.map((note, index) => {
    const where = noteWhere(note);
    // As in Markdown, the fence is longer than any run of backticks in the
    // excerpt, so no line of the excerpt can close it.
    const fence = '`'.repeat(Math.max(3, ...[...(note.source?.excerpt ?? '').matchAll(/`+/g)].map(run => run[0].length + 1)));
    const bib = Boolean(note.source && /\.bib$/i.test(note.source.file));
    const lang = markdown ? 'markdown' : bib ? 'bibtex' : 'latex';
    const sourceLabel = markdown ? '   Markdown source of the marked region:' : bib ? '   Bibliography entry (.bib) for the marked reference:' : '   LaTeX source of the marked region:';
    const source = note.source?.excerpt ? [sourceLabel, `   ${fence}${lang}`, ...note.source.excerpt.split('\n').map(line => '   ' + line), `   ${fence}`] : [];
    const anchor = anchorLine(note);
    return [`${index + 1}. ${heading({ ...note, where })}`, ...(note.context || []).map(indentContext), ...(anchor ? [indentContext(anchor)] : []), ...source, marked(note, markdown), `${NOTE.slice(1)}${comment(note)}`].join('\n');
  });
  const scope = request.trim() ? ` Follow both the overall request and the notes.\n\nOverall request:\n${request.trim()}` : '';
  const groups = NOTE_GROUPS.filter(group => groupInstructions[group]?.trim() && notes.some(note => note.group && canonicalGroup(note.group) === group));
  const directions = groups.length ? `\n\nInstructions for color groups (apply only to the attached locations in that group):\n${groups.map(group => `${GROUP_NAMES[group]}:\n   ${groupInstructions[group]!.trim().replace(/\n/g, '\n   ')}`).join('\n')}` : '';
  const lead = markdown
    ? `${MARKDOWN_PREAMBLE} ${NOTE_INTENT}${notes.some(note => note.group) ? ` ${GROUP_INSTRUCTIONS}` : ''}${marks(notes, true)} Each note names the Markdown file and lines where the marked passage appeared; the marked text is what the author saw on the page. If an edit is requested, read the current source before changing it.`
    : `${PREAMBLE} ${NOTE_INTENT}${notes.some(note => note.group) ? ` ${GROUP_INSTRUCTIONS}` : ''}${marks(notes)} ${notes.some(note => note.anchorPrecision && note.anchorPrecision !== 'exact')
      ? 'Each note names the file and lines it is anchored to; some anchors are approximate, so use the quoted text to locate the exact passage. The PDF text is what the author saw.'
      : 'SyncTeX mapped each marked region to the LaTeX file and lines that produced it; the PDF text is what the author saw.'} If an edit is requested, read the current source before changing it.`;
  return `${lead}${scope}${directions}\n\n${items.join('\n\n')}`;
}

const CONTEXT_LINE = /^ {3}(?:Section: |Color group instruction: |Anchor: |(?:Before-revision|Compiled) LaTeX source |Marked lines on the page |Page image: )/;

// The notes in a message written by notesInstructions, or null for any other message.
export function readNotesInstructions(text: string): NoteSummary[] | null {
  if (!text.startsWith(PREAMBLE) && !text.startsWith(MARKDOWN_PREAMBLE) && !text.startsWith(CHAT_PREAMBLE)) return null;
  const notes: NoteSummary[] = [];
  for (const block of text.split(/\n\n(?=\d+\. )/).slice(1)) {
    const head = block.match(/^\d+\. (.*)\n/);
    if (!head) return null;
    let rest = block.slice(head[0].length);
    const context: string[] = [];
    while (CONTEXT_LINE.test(rest)) {
      const end = rest.indexOf('\n');
      if (end < 0) return null;
      let line = rest.slice(3, end);
      rest = rest.slice(end + 1);
      while (rest.startsWith('    ')) {
        const contEnd = rest.indexOf('\n');
        if (contEnd < 0) return null;
        line += '\n' + rest.slice(4, contEnd);
        rest = rest.slice(contEnd + 1);
      }
      context.push(line);
    }
    const fenced = /^ {3}(?:(?:LaTeX|Markdown) source of the marked region:|Bibliography entry \(\.bib\) for the marked reference:)\n {3}(`{3,})(?:latex|markdown|bibtex)\n/.exec(rest);
    if (fenced) {
      // The closing fence has the opening fence's length and is followed by
      // the marked text. Messages written before fences grew always used three.
      const end = new RegExp(`\\n {3}${fenced[1]}\\n(?= {3}(?:PDF text: "|Marked text: "|Chat excerpt: "|Marked point \\(‸\\) in this PDF line: "|Marked region: ))`).exec(rest);
      if (!end) return null;
      rest = rest.slice(end.index + end[0].length);
    }
    const note = rest.indexOf(NOTE);
    if (note < 0) return null;
    const mark = rest.slice(0, note), point = mark.startsWith(POINT) && mark.endsWith('"');
    const quotePrefix = mark.startsWith(QUOTE) ? QUOTE : mark.startsWith(MARKDOWN_QUOTE) ? MARKDOWN_QUOTE : mark.startsWith(CHAT_QUOTE) ? CHAT_QUOTE : null;
    if (mark !== REGION && !point && !(quotePrefix && mark.endsWith('"'))) return null;
    let where = head[1], text = rest.slice(note + NOTE.length).replace(/\n {3}/g, '\n');
    const deleting = where.endsWith(' · Delete') ? 'delete' : where.endsWith(' · Replace') ? 'replace' : null;
    if (deleting) {
      where = where.slice(0, -(deleting === 'delete' ? ' · Delete' : ' · Replace').length);
      if (deleting === 'delete' ? text !== DELETE : !text.startsWith(REPLACE)) return null;
      text = deleting === 'delete' ? '' : text.slice(REPLACE.length);
    }
    const stamp = where.match(/ · Quick note: ([^·\n]+)$/);
    if (stamp) where = where.slice(0, -stamp[0].length);
    const legacy = where.endsWith(' · Color group: Blue');
    const group = legacy ? 'blue' : NOTE_GROUPS.find(group => where.endsWith(` · Color group: ${GROUP_NAMES[group]}`));
    if (group) where = where.slice(0, -` · Color group: ${legacy ? 'Blue' : GROUP_NAMES[group]}`.length);
    const rawQuote = mark === REGION ? '' : mark.slice((point ? POINT : quotePrefix!).length, -1);
    const quote = quotePrefix === CHAT_QUOTE ? rawQuote.replace(/\n {4}/g, '\n') : rawQuote;
    notes.push({ ...(context.length ? { context } : {}), ...(group ? { group } : {}), ...(deleting ? { kind: 'delete' as const } : point ? { kind: 'point' as const } : {}), ...(stamp ? { stamp: stamp[1] } : {}), where, quote, comment: text });
  }
  return notes.length ? notes : null;
}
