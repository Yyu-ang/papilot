import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  PDF_HISTORY_LIMIT,
  clampPdfHistory,
  createSideButtonDeduplicator,
  emptyPdfHistory,
  jumpThresholdForViewport,
  pdfDocumentIdentity,
  pdfHistoryMouseButtonDirection,
  pdfHistoryShortcutDirection,
  recordPdfJump,
  samePdfPosition,
  stepPdfHistory,
} from '../src/web/pdf-history.ts';

describe('pdf jump navigation history', () => {
  it('records jumps, steps back and forward, and clears forward on a new jump', () => {
    let history = emptyPdfHistory();
    const p1 = { page: 1, left: 0, top: 720 };
    const p4 = { page: 4, left: 0, top: 680 };
    const p2 = { page: 2, left: 0, top: 600 };

    history = recordPdfJump(history, p1, p4);
    assert.deepEqual(history, { back: [p1], forward: [] });

    const back1 = stepPdfHistory(history, 'back', p4, { pageCount: 6 });
    assert.ok(back1);
    assert.deepEqual(back1.target, p1);
    assert.deepEqual(back1.history, { back: [], forward: [p4] });

    const fwd1 = stepPdfHistory(back1.history, 'forward', p1, { pageCount: 6 });
    assert.ok(fwd1);
    assert.deepEqual(fwd1.target, p4);
    assert.deepEqual(fwd1.history, { back: [p1], forward: [] });

    const back2 = stepPdfHistory(fwd1.history, 'back', p4, { pageCount: 6 });
    assert.ok(back2);
    // A new jump from p1 to p2 clears Forward.
    const branched = recordPdfJump(back2.history, p1, p2);
    assert.deepEqual(branched, { back: [p1], forward: [] });
  });

  it('ignores trivial jumps within threshold on the same page and records significant ones', () => {
    const start = emptyPdfHistory();
    const a = { page: 2, left: 10, top: 700 };
    const nearby = { page: 2, left: 20, top: 610 };
    const farVertical = { page: 2, left: 10, top: 450 };
    const farHorizontal = { page: 2, left: 260, top: 700 };

    assert.equal(samePdfPosition(a, nearby, 150), true);
    assert.equal(recordPdfJump(start, a, nearby, { threshold: 150 }), start);

    const vertical = recordPdfJump(start, a, farVertical, { threshold: 150 });
    assert.deepEqual(vertical.back, [a]);

    const horizontal = recordPdfJump(start, a, farHorizontal, { threshold: 150 });
    assert.deepEqual(horizontal.back, [a]);
  });

  it('retains a short rule jump through a later Find jump and both directions of travel', () => {
    const start = { page: 4, left: 0, top: 570 };
    const rule = { ...start, top: 550 };
    const match = { ...start, page: 6 };
    const first = recordPdfJump(emptyPdfHistory(), start, rule, { explicit: true });
    assert.equal(recordPdfJump(first, rule, rule, { explicit: true }), first);
    const second = recordPdfJump(first, rule, match);
    const back = stepPdfHistory(second, 'back', match)!;
    assert.equal(back.target.top, rule.top);
    const origin = stepPdfHistory(back.history, 'back', back.target)!;
    assert.equal(origin.target.top, start.top);
    const forward = stepPdfHistory(origin.history, 'forward', origin.target)!;
    assert.equal(forward.target.top, rule.top);
    assert.equal(stepPdfHistory(forward.history, 'forward', forward.target)?.target.page, match.page);
  });

  it('shares the 50-stop limit between Back and Forward for short link jumps', () => {
    const point = (i: number) => ({ page: 1, left: 0, top: 700 - i * 5 });
    let history = emptyPdfHistory();
    for (let i = 0; i < 60; i++) history = recordPdfJump(history, point(i), point(i + 1), { explicit: true });
    assert.equal(history.back.length, 50);
    for (let i = 60; i > 10; i--) {
      const step = stepPdfHistory(history, 'back', point(i))!;
      assert.equal(step.target.top, point(i - 1).top);
      history = step.history;
      assert.equal(history.back.length + history.forward.length, 50);
    }
    assert.equal(stepPdfHistory(history, 'back', point(10)), null);
    assert.equal(recordPdfJump(history, point(10), point(15), { explicit: true }).forward.length, 0);
  });

  it('deduplicates adjacent similar Back entries and enforces the stack bound', () => {
    let history = emptyPdfHistory();
    const a1 = { page: 1, left: 0, top: 700 };
    const a2 = { page: 1, left: 0, top: 680 };
    const p5 = { page: 5, left: 0, top: 700 };
    const p6 = { page: 6, left: 0, top: 700 };

    history = recordPdfJump(history, a1, p5, { threshold: 100 });
    history = recordPdfJump(history, a2, p6, { threshold: 100 });
    assert.deepEqual(history.back, [a2]);

    let bounded = emptyPdfHistory();
    for (let i = 1; i <= PDF_HISTORY_LIMIT + 15; i++) {
      bounded = recordPdfJump(bounded, { page: i, left: 0, top: 700 }, { page: i + 1, left: 0, top: 700 });
    }
    assert.equal(bounded.back.length, PDF_HISTORY_LIMIT);
    assert.equal(bounded.back[0].page, 16);
    assert.equal(bounded.back.at(-1)?.page, PDF_HISTORY_LIMIT + 15);
  });

  it('clamps and coalesces history entries when a recompiled PDF shrinks or resets when empty', () => {
    const history = {
      back: [{ page: 1, left: 0, top: 700 }, { page: 9, left: 12, top: 400 }],
      forward: [{ page: 12, left: 4, top: 500 }],
    };
    const clamped = clampPdfHistory(history, 5);
    assert.deepEqual(clamped, {
      back: [{ page: 1, left: 0, top: 700 }, { page: 5, left: 12, top: 400 }],
      forward: [{ page: 5, left: 4, top: 500 }],
    });
    assert.equal(clampPdfHistory(clamped, 5), clamped);
    assert.deepEqual(clampPdfHistory(history, 0), emptyPdfHistory());

    // Stepping back skips clamped stops equivalent to the current position.
    const stepped = stepPdfHistory(history, 'back', { page: 10, left: 0, top: 300 }, { pageCount: 4 });
    assert.ok(stepped);
    assert.deepEqual(stepped.target, { page: 1, left: 0, top: 700 });
    assert.deepEqual(stepped.history.back, []);
    assert.equal(stepped.history.forward.at(-1)?.page, 4);
  });

  it('coalesces duplicate page-2 stops when 1 -> 3 -> 4 -> 5 shrinks to 2 pages', () => {
    const p1 = { page: 1, left: 0, top: 720 };
    const p3 = { page: 3, left: 0, top: 720 };
    const p4 = { page: 4, left: 0, top: 720 };
    const p5 = { page: 5, left: 0, top: 720 };
    let history = emptyPdfHistory();
    history = recordPdfJump(history, p1, p3);
    history = recordPdfJump(history, p3, p4);
    history = recordPdfJump(history, p4, p5);
    assert.deepEqual(history.back, [p1, p3, p4]);

    // Clamping to 2 pages coalesces adjacent equivalent page-2 entries.
    const clamped = clampPdfHistory(history, 2);
    assert.deepEqual(clamped, {
      back: [p1, { page: 2, left: 0, top: 720 }],
      forward: [],
    });

    // Stepping Back from clamped page 2 skips the equivalent page-2 stop and lands on page 1.
    const back = stepPdfHistory(clamped, 'back', { page: 2, left: 0, top: 720 }, { pageCount: 2 });
    assert.ok(back);
    assert.deepEqual(back.target, p1);
    assert.deepEqual(back.history, { back: [], forward: [{ page: 2, left: 0, top: 720 }] });

    // Stepping Forward returns to page 2 without duplicates.
    const forward = stepPdfHistory(back.history, 'forward', p1, { pageCount: 2 });
    assert.ok(forward);
    assert.deepEqual(forward.target, { page: 2, left: 0, top: 720 });
    assert.deepEqual(forward.history, { back: [p1], forward: [] });

    // Even without pre-clamping, stepPdfHistory skips equivalent stops and strips trailing duplicates.
    const direct = stepPdfHistory(history, 'back', { page: 2, left: 0, top: 100 }, { pageCount: 2 });
    assert.ok(direct);
    assert.deepEqual(direct.target, { page: 2, left: 0, top: 720 });
    assert.deepEqual(direct.history.back, [p1]);
  });

  it('deduplicates DOM mouse side buttons and Electron app-command in both orders', () => {
    const dedup = createSideButtonDeduplicator(300);

    // Order A: mousedown -> app-command -> mouseup (including a hold longer than windowMs).
    dedup.onMouseDown('back', 1000);
    assert.equal(dedup.shouldHandleDesktop('back', 1015), true);
    assert.equal(dedup.shouldHandleMouseUp('back', 1600), false);

    // Order B: mousedown -> mouseup -> app-command.
    dedup.onMouseDown('back', 2000);
    assert.equal(dedup.shouldHandleMouseUp('back', 2040), true);
    assert.equal(dedup.shouldHandleDesktop('back', 2065), false);

    // Rapid double-click in Order B steps twice (each pair cancels only its own twin).
    dedup.onMouseDown('back', 2120);
    assert.equal(dedup.shouldHandleMouseUp('back', 2150), true);
    assert.equal(dedup.shouldHandleDesktop('back', 2170), false);

    // Opposite direction immediately after is not swallowed.
    dedup.onMouseDown('forward', 2200);
    assert.equal(dedup.shouldHandleMouseUp('forward', 2230), true);

    // Pure browser consecutive mouse clicks both fire without waiting for windowMs.
    const browserDedup = createSideButtonDeduplicator(300);
    browserDedup.onMouseDown('back', 100);
    assert.equal(browserDedup.shouldHandleMouseUp('back', 130), true);
    browserDedup.onMouseDown('back', 200);
    assert.equal(browserDedup.shouldHandleMouseUp('back', 230), true);

    // Pure desktop consecutive commands both fire.
    const desktopDedup = createSideButtonDeduplicator(300);
    assert.equal(desktopDedup.shouldHandleDesktop('back', 100), true);
    assert.equal(desktopDedup.shouldHandleDesktop('back', 180), true);
  });

  it('returns null when stepping an empty stack and rejects invalid positions', () => {
    const empty = emptyPdfHistory();
    assert.equal(stepPdfHistory(empty, 'back', { page: 1, left: 0, top: 700 }), null);
    assert.equal(stepPdfHistory(empty, 'forward', { page: 1, left: 0, top: 700 }), null);
    assert.equal(recordPdfJump(empty, { page: 0, left: 0, top: 700 }, { page: 2, left: 0, top: 700 }), empty);
    assert.equal(recordPdfJump(empty, { page: 1, left: Number.NaN, top: 700 }, { page: 2, left: 0, top: 700 }), empty);
  });

  it('computes viewport threshold and logical document identity across recompilations', () => {
    // 800 CSS px at scale 1.0 => 600 PDF pt => 25% = 150 PDF pt.
    assert.equal(jumpThresholdForViewport(800, 1), 150);
    assert.equal(jumpThresholdForViewport(800, 2), 75);
    assert.equal(jumpThresholdForViewport(0, 1), 150);

    assert.equal(
      pdfDocumentIdentity('pdf:paper:main.tex', '/api/projects/paper/manuscript.pdf?key=a'),
      pdfDocumentIdentity('pdf:paper:main.tex', '/api/projects/paper/manuscript.pdf?key=b'),
    );
    assert.notEqual(
      pdfDocumentIdentity('pdf:paper:main.tex', '/api/projects/paper/manuscript.pdf?key=a'),
      pdfDocumentIdentity('pdf:paper:appendix.tex', '/api/projects/paper/manuscript.pdf?key=a'),
    );
    assert.equal(
      pdfDocumentIdentity(undefined, '/api/projects/paper/manuscript.pdf?key=a'),
      pdfDocumentIdentity(undefined, '/api/projects/paper/manuscript.pdf?key=b'),
    );
    assert.notEqual(
      pdfDocumentIdentity(undefined, '/api/projects/paper/git/history/abc/manuscript.pdf?key=a'),
      pdfDocumentIdentity(undefined, '/api/projects/paper/git/history/def/manuscript.pdf?key=b'),
    );
  });

  it('maps keyboard shortcuts and mouse side buttons per platform', () => {
    const base = { metaKey: false, ctrlKey: false, altKey: false, shiftKey: false };
    assert.equal(pdfHistoryShortcutDirection({ ...base, metaKey: true, key: '[' }, true), 'back');
    assert.equal(pdfHistoryShortcutDirection({ ...base, metaKey: true, key: ']' }, true), 'forward');
    assert.equal(pdfHistoryShortcutDirection({ ...base, metaKey: true, key: '[' }, false), null);
    assert.equal(pdfHistoryShortcutDirection({ ...base, metaKey: true, key: ']' }, false), null);
    assert.equal(pdfHistoryShortcutDirection({ ...base, altKey: true, key: 'ArrowLeft' }, true), 'back');
    assert.equal(pdfHistoryShortcutDirection({ ...base, altKey: true, key: 'ArrowRight' }, true), 'forward');
    assert.equal(pdfHistoryShortcutDirection({ ...base, altKey: true, key: 'ArrowLeft' }, false), 'back');
    assert.equal(pdfHistoryShortcutDirection({ ...base, altKey: true, key: 'ArrowRight' }, false), 'forward');
    assert.equal(pdfHistoryShortcutDirection({ ...base, key: '[' }, true), null);
    assert.equal(pdfHistoryShortcutDirection({ ...base, ctrlKey: true, altKey: true, key: 'ArrowLeft' }, false), null);
    assert.equal(pdfHistoryShortcutDirection({ ...base, shiftKey: true, altKey: true, key: 'ArrowLeft' }, false), null);

    assert.equal(pdfHistoryMouseButtonDirection(3), 'back');
    assert.equal(pdfHistoryMouseButtonDirection(4), 'forward');
    assert.equal(pdfHistoryMouseButtonDirection(0), null);
    assert.equal(pdfHistoryMouseButtonDirection(2), null);
  });
});
