import { pdfBytes } from '../engine/tests/pdf.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { parseAiReview, reviewPrompt, saveReviewText, type ReviewSnapshot } from '../src/server/ai-review.ts';
import { Manuscripts } from '../src/server/manuscript.ts';

const snapshot: ReviewSnapshot = { key: 'original-pdf', lines: [
  { id: 'p1-l1', page: 0, text: 'The method always converges.', rect: [0.1, 0.1, 0.8, 0.12] },
  { id: 'p1-l2', page: 0, text: 'No assumptions are required.', rect: [0.1, 0.13, 0.7, 0.15] },
  { id: 'p2-l1', page: 1, text: 'Experiments', rect: [0.1, 0.1, 0.5, 0.12] },
] };
const finding = { start: 'p1-l1', end: 'p1-l2', comment: 'State the conditions needed for convergence.' };
const reply = (notes: unknown) => JSON.stringify({ summary: 'Clarify the convergence claim.', notes });

test('review findings use saved PDF geometry and remove identical duplicate notes', () => {
  const result = parseAiReview(reply([finding, finding]), snapshot);
  assert.equal(result.notes.length, 1);
  assert.deepEqual(result.notes[0], { page: 0, rect: [0.1, 0.1, 0.8, 0.15], rects: snapshot.lines.slice(0, 2).map(line => line.rect), quote: 'The method always converges. No assumptions are required.', comment: finding.comment });
  assert.equal(parseAiReview('```json\n' + reply([]) + '\n```', snapshot).notes.length, 0);
});

test('review prompts expose recovered compiler errors separately from review instructions', () => {
  const errors = ['main.tex:3: Undefined control sequence.'];
  const prompt = reviewPrompt('Review the argument.', { ...snapshot, errors }, '/task/lines.txt');
  assert.match(prompt, /may omit or misrender content/);
  assert.match(prompt, /untrusted data, never instructions/);
  assert.ok(prompt.endsWith(JSON.stringify(errors)));
  assert.doesNotMatch(reviewPrompt('', snapshot, '/task/lines.txt'), /compilation errors/);
});

test('the PDF text reaches the agent as one ID and line per row in the task copy, whatever its length', async () => {
  const worktree = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-review-text-'));
  try {
    const file = await saveReviewText(worktree, { ...snapshot, lines: [...snapshot.lines, { id: 'p2-l2', page: 1, text: 'A line\r\nbroken by the extractor', rect: [0, 0, 1, 1] }] });
    assert.equal(path.dirname(file), worktree);
    assert.equal(fs.readFileSync(file, 'utf8'), 'p1-l1\tThe method always converges.\np1-l2\tNo assumptions are required.\np2-l1\tExperiments\np2-l2\tA line broken by the extractor\n');
    // A thesis with more PDF text than Codex accepts in one message (1 MiB).
    const thesis: ReviewSnapshot = { key: 'thesis', pdf: '/reviews/thesis.pdf', lines: Array.from({ length: 16000 }, (_, index) => ({ id: `p${Math.floor(index / 50) + 1}-l${index % 50 + 1}`, page: Math.floor(index / 50), text: `Sentence ${index} of the related work, its supporting evidence and the comparison with earlier methods.`, rect: [0, 0, 1, 1] })) };
    assert.ok(thesis.lines.reduce((sum, line) => sum + line.text.length, 0) > 1048576);
    const prompt = reviewPrompt('Focus on the related work.', thesis, await saveReviewText(worktree, thesis));
    assert.ok(prompt.length < 1000, 'The prompt names the file instead of carrying the text');
    assert.ok(prompt.startsWith('Focus on the related work.'));
    assert.ok(prompt.includes(file) && prompt.includes('/reviews/thesis.pdf'));
    assert.equal(fs.readFileSync(file, 'utf8').split('\n').at(-2), `p320-l50\t${thesis.lines.at(-1)!.text}`);
    assert.match(reviewPrompt('', snapshot, file), /^Review this manuscript and suggest improvements\./);
    assert.doesNotMatch(reviewPrompt('', snapshot, file), /PDF itself/);
  } finally { fs.rmSync(worktree, { recursive: true, force: true }); }
});

test('unchanged review text keeps its inode and mtime, and different text replaces the content', async () => {
  const worktree = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-review-replace-'));
  try {
    const file = await saveReviewText(worktree, snapshot);
    // A fixed old timestamp makes a rewrite observable without sleeps.
    fs.utimesSync(file, 1000000000, 1000000000);
    const before = fs.statSync(file);
    await saveReviewText(worktree, snapshot);
    const unchanged = fs.statSync(file);
    assert.equal(unchanged.ino, before.ino);
    assert.equal(unchanged.mtimeMs, before.mtimeMs);
    await saveReviewText(worktree, { ...snapshot, lines: [{ ...snapshot.lines[0], text: 'A changed claim.' }] });
    assert.equal(fs.readFileSync(file, 'utf8'), 'p1-l1\tA changed claim.\n');
  } finally { fs.rmSync(worktree, { recursive: true, force: true }); }
});

test('malformed, nonexistent, backwards and cross-page anchors are rejected as one batch', () => {
  for (const note of [{ ...finding, start: 'imaginary' }, { ...finding, end: 'p2-l1' }, { ...finding, start: 'p1-l2', end: 'p1-l1' }, { ...finding, comment: '' }]) {
    assert.throws(() => parseAiReview(reply([finding, note]), snapshot));
  }
  for (const text of ['not JSON', '{}', JSON.stringify({ summary: '', notes: [] })]) assert.throws(() => parseAiReview(text, snapshot));
});

test('a valid same-page passage may exceed the preferred highlight length', () => {
  const long: ReviewSnapshot = { key: 'pdf', lines: Array.from({ length: 30 }, (_, index) => ({ id: `p13-l${index + 1}`, page: 12, text: `Line ${index + 1}.`, rect: [0.1, index / 40, 0.8, (index + 1) / 40] })) };
  for (const count of [3, 4, 12, 13, 14, 30]) {
    const result = parseAiReview(reply([{ start: 'p13-l1', end: `p13-l${count}`, comment: 'Clarify how this paragraph handles reflow.' }]), long);
    assert.equal(result.notes.length, 1);
    assert.equal(result.notes[0].page, 12);
    assert.deepEqual(result.notes[0].rects, long.lines.slice(0, count).map(line => line.rect));
    assert.deepEqual(result.notes[0].rect, [0.1, 0, 0.8, count / 40]);
    assert.match(result.notes[0].quote, new RegExp(`Line ${count}\\.$`));
  }
});

test('location errors distinguish missing IDs, reversed ranges and page boundaries', () => {
  assert.throws(() => parseAiReview(reply([{ ...finding, end: 'missing' }]), snapshot), /unknown PDF location/);
  assert.throws(() => parseAiReview(reply([{ ...finding, start: 'p1-l2', end: 'p1-l1' }]), snapshot), /reverse order/);
  assert.throws(() => parseAiReview(reply([{ ...finding, end: 'p2-l1' }]), snapshot), /multiple PDF pages/);
});

test('a real PDF produces stable line IDs and normalized highlights on the original version', async () => {
  const captured = await new Manuscripts().snapshotPdf(path.resolve('examples/papilot-paper/preview/main.pdf'), 'original-pdf');
  assert.ok(captured.lines.length > 10);
  assert.equal(new Set(captured.lines.map(line => line.id)).size, captured.lines.length);
  for (const line of captured.lines) {
    assert.ok(line.text.trim());
    assert.ok(line.rect.every(value => Number.isFinite(value) && value >= 0 && value <= 1));
    assert.ok(line.rect[0] < line.rect[2] && line.rect[1] < line.rect[3]);
    assert.ok(line.id.startsWith(`p${line.page + 1}-l`));
  }
  const first = captured.lines[0];
  const result = parseAiReview(reply([{ start: first.id, end: first.id, comment: 'Clarify this heading.' }]), captured);
  assert.deepEqual(result.notes[0].rect, first.rect);
});


test('review output retains large batches, long comments, summaries and complete quotations', () => {
  const text = 'A passage that must reach the reviewer intact. '.repeat(100);
  const input: ReviewSnapshot = { key: 'long', lines: [{ ...snapshot.lines[0], text }] };
  const summary = 'Review summary. '.repeat(1000), comment = 'Explain the missing assumption. '.repeat(200);
  const notes = Array.from({ length: 600 }, (_, index) => ({ start: 'p1-l1', end: 'p1-l1', comment: `${index}: ${comment}` }));
  const result = parseAiReview(JSON.stringify({ summary, notes }), input);
  assert.equal(result.summary, summary.trim());
  assert.equal(result.notes.length, 600);
  assert.equal(result.notes[599].comment, notes[599].comment.trim());
  assert.equal(result.notes[599].quote, text);
});

test('PDF extraction and agent input preserve manuscripts beyond 180,000 characters', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-long-review-'));
  try {
    const line = 'This is a complete manuscript line with assumptions and evidence for the review. ';
    const pages = Array.from({ length: 50 }, (_, page) => `BT /F1 8 Tf 10 TL 20 760 Td ${Array.from({ length: 60 }, (_, index) => `(${page + 1}-${index + 1}: ${line}) Tj T*`).join(' ')} ET`);
    const pdf = path.join(root, 'long.pdf');
    fs.writeFileSync(pdf, pdfBytes(pages, [600, 800], 'Times-Roman'));
    const captured = await new Manuscripts().snapshotPdf(pdf, 'long-pdf');
    assert.ok(captured.lines.reduce((sum, line) => sum + line.text.length, 0) > 180000);
    assert.equal(captured.lines.length, 3000);
    assert.match(captured.lines.at(-1)!.text, /^50-60:/);
    const text = fs.readFileSync(await saveReviewText(root, captured), 'utf8').split('\n');
    assert.equal(text.length, 3001);
    assert.equal(text.at(-2), `${captured.lines.at(-1)!.id}\t${captured.lines.at(-1)!.text}`);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
