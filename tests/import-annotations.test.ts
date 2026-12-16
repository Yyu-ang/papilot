import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { PDFDict, PDFDocument, PDFHexString, PDFName, PDFRef, PDFString } from 'pdf-lib';
import { PdfDocument } from '../engine/src/render/pdf.ts';
import { notesInstructions } from '../src/notes.ts';
import { AGENT_IDS, type PdfAnnotationImportResult, type SystemRequirements } from '../src/shared.ts';
import { annotatePdf, decodePdfText } from '../src/server/annotated-pdf.ts';
import { buildApp, gitQueue } from '../src/server/app.ts';
import type { Codex } from '../src/server/codex.ts';
import { Diagnostics } from '../src/server/diagnostics.ts';
import { Manuscripts } from '../src/server/manuscript.ts';
import type { ReviewClient } from '../src/server/review.ts';
import { Store } from '../src/server/store.ts';
import { Updates } from '../src/server/updates.ts';
import { Workspace } from '../src/server/workspace.ts';

const LOCAL = { host: '127.0.0.1:7274' };
const PUBLIC = 'https://mini.example.ts.net:8443';
class FakeAgent extends EventEmitter { ready = false; async request() { return {}; } respond() {} reject() {} close() {} }

async function fixture() {
  const store = new Store(':memory:');
  const dist = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-import-annots-'));
  fs.writeFileSync(path.join(dist, 'index.html'), '<html>app</html>');
  const review: ReviewClient = { url: 'http://127.0.0.1:9', token: 'review-token', get: async () => ({}) as any, post: async () => ({}) as any };
  const agents = Object.fromEntries(AGENT_IDS.filter(id => id !== 'codex').map(id => [id, new FakeAgent() as unknown as Codex]));
  const workspace = new Workspace(store, new FakeAgent() as unknown as Codex, async () => review, agents);
  store.saveProject({ id: 'paper', name: 'Paper', path: dist, createdAt: 1 });
  const updates = new Updates({ root: process.cwd(), data: dist, version: '9.9.9', port: 7274, supported: true, busy: () => true, shutdown() {}, latest: async () => '10.0.0', install: async () => '/fixture-update' });
  const diagnostics = new Diagnostics(async () => ({ version: '9.9.9', ok: true, checks: [] }));
  const systemRequirements = async (): Promise<SystemRequirements> => ({ platform: 'linux', checks: [{ id: 'git', ok: true }, { id: 'latexmk', ok: true }, { id: 'synctex', ok: true }, { id: 'tex-engine', ok: true }] });
  const manuscripts = new Manuscripts();
  const listener = { kind: 'local' as const, port: 7274, publicOrigin: PUBLIC, owner: 'owner@example' };
  const local = await buildApp({
    store,
    workspace,
    updates,
    diagnostics,
    systemRequirements,
    latexInstallation: async () => null,
    phitexVersion: async () => null,
    manuscripts,
    csrf: 'local-csrf',
    serialGit: gitQueue(),
    dist,
    version: '9.9.9',
    connectReview: async () => review,
    listener,
  });
  const state = (await local.inject({ url: '/api/state', headers: LOCAL })).json();
  const as = { ...LOCAL, origin: 'http://127.0.0.1:7274', 'x-papilot-token': state.csrf };
  return {
    store,
    workspace,
    manuscripts,
    local,
    listener,
    as,
    dist,
    async close() {
      updates.close();
      await manuscripts.stop();
      await local.close();
      workspace.close();
      store.close();
      fs.rmSync(dist, { recursive: true, force: true });
    },
  };
}

function multipartPdf(bytes: Uint8Array, filename = 'annotated.pdf', fields: Record<string, string> = {}) {
  const boundary = '----PapilotTestBoundary7e4b2c';
  const chunks: Buffer[] = [];
  for (const [name, value] of Object.entries(fields)) {
    chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`));
  }
  chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: application/pdf\r\n\r\n`));
  chunks.push(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength));
  chunks.push(Buffer.from(`\r\n--${boundary}--\r\n`));
  return {
    contentType: `multipart/form-data; boundary=${boundary}`,
    payload: Buffer.concat(chunks),
  };
}

const samplePdfPath = path.resolve('examples/papilot-paper/preview/main.pdf');
const samplePdfBytes = fs.readFileSync(samplePdfPath);

test('imports standard PDF annotations, extracts quotes, deduplicates on re-import and round-trips exports', async () => {
  const f = await fixture();
  try {
    f.manuscripts.pdf = (_id, key) => {
      if (key !== 'current') throw Object.assign(new Error('This manuscript preview is out of date. Refresh it and try again.'), { statusCode: 404 });
      return samplePdfPath;
    };

    // Build an external annotated copy of the paper with a Highlight over real text + a StrikeOut + a sticky note.
    const doc = new PdfDocument(samplePdfBytes);
    const page3 = doc.page(3);
    const [hit] = page3.search('Three commitments');
    assert.ok(hit, 'phrase exists on page 3');
    const normRect: [number, number, number, number] = [hit[0] / page3.width, hit[1] / page3.height, hit[2] / page3.width, hit[3] / page3.height];
    doc.close();

    const externalPdf = await annotatePdf(samplePdfBytes, [
      { page: 3, rect: normRect, rects: [normRect], comment: 'Clarify the three commitments.', group: 'green', author: 'Ada' },
      { page: 3, rect: normRect, rects: [normRect], comment: 'three pillars', kind: 'delete', strike: true },
      { page: 0, rect: [0.494, 0.296, 0.506, 0.304], kind: 'point', comment: 'Add funding note', author: 'Grace' },
    ]);

    const upload = (bytes: Uint8Array, query = '?key=current') => {
      const form = multipartPdf(bytes);
      return f.local.inject({
        method: 'POST',
        url: `/api/projects/paper/manuscript/annotations/import${query}`,
        headers: { ...f.as, 'content-type': form.contentType },
        payload: form.payload,
      });
    };

    // First import: all 3 annotations created with extracted quotes and preserved author/kind.
    const first = await upload(externalPdf);
    assert.equal(first.statusCode, 200);
    const body1 = first.json() as PdfAnnotationImportResult;
    assert.equal(body1.totalFound, 3);
    assert.equal(body1.imported.length, 3);
    assert.equal(body1.updated.length, 0);
    assert.equal(body1.skippedDuplicates, 0);
    assert.equal(body1.skippedOutOfRange, 0);

    const hl = body1.imported.find(n => n.comment === 'Clarify the three commitments.');
    assert.ok(hl);
    assert.equal(hl.page, 3);
    assert.equal(hl.author?.name, 'Ada');
    assert.match(hl.quote, /Three commitments/i, 'extracted quote from manuscript PDF');

    const del = body1.imported.find(n => n.kind === 'delete');
    assert.ok(del);
    assert.equal(del.comment, 'three pillars');
    assert.match(del.quote, /Three commitments/i);

    const pt = body1.imported.find(n => n.kind === 'point');
    assert.ok(pt);
    assert.equal(pt.author?.name, 'Grace');
    assert.equal(pt.comment, 'Add funding note');

    // Second import of the same external PDF: deduplicated cleanly.
    const second = await upload(externalPdf);
    assert.equal(second.statusCode, 200);
    const body2 = second.json() as PdfAnnotationImportResult;
    assert.equal(body2.imported.length, 0);
    assert.equal(body2.updated.length, 0);
    assert.equal(body2.skippedDuplicates, 3);

    // Export current notes via GET /annotated.pdf, then add 1 new external note to it and re-import.
    const exportedRes = await f.local.inject({ url: '/api/projects/paper/manuscript/annotated.pdf?key=current', headers: f.as });
    assert.equal(exportedRes.statusCode, 200);
    const augmented = await PDFDocument.load(exportedRes.rawPayload);
    const p0 = augmented.getPage(0);
    const newRef = augmented.context.register(augmented.context.obj({
      Type: 'Annot',
      Subtype: 'Square',
      Rect: [50, 500, 200, 600],
      Contents: PDFHexString.fromText('External reviewer comment 新增批注'),
      T: PDFString.of('Reviewer 1'),
    }));
    p0.node.addAnnot(newRef);
    const reimport = await upload(await augmented.save());
    assert.equal(reimport.statusCode, 200);
    const body3 = reimport.json() as PdfAnnotationImportResult;
    assert.equal(body3.totalFound, 4);
    assert.equal(body3.imported.length, 1);
    assert.equal(body3.updated.length, 0);
    assert.equal(body3.skippedDuplicates, 3);
    assert.equal(body3.imported[0].comment, 'External reviewer comment 新增批注');
    assert.equal(body3.imported[0].author?.name, 'Reviewer 1');
  } finally {
    await f.close();
  }
});

test('skips out-of-range pages and rejects non-PDF, corrupt PDF, Markdown documents and stale preview keys', async () => {
  const f = await fixture();
  try {
    // 1-page manuscript PDF.
    const onePage = await PDFDocument.create();
    onePage.addPage([400, 600]);
    const onePagePath = path.join(f.dist, 'one-page.pdf');
    fs.writeFileSync(onePagePath, await onePage.save());

    const markdownPath = path.join(f.dist, 'notes.md');
    fs.writeFileSync(markdownPath, '# Hello\n');

    f.manuscripts.pdf = (_id, key) => {
      if (key === 'current') return onePagePath;
      if (key === 'markdown') return markdownPath;
      throw Object.assign(new Error('This manuscript preview is out of date. Refresh it and try again.'), { statusCode: 404 });
    };

    // Upload a 3-page PDF with 1 annotation on page 0 and 2 annotations on pages 1 and 2 (out of range).
    const threePage = await PDFDocument.create();
    for (let i = 0; i < 3; i++) threePage.addPage([400, 600]);
    const multiAnnotated = await annotatePdf(await threePage.save(), [
      { page: 0, rect: [0.1, 0.1, 0.4, 0.2], comment: 'In range' },
      { page: 1, rect: [0.1, 0.1, 0.4, 0.2], comment: 'Out of range 1' },
      { page: 2, rect: [0.1, 0.1, 0.4, 0.2], comment: 'Out of range 2' },
    ]);

    const post = (bytes: Uint8Array, query = '?key=current') => {
      const form = multipartPdf(bytes);
      return f.local.inject({
        method: 'POST',
        url: `/api/projects/paper/manuscript/annotations/import${query}`,
        headers: { ...f.as, 'content-type': form.contentType },
        payload: form.payload,
      });
    };

    const rangeRes = await post(multiAnnotated);
    assert.equal(rangeRes.statusCode, 200);
    const rangeBody = rangeRes.json() as PdfAnnotationImportResult;
    assert.equal(rangeBody.totalFound, 3);
    assert.equal(rangeBody.imported.length, 1);
    assert.equal(rangeBody.updated.length, 0);
    assert.equal(rangeBody.skippedOutOfRange, 2);
    assert.equal(rangeBody.imported[0].comment, 'In range');

    // Non-PDF file -> 400
    const nonPdf = await post(Buffer.from('Hello, not a PDF'));
    assert.equal(nonPdf.statusCode, 400);
    assert.equal(nonPdf.json().error, 'This file is not a PDF.');

    // Corrupt PDF (has %PDF- magic header but invalid body) -> 400
    const corrupt = await post(Buffer.from('%PDF-1.7\nnot valid pdf objects at all'));
    assert.equal(corrupt.statusCode, 400);
    assert.equal(corrupt.json().error, 'Could not read annotations from this PDF.');

    // Markdown document -> 400
    const md = await post(multiAnnotated, '?key=markdown');
    assert.equal(md.statusCode, 400);
    assert.equal(md.json().error, 'This file is not a PDF.');

    // Stale preview key -> 404
    const stale = await post(multiAnnotated, '?key=stale');
    assert.equal(stale.statusCode, 404);
  } finally {
    await f.close();
  }
});

test('updates round-tripped Papilot notes with external /IRT replies/edits and separates StrikeOut replies cleanly', async () => {
  const f = await fixture();
  try {
    f.manuscripts.pdf = (_id, key) => {
      if (key !== 'current') throw Object.assign(new Error('Stale'), { statusCode: 404 });
      return samplePdfPath;
    };

    const doc = new PdfDocument(samplePdfBytes);
    const page3 = doc.page(3);
    const [hit] = page3.search('Three commitments');
    assert.ok(hit);
    const normRect: [number, number, number, number] = [hit[0] / page3.width, hit[1] / page3.height, hit[2] / page3.width, hit[3] / page3.height];
    doc.close();

    // Seed an existing highlight note and an existing strikeout note in Papilot.
    const hlNote = f.store.saveAnnotation({
      id: 'hl-orig',
      projectId: 'paper',
      key: 'current',
      page: 3,
      rect: normRect,
      rects: [normRect],
      comment: 'Clarify this sentence.',
      quote: 'Three commitments',
      source: null,
      createdAt: 1,
    });
    const strikeNote = f.store.saveAnnotation({
      id: 'del-orig',
      projectId: 'paper',
      key: 'current',
      page: 3,
      rect: normRect,
      rects: [normRect],
      kind: 'delete',
      comment: '',
      quote: 'Three commitments',
      source: null,
      createdAt: 2,
    });

    // Export annotated PDF from Papilot.
    const exportedRes = await f.local.inject({ url: '/api/projects/paper/manuscript/annotated.pdf?key=current', headers: f.as });
    assert.equal(exportedRes.statusCode, 200);
    const pdf = await PDFDocument.load(exportedRes.rawPayload);
    const p3 = pdf.getPage(3);
    const annots = p3.node.Annots()!;
    let hlRef: PDFRef | undefined;
    let strikeRef: PDFRef | undefined;
    for (let i = 0; i < annots.size(); i++) {
      const ref = annots.get(i);
      if (!(ref instanceof PDFRef)) continue;
      const dict = pdf.context.lookup(ref, PDFDict);
      const nm = decodePdfText(dict.get(PDFName.of('NM')), pdf.context);
      if (nm === `papilot:${hlNote.id}`) hlRef = ref;
      if (nm === `papilot:${strikeNote.id}`) strikeRef = ref;
    }
    assert.ok(hlRef && strikeRef);

    // External viewer adds an /IRT reply to the highlight AND an /IRT reply to the strikeout.
    p3.node.addAnnot(pdf.context.register(pdf.context.obj({
      Type: 'Annot',
      Subtype: 'Text',
      Rect: [50, 500, 72, 522],
      IRT: hlRef,
      T: PDFString.of('Bob'),
      Contents: PDFHexString.fromText('Good point — let us expand section 2.'),
    })));
    p3.node.addAnnot(pdf.context.register(pdf.context.obj({
      Type: 'Annot',
      Subtype: 'Text',
      Rect: [50, 500, 72, 522],
      IRT: strikeRef,
      T: PDFString.of('Sue'),
      Contents: PDFHexString.fromText('Agreed!'),
    })));

    const upload = (bytes: Uint8Array) => {
      const form = multipartPdf(bytes);
      return f.local.inject({
        method: 'POST',
        url: '/api/projects/paper/manuscript/annotations/import?key=current',
        headers: { ...f.as, 'content-type': form.contentType },
        payload: form.payload,
      });
    };

    const withReplies = await pdf.save();
    const res1 = await upload(withReplies);
    assert.equal(res1.statusCode, 200);
    const body1 = res1.json() as PdfAnnotationImportResult;
    // Highlight updated in place; strikeout unchanged (duplicate); strikeout reply imported as separate note!
    assert.equal(body1.updated.length, 1);
    assert.equal(body1.updated[0].id, hlNote.id);
    assert.equal(body1.updated[0].comment, 'Clarify this sentence.\n\nBob: Good point — let us expand section 2.');
    assert.equal(body1.imported.length, 1);
    assert.equal(body1.imported[0].kind, undefined);
    assert.equal(body1.imported[0].comment, 'Sue: Agreed!');
    assert.equal(body1.skippedDuplicates, 1);

    // Verify the strikeout note stayed pure delete (empty comment) and prompt never turns reply into replacement text.
    const savedStrike = f.store.annotation('paper', strikeNote.id);
    assert.equal(savedStrike.kind, 'delete');
    assert.equal(savedStrike.comment, '');
    const prompt = notesInstructions([savedStrike, body1.imported[0]]);
    assert.ok(!prompt.includes('Replace the marked text with: Sue: Agreed!'));
    assert.ok(prompt.includes('Note: Delete the marked text.'));
    assert.ok(prompt.includes('Note: Sue: Agreed!'));

    // Re-importing the exact same PDF must be 100% idempotent (zero updates, zero new imports).
    const res2 = await upload(withReplies);
    assert.equal(res2.statusCode, 200);
    const body2 = res2.json() as PdfAnnotationImportResult;
    assert.equal(body2.imported.length, 0);
    assert.equal(body2.updated.length, 0);
    assert.equal(body2.skippedDuplicates, 3);

    // Adding a second reply in the external viewer updates the existing notes without duplicating earlier replies.
    p3.node.addAnnot(pdf.context.register(pdf.context.obj({
      Type: 'Annot',
      Subtype: 'Text',
      Rect: [50, 500, 72, 522],
      IRT: hlRef,
      T: PDFString.of('Carol'),
      Contents: PDFHexString.fromText('Will do.'),
    })));
    p3.node.addAnnot(pdf.context.register(pdf.context.obj({
      Type: 'Annot',
      Subtype: 'Text',
      Rect: [50, 500, 72, 522],
      IRT: strikeRef,
      T: PDFString.of('Dan'),
      Contents: PDFHexString.fromText('Seconding.'),
    })));
    const res3 = await upload(await pdf.save());
    assert.equal(res3.statusCode, 200);
    const body3 = res3.json() as PdfAnnotationImportResult;
    assert.equal(body3.imported.length, 0);
    assert.equal(body3.updated.length, 2);
    assert.equal(body3.skippedDuplicates, 1);
    assert.equal(
      f.store.annotation('paper', hlNote.id).comment,
      'Clarify this sentence.\n\nBob: Good point — let us expand section 2.\n\nCarol: Will do.',
    );
    assert.equal(
      f.store.annotation('paper', body1.imported[0].id).comment,
      'Sue: Agreed!\n\nDan: Seconding.',
    );

    // Second full export/import cycle: export again via GET /annotated.pdf, add Eve's /IRT
    // reply onto the exported strikeout, and re-import. Must produce exactly 1 update preserving
    // Sue + Dan + Eve, and repeating the import must produce 0 updates!
    const exportRes2 = await f.local.inject({
      method: 'GET',
      url: '/api/projects/paper/manuscript/annotated.pdf?key=current',
      headers: LOCAL,
    });
    assert.equal(exportRes2.statusCode, 200);
    const pdf2 = await PDFDocument.load(exportRes2.rawPayload);
    const p3Cycle2 = pdf2.getPage(3);
    const annotsCycle2 = p3Cycle2.node.Annots()!;
    let strikeRef2: PDFRef | null = null;
    for (let i = 0; i < annotsCycle2.size(); i++) {
      const ref = annotsCycle2.get(i);
      if (!(ref instanceof PDFRef)) continue;
      const dict = pdf2.context.lookup(ref, PDFDict);
      if (dict.get(PDFName.of('Subtype')) === PDFName.of('StrikeOut')) {
        strikeRef2 = ref;
        break;
      }
    }
    assert.ok(strikeRef2, 're-exported strikeout found');
    p3Cycle2.node.addAnnot(pdf2.context.register(pdf2.context.obj({
      Type: 'Annot',
      Subtype: 'Text',
      Rect: [50, 500, 72, 522],
      IRT: strikeRef2,
      T: PDFString.of('Eve'),
      Contents: PDFHexString.fromText('Looks good now.'),
    })));
    const cycle2Bytes = await pdf2.save();

    const res4 = await upload(cycle2Bytes);
    assert.equal(res4.statusCode, 200);
    const body4 = res4.json() as PdfAnnotationImportResult;
    assert.equal(body4.imported.length, 0);
    assert.equal(body4.updated.length, 1, 'second export/import cycle updates the single strikeout reply note once');
    assert.equal(body4.updated[0].id, body1.imported[0].id);
    assert.equal(
      f.store.annotation('paper', body1.imported[0].id).comment,
      'Sue: Agreed!\n\nDan: Seconding.\n\nEve: Looks good now.',
    );

    const res5 = await upload(cycle2Bytes);
    assert.equal(res5.statusCode, 200);
    const body5 = res5.json() as PdfAnnotationImportResult;
    assert.equal(body5.imported.length, 0);
    assert.equal(body5.updated.length, 0, 'repeating the second-cycle import is 100% idempotent');
  } finally {
    await f.close();
  }
});

test('strikeout replies without /NM stay linked across updates and never collide with external /NM names', async () => {
  const f = await fixture();
  try {
    const onePage = await PDFDocument.create();
    onePage.addPage([500, 1000]);
    const pdfPath = path.join(f.dist, 'strike-collision.pdf');
    const baseBytes = await onePage.save();
    fs.writeFileSync(pdfPath, baseBytes);
    f.manuscripts.pdf = () => pdfPath;

    const upload = (bytes: Uint8Array) => {
      const form = multipartPdf(bytes);
      return f.local.inject({
        method: 'POST',
        url: '/api/projects/paper/manuscript/annotations/import?key=current',
        headers: { ...f.as, 'content-type': form.contentType },
        payload: form.payload,
      });
    };

    // Case A: Two external strikeouts named "one" (with Sue's reply) and "replies:one" (no reply).
    const doc = await PDFDocument.load(baseBytes);
    const ctx = doc.context;
    const page = doc.getPage(0);
    const strikeOne = ctx.register(ctx.obj({
      Type: 'Annot', Subtype: 'StrikeOut', NM: PDFString.of('one'),
      Rect: [50, 800, 250, 820], QuadPoints: [50, 820, 250, 820, 50, 800, 250, 800],
      C: [0.86, 0.15, 0.15], Contents: PDFString.of(''),
    }));
    const strikeRepliesOne = ctx.register(ctx.obj({
      Type: 'Annot', Subtype: 'StrikeOut', NM: PDFString.of('replies:one'),
      Rect: [50, 740, 250, 760], QuadPoints: [50, 760, 250, 760, 50, 740, 250, 740],
      C: [0.86, 0.15, 0.15], Contents: PDFString.of(''),
    }));
    const sueReply = ctx.register(ctx.obj({
      Type: 'Annot', Subtype: 'Text', Rect: [50, 800, 74, 824],
      IRT: strikeOne, T: PDFString.of('Sue'), Contents: PDFString.of('Agreed!'),
    }));
    // Case B: External strikeout WITHOUT /NM, plus Sue's reply.
    const strikeNoNm = ctx.register(ctx.obj({
      Type: 'Annot', Subtype: 'StrikeOut',
      Rect: [50, 660, 250, 680], QuadPoints: [50, 680, 250, 680, 50, 660, 250, 660],
      C: [0.86, 0.15, 0.15], Contents: PDFString.of(''),
    }));
    const noNmReply1 = ctx.register(ctx.obj({
      Type: 'Annot', Subtype: 'Text', Rect: [50, 660, 74, 684],
      IRT: strikeNoNm, T: PDFString.of('Sue'), Contents: PDFString.of('First reply.'),
    }));
    for (const ref of [strikeOne, strikeRepliesOne, sueReply, strikeNoNm, noNmReply1]) page.node.addAnnot(ref);

    const res1 = await upload(await doc.save());
    assert.equal(res1.statusCode, 200);
    const body1 = res1.json() as PdfAnnotationImportResult;
    assert.equal(body1.imported.length, 5, '3 strikeouts + 2 separate reply notes');
    const deletes = body1.imported.filter(n => n.kind === 'delete');
    assert.equal(deletes.length, 3);
    assert.ok(deletes.every(n => n.comment === ''), 'none of the strikeouts received reply text as replacement');
    const prompt = notesInstructions(body1.imported);
    assert.ok(!prompt.includes('Replace the marked text with: Sue: Agreed!'));

    // Add a second reply to the no-/NM strikeout and re-import: must UPDATE the existing reply note, NOT duplicate it.
    page.node.addAnnot(ctx.register(ctx.obj({
      Type: 'Annot', Subtype: 'Text', Rect: [50, 660, 74, 684],
      IRT: strikeNoNm, T: PDFString.of('Dan'), Contents: PDFString.of('Second reply.'),
    })));
    const res2 = await upload(await doc.save());
    assert.equal(res2.statusCode, 200);
    const body2 = res2.json() as PdfAnnotationImportResult;
    assert.equal(body2.imported.length, 0, 'no duplicate reply note created for no-/NM strikeout');
    assert.equal(body2.updated.length, 1);
    assert.equal(body2.updated[0].comment, 'Sue: First reply.\n\nDan: Second reply.');

    // Orphaned strikeout reply round-trip: delete the parent strikeout, export the remaining
    // reply note, and re-import — must stay idempotent without duplicating the reply note.
    const noNmParent = body1.imported.find(n => n.kind === 'delete' && !n.pdfImport?.id)!;
    assert.ok(noNmParent);
    const delParentRes = await f.local.inject({
      method: 'POST',
      url: `/api/projects/paper/annotations/${noNmParent.id}/delete`,
      headers: f.as,
    });
    assert.equal(delParentRes.statusCode, 200);
    const orphanExportRes = await f.local.inject({
      method: 'GET',
      url: '/api/projects/paper/manuscript/annotated.pdf?key=current',
      headers: LOCAL,
    });
    assert.equal(orphanExportRes.statusCode, 200);
    const orphanReimport = await upload(orphanExportRes.rawPayload);
    assert.equal(orphanReimport.statusCode, 200);
    const orphanBody = orphanReimport.json() as PdfAnnotationImportResult;
    assert.equal(orphanBody.imported.length, 0, 'orphaned strikeout reply does not duplicate on round-trip');
    assert.equal(orphanBody.updated.length, 0);
  } finally {
    await f.close();
  }
});

test('concurrent deletion or active sending prevents import from resurrecting or mutating notes', async () => {
  const f = await fixture();
  try {
    const onePage = await PDFDocument.create();
    onePage.addPage([500, 1000]);
    const pdfPath = path.join(f.dist, 'concurrent.pdf');
    const baseBytes = await onePage.save();
    fs.writeFileSync(pdfPath, baseBytes);
    f.manuscripts.pdf = () => pdfPath;

    const doomed = f.store.saveAnnotation({
      id: 'doomed-note',
      projectId: 'paper',
      key: 'current',
      page: 0,
      rect: [0.1, 0.2, 0.4, 0.24],
      rects: [[0.1, 0.2, 0.4, 0.24]],
      comment: 'Original text',
      quote: 'q',
      source: null,
      createdAt: 1,
    });
    const sending = f.store.saveAnnotation({
      id: 'sending-note',
      projectId: 'paper',
      key: 'current',
      page: 0,
      rect: [0.1, 0.3, 0.4, 0.34],
      rects: [[0.1, 0.3, 0.4, 0.34]],
      comment: 'Sending text',
      quote: 'q',
      source: null,
      createdAt: 2,
    });
    // Also save an UNNAMED external strikeout (no pdfImport.id) to verify concurrent deletion
    // does not resurrect unnamed fallback-matched annotations under a new ID.
    const unnamedDoomed = f.store.saveAnnotation({
      id: 'unnamed-doomed-strike',
      projectId: 'paper',
      key: 'current',
      page: 0,
      rect: [0.1, 0.48, 0.4, 0.5],
      rects: [[0.1, 0.48, 0.4, 0.5]],
      kind: 'delete',
      pdfImport: { subtype: 'StrikeOut' },
      comment: '',
      quote: 'q',
      source: null,
      createdAt: 3,
    });

    // Build a PDF with: (1) a brand-new external highlight (triggers async locate),
    // (2) doomed-note with an updated comment, (3) sending-note with an updated comment,
    // and (4) the unnamed strikeout matching `unnamedDoomed`.
    const doc = await PDFDocument.load(baseBytes);
    const ctx = doc.context;
    const page = doc.getPage(0);
    page.node.addAnnot(ctx.register(ctx.obj({
      Type: 'Annot', Subtype: 'Highlight', NM: PDFString.of('brand-new'),
      Rect: [50, 880, 200, 900], QuadPoints: [50, 900, 200, 900, 50, 880, 200, 880],
      C: [1, 0.95, 0.2], Contents: PDFString.of('New note'),
    })));
    page.node.addAnnot(ctx.register(ctx.obj({
      Type: 'Annot', Subtype: 'Highlight', NM: PDFString.of(`papilot:${doomed.id}`),
      Rect: [50, 760, 200, 800], QuadPoints: [50, 800, 200, 800, 50, 760, 200, 760],
      C: [1, 0.95, 0.2], Contents: PDFString.of('Updated while deleted'),
    })));
    page.node.addAnnot(ctx.register(ctx.obj({
      Type: 'Annot', Subtype: 'Highlight', NM: PDFString.of(`papilot:${sending.id}`),
      Rect: [50, 660, 200, 700], QuadPoints: [50, 700, 200, 700, 50, 660, 200, 660],
      C: [1, 0.95, 0.2], Contents: PDFString.of('Updated while sending'),
    })));
    page.node.addAnnot(ctx.register(ctx.obj({
      Type: 'Annot', Subtype: 'StrikeOut',
      Rect: [50, 500, 200, 520], QuadPoints: [50, 520, 200, 520, 50, 500, 200, 500],
      C: [0.86, 0.15, 0.15], Contents: PDFString.of(''),
    })));

    // Simulate deleting both `doomed-note` and `unnamed-doomed-strike` concurrently while item 1
    // awaits manuscripts.locate(), and mark `sending-note` as currently sending.
    const origLocate = f.manuscripts.locate.bind(f.manuscripts);
    let deletedDuringLocate = false;
    f.manuscripts.locate = async (...args: Parameters<Manuscripts['locate']>) => {
      if (!deletedDuringLocate) {
        deletedDuringLocate = true;
        for (const id of [doomed.id, unnamedDoomed.id]) {
          const delRes = await f.local.inject({
            method: 'POST',
            url: `/api/projects/paper/annotations/${id}/delete`,
            headers: f.as,
          });
          assert.equal(delRes.statusCode, 200);
        }
      }
      return origLocate(...args);
    };
    const origSending = f.workspace.annotationSending.bind(f.workspace);
    f.workspace.annotationSending = (id: string) => id === sending.id || origSending(id);

    const form = multipartPdf(await doc.save());
    const res = await f.local.inject({
      method: 'POST',
      url: '/api/projects/paper/manuscript/annotations/import?key=current',
      headers: { ...f.as, 'content-type': form.contentType },
      payload: form.payload,
    });
    assert.equal(res.statusCode, 200);
    const body = res.json() as PdfAnnotationImportResult;
    assert.equal(body.imported.length, 1, 'only the brand-new note was imported (deleted unnamed strikeout not recreated)');
    assert.equal(body.updated.length, 0, 'neither deleted nor sending note was mutated');
    assert.ok(f.store.annotation('paper', doomed.id).deletedAt !== undefined, 'deleted named note stayed deleted');
    assert.ok(f.store.annotation('paper', unnamedDoomed.id).deletedAt !== undefined, 'deleted unnamed note stayed deleted');
    assert.equal(f.store.annotation('paper', sending.id).comment, 'Sending text', 'sending note was not overwritten');
  } finally {
    await f.close();
  }
});

test('unchanged large re-import uses indexed O(N) lookups even with a preparing task and unnamed annotations', async () => {
  const f = await fixture();
  try {
    const onePage = await PDFDocument.create();
    onePage.addPage([500, 1000]);
    const pdfPath = path.join(f.dist, 'bulk.pdf');
    const baseBytes = await onePage.save();
    fs.writeFileSync(pdfPath, baseBytes);
    f.manuscripts.pdf = () => pdfPath;

    // Seed a preparing task to verify annotationSending() does not re-scan tasks or annotations per item.
    f.store.saveTask({
      id: 'preparing-task-1',
      projectId: 'paper',
      name: 't-prep',
      title: 'Preparing task',
      instructions: 'Wait',
      status: 'preparing',
      agent: 'codex',
      model: null,
      worktree: '',
      threadId: null,
      turnId: null,
      feedbackCursor: 0,
      error: null,
      review: null,
      createdAt: 1,
      updatedAt: 1,
    });

    const count = 200;
    const namedNotes = Array.from({ length: count }, (_, i) => {
      const y = 0.05 + (i % 80) * 0.01;
      const saved = f.store.saveAnnotation({
        id: `bulk-${i}`,
        projectId: 'paper',
        key: 'current',
        page: 0,
        rect: [0.1, y, 0.4, y + 0.008],
        rects: [[0.1, y, 0.4, y + 0.008]],
        comment: `Bulk note ${i}`,
        quote: 'q',
        source: null,
        createdAt: i + 1,
      });
      return {
        id: saved.id,
        page: 0,
        rect: saved.rect,
        rects: saved.rects,
        comment: saved.comment,
      };
    });
    const namedExported = await annotatePdf(baseBytes, namedNotes);

    // Also build a 200-note UNNAMED PDF (no /NM) on the same page and seed matching stored notes.
    const unnamedDoc = await PDFDocument.load(baseBytes);
    const uPage = unnamedDoc.getPage(0);
    for (let i = 0; i < count; i++) {
      const y = 0.05 + (i % 80) * 0.01;
      const pdfY0 = (1 - (y + 0.008)) * 1000;
      const pdfY1 = (1 - y) * 1000;
      uPage.node.addAnnot(unnamedDoc.context.register(unnamedDoc.context.obj({
        Type: 'Annot',
        Subtype: 'Highlight',
        Rect: [50, pdfY0, 200, pdfY1],
        QuadPoints: [50, pdfY1, 200, pdfY1, 50, pdfY0, 200, pdfY0],
        C: [1, 0.95, 0.2],
        Contents: PDFString.of(`Unnamed note ${i}`),
      })));
      f.store.saveAnnotation({
        id: `unnamed-bulk-${i}`,
        projectId: 'paper',
        key: 'current',
        page: 0,
        rect: [0.1, y, 0.4, y + 0.008],
        rects: [[0.1, y, 0.4, y + 0.008]],
        group: 'yellow',
        pdfImport: { subtype: 'Highlight' },
        comment: `Unnamed note ${i}`,
        quote: 'q',
        source: null,
        createdAt: count + i + 1,
      });
    }
    const unnamedPdf = await unnamedDoc.save();

    let fullAnnotationReads = 0;
    let fullTaskReads = 0;
    const origAnnotations = f.store.annotations.bind(f.store);
    const origTasks = f.store.tasks.bind(f.store);
    f.store.annotations = (...args: Parameters<Store['annotations']>) => {
      fullAnnotationReads++;
      return origAnnotations(...args);
    };
    f.store.tasks = (...args: Parameters<Store['tasks']>) => {
      fullTaskReads++;
      return origTasks(...args);
    };

    const namedForm = multipartPdf(namedExported);
    const res1 = await f.local.inject({
      method: 'POST',
      url: '/api/projects/paper/manuscript/annotations/import?key=current',
      headers: { ...f.as, 'content-type': namedForm.contentType },
      payload: namedForm.payload,
    });
    assert.equal(res1.statusCode, 200);
    const body1 = res1.json() as PdfAnnotationImportResult;
    assert.equal(body1.imported.length, 0);
    assert.equal(body1.updated.length, 0);
    assert.equal(body1.skippedDuplicates, count);
    assert.equal(fullAnnotationReads, 1, `named import with preparing task must do 1 full annotation read, got ${fullAnnotationReads}`);
    assert.equal(fullTaskReads, 0, `named import with preparing task must do 0 full task reads, got ${fullTaskReads}`);

    fullAnnotationReads = 0;
    fullTaskReads = 0;
    const unnamedForm = multipartPdf(unnamedPdf);
    const res2 = await f.local.inject({
      method: 'POST',
      url: '/api/projects/paper/manuscript/annotations/import?key=current',
      headers: { ...f.as, 'content-type': unnamedForm.contentType },
      payload: unnamedForm.payload,
    });
    assert.equal(res2.statusCode, 200);
    const body2 = res2.json() as PdfAnnotationImportResult;
    assert.equal(body2.imported.length, 0);
    assert.equal(body2.updated.length, 0);
    assert.equal(body2.skippedDuplicates, count);
    assert.equal(fullAnnotationReads, 1, `unnamed import with preparing task must do 1 full annotation read, got ${fullAnnotationReads}`);
    assert.equal(fullTaskReads, 0, `unnamed import with preparing task must do 0 full task reads, got ${fullTaskReads}`);
  } finally {
    await f.close();
  }
});

test('named comment update followed by unnamed highlight with old comment imports both on first upload', async () => {
  const f = await fixture();
  try {
    const onePage = await PDFDocument.create();
    onePage.addPage([500, 1000]);
    const pdfPath = path.join(f.dist, 'mixed-named-unnamed.pdf');
    const baseBytes = await onePage.save();
    fs.writeFileSync(pdfPath, baseBytes);
    f.manuscripts.pdf = () => pdfPath;

    const existing = f.store.saveAnnotation({
      id: 'note-old-to-new',
      projectId: 'paper',
      key: 'current',
      page: 0,
      rect: [0.1, 0.18, 0.4, 0.2],
      rects: [[0.1, 0.18, 0.4, 0.2]],
      group: 'yellow',
      comment: 'Old',
      quote: 'q',
      source: null,
      createdAt: 1,
    });

    const doc = await PDFDocument.load(baseBytes);
    const ctx = doc.context;
    const page = doc.getPage(0);
    const rect = [50, 800, 200, 820];
    const quads = [50, 820, 200, 820, 50, 800, 200, 800];
    // 1. Named Papilot highlight updating existing comment "Old" -> "New".
    page.node.addAnnot(ctx.register(ctx.obj({
      Type: 'Annot', Subtype: 'Highlight', NM: PDFString.of(`papilot:${existing.id}`),
      Subj: PDFString.of('Yellow'),
      Rect: rect, QuadPoints: quads, C: [1, 0.95, 0.2], Contents: PDFString.of('New'),
    })));
    // 2. Distinct UNNAMED highlight at the same coordinates with comment "Old".
    page.node.addAnnot(ctx.register(ctx.obj({
      Type: 'Annot', Subtype: 'Highlight',
      Rect: rect, QuadPoints: quads, C: [1, 0.95, 0.2], Contents: PDFString.of('Old'),
    })));
    const payloadBytes = await doc.save();

    const upload = () => {
      const form = multipartPdf(payloadBytes);
      return f.local.inject({
        method: 'POST',
        url: '/api/projects/paper/manuscript/annotations/import?key=current',
        headers: { ...f.as, 'content-type': form.contentType },
        payload: form.payload,
      });
    };

    const res1 = await upload();
    assert.equal(res1.statusCode, 200);
    const body1 = res1.json() as PdfAnnotationImportResult;
    assert.equal(body1.updated.length, 1, 'named note updated from Old to New');
    assert.equal(body1.updated[0].id, existing.id);
    assert.equal(body1.updated[0].comment, 'New');
    assert.equal(body1.imported.length, 1, 'distinct unnamed highlight with Old comment imported on first upload');
    assert.equal(body1.imported[0].comment, 'Old');
    assert.equal(body1.skippedDuplicates, 0);

    const res2 = await upload();
    assert.equal(res2.statusCode, 200);
    const body2 = res2.json() as PdfAnnotationImportResult;
    assert.equal(body2.imported.length, 0);
    assert.equal(body2.updated.length, 0);
    assert.equal(body2.skippedDuplicates, 2, 're-import skips both notes cleanly');
  } finally {
    await f.close();
  }
});

test('preserves distinct external annotations (NM, author, color, Square vs Highlight) while staying idempotent', async () => {
  const f = await fixture();
  try {
    const onePage = await PDFDocument.create();
    onePage.addPage([500, 1000]);
    const pdfPath = path.join(f.dist, 'distinct.pdf');
    const baseBytes = await onePage.save();
    fs.writeFileSync(pdfPath, baseBytes);
    f.manuscripts.pdf = () => pdfPath;

    const doc = await PDFDocument.load(baseBytes);
    const ctx = doc.context;
    const page = doc.getPage(0);
    const rect = [50, 800, 250, 820];
    const quads = [50, 820, 250, 820, 50, 800, 250, 800];

    // 1 & 2: Identical coords, author, color, subtype, comment — but distinct /NM values!
    page.node.addAnnot(ctx.register(ctx.obj({
      Type: 'Annot', Subtype: 'Highlight', Rect: rect, QuadPoints: quads,
      C: [1, 0.95, 0.2], T: PDFString.of('Alice'), NM: PDFString.of('ext-1'), Contents: PDFString.of('Same note'),
    })));
    page.node.addAnnot(ctx.register(ctx.obj({
      Type: 'Annot', Subtype: 'Highlight', Rect: rect, QuadPoints: quads,
      C: [1, 0.95, 0.2], T: PDFString.of('Alice'), NM: PDFString.of('ext-2'), Contents: PDFString.of('Same note'),
    })));

    // 3, 4, 5: No /NM, identical coords & comment — differing in author, color group, and subtype (Square vs Highlight).
    page.node.addAnnot(ctx.register(ctx.obj({
      Type: 'Annot', Subtype: 'Highlight', Rect: rect, QuadPoints: quads,
      C: [1, 0.95, 0.2], T: PDFString.of('Alice'), Contents: PDFString.of('Check this'),
    })));
    page.node.addAnnot(ctx.register(ctx.obj({
      Type: 'Annot', Subtype: 'Highlight', Rect: rect, QuadPoints: quads,
      C: [0.1, 0.8, 0.3], T: PDFString.of('Bob'), Contents: PDFString.of('Check this'),
    })));
    page.node.addAnnot(ctx.register(ctx.obj({
      Type: 'Annot', Subtype: 'Square', Rect: rect,
      C: [1, 0.95, 0.2], T: PDFString.of('Alice'), Contents: PDFString.of('Check this'),
    })));

    const payloadBytes = await doc.save();
    const upload = () => {
      const form = multipartPdf(payloadBytes);
      return f.local.inject({
        method: 'POST',
        url: '/api/projects/paper/manuscript/annotations/import?key=current',
        headers: { ...f.as, 'content-type': form.contentType },
        payload: form.payload,
      });
    };

    const first = await upload();
    assert.equal(first.statusCode, 200);
    const body1 = first.json() as PdfAnnotationImportResult;
    assert.equal(body1.totalFound, 5);
    assert.equal(body1.imported.length, 5, 'all 5 distinct external annotations preserved');
    assert.equal(body1.skippedDuplicates, 0);

    const second = await upload();
    assert.equal(second.statusCode, 200);
    const body2 = second.json() as PdfAnnotationImportResult;
    assert.equal(body2.imported.length, 0);
    assert.equal(body2.updated.length, 0);
    assert.equal(body2.skippedDuplicates, 5, 're-import is 100% idempotent');
  } finally {
    await f.close();
  }
});

test('point annotations extract nearby-line quote with ‸ caret rather than a single character', async () => {
  const f = await fixture();
  try {
    f.manuscripts.pdf = () => samplePdfPath;
    const doc = new PdfDocument(samplePdfBytes);
    const page3 = doc.page(3);
    const [hit] = page3.search('Three commitments');
    assert.ok(hit);
    const cx = ((hit[0] + hit[2]) / 2) / page3.width;
    const cy = ((hit[1] + hit[3]) / 2) / page3.height;
    doc.close();

    const pointPdf = await annotatePdf(samplePdfBytes, [{
      page: 3,
      rect: [cx - 0.006, cy - 0.004, cx + 0.006, cy + 0.004],
      kind: 'point',
      comment: 'Expand this heading.',
    }]);

    const form = multipartPdf(pointPdf);
    const res = await f.local.inject({
      method: 'POST',
      url: '/api/projects/paper/manuscript/annotations/import?key=current',
      headers: { ...f.as, 'content-type': form.contentType },
      payload: form.payload,
    });
    assert.equal(res.statusCode, 200);
    const body = res.json() as PdfAnnotationImportResult;
    assert.equal(body.imported.length, 1);
    const quote = body.imported[0].quote;
    assert.ok(quote.includes('‸'), `expected caret ‸ in point quote, got ${JSON.stringify(quote)}`);
    assert.match(quote, /Three/i, `expected line containing Three, got ${JSON.stringify(quote)}`);
    assert.match(quote, /commitments/i, `expected line containing commitments, got ${JSON.stringify(quote)}`);
  } finally {
    await f.close();
  }
});

test('oversized raw application/pdf and application/octet-stream uploads return HTTP 413 cleanly over real HTTP', async () => {
  const f = await fixture();
  try {
    const onePage = await PDFDocument.create();
    onePage.addPage([400, 600]);
    const pdfPath = path.join(f.dist, 'one.pdf');
    fs.writeFileSync(pdfPath, await onePage.save());
    f.manuscripts.pdf = () => pdfPath;

    await f.local.listen({ host: '127.0.0.1', port: 0 });
    const port = (f.local.server.address() as { port: number }).port;
    f.listener.port = port;

    const sendRaw = (contentType: string, totalBytes: number, chunked = false) =>
      new Promise<{ statusCode: number; body: string }>((resolve, reject) => {
        const headers: http.OutgoingHttpHeaders = {
          host: `127.0.0.1:${port}`,
          origin: `http://127.0.0.1:${port}`,
          'x-papilot-token': f.as['x-papilot-token'],
          'content-type': contentType,
        };
        if (!chunked) headers['content-length'] = totalBytes;
        let settled = false;
        let gotResponse = false;
        const finish = (err: Error | null, result?: { statusCode: number; body: string }) => {
          if (settled) return;
          settled = true;
          if (err) reject(err);
          else resolve(result!);
        };
        const req = http.request({
          hostname: '127.0.0.1',
          port,
          method: 'POST',
          path: '/api/projects/paper/manuscript/annotations/import?key=current',
          headers,
        }, res => {
          gotResponse = true;
          const chunks: Buffer[] = [];
          res.on('data', chunk => chunks.push(Buffer.from(chunk)));
          res.on('end', () => finish(null, { statusCode: res.statusCode || 0, body: Buffer.concat(chunks).toString('utf8') }));
          res.on('error', err => finish(err));
        });
        req.on('error', err => finish(err));
        // Stream 1 MiB chunks to exceed 50 MiB without huge memory spikes.
        const chunk = Buffer.alloc(1024 * 1024, 0x20);
        chunk.write('%PDF-1.7\n', 0, 'latin1');
        let sent = 0;
        const pump = () => {
          while (sent < totalBytes && !settled && !gotResponse && !req.destroyed) {
            const slice = sent === 0 ? chunk : chunk.subarray(0, Math.min(chunk.length, totalBytes - sent));
            sent += slice.length;
            if (!req.write(slice)) {
              req.once('drain', pump);
              return;
            }
          }
          if (!settled && !gotResponse && !req.destroyed) req.end();
        };
        pump();
      });

    for (const oversized of [50 * 1024 * 1024 + 256 * 1024, 205 * 1024 * 1024]) {
      for (const contentType of ['application/pdf', 'application/octet-stream']) {
        const res = await sendRaw(contentType, oversized, false);
        assert.equal(res.statusCode, 413, `${contentType} (${oversized}B) with Content-Length must return HTTP 413`);
        assert.equal(JSON.parse(res.body).error, 'This PDF file is too large to import.');

        const chunkedRes = await sendRaw(contentType, oversized, true);
        assert.equal(chunkedRes.statusCode, 413, `${contentType} (${oversized}B) chunked must return HTTP 413`);
        assert.equal(JSON.parse(chunkedRes.body).error, 'This PDF file is too large to import.');
      }
    }
  } finally {
    await f.close();
  }
});
