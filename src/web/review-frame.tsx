import { isPlayground } from './playground-mode.ts';
import taskCommitStyles from './task-commit.css?inline';
import memoryNudgeStyles from './memory-nudge.css?inline';
import { useEffect, useImperativeHandle, useRef, useState, type ComponentProps, type ReactNode, type Ref, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import type { Task } from '../shared.ts';
import { useReviewDraft } from './review-draft.ts';
import { ReviewNotes } from './review-notes.tsx';
import { isFindShortcut, markFindRegion, pdfOwnsFind, trackFindScope } from './find-scope.ts';
import { Icon } from './icons.tsx';
import themeStyles from './theme.css?inline';
import { syncAppearance } from './appearance.ts';
import { desktopWindow } from './desktop-chrome.tsx';
import { language, t, useLanguage } from './i18n.ts';
import { NoteLinkError, useNoteResults } from './note-results.tsx';
import { ReviewNoteConnections } from './review-note-connections.tsx';
import { SHORTCUT_EVENT, useShortcuts } from './shortcuts.ts';
import { connectWorkspaceKeys } from './workspace-switch.ts';
import { installReviewScroll } from './review-scroll.ts';
import { EFFECTS_EVENT, loadIndirectChanges, useIndirectChanges } from './effect-preferences.ts';
import { PdfContents, PdfPageControls, PdfFind, PdfFindButton } from './pdf-controls.tsx';
import { PdfAnchors, type PdfAnchorsHandle } from './pdf-anchors.tsx';
import { PdfCropDialog } from './pdf-crop-dialog.tsx';
import { isCropped, readPdfCrop, savePdfCrop, type PdfCrop } from './pdf-crop.ts';
import type { PdfToolRailHandle } from './pdf-tool-rail.tsx';
import { shortcutAction } from '../../engine/src/web/shortcuts.ts';
import { PDF_READER_COMMAND, PDF_READER_STATE, type PdfReaderCommand, type PdfReaderState } from '../../engine/src/web/pdf-reader.ts';
import { CURRENT_CHANGE_EVENT, DECIDE_EVENT, OPEN_SOURCE_EVENT, RETRY_COMPARISON_EVENT, REVIEW_ACTION_EVENT, REVIEW_CHANGES_EVENT, SELECT_SOURCE_EVENT, SOURCE_SAVED_EVENT, UNDO_EVENT, type CurrentChange, type DecideChange, type OpenSource, type ReviewChanges, type SourceSaved } from '../../engine/src/web/review-events.ts';
import { registerReviewFrame, setReviewSubScope } from './undo-router.ts';

// The viewer reads the interface language from its address.
export const reviewUrl = (task: Pick<Task, 'projectId' | 'name'>, round?: number, change?: number) => `${isPlayground ? import.meta.env.BASE_URL + 'src/web/playground/review.html' : `/review/${task.projectId}/`}?task=${task.name}${round ? `&round=${round}${change === undefined ? '&history=1' : `&change=${change}`}` : ''}${language() === 'en' ? '' : `&lang=${language()}`}`;
// The same viewer shows a paper's uncommitted changes in place on its full PDF.
export const changesUrl = (projectId: string) => `/review/${projectId}/?changes=1${language() === 'en' ? '' : `&lang=${language()}`}`;

// The embedded viewer shares our origin. Keep its decision controls, but remove
// navigation and the task title that the workspace already provides. Its bar
// becomes the review toolbar; Papilot's PDF tools sit in the reserved space
// on the right, and anything it leads with on the left.
function compactReviewFrame(doc: Document, reserve: number, lead: number, changes: boolean) {
  if (!doc || doc.getElementById('papilot-embed-style')) return;
  doc.documentElement.style.setProperty('--papilot-tools', `${reserve}px`);
  doc.documentElement.style.setProperty('--papilot-lead', `${lead}px`);
  const style = doc.createElement('style'); style.id = 'papilot-embed-style';
  style.textContent = themeStyles + `
    /* Papilot's theme (above) and appearance replace the viewer's own light
       tokens; the viewer's stylesheet already follows the same recipes. */
    /* Papilot's commit step at the end of the completion card. */
    .review-complete{align-items:center}
    .review-complete-actions{flex-wrap:wrap;justify-content:flex-end;max-width:100%}
    .review-complete-actions .commit-state{font-size:12px;color:var(--text-3)}
    .review-complete-actions .commit-button{display:inline-flex;align-items:center;min-height:28px;padding:4px 12px;border:1px solid var(--line-strong);border-radius:var(--r-md);background:var(--raised);color:var(--text);font:500 12px/18px var(--sans);white-space:nowrap;cursor:pointer;transition:background-color .15s,border-color .15s,transform .1s}
    .review-complete-actions .commit-button:hover{background:var(--bg-muted);border-color:var(--line-hover)}
    .review-complete-actions .commit-button:active:not(:disabled){transform:scale(.97)}
    .review-complete-actions .commit-button:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
    .review-complete-actions .commit-button:disabled{opacity:.4;cursor:default}
    @media(prefers-reduced-motion:reduce){.review-complete-actions .commit-button:active:not(:disabled){transform:none}}
    :root[data-papilot-phone] .review-complete-actions{justify-content:flex-start;margin-left:0}
    :root[data-papilot-phone] .review-complete-actions .commit-state:not(.task-save-result){flex-basis:100%}
    :root[data-papilot-phone] .review-complete-actions .commit-button{min-height:40px;font-size:13px}
    /* Review previews, difference rows and embedded controls share one mode.
       The surrounding toolbar and workspace keep the application's theme. */
    .document{--pdf-filter:var(--review-filter);--pdf-page:var(--review-page);--before:var(--review-before);--after:var(--review-after)}
    :root[data-theme="dark"][data-review-theme="light"] :is(.sheet,.paper-page,.document .change){
      color-scheme:light;--bg:#fcfcfc;--bg-subtle:#fafafa;--bg-muted:#f4f4f5;--bg-hover:#ececef;--bg-active:#e4e4e7;--canvas:#fcfcfc;--raised:#ffffff;--thumb:#ffffff;
      --text:#18181b;--text-2:#52525b;--text-3:#71717b;
      --line:#e4e4e7;--line-strong:#d4d4d8;--line-hover:#a1a1aa;
      --accent:#1b4ed8;--accent-hover:#1742b8;--accent-soft:rgb(27 78 216/.1);--accent-line:rgb(27 78 216/.3);--accent-fg:#ffffff;--primary:#1b4ed8;--primary-hover:#1742b8;--primary-fg:#ffffff;--switch-on:#1b4ed8;--switch-knob:#ffffff;--ring:0 0 0 1px #1b4ed8;
      --green:#15803d;--green-soft:#e6f6ec;--red:#cf222e;--red-soft:#fcebec;--red-line:#f8c4b8;
      --amber-text:#bb4d00;--amber-soft:#fcf4e8;--amber-line:#fcd99a;
      --scroll-thumb:rgb(24 24 27/.12);--scroll-hover:rgb(24 24 27/.22);--scroll-active:rgb(24 24 27/.34);
    }
    .review-body{margin-left:var(--papilot-rail,0px)}
    .bar{display:flex;align-items:center;height:var(--papilot-bar-height,44px);min-height:var(--papilot-bar-height,44px);margin-bottom:var(--papilot-find-height,0px);padding:0 max(12px,calc(var(--papilot-tools,0px) + 4px)) 0 calc(var(--papilot-lead,0px) + 12px);gap:8px;flex-wrap:nowrap;overflow:hidden}
    .bar .identity{display:none}
    .bar .meter{display:flex;order:initial;width:auto}
    .bar .bar-end{margin-left:auto;gap:6px;flex-wrap:nowrap;justify-content:flex-end;min-width:0}
    .bar .ghost.round{display:none}
    /* Keep the selection cue in the header, clear of the PDF itself. */
    .change.current{box-shadow:none}
    /* Decisions are 28px icon buttons: a green check, a red cross and a blue
       bubble say what each does, and hovering tints the button to match.
       Their names and shortcut hints stay readable. On phones the actions are
       a floating toolbar at the bottom. */
    :root{--icon-copy:url("data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2' stroke-linejoin='round'><rect x='8' y='8' width='12' height='12' rx='2'/><path d='M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2'/></svg>");--icon-check:url("data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2.6' stroke-linecap='round' stroke-linejoin='round'><path d='M20 6 9 17l-5-5'/></svg>");--icon-cross:url("data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2.6' stroke-linecap='round'><path d='M18 6 6 18M6 6l12 12'/></svg>");--icon-comment:url("data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2.2' stroke-linejoin='round'><path d='M20 15a2 2 0 0 1-2 2H8l-4 4V6a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2z'/></svg>")}
    .change-head .actions .accept::before,.change-head .actions .reject::before,.change-head .actions .comment::before,.bar .accept-all::before,.bar .reject-all::before{content:"";flex:none;width:16px;height:16px;background:currentColor;-webkit-mask:var(--icon) center/contain no-repeat;mask:var(--icon) center/contain no-repeat}
    .bar .accept-all::before,.bar .reject-all::before{width:12px;height:12px}
    .change-head .actions .accept,.bar .accept-all{--icon:var(--icon-check)}.change-head .actions .reject,.bar .reject-all{--icon:var(--icon-cross)}.change-head .actions .comment{--icon:var(--icon-comment)}
    .change-head .actions .accept::before,.bar .accept-all::before{background:var(--green)}.change-head .actions .reject::before,.bar .reject-all::before{background:var(--red)}.change-head .actions .comment::before{background:var(--accent)}
    .change-head .actions :is(.accept,.reject,.comment,.skip,.unstage){color:var(--text)}
    /* Uncommitted changes: Stage is the check, Unstage a minus and Revert an
       arrow back. The last revert is undone from the bar. */
    :root{--icon-minus:url("data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2.6' stroke-linecap='round'><path d='M5 12h14'/></svg>");--icon-revert:url("data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2.4' stroke-linecap='round' stroke-linejoin='round'><path d='M9 14 4 9l5-5'/><path d='M4 9h10.5a5.5 5.5 0 0 1 0 11H11'/></svg>")}
    .change-head .actions .unstage::before{content:"";flex:none;width:16px;height:16px;background:var(--text-2);-webkit-mask:var(--icon-minus) center/contain no-repeat;mask:var(--icon-minus) center/contain no-repeat}
    [data-mode=changes] .change-head .actions .reject{--icon:var(--icon-revert)}
    .edits-row-actions button:is(.accept,.reject,.comment,.unstage,.edits-row-source){display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;padding:0;border:0;border-radius:var(--r);background:transparent;color:var(--text);font-size:0;flex:none;transition:background-color .15s}
    .edits-row-actions button:is(.accept,.reject,.comment,.unstage,.edits-row-source)::before{content:"";flex:none;width:16px;height:16px;forced-color-adjust:none;-webkit-mask:var(--icon) center/contain no-repeat;mask:var(--icon) center/contain no-repeat}
    .edits-row-actions .accept{--icon:var(--icon-check)}.edits-row-actions .reject{--icon:var(--icon-cross)}.edits-row-actions .comment{--icon:var(--icon-comment)}.edits-row-actions .unstage{--icon:var(--icon-minus)}.edits-row-actions .edits-row-source{--icon:var(--icon-source)}
    [data-mode=changes] .edits-row-actions .reject{--icon:var(--icon-revert)}
    .edits-row-actions .accept::before{background:var(--green)}.edits-row-actions .reject::before{background:var(--red)}.edits-row-actions .comment::before{background:var(--accent)}.edits-row-actions .unstage::before,.edits-row-actions .edits-row-source::before{background:var(--text-2)}
    .edits-row-actions .accept:hover:not(:disabled){background:var(--green-soft)}.edits-row-actions .reject:hover:not(:disabled){background:var(--red-soft)}.edits-row-actions .comment:hover:not(:disabled){background:var(--accent-soft)}.edits-row-actions .unstage:hover:not(:disabled),.edits-row-actions .edits-row-source:hover:not(:disabled){background:var(--bg-muted)}
    :root[data-papilot-phone] .edits-row-actions button:is(.accept,.reject,.comment,.unstage,.edits-row-source){width:40px;height:36px}
    :root[data-papilot-phone] .edits-row-actions button:is(.accept,.reject,.comment,.unstage,.edits-row-source)::before{width:18px;height:18px}
    .bar .ghost.undo{flex-shrink:0;white-space:nowrap}
    /* A single compact 32px row: location yields space to the change's controls. */
    .change-head{flex-wrap:nowrap;gap:4px;padding:2px 4px 2px 8px}
    :root:not([data-papilot-phone]) .change{container:change-tools change-card/inline-size}
    .change-head .dock,.change-head .actions{display:contents}
    .change-head .actions>.nav:first-child{order:1}.change-head .change-number{order:2}.change-head .actions>.nav:not(:first-child){order:3}
    .change-head .change-number{flex:0 0 auto;min-width:0;overflow:hidden;text-overflow:ellipsis}
    .change-head .change-where{order:4;flex:1 1 0;min-width:0;margin-left:4px}
    .change-head .change-kind,.change-head .badge,.change-head .unit-chips-wrap{order:5;min-width:0;overflow:hidden;text-overflow:ellipsis;flex:0 1 auto}
    .change-head .unit-chips-wrap{max-width:100%}
    .change-head .unit-chips{flex:0 1 auto;min-width:0;overflow-x:auto}
    .change-head .actions>*{order:6}
    .change-head .link{order:7}
    .change-head .unit-focus-group button:is(.accept,.reject,.comment,.unstage){width:28px;height:28px}
    :root:not([data-papilot-phone]) .change-head .position,:root:not([data-papilot-phone]) .change-head .complete{display:none}
    .change-head .actions .undo:disabled{display:none}
    .change-head .actions .nav{flex:none}
    .change-head .copy-reference{width:28px;padding:0;justify-content:center;font-size:0}
    .change-head .copy-reference::before{content:"";width:16px;height:16px;background:currentColor;-webkit-mask:var(--icon-copy) center/contain no-repeat;mask:var(--icon-copy) center/contain no-repeat}
    @container change-tools (max-width:520px){
      .change-head:has(.unit-chips){flex-wrap:wrap;row-gap:4px;padding-block:4px}
      .change-head:has(.unit-chips) .change-kind{display:none}
    }
    @container change-tools (max-width:360px){
      .change-number-full{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap}
      .change-number-short{display:inline}
      .change-head .unit-focus-state{display:none}
    }
    @container change-tools (max-width:280px){
      .change-head{gap:0;padding-inline:2px}
      .change-head .change-where,.change-head .change-kind,.change-head .badge{display:none}
      .change-head .change-number{flex:1 1 auto}
    }
    #paper{--paper-top:14px;padding-top:14px}
    .side .pdf-strip,.context .pdf-strip{max-width:none}
    /* Only the host window, never an iframe's width, selects the phone
       layout. Navigation and position stay alongside the decisions. */
    :root[data-papilot-phone]{
      .bar{gap:6px;min-height:var(--papilot-bar-height,42px);padding:0 max(8px,calc(var(--papilot-tools,0px) + 4px)) 0 calc(var(--papilot-lead,0px) + 10px)}
      .bar .change-nav{display:none}
      .bar .bar-end{flex:1;justify-content:flex-end}
      .bar .meter{margin-right:auto;font-size:13px;font-weight:500}
      .bar .ghost{height:36px;padding:0 10px;font-size:13px}
      .review-body>#paper{--paper-top:12px;padding:12px 18px calc(136px + var(--papilot-bottom-rail,0px)) 10px}
      .sheet{overflow:hidden}
      .change-map{right:3px;width:10px}
      .side.before::after,.side.after::after{content:none}
      .paper-column .change:not([data-resolved]) .side:not(.identical),.paper[data-cropped] .change:not([data-resolved]) .side:not(.identical){padding-top:2px;padding-bottom:2px}
      .change-head{padding:4px 4px 4px 12px;min-height:44px;gap:6px}
      .change-head:has(.unit-chips){flex-wrap:wrap;row-gap:4px}
      .change-head .unit-chips{max-width:100%}
      .change-head .change-number{margin-right:auto;font-size:13px}
      .change-head .change-where{position:absolute;width:1px;height:1px;margin:0;overflow:hidden;clip-path:inset(50%);white-space:nowrap}
      .change-head .copy-reference{display:none}
      .change-head .link{height:36px;padding:0 8px}
      .change-head .source-toggle{width:36px}
      .comparison-action{min-block-size:36px;padding-inline:12px;font-size:13px}
      .change-head .dock{display:flex;position:fixed;z-index:6;left:50%;right:auto;transform:translateX(-50%);width:min(352px,calc(100% - 20px));bottom:calc(max(10px,env(safe-area-inset-bottom)) + var(--papilot-bottom-rail,0px));margin:0;transition:bottom .16s cubic-bezier(.2,0,0,1)}
      .change-head .actions{display:flex;width:100%;flex-wrap:nowrap;align-items:center;justify-content:space-between;gap:4px;padding:4px;border-radius:12px;background:var(--raised);box-shadow:var(--shadow-sm)}
      .change-head .actions:has(.unit-focus-group){flex-wrap:wrap;justify-content:center}
      .change-head .unit-focus-group{flex:1 1 auto;justify-content:center;height:40px;padding:0 4px}
      .change-head .unit-focus-sep{display:none}
      .change-head .actions>*{order:initial!important}
      .change-head .actions button{flex:1 1 auto;min-width:0;height:40px;gap:6px;padding:0 8px;font-size:13px}
      .change-head .actions .nav{display:inline-flex;flex:0 0 36px;width:36px;min-width:36px;height:40px;padding:0}
      .change-head .actions .accept:not(:disabled){background:var(--green-soft)}
      .change-head .actions .reject:not(:disabled){background:var(--red-soft)}
      .change-head .actions .comment:not(:disabled){background:var(--accent-soft)}
      .change-head .position{flex:0 0 auto;min-width:32px;text-align:center;font-size:13px;font-weight:500}
      .change-head .complete{font-size:13px}
      .change-head .actions .undo{flex:0 0 auto;margin-left:0;padding:0 10px;font-size:13px;background:var(--bg-muted)}
      @media(max-width:350px){
        .change-head .dock{left:8px;right:8px;width:auto;transform:none}
        .change-head .actions{flex-wrap:wrap}
        .change-head .actions:has(.nav){display:grid;grid-template-columns:repeat(3,minmax(0,1fr))}
        .change-head .actions .nav{width:100%;min-width:0;grid-row:1}
        .change-head .actions>.nav:first-child{grid-column:1}
        .change-head .actions>.nav:not(:first-child){grid-column:3}
        .change-head .position{grid-row:1;grid-column:2;justify-self:center}
        .change-head .actions button:not(.nav){grid-row:2}
        .change-head .actions .unit-focus-group{grid-column:1 / -1;grid-row:2}
      }
      .composer{left:8px!important;right:8px!important;width:auto!important;max-width:none;top:calc(var(--papilot-review-bar-height,42px) + 8px);bottom:auto;transform:none;max-height:calc(100% - var(--papilot-review-bar-height,42px) - var(--keyboard,0px) - 16px);overflow:auto}
      #root:has(>.composer) .change-head .dock{display:none}
      .composer-head{height:48px;padding:0 6px 0 16px}.composer-head label{font-size:13px}
      .composer textarea{width:calc(100% - 32px);margin:0 16px;font-size:16px;min-height:76px;max-height:min(140px,30vh)}
      .composer-close,.composer-send{width:36px;height:36px}.composer-send svg{width:18px;height:18px}
      .composer-row{justify-content:flex-end;padding:8px 16px 16px}.composer-row .muted{display:none}
      .sheet .side .pdf-strip:not([data-page-width]),.sheet .context .pdf-strip:not([data-page-width]){width:calc(100% * var(--pdf-crop-scale,1));margin-left:calc(-100% * var(--pdf-crop-scale,1) * var(--pdf-crop-shift,0))}
      .side,.context{overflow-x:clip}
    }
    /* Keep readable names and shortcut hints while drawing only the icons. */
    :root{--icon-source:url("data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='1.8' stroke-linecap='round' stroke-linejoin='round'><path d='m8 7-5 5 5 5m8-10 5 5-5 5m-3-13-2 16'/></svg>")}
    :root .change-head .actions button:is(.accept,.reject,.comment,.unstage,.skip){width:28px;padding:0;gap:0;font-size:0;flex:none}
    .change-head .actions .skip::before{content:"";width:16px;height:16px;background:currentColor;--skip-icon:url("data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'><path d='m5 5 7 7-7 7M19 5v14'/></svg>");-webkit-mask:var(--skip-icon) center/contain no-repeat;mask:var(--skip-icon) center/contain no-repeat}
    .change-head .source-toggle{width:28px;padding:0;justify-content:center;font-size:0}
    .change-head .source-toggle::before{content:"";width:16px;height:16px;background:currentColor;-webkit-mask:var(--icon-source) center/contain no-repeat;mask:var(--icon-source) center/contain no-repeat}
    :root[data-papilot-phone] .change-head .actions button:is(.accept,.reject,.comment,.unstage,.skip){width:44px;flex:1 1 auto}
    :root[data-papilot-phone] .change-head .actions button:is(.accept,.reject,.comment,.unstage,.skip)::before{width:18px;height:18px}
    /* Reserve the outer tools' row when there is too little room. Keep
       progress, navigation and explicit batch-action labels; drop only the
       redundant batch count first, then stack cleanly to a second row. */
    .bar{container:review-bar/inline-size;height:auto;gap:8px}
    /* The host's compile button already shows build activity. Keep the phase
       available to screen readers without pushing decisions into another row. */
    :root[data-papilot-build-indicator] .bar .status[data-state="building"]{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip-path:inset(50%)}
    .bar .batch-decisions{gap:2px}
    .bar :is(.accept-all,.reject-all){flex-shrink:0;white-space:nowrap;border-color:transparent;background:transparent;padding:0 8px;gap:5px}
    .bar :is(.accept-all,.reject-all)::before{width:14px;height:14px;forced-color-adjust:none}
    .bar .accept-all:hover:not(:disabled){background:var(--green-soft);border-color:transparent}
    .bar .reject-all:hover:not(:disabled){background:var(--red-soft);border-color:transparent}
    :root[data-papilot-compact-batch] .bar .batch-count{display:none}
    :root[data-papilot-compact-batch] .bar :is(.accept-all,.reject-all){padding:0 7px}
    :root[data-papilot-compact-batch] .bar .bar-end{gap:6px}
    :root[data-papilot-compact-nav] .bar{gap:6px;padding-left:calc(var(--papilot-lead,0px) + 6px)}
    :root[data-papilot-compact-nav] .bar .change-nav-full{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap}
    :root[data-papilot-compact-nav] .bar .change-nav-short{display:inline}
    :root[data-papilot-toolbar-stacked] .bar{padding:calc(var(--papilot-bar-height,44px) + var(--papilot-find-height,0px) + 4px) 8px 4px;min-height:calc(var(--papilot-bar-height,44px) + var(--papilot-find-height,0px) + 44px);margin-bottom:0;background:linear-gradient(to bottom,transparent calc(var(--papilot-bar-height,44px) - 1px),var(--line) calc(var(--papilot-bar-height,44px) - 1px),var(--line) var(--papilot-bar-height,44px),transparent var(--papilot-bar-height,44px)),var(--bg)}
    :root[data-papilot-toolbar-stacked] .bar .bar-end{margin-left:auto}
    /* Full pages use the manuscript's fit and margins while sharing the single top toolbar
       and keeping the right-edge change-map scrollbar accessible without covering card controls. */
    :root[data-papilot-reader] .change-map{right:4px}
    :root[data-papilot-reader] .change.inline .change-head{padding-right:22px}
    :root[data-papilot-reader] .paper-column[data-column="0"] .change.inline .change-head{padding-right:4px}
    :root[data-papilot-reader] .change.inline .side::after{right:22px}
    :root[data-papilot-reader] .paper-column .change.inline .side::after,:root[data-papilot-reader] .paper[data-cropped] .change.inline .side::after{right:auto}
    :root[data-papilot-reader][data-papilot-phone] .change.inline .change-head{padding-right:16px}
    :root[data-papilot-reader] .review-body>#paper{--paper-top:20px;padding:20px 0 56px}
    :root[data-papilot-reader] .paper-page{margin-bottom:20px}
    :root[data-papilot-reader] .paper{--pdf-crop-scale:1;--pdf-crop-shift:0}
    :root[data-papilot-reader][data-papilot-phone] .review-body>#paper{--paper-top:10px;padding:10px 0 132px}
    :root[data-papilot-reader][data-papilot-phone] .paper-page{margin-bottom:10px}
    @container review-bar (max-width:340px){.bar .batch-count{display:none}.bar :is(.accept-all,.reject-all){padding:0 7px}.bar .bar-end{gap:4px}}
  `;
  syncAppearance(window.document.documentElement, doc.documentElement);
  style.textContent += taskCommitStyles + memoryNudgeStyles;
  doc.head.append(style);
}

// Phones read the text block rather than the page. Measure the text layer's
// shared left and right edges across all strips and crop the page margins
// (used only by the narrow-screen strip rule above).
function cropMargins(doc: Document) {
  let min = 1, max = 0;
  for (const strip of doc.querySelectorAll<HTMLElement>('.pdf-strip')) {
    if (strip.dataset.pageWidth !== undefined) continue;
    // The renderer knows these edges before any text is laid out. Reading
    // them also includes the compact text layers outside the viewport.
    if (strip.dataset.textLeft !== undefined && strip.dataset.textRight !== undefined) {
      min = Math.min(min, Number(strip.dataset.textLeft)); max = Math.max(max, Number(strip.dataset.textRight)); continue;
    }
    // Older engines do not expose normalized edges.
    const box = strip.getBoundingClientRect(); if (!box.width) continue;
    for (const line of strip.querySelectorAll('.pdf-text-line')) {
      const first = line.firstElementChild?.getBoundingClientRect(), last = line.lastElementChild?.getBoundingClientRect();
      if (!first?.width || !last?.width) continue;
      min = Math.min(min, (first.left - box.left) / box.width); max = Math.max(max, (last.right - box.left) / box.width);
    }
  }
  const root = doc.documentElement.style, span = max - min + 0.04;
  if (max <= min || span >= 0.95) { root.removeProperty('--pdf-crop-scale'); root.removeProperty('--pdf-crop-shift'); return; }
  root.setProperty('--pdf-crop-scale', (1 / span).toFixed(4)); root.setProperty('--pdf-crop-shift', Math.max(0, min - 0.02).toFixed(4));
}

// The desktop app moves its window from the toolbar row. Over the changes the
// row's middle is the viewer's own bar, inside the iframe, where app-region has
// no effect. The host bar on top drags instead, with a no-drag hole over each
// control of the viewer's bar, so its buttons still take clicks.
const BAR_CONTROLS = 'button,a,input,select,textarea,[role="slider"],[role="combobox"]';
type DragHole = { left: number; top: number; width: number; height: number };
function useDragHoles(host: RefObject<HTMLElement | null>, frame: RefObject<HTMLIFrameElement | null>, doc: Document | null, ready: boolean, readingPdf: boolean) {
  const [holes, setHoles] = useState<DragHole[]>([]);
  useEffect(() => {
    const area = host.current, box = frame.current, bar = doc?.querySelector<HTMLElement>('.bar'), view = doc?.defaultView;
    if (!desktopWindow || !area || !box || !bar || !view) { setHoles([]); return; }
    let pending = 0;
    const measure = () => {
      pending = 0;
      if (!area.isConnected || !box.isConnected) return;
      const outer = area.getBoundingClientRect(), inner = box.getBoundingClientRect();
      const x = inner.left - outer.left, y = inner.top - outer.top, next: DragHole[] = [];
      for (const control of bar.querySelectorAll(BAR_CONTROLS)) {
        const r = control.getBoundingClientRect();
        const left = Math.max(0, Math.floor(x + r.left)), right = Math.min(outer.width, Math.ceil(x + r.right));
        const top = Math.max(0, Math.floor(y + r.top)), bottom = Math.min(outer.height, Math.ceil(y + r.bottom));
        if (right > left && bottom > top) next.push({ left, top, width: right - left, height: bottom - top });
      }
      setHoles(previous => JSON.stringify(previous) === JSON.stringify(next) ? previous : next);
    };
    const schedule = () => { pending ||= requestAnimationFrame(measure); };
    // Each document measures its own elements.
    const outside = new ResizeObserver(schedule), inside = new view.ResizeObserver(schedule);
    outside.observe(area); outside.observe(box);
    const observe = () => { inside.disconnect(); for (const element of [bar, ...bar.querySelectorAll('*')]) inside.observe(element); schedule(); };
    const changes = new MutationObserver(observe);
    changes.observe(bar, { childList: true, subtree: true, attributes: true });
    observe();
    return () => { cancelAnimationFrame(pending); outside.disconnect(); inside.disconnect(); changes.disconnect(); };
  }, [doc, ready, readingPdf]);
  return holes;
}


// The iframe can finish loading an HTTP error or an empty document. Wait for the
// actual viewer, keep watching slow startup, and let the user retry safely.
// completion is the next step shown in the viewer's card once every change is decided.
// Without a task the frame shows the paper's uncommitted changes (changesOf),
// and the viewer's own waiting message shows while they are compared.
// onCurrentChange follows the viewer's current change; sources asks the
// viewer for the change at a line of a file.
export interface ReviewSources { select: (file: string, line: number) => void; saved: (state: unknown, file: string, line: number) => void; decide: (round: number, changes: string[], action: string) => void }
export function ReviewFrame({ task, changesOf, tools, lead, completion, onComment, onDecided, onReadyChange, keepPdf, suspended = false, onCurrentChange, sources, onOpenSource, onRetryComparison, retryBusy, onChanges }: { task?: Task; changesOf?: string; tools?: ReactNode; lead?: ReactNode; completion?: ReactNode; onComment?: () => void; onDecided?: () => void; onReadyChange?: (ready: boolean, round?: number) => void; keepPdf?: boolean; suspended?: boolean;
  onCurrentChange?: (change: CurrentChange) => void; sources?: Ref<ReviewSources>;
  /** Opens a change's source in the workspace's editor. */
  onOpenSource?: (request: OpenSource) => boolean;
  /** Rebuilds the task's PDF comparison when requested from the viewer. */
  onRetryComparison?: () => void;
  /** Disables viewer-triggered comparison retries while the task cannot publish. */
  retryBusy?: boolean;
  /** The changes the viewer reviews, and their decisions, whenever they change. */
  onChanges?: (changes: ReviewChanges) => void }) {
  const draft = useReviewDraft(task?.id || '');
  const quoteFocus = draft.reveal && !draft.reveal.note.chat ? draft.reveal : undefined;
  const shortcuts = useShortcuts();
  const expandedEffects = useIndirectChanges();
  useEffect(loadIndirectChanges, []);
  const [fullPaper, setFullPaper] = useState(false), [paperPending, setPaperPending] = useState(false);
  const [frameMarkdown, setFrameMarkdown] = useState(false);
  const markdownReview = Boolean((task?.document && /\.(?:md|markdown)$/i.test(task.document)) || frameMarkdown);
  const noteLinks = useNoteResults(), linksRef = useRef(noteLinks); linksRef.current = noteLinks;
  // Current changes open in the usual review; only older results need history.
  const linkedRound = quoteFocus?.note.round ?? (task && noteLinks?.focus?.historical ? noteLinks.focus.change.round : undefined);
  const linkedChange = quoteFocus?.note.stop ?? (linkedRound === task?.review?.round ? noteLinks?.focus?.change.stop : undefined);
  const focusSequence = quoteFocus ? `quote:${quoteFocus.sequence}` : undefined;
  const [document, setDocument] = useState<Document | null>(null);
  const [reader, setReader] = useState<PdfReaderState | null>(null);
  const [findOpen, setFindOpen] = useState(false), [query, setQuery] = useState('');
  const findInput = useRef<HTMLInputElement>(null);
  const currentFind = useRef({ open: findOpen, query }); currentFind.current = { open: findOpen, query };
  const place = task ? 'task-pdf:' + task.id : changesOf ? 'changes-pdf:' + changesOf : undefined;
  const [crop, setCrop] = useState<PdfCrop>(() => readPdfCrop(place));
  const cropRef = useRef(crop); cropRef.current = crop;
  useEffect(() => { setCrop(readPdfCrop(place)); }, [place]);
  const [cropping, setCropping] = useState(false);
  const anchorControls = useRef<PdfAnchorsHandle>(null), railControls = useRef<PdfToolRailHandle>(null);
  const readingPdf = fullPaper;
  // While the round's comparison renders again, PDF controls that were shown
  // keep their place, disabled, so the toolbar does not change rows.
  const [keptControls, setKeptControls] = useState(false);
  useEffect(() => {
    if (readingPdf) setKeptControls(true);
    else if (!paperPending) setKeptControls(false);
  }, [readingPdf, paperPending]);
  const pdfControls = !suspended && (readingPdf || (paperPending && keptControls));
  const readerCommand = (detail: PdfReaderCommand) => document?.defaultView?.dispatchEvent(new CustomEvent(PDF_READER_COMMAND, { detail }));
  const closeFind = () => { setFindOpen(false); setQuery(''); readerCommand({ type: 'closeFind' }); };
  useEffect(() => { if (!readingPdf) { setFindOpen(false); setQuery(''); setCropping(false); } }, [readingPdf]);
  const [phase, setPhase] = useState<'loading' | 'ready' | 'slow' | 'error'>('loading');
  const [paperError, setPaperError] = useState(false);
  const ready = phase === 'ready';
  const shortcutsRef = useRef(shortcuts); shortcutsRef.current = shortcuts;
  useEffect(() => {
    if (!readingPdf || !ready) return;
    trackFindScope(viewport.current?.ownerDocument ?? window.document);
    let focusFrame: number | undefined;
    const rememberFrame = () => markFindRegion(viewport.current);
    const key = (event: KeyboardEvent) => {
      if (suspendedRef.current || event.defaultPrevented || !frame.current?.clientHeight) return;
      const inFrame = event.currentTarget === document?.defaultView;
      if (event.metaKey || event.ctrlKey) {
        // Only find: Ctrl/⌘ +/−/0 stay with the window zoom.
        if (isFindShortcut(event) && (inFrame || pdfOwnsFind(viewport.current, event))) { event.preventDefault(); if (findInput.current) findInput.current.select(); else setFindOpen(true); }
        return;
      }
      if (event.repeat || event.isComposing || event.keyCode === 229 || event.altKey || !anchorControls.current) return;
      const target = event.target as Element | null;
      if (target?.closest('input,textarea,select,[contenteditable]:not([contenteditable="false"]),[role="textbox"],[role="combobox"],[role="dialog"],[role="menu"],[role="listbox"]')) return;
      if (!inFrame && !viewport.current?.contains(window.document.activeElement)) return;
      if ([window.document, document].some(d => d?.querySelector('dialog[open],[aria-modal="true"],[popover]:popover-open:not(.rail-tip)'))) return;
      if (shortcutAction(event, shortcutsRef.current)) return;
      const lower = event.key.toLowerCase();
      if (lower === 'b') {
        event.preventDefault(); railControls.current?.expand();
        if (event.shiftKey) anchorControls.current.add();
        else focusFrame = requestAnimationFrame(() => anchorControls.current?.focus());
      } else if (!event.shiftKey && (lower === '[' || lower === ']')) {
        event.preventDefault(); anchorControls.current.travel(lower === '[' ? -1 : 1);
      }
    };
    window.addEventListener('keydown', key); document?.defaultView?.addEventListener('keydown', key);
    document?.addEventListener('pointerdown', rememberFrame, true);
    document?.addEventListener('focusin', rememberFrame, true);
    return () => {
      window.removeEventListener('keydown', key); document?.defaultView?.removeEventListener('keydown', key);
      document?.removeEventListener('pointerdown', rememberFrame, true);
      document?.removeEventListener('focusin', rememberFrame, true);
      if (focusFrame !== undefined) cancelAnimationFrame(focusFrame);
    };
  }, [document, readingPdf, ready]);
  useEffect(() => {
    setReader(null);
    const target = document?.defaultView;
    if (!target) return;
    let active = false;
    const update = (event: Event) => {
      const next = (event as CustomEvent<PdfReaderState | null>).detail, starting = Boolean(next) && !active;
      active = Boolean(next); setReader(next);
      if (starting && isCropped(cropRef.current)) target.dispatchEvent(new CustomEvent(PDF_READER_COMMAND, { detail: { type: 'crop', crop: cropRef.current } }));
      // A new round or compilation pass replaces the search controller while
      // the host's search field stays open. Replay its query once per reader.
      const find = currentFind.current;
      if (starting && find.open && find.query) target.dispatchEvent(new CustomEvent(PDF_READER_COMMAND, { detail: { type: 'find', query: find.query, again: false, previous: false } }));
    };
    target.addEventListener(PDF_READER_STATE, update);
    target.dispatchEvent(new CustomEvent(PDF_READER_COMMAND, { detail: { type: 'state' } }));
    return () => target.removeEventListener(PDF_READER_STATE, update);
  }, [document]);
  useEffect(() => {
    if (readingPdf && reader) readerCommand({ type: 'crop', crop });
  }, [document, readingPdf, Boolean(reader), crop]);
  const [railSlot, setRailSlot] = useState<HTMLDivElement | null>(null);
  const frame = useRef<HTMLIFrameElement>(null), viewport = useRef<HTMLDivElement>(null);
  const suspendedRef = useRef(suspended); suspendedRef.current = suspended;
  const readyRef = useRef(ready); readyRef.current = ready;
  const following = useRef(onCurrentChange); following.current = onCurrentChange;
  const opening = useRef(onOpenSource); opening.current = onOpenSource;
  const retrying = useRef(onRetryComparison); retrying.current = onRetryComparison;
  const retryBusyRef = useRef(Boolean(retryBusy)); retryBusyRef.current = Boolean(retryBusy);
  const keepPdfRef = useRef(Boolean(keepPdf)); keepPdfRef.current = Boolean(keepPdf);
  const changing = useRef(onChanges); changing.current = onChanges;
  useEffect(() => {
    const view = document?.defaultView;
    if (!view) return;
    const current = (event: Event) => { if (!suspendedRef.current) following.current?.((event as CustomEvent<CurrentChange>).detail); };
    // Cancelling the viewer's request keeps it from editing the lines itself.
    const open = (event: Event) => { if (!suspendedRef.current && opening.current?.((event as CustomEvent<OpenSource>).detail)) event.preventDefault(); };
    const retry = (event: Event) => {
      if (suspendedRef.current || !retrying.current) return;
      event.preventDefault();
      if (!retryBusyRef.current) retrying.current();
    };
    const changed = (event: Event) => changing.current?.((event as CustomEvent<ReviewChanges>).detail);
    const reviewAction = () => { if (task?.id) setReviewSubScope(task.id, { kind: 'review' }); };
    view.addEventListener(CURRENT_CHANGE_EVENT, current);
    view.addEventListener(OPEN_SOURCE_EVENT, open);
    view.addEventListener(RETRY_COMPARISON_EVENT, retry);
    view.addEventListener(REVIEW_CHANGES_EVENT, changed);
    view.addEventListener(REVIEW_ACTION_EVENT, reviewAction);
    return () => { view.removeEventListener(CURRENT_CHANGE_EVENT, current); view.removeEventListener(OPEN_SOURCE_EVENT, open); view.removeEventListener(RETRY_COMPARISON_EVENT, retry); view.removeEventListener(REVIEW_CHANGES_EVENT, changed); view.removeEventListener(REVIEW_ACTION_EVENT, reviewAction); };
  }, [document, task?.id]);
  useEffect(() => {
    if (!document || suspended) return;
    return registerReviewFrame({
      doc: document,
      mode: task ? 'review' : 'changes',
      taskId: task?.id,
      projectId: changesOf,
      ready: () => !suspendedRef.current && readyRef.current && Boolean(document.body),
      dispatchUndo: () => {
        if (suspendedRef.current || !readyRef.current || !document.body) return 'blocked';
        if (viewport.current?.querySelector('.note-options[aria-busy="true"]') || document.querySelector('.note-options[aria-busy="true"]')) return 'blocked';
        document.defaultView?.dispatchEvent(new Event(UNDO_EVENT));
        return 'handled';
      },
    });
  }, [document, task?.id, changesOf, suspended]);
  useEffect(() => {
    if (!document) return;
    if (onRetryComparison) document.documentElement.dataset.papilotRetry = retryBusy ? 'busy' : '1';
    else delete document.documentElement.dataset.papilotRetry;
  }, [document, Boolean(onRetryComparison), Boolean(retryBusy)]);
  useEffect(() => {
    if (!document) return;
    if (onOpenSource) document.documentElement.dataset.papilotSource = '1';
    else delete document.documentElement.dataset.papilotSource;
  }, [document, Boolean(onOpenSource)]);
  useImperativeHandle(sources, () => ({
    select: (file, line) => document?.defaultView?.dispatchEvent(new CustomEvent(SELECT_SOURCE_EVENT, { detail: { file, line } })),
    saved: (state, file, line) => document?.defaultView?.dispatchEvent(new CustomEvent<SourceSaved>(SOURCE_SAVED_EVENT, { detail: { state: state as SourceSaved['state'], file, line } })),
    decide: (round, changes, action) => document?.defaultView?.dispatchEvent(new CustomEvent<DecideChange>(DECIDE_EVENT, { detail: { round, changes, action } })),
  }), [document]);
  const toolbar = useRef<HTMLDivElement>(null), leading = useRef<HTMLDivElement>(null), hostBar = useRef<HTMLDivElement>(null);
  const [reserve, setReserve] = useState(0), [leadWidth, setLeadWidth] = useState(0);
  const decided = useRef(onDecided); decided.current = onDecided;
  const observer = useRef<MutationObserver | null>(null);
  const cropper = useRef<MutationObserver | null>(null);
  const cropPending = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const [attempt, setAttempt] = useState(0);
  const [displayedRound, setDisplayedRound] = useState<number>();
  // A new language reloads the viewer in that language.
  const shown = useLanguage().language;
  useEffect(() => {
    if (document && frame.current) return installReviewScroll(frame.current, document);
  }, [document]);
  useEffect(() => { if (document) return connectWorkspaceKeys(document); }, [document]);
  useEffect(() => {
    if (!document) return;
    document.documentElement.toggleAttribute('data-papilot-inactive', suspended);
    return () => { document.documentElement.removeAttribute('data-papilot-inactive'); };
  }, [document, suspended]);
  useEffect(() => {
    const view = document?.defaultView;
    if (!view) return;
    view.dispatchEvent(new CustomEvent(SHORTCUT_EVENT, { detail: shortcuts }));
  }, [document, shortcuts]);
  useEffect(() => {
    document?.defaultView?.dispatchEvent(new CustomEvent(EFFECTS_EVENT, { detail: expandedEffects }));
  }, [document, expandedEffects]);
  useEffect(() => {
    // Manuscript comparisons have their own build. Hide the duplicate phase
    // only while the task's host toolbar is showing its compilation spinner.
    document?.documentElement.toggleAttribute('data-papilot-build-indicator', task?.status === 'building');
  }, [document, task?.status]);
  // The review marks when its round is shown in the whole paper, or as a Markdown page.
  useEffect(() => {
    if (!document) { setFullPaper(false); setPaperPending(false); setFrameMarkdown(false); return; }
    const root = document.documentElement, update = () => {
      setFullPaper(root.dataset.fullPaper === 'available');
      setPaperPending(root.dataset.fullPaper === 'pending');
      setFrameMarkdown(root.dataset.markdownReview === '1');
    };
    update();
    const watcher = new MutationObserver(update);
    watcher.observe(root, { attributes: true, attributeFilter: ['data-full-paper', 'data-markdown-review'] });
    return () => watcher.disconnect();
  }, [document]);
  useEffect(() => {
    const view = document?.defaultView;
    if (!view) return;
    const open = (event: Event) => { event.preventDefault(); window.dispatchEvent(new Event('papilot:open-shortcuts')); };
    view.addEventListener('papilot:review:help', open);
    return () => view.removeEventListener('papilot:review:help', open);
  }, [document]);
  const taskBuilding = Boolean(task && (task.status === 'building' || task.pendingBuild || task.review?.state === 'building'));
  useEffect(() => {
    setPhase('loading'); setPaperError(false); setDisplayedRound(undefined);
    return () => { observer.current?.disconnect(); cropper.current?.disconnect(); clearTimeout(cropPending.current); };
  }, [attempt, shown, linkedRound, focusSequence]);
  useEffect(() => {
    if (phase === 'slow' && taskBuilding) { setPhase('loading'); return; }
    if (phase !== 'loading' || taskBuilding) return;
    const timer = setTimeout(() => setPhase(value => value === 'loading' ? 'slow' : value), 15000);
    return () => clearTimeout(timer);
  }, [phase, taskBuilding]);
  useEffect(() => {
    const element = toolbar.current; if (!element) return;
    const observer = new ResizeObserver(() => setReserve(Math.ceil(element.offsetWidth)));
    observer.observe(element); return () => observer.disconnect();
  }, [Boolean(tools), pdfControls]);
  useEffect(() => {
    const element = leading.current; if (!element) { setLeadWidth(0); return; }
    const observer = new ResizeObserver(() => setLeadWidth(Math.ceil(element.offsetWidth)));
    observer.observe(element); return () => observer.disconnect();
  }, [Boolean(lead || pdfControls || noteLinks?.focus)]);
  useEffect(() => {
    if (!document || !frame.current || !hostBar.current) return;
    const root = document.documentElement, bar = document.querySelector<HTMLElement>('.bar');
    const phone = window.matchMedia('(max-width: 680px)');
    // React clears refs on unmount before this effect's cleanup runs, and a
    // resize can be delivered in between; keep the elements this effect measures.
    const box = frame.current, host = hostBar.current;
    const sync = () => {
      if (!box.isConnected || !host.isConnected) return;
      root.toggleAttribute('data-papilot-phone', phone.matches);
      root.toggleAttribute('data-papilot-reader', readingPdf);
      root.style.setProperty('--papilot-tools', `${reserve}px`);
      root.style.setProperty('--papilot-rail', `${phone.matches ? 0 : railSlot?.offsetWidth || 0}px`);
      const mobileRail = phone.matches ? railSlot?.querySelector<HTMLElement>('.pdf-rail') : null;
      root.style.setProperty('--papilot-bottom-rail', `${mobileRail && mobileRail.offsetHeight > 0 ? mobileRail.offsetHeight + 8 : 0}px`);
      root.style.setProperty('--papilot-lead', `${leadWidth}px`);
      const findHeight = host.querySelector<HTMLElement>('.pdf-find')?.offsetHeight || 0;
      const rowHeight = Math.max(phone.matches ? 42 : 44, host.offsetHeight - findHeight);
      root.style.setProperty('--papilot-bar-height', `${rowHeight}px`);
      root.style.setProperty('--papilot-find-height', `${findHeight}px`);
      const free = box.clientWidth - reserve - leadWidth;
      const undoWidth = bar?.querySelector<HTMLElement>('.ghost.undo')?.offsetWidth || 0;
      const statusEl = bar?.querySelector<HTMLElement>('.status');
      const statusWidth = statusEl && getComputedStyle(statusEl).clipPath === 'none' ? statusEl.offsetWidth : 0;
      const extraWidth = undoWidth + statusWidth;
      // Keep stacking independent of transient batch-button visibility so
      // starting a rebuild never jumps the toolbar between one and two rows.
      const stacked = free - extraWidth < (phone.matches ? 265 : changesOf ? 245 : 295);
      const available = (stacked ? box.clientWidth : free) - extraWidth;
      root.toggleAttribute('data-papilot-toolbar-stacked', stacked);
      root.toggleAttribute('data-papilot-compact-batch', available < (phone.matches ? 420 : changesOf ? 420 : 560));
      root.toggleAttribute('data-papilot-compact-nav', available < 410);
      host.toggleAttribute('data-toolbar-stacked', stacked);
      // Hidden controls (a collapsed group picker) measure 0px; size the viewer's buttons from a visible one.
      const button = [...toolbar.current?.querySelectorAll<HTMLElement>('.icon-button') ?? []].find(item => item.offsetWidth > 0);
      if (button) root.style.setProperty('--papilot-button-size', `${button.offsetWidth}px`);
      if (bar) {
        const barBottom = bar.offsetHeight + (stacked ? 0 : findHeight);
        root.style.setProperty('--papilot-review-bar-height', `${barBottom}px`);
        if (phone.matches) railSlot?.style.removeProperty('top');
        else railSlot?.style.setProperty('top', `${barBottom}px`);
      }
    };
    const observer = new ResizeObserver(sync);
    observer.observe(box); observer.observe(host);
    let barWatcher: MutationObserver | null = null;
    if (bar) {
      observer.observe(bar);
      barWatcher = new MutationObserver(sync);
      barWatcher.observe(bar, { childList: true, subtree: true });
    }
    let observedRail: HTMLElement | null = null;
    const watchRail = () => {
      const next = railSlot?.querySelector<HTMLElement>('.pdf-rail') || null;
      if (next !== observedRail) {
        if (observedRail) observer.unobserve(observedRail);
        observedRail = next;
        if (observedRail) observer.observe(observedRail);
      }
      sync();
    };
    let railWatcher: MutationObserver | null = null;
    if (railSlot) {
      observer.observe(railSlot);
      railWatcher = new MutationObserver(watchRail);
      railWatcher.observe(railSlot, { childList: true, subtree: true, attributes: true, attributeFilter: ['data-collapsed', 'data-suspended'] });
    }
    phone.addEventListener('change', sync); watchRail();
    return () => { observer.disconnect(); barWatcher?.disconnect(); railWatcher?.disconnect(); phone.removeEventListener('change', sync); };
  }, [reserve, leadWidth, document, ready, railSlot, readingPdf, findOpen, changesOf]);
  function loaded() {
    observer.current?.disconnect();
    try {
      const doc = frame.current?.contentDocument;
      if (!doc || (!doc.getElementById('root') && !doc.getElementById('paper'))) { setPhase('error'); return; }
      compactReviewFrame(doc, reserve, leadWidth, Boolean(changesOf));
      setDocument(doc);
      frame.current?.contentWindow?.addEventListener('papilot:review:decided', event => {
        if (frame.current?.contentDocument !== doc) return;
        decided.current?.();
        const links = linksRef.current, detail = (event as CustomEvent).detail;
        if (!links || !Array.isArray(detail?.noteReturns) || !detail.noteReturns.length) { links?.reload(); return; }
        links.confirmReturns(detail.noteReturns, frame.current);
      });
      // The viewer scrolls only its paper. Revealing or focusing something can
      // scroll its document or #root too, overflow hidden or not, which slides
      // the viewer's bar out from under our tools and the paper in; put them back.
      const root = doc.getElementById('root');
      doc.addEventListener('scroll', event => {
        const scrolled = event.target === doc ? doc.scrollingElement : event.target === root ? root : null;
        if (scrolled && (scrolled.scrollTop || scrolled.scrollLeft)) scrolled.scrollTo(0, 0);
      }, true);
      // Strips render after the viewer starts; re-measure the text edges when they change.
      clearTimeout(cropPending.current);
      cropper.current?.disconnect();
      cropper.current = new MutationObserver(records => {
        // Moving the current toolbar, adding notes and updating the minimap do
        // not change PDF text edges. Do not measure every glyph while scrolling.
        const contentChanged = records.some(record => record.type === 'attributes'
          ? (record.target as Element).matches('.pdf-strip img')
          : [...record.addedNodes, ...record.removedNodes].some(node => node.nodeType === 1 &&
            ((node as Element).matches('.pdf-strip,.pdf-text') || (node as Element).querySelector('.pdf-strip,.pdf-text'))));
        if (!contentChanged) return;
        clearTimeout(cropPending.current); cropPending.current = setTimeout(() => cropMargins(doc), 150);
      });
      cropper.current.observe(doc.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['src'] });
      const inspect = () => {
        const paper = doc.getElementById('paper');
        if (!paper) return;
        setDisplayedRound(Number(doc.documentElement.dataset.papilotRound) || undefined);
        if (!changesOf && keepPdfRef.current && !doc.querySelector('.review-mode') && paper.querySelector('.comparison-waiting[data-state="failed"]') && !paper.querySelector('.pdf-strip[data-strip-src],.pdf-strip img[src],.paper-page,.comparison-notice,.bib-entry')) {
          setPaperError(false); setPhase('error'); return;
        }
        // An inline edit/annotation error must not hide an otherwise usable
        // review. Only the viewer's unavailable-document states need fallback.
        const alert = paper.querySelector('.empty[role="alert"],.paper-status[role="alert"]');
        if (alert) {
          setPaperError(Boolean(alert.matches('.paper-status[role="alert"]') && alert.querySelector('button')));
          setPhase('error'); return;
        }
        setPaperError(false);
        if (changesOf || !paper.querySelector('.waiting,.paper-status[role="status"]')) { setPhase('ready'); if (!onReadyChange) observer.current?.disconnect(); }
        else setPhase(value => value === 'error' || value === 'ready' ? 'loading' : value);
      };
      observer.current = new MutationObserver(records => {
        const relevant = records.some(record => record.type === 'attributes'
          ? record.target === doc.documentElement || (record.target as Element).matches('.comparison-waiting,.pdf-strip img')
          : !(record.target as Element).closest?.('.pdf-text,.change-map'));
        if (relevant) inspect();
      });
      observer.current.observe(doc.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ['data-papilot-round', 'data-state', 'src'] });
      inspect();
      cropMargins(doc);
    } catch { setPhase('error'); }
  }
  useEffect(() => {
    if (!document) return;
    const root = window.document.documentElement;
    const sync = () => syncAppearance(root, document.documentElement);
    sync();
    const themeObserver = new MutationObserver(sync);
    themeObserver.observe(root, { attributes: true, attributeFilter: ['data-theme', 'style'] });
    return () => themeObserver.disconnect();
  }, [document]);
  // The viewer's cards for writing stay above the keyboard. The workspace fits
  // itself above the keyboard, but not while the page is zoomed; the cards
  // then shorten by the part of the viewer the keyboard covers.
  useEffect(() => {
    const viewport = window.visualViewport;
    if (!document || !viewport) return;
    const sync = () => {
      const box = frame.current?.getBoundingClientRect(); if (!box) return;
      document.documentElement.style.setProperty('--keyboard', `${Math.max(0, Math.round(box.bottom - viewport.offsetTop - viewport.height))}px`);
    };
    sync(); viewport.addEventListener('resize', sync); viewport.addEventListener('scroll', sync); window.addEventListener('resize', sync);
    return () => { viewport.removeEventListener('resize', sync); viewport.removeEventListener('scroll', sync); window.removeEventListener('resize', sync); };
  }, [document]);
  const readiness = useRef(onReadyChange); readiness.current = onReadyChange;
  useEffect(() => { onReadyChange?.(ready, displayedRound); }, [ready, displayedRound, onReadyChange]);
  useEffect(() => () => { readiness.current?.(false); }, []);
  const dragHoles = useDragHoles(hostBar, frame, document, ready, pdfControls);
  const [slot, setSlot] = useState<Element | null>(null);
  useEffect(() => {
    if (!document || !ready) { setSlot(null); return; }
    const find = () => setSlot(document.querySelector('.review-complete-actions'));
    find();
    const watch = new MutationObserver(find);
    watch.observe(document.body, { childList: true, subtree: true });
    return () => watch.disconnect();
  }, [document, ready]);
  // The card with Papilot's next step stays at the top of the review while the
  // author reads on, and lifts with a shadow once the paper scrolls under it.
  useEffect(() => {
    const paper = document?.getElementById('paper'), root = document?.documentElement;
    if (!paper || !root || !slot) return;
    const sync = () => root.toggleAttribute('data-papilot-scrolled', paper.scrollTop > 0);
    sync(); paper.addEventListener('scroll', sync, { passive: true });
    return () => { paper.removeEventListener('scroll', sync); root.removeAttribute('data-papilot-scrolled'); };
  }, [document, slot]);
  const hasRail = Boolean(task && onComment && !markdownReview);
  const findTool = (className: string) => <PdfFindButton className={className} open={findOpen} disabled={!readingPdf} onClick={() => findOpen ? closeFind() : setFindOpen(true)}/>;
  const cropTool = (className: string) => <button type="button" className={className + ' pdf-crop-toggle' + (isCropped(crop) ? ' active' : '')} aria-label={t('Crop margins')} title={t('Crop margins')} aria-haspopup="dialog" disabled={!readingPdf || !reader?.pdf} onClick={() => setCropping(true)}><Icon name="crop" size={16}/></button>;
  const anchorTools = pdfControls && place ? <PdfAnchors key={place} ref={anchorControls} place={place} pages={readingPdf ? reader?.pages || 0 : 0} ready={readingPdf && Boolean(reader?.capture)} title={reader?.outline[reader?.section ?? -1]?.title}
    prepare={() => {}} capture={async () => reader?.capture?.() ?? null}
    jump={target => { readerCommand({ type: 'jump', page: target.page, left: target.left, top: target.top }); document?.defaultView?.focus(); }}/> : null;
  return <div ref={viewport} data-undo-scope={task ? 'review' : changesOf ? 'changes' : undefined} data-undo-task={task?.id} data-undo-project={changesOf} className={'review-viewport' + (ready ? '' : ' review-pending') + (keepPdf ? ' keeps-pdf' : '')} aria-busy={!ready} aria-hidden={!ready && keepPdf && phase === 'loading' ? true : undefined}>
    <iframe ref={frame} key={`${attempt}:${shown}:${linkedRound || ''}:${focusSequence || ''}`} title={task ? (markdownReview ? t('{title} change review', { title: task.title }) : t('{title} PDF change review', { title: task.title })) : (markdownReview ? t('Uncommitted changes') : t('Uncommitted changes in the PDF'))} src={task ? reviewUrl(task, linkedRound, linkedChange) : changesUrl(changesOf!)} onLoad={loaded} onError={() => setPhase('error')} className="review-frame" aria-hidden={!ready} tabIndex={ready ? 0 : -1}/>
    {task && ready && <ReviewNoteConnections doc={document} round={linkedRound || task.review?.round || 0}/>}
    {task && ready && <NoteLinkError/>}
    <div ref={hostBar} className={'review-host-bar' + (pdfControls ? ' pdf-toolbar' : '')} role={pdfControls ? 'toolbar' : undefined} aria-label={pdfControls ? t('PDF controls') : undefined}>
      {(lead || pdfControls) && <div ref={leading} className="review-lead">{lead}{pdfControls && <PdfContents outline={readingPdf ? reader?.outline || [] : []} section={reader?.section ?? -1} ready={readingPdf && Boolean(reader)} onSelect={item => readerCommand({ type: 'outline', index: reader!.outline.indexOf(item) })}/>}</div>}
      <div ref={toolbar} className="review-tools">
        {pdfControls && <PdfPageControls page={readingPdf ? reader?.page || 1 : 1} pages={readingPdf ? reader?.pages || 0 : 0} zoom={reader?.zoom || { value: 'page-width', scale: 1 }} preparing={reader?.preparing} onPage={page => readerCommand({ type: 'page', page })} onZoom={value => readerCommand({ type: 'zoom', value })} onZoomBy={factor => readerCommand({ type: 'zoomBy', factor })}/>}
        {pdfControls && !hasRail && <>{findTool('icon-button')}{cropTool('icon-button')}</>}
        {hasRail && <ReviewNotes railSlot={railSlot} railController={railControls} readingTools={pdfControls ? findTool('rail-tool') : undefined} endTools={pdfControls ? cropTool('rail-tool') : undefined} anchors={anchorTools} compactReadingTools={pdfControls && !anchorTools ? findTool('icon-button') : undefined} compactEndTools={pdfControls && !anchorTools ? cropTool('icon-button') : undefined} doc={ready && !noteLinks?.preview ? document : null} task={task!} onComment={onComment!}/>}
        {tools}
      </div>
      {readingPdf && findOpen && <PdfFind inputRef={findInput} query={query} matches={reader?.find || { current: 0, total: 0 }} notFound={reader?.find?.notFound || false} onQuery={value => { setQuery(value); readerCommand({ type: 'find', query: value, again: false, previous: false }); }} onNext={previous => readerCommand({ type: 'find', query, again: true, previous })} onClose={closeFind}/>}
      {dragHoles.map((hole, index) => <span key={index} className="review-bar-hole" style={hole}/>)}
    </div>
    {hasRail && <div ref={setRailSlot} data-undo-scope="draft" data-undo-task={task!.id} className="review-marking-rail"/>}
    {/* Root and engine/ ship separate pdfjs-dist copies with identical runtime PDFDocumentProxy objects. */}
    {cropping && reader?.pdf && <PdfCropDialog document={reader.pdf as unknown as ComponentProps<typeof PdfCropDialog>['document']} page={reader.page || 1} crop={crop} onApply={next => { setCrop(next); savePdfCrop(place, next); readerCommand({ type: 'crop', crop: next }); }} onClose={() => {
      setCropping(false);
      const buttons = viewport.current?.querySelectorAll<HTMLButtonElement>('.pdf-crop-toggle');
      [...buttons || []].find(button => button.getClientRects().length)?.focus({ preventScroll: true });
    }}/>}
    {slot && completion ? createPortal(completion, slot) : null}
    {!ready && (!keepPdf || phase !== 'loading') && <div className="review-loading"><p role={phase === 'error' ? 'alert' : 'status'}>{markdownReview ? (phase === 'error' ? t('The review could not be loaded.') : phase === 'slow' ? t('The review is taking longer than expected.') : t('Loading…')) : phase === 'error' ? t('The PDF review could not be loaded.') : phase === 'slow' ? t('The PDF review is taking longer than expected.') : t('Loading PDF review…')}</p>{paperError && <button className="button secondary" onClick={() => document?.querySelector<HTMLButtonElement>('.paper-status[role="alert"] button')?.click()}>{t('Changes')}</button>}{phase !== 'loading' && <button className="button secondary" onClick={() => { setPhase('loading'); setAttempt(value => value + 1); }}>{t('Reload review')}</button>}</div>}
  </div>;
}
