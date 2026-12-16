import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { NoteResult } from '../shared.ts';
import { InlineNoteBar, useNoteResults } from './note-results.tsx';
import { t } from './i18n.ts';

type ChipSlot = {
  unit: string;
  units: string[];
  slot: HTMLElement;
  notes: NoteResult[];
};

type Place = {
  element: HTMLElement;
  slot: HTMLElement | null;
  activeNoteSlot: HTMLElement;
  chipSlots: ChipSlot[];
  unlinkedNotes: NoteResult[];
  notes: NoteResult[];
  activeUnit: string | null;
  cardState: string;
  isCurrent: boolean;
  stop: number;
  round: number;
};

type ComparePlace = {
  element: HTMLElement;
  toggleSlot: HTMLElement | null;
  panelSlot: HTMLElement | null;
  notes: NoteResult[];
  stop: number;
  round: number;
};

export function ReviewNoteConnections({ doc, round }: { doc: Document | null; round: number }) {
  const links = useNoteResults(), latest = useRef(links); latest.current = links;
  const roundRef = useRef(round); roundRef.current = round;
  const scanRef = useRef<() => void>(() => {});
  const [places, setPlaces] = useState<Place[]>([]);
  const [comparePlaces, setComparePlaces] = useState<ComparePlace[]>([]);
  const [collapsedCompare, setCollapsedCompare] = useState<Record<string, boolean>>({});
  const jumped = useRef<{ doc: Document; sequence: number } | null>(null);

  useEffect(() => {
    if (!doc) return;
    setCollapsedCompare({});
    const slots = new Map<HTMLElement, { slot: HTMLElement; activeNoteSlot: HTMLElement }>();
    const chipHosts = new Map<HTMLElement, { slot: HTMLElement; origTitle: string }>();
    const compareHosts = new Map<HTMLElement, { toggleSlot: HTMLElement; panelSlot: HTMLElement; bar: HTMLElement; origTitle: string; origAriaLabel: string | null }>();
    const releaseChip = (chip: HTMLElement) => {
      const hosted = chipHosts.get(chip);
      if (!hosted) return;
      hosted.slot.remove();
      delete chip.dataset.papilotAnnotated;
      chip.title = hosted.origTitle;
      chipHosts.delete(chip);
    };
    const releaseCompare = (element: HTMLElement) => {
      const hosted = compareHosts.get(element);
      if (!hosted) return;
      hosted.toggleSlot.remove();
      hosted.panelSlot.remove();
      delete element.dataset.papilotHasNotes;
      hosted.bar.title = hosted.origTitle;
      if (hosted.origAriaLabel === null) hosted.bar.removeAttribute('aria-label');
      else hosted.bar.setAttribute('aria-label', hosted.origAriaLabel);
      compareHosts.delete(element);
    };
    const scan = () => {
      const currentNotes = latest.current?.notes ?? [];
      const shown = Number(doc.documentElement.dataset.papilotRound) || roundRef.current;
      const next: Place[] = [];
      const nextCompare: ComparePlace[] = [];
      const activeChips = new Set<HTMLElement>();
      for (const element of doc.querySelectorAll<HTMLElement>('.change[data-stop]')) {
        const stop = Number(element.dataset.stop), units = element.dataset.units?.split(' ');
        const activeUnit = element.dataset.activeUnit || null;
        const cardState = element.dataset.state || 'pending';
        const isCurrent = element.classList.contains('current');
        const notes = currentNotes.filter(note =>
          note.changes.some(change => change.round === shown && (units ? change.units.some(id => units.includes(id)) : change.stop === stop)),
        );
        const header = element.querySelector<HTMLElement>('.change-head');
        if (!notes.length || !header) continue;
        let pair = slots.get(element);
        if (!pair) {
          const slot = doc.createElement('span'), activeNoteSlot = doc.createElement('div');
          slot.className = 'papilot-note-links'; activeNoteSlot.className = 'papilot-unit-notes';
          pair = { slot, activeNoteSlot }; slots.set(element, pair);
        }
        // On multi-edit cards, annotate the engine's unified .unit-chip buttons
        // directly so there is strictly ONE selector in the header and zero hidden edits.
        const chips = [...header.querySelectorAll<HTMLElement>('.unit-chip[data-unit]')];
        const chipSlots: ChipSlot[] = [];
        const coveredNoteKeys = new Set<string>();
        for (const chip of chips) {
          const unitId = chip.dataset.unit!;
          const chipUnits = chip.dataset.units?.split(' ').filter(Boolean) ?? [unitId];
          const matching = notes.filter(note =>
            note.changes.some(change => change.round === shown && change.units.some(id => chipUnits.includes(id))),
          );
          if (!matching.length) continue;
          activeChips.add(chip);
          let hosted = chipHosts.get(chip);
          if (!hosted) {
            const labelSlot = doc.createElement('span');
            labelSlot.className = 'papilot-chip-note';
            hosted = { slot: labelSlot, origTitle: chip.title };
            chipHosts.set(chip, hosted);
          }
          if (hosted.slot.parentElement !== chip) chip.append(hosted.slot);
          chip.dataset.papilotAnnotated = 'true';
          const noteTip = matching.map(n => `#${n.index + 1}: ${n.note.comment}`).join(' · ');
          chip.title = noteTip;
          for (const n of matching) coveredNoteKeys.add(n.key);
          chipSlots.push({ unit: unitId, units: chipUnits, slot: hosted.slot, notes: matching });
        }
        const unlinkedNotes = notes.filter(note => !coveredNoteKeys.has(note.key));
        if (unlinkedNotes.length) {
          if (pair.slot.parentElement !== header) header.append(pair.slot);
        } else if (pair.slot.parentElement) {
          pair.slot.remove();
        }
        if (pair.activeNoteSlot.parentElement !== element || pair.activeNoteSlot.previousElementSibling !== header) {
          header.after(pair.activeNoteSlot);
        }
        element.dataset.papilotHasNotes = 'true';
        next.push({
          element,
          slot: unlinkedNotes.length ? pair.slot : null,
          activeNoteSlot: pair.activeNoteSlot,
          chipSlots,
          unlinkedNotes,
          notes,
          activeUnit,
          cardState,
          isCurrent,
          stop,
          round: shown,
        });
      }
      for (const element of doc.querySelectorAll<HTMLElement>('.compare-spot[data-stop]')) {
        const stop = Number(element.dataset.stop), units = element.dataset.units?.split(' ').filter(Boolean);
        const notes = currentNotes.filter(note =>
          note.changes.some(change => change.round === shown && (units?.length ? change.units.some(id => units.includes(id)) : change.stop === stop)),
        );
        const bar = element.querySelector<HTMLElement>('.compare-bar');
        if (!notes.length || !bar) continue;
        let hosted = compareHosts.get(element);
        if (!hosted) {
          const toggleSlot = doc.createElement('span'), panelSlot = doc.createElement('div');
          toggleSlot.className = 'papilot-compare-toggle-host';
          panelSlot.className = 'papilot-compare-notes';
          hosted = { toggleSlot, panelSlot, bar, origTitle: bar.title, origAriaLabel: bar.getAttribute('aria-label') };
          compareHosts.set(element, hosted);
        }
        const noteTags = notes.map(n => `#${n.index + 1}`).join(', ');
        bar.title = notes.map(n => `#${n.index + 1}: ${n.note.comment}`).join(' · ');
        if (hosted.origAriaLabel) bar.setAttribute('aria-label', `${hosted.origAriaLabel} · ${noteTags}`);
        const topPct = parseFloat(element.style.top);
        if (Number.isFinite(topPct) && topPct > 62) hosted.panelSlot.dataset.papilotFlip = 'up';
        else delete hosted.panelSlot.dataset.papilotFlip;
        const panel = element.querySelector<HTMLElement>('.compare-panel');
        const actions = panel?.querySelector<HTMLElement>('.compare-actions') ?? null;
        if (actions) {
          if (hosted.toggleSlot.parentElement !== actions) actions.append(hosted.toggleSlot);
        } else if (hosted.toggleSlot.parentElement) {
          hosted.toggleSlot.remove();
        }
        if (panel) {
          if (hosted.panelSlot.parentElement !== panel) panel.append(hosted.panelSlot);
        } else if (hosted.panelSlot.parentElement) {
          hosted.panelSlot.remove();
        }
        element.dataset.papilotHasNotes = 'true';
        nextCompare.push({
          element,
          toggleSlot: actions ? hosted.toggleSlot : null,
          panelSlot: panel ? hosted.panelSlot : null,
          notes,
          stop,
          round: shown,
        });
      }
      for (const element of [...compareHosts.keys()]) {
        if (!nextCompare.some(place => place.element === element)) releaseCompare(element);
      }
      for (const chip of [...chipHosts.keys()]) {
        if (!activeChips.has(chip) || !chip.isConnected) releaseChip(chip);
      }
      for (const [element, pair] of slots) {
        if (!next.some(place => place.element === element)) {
          delete element.dataset.papilotHasNotes;
          pair.slot.remove(); pair.activeNoteSlot.remove(); slots.delete(element);
        }
      }
      setComparePlaces(previous =>
        previous.length === nextCompare.length &&
        previous.every((place, i) =>
          place.element === nextCompare[i].element &&
          place.toggleSlot === nextCompare[i].toggleSlot &&
          place.panelSlot === nextCompare[i].panelSlot &&
          place.round === nextCompare[i].round &&
          place.stop === nextCompare[i].stop &&
          place.notes.length === nextCompare[i].notes.length &&
          place.notes.every((note, n) => note === nextCompare[i].notes[n]),
        )
          ? previous
          : nextCompare,
      );
      setPlaces(previous =>
        previous.length === next.length &&
        previous.every((place, i) =>
          place.slot === next[i].slot &&
          place.element === next[i].element &&
          place.round === next[i].round &&
          place.activeUnit === next[i].activeUnit &&
          place.cardState === next[i].cardState &&
          place.isCurrent === next[i].isCurrent &&
          place.chipSlots.length === next[i].chipSlots.length &&
          place.chipSlots.every((c, ci) =>
            c.slot === next[i].chipSlots[ci].slot &&
            c.unit === next[i].chipSlots[ci].unit &&
            c.units.length === next[i].chipSlots[ci].units.length &&
            c.units.every((u, ui) => u === next[i].chipSlots[ci].units[ui]) &&
            c.notes.length === next[i].chipSlots[ci].notes.length &&
            c.notes.every((n, ni) => n === next[i].chipSlots[ci].notes[ni]),
          ) &&
          place.unlinkedNotes.length === next[i].unlinkedNotes.length &&
          place.unlinkedNotes.every((n, ni) => n === next[i].unlinkedNotes[ni]) &&
          place.notes.length === next[i].notes.length &&
          place.notes.every((note, n) => note === next[i].notes[n]),
        )
          ? previous
          : next,
      );
    };
    scanRef.current = scan;
    scan();
    const observer = new MutationObserver(scan);
    observer.observe(doc.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['data-active-unit', 'data-units', 'data-state', 'class'] });
    doc.defaultView?.addEventListener('papilot:round', scan);
    return () => {
      scanRef.current = () => {};
      observer.disconnect();
      doc.defaultView?.removeEventListener('papilot:round', scan);
      for (const chip of [...chipHosts.keys()]) releaseChip(chip);
      for (const element of [...compareHosts.keys()]) releaseCompare(element);
      slots.forEach((pair, element) => { delete element.dataset.papilotHasNotes; pair.slot.remove(); pair.activeNoteSlot.remove(); });
      setPlaces([]);
      setComparePlaces([]);
    };
  }, [doc]);

  useEffect(() => {
    scanRef.current();
  }, [links?.notes, round]);

  // Clicking a note in Chat or in the card header scrolls to that change card
  // and focuses that exact sub-unit without popping up a bottom drawer.
  useEffect(() => {
    const focus = links?.focus;
    if (!doc || !focus || (jumped.current?.doc === doc && jumped.current.sequence === focus.sequence)) return;
    const place = places.find(place => place.round === focus.change.round && place.stop === focus.change.stop && place.notes.some(note => note.key === focus.key));
    if (place) {
      const unit = focus.change.units[0];
      doc.defaultView?.dispatchEvent(new CustomEvent('papilot:select-unit', { detail: { stop: place.stop, unit, scroll: false } }));
      const paper = doc.getElementById('paper');
      if (paper) {
        const padding = parseFloat(doc.defaultView?.getComputedStyle(paper).scrollPaddingTop || '') || 0;
        paper.scrollBy({ top: place.element.getBoundingClientRect().top - paper.getBoundingClientRect().top - padding - 12, behavior: 'instant' });
      }
      place.element.focus({ preventScroll: true });
      jumped.current = { doc, sequence: focus.sequence };
      return;
    }
    const comparePlace = comparePlaces.find(item => item.round === focus.change.round && item.stop === focus.change.stop && item.notes.some(note => note.key === focus.key));
    if (!comparePlace) return;
    const unit = focus.change.units[0];
    doc.defaultView?.dispatchEvent(new CustomEvent('papilot:select-unit', { detail: { stop: comparePlace.stop, unit, scroll: false } }));
    const paper = doc.getElementById('paper');
    if (paper) {
      const padding = parseFloat(doc.defaultView?.getComputedStyle(paper).scrollPaddingTop || '') || 0;
      paper.scrollBy({ top: comparePlace.element.getBoundingClientRect().top - paper.getBoundingClientRect().top - padding - 24, behavior: 'instant' });
    }
    const bar = comparePlace.element.querySelector<HTMLButtonElement>('.compare-bar');
    if (bar && bar.getAttribute('aria-expanded') !== 'true') bar.click();
    const compareKey = `${comparePlace.round}:${comparePlace.stop}`;
    setCollapsedCompare(prev => prev[compareKey] ? { ...prev, [compareKey]: false } : prev);
    bar?.focus({ preventScroll: true });
    jumped.current = { doc, sequence: focus.sequence };
  }, [doc, places, comparePlaces, links?.focus]);

  // Forward active inline alternative-option previews to the review iframe so
  // the card's own PDF strip swaps in place without leaving FullPaper.
  useEffect(() => {
    const target = doc?.defaultView;
    if (!target) return;
    const send = () => {
      const current = latest.current;
      const preview = current?.preview;
      const note = preview ? current.notes.find(n => n.key === preview.key) : undefined;
      const units = note ? [...new Set(note.changes.filter(c => c.round === preview!.round).flatMap(c => c.units))] : [];
      target.dispatchEvent(new CustomEvent('papilot:option-preview', {
        detail: preview ? { key: preview.key, round: preview.round, units, detail: preview.detail, busy: preview.busy } : null,
      }));
      const shown = Number(doc.documentElement.dataset.papilotRound) || round;
      const groups = (current?.notes ?? [])
        .map(item => ({
          key: item.key,
          units: [...new Set(item.changes.filter(c => c.round === shown).flatMap(c => c.units))],
        }))
        .filter(item => item.units.length > 0);
      target.dispatchEvent(new CustomEvent('papilot:note-groups', { detail: { round: shown, groups } }));
      target.dispatchEvent(new CustomEvent('papilot:note-focus', { detail: null }));
    };
    send();
    target.addEventListener('papilot:round', send);
    target.addEventListener('papilot:note-focus-ready', send);
    return () => {
      target.removeEventListener('papilot:round', send);
      target.removeEventListener('papilot:note-focus-ready', send);
    };
  }, [doc, round, links?.preview, links?.notes]);

  if (!doc || !links) return null;

  const focusAt = (place: Place, note: NoteResult) => {
    const change = note.changes.find(c => c.round === place.round && c.stop === place.stop);
    const unit = change?.units[0];
    doc.defaultView?.dispatchEvent(new CustomEvent('papilot:select-unit', { detail: { stop: place.stop, unit } }));
    if (change) latest.current?.showChange(note.key, change);
    else latest.current?.focusNote(note.key);
  };

  return <>
    {createPortal(<style>{`
      /* Keep sequential edit numbers (1, 2, 3, 4) visible on every chip, with a
         compact #note tag beside annotated edits; states use fills, borders and
         strikethrough instead of icon-only placeholders. */
      .papilot-chip-note{font-size:10px;font-weight:500;opacity:.78;letter-spacing:-.01em}
      .papilot-note-links{display:inline-flex;align-items:center;flex-wrap:nowrap;gap:4px;order:5;flex-shrink:0;padding:1px 0;background:transparent}
      .papilot-note-links>span{display:flex;gap:4px;min-width:0;max-width:140px;overflow-x:auto;scrollbar-width:none}
      .papilot-note-links>span::-webkit-scrollbar{display:none}
      .papilot-note-links button{display:inline-flex;align-items:center;justify-content:center;flex:none;min-width:22px;height:22px;padding:0 7px;border:1px dashed color-mix(in srgb,var(--text) 24%,transparent);border-radius:5px;background:transparent;color:var(--text-2);font:500 11.5px/20px var(--sans);font-variant-numeric:tabular-nums;cursor:pointer;transition:background-color .15s,border-color .15s,color .15s,box-shadow .15s}
      .papilot-note-links button:hover{color:var(--text);background:color-mix(in srgb,var(--text) 7%,transparent);border-color:color-mix(in srgb,var(--text) 38%,transparent)}
      .papilot-note-links button[data-state="pending"][data-unit-match="true"]{color:var(--primary);background:color-mix(in srgb,var(--primary) 12%,transparent);border-color:transparent;box-shadow:inset 0 0 0 1.5px var(--primary);font-weight:600}
      .papilot-note-links button[data-state="accepted"]{color:var(--green);background:color-mix(in srgb,var(--green) 15%,transparent);border:1px solid color-mix(in srgb,var(--green) 32%,transparent);font-weight:600}
      .papilot-note-links button[data-state="accepted"][data-unit-match="true"]{border-color:transparent;box-shadow:inset 0 0 0 1.5px var(--green)}
      .papilot-note-links button[data-state="rejected"]{color:var(--red);background:color-mix(in srgb,var(--red) 12%,transparent);border:1px solid color-mix(in srgb,var(--red) 30%,transparent);text-decoration:line-through;text-decoration-thickness:1.25px}
      .papilot-note-links button[data-state="rejected"][data-unit-match="true"]{border-color:transparent;box-shadow:inset 0 0 0 1.5px var(--red);font-weight:600}
      .papilot-note-links button[data-state="commented"]{color:var(--accent);background:color-mix(in srgb,var(--accent) 15%,transparent);border:1px solid color-mix(in srgb,var(--accent) 34%,transparent);border-bottom-width:2px}
      .papilot-note-links button[data-state="commented"][data-unit-match="true"]{border-color:transparent;box-shadow:inset 0 0 0 1.5px var(--accent);font-weight:600}
      .papilot-note-links button:focus-visible{outline:2px solid var(--primary);outline-offset:-1px}
      .papilot-unit-notes{display:flex;flex-direction:column;gap:6px;padding:7px 12px 6px;border-bottom:1px solid var(--line);background:var(--bg-subtle,var(--bg));font:12px/1.45 var(--sans);color:var(--text-2)}
      :root[data-papilot-reader] .change.inline .papilot-unit-notes{padding-right:22px}
      :root[data-papilot-reader][data-papilot-phone] .change.inline .papilot-unit-notes{padding-right:16px}
      .papilot-unit-notes:empty{display:none}
      .reviewed-change>.papilot-unit-notes{display:none}
      .papilot-inline-note{display:flex;flex-direction:column;gap:4px;min-width:0}
      .papilot-inline-note-main{display:flex;align-items:baseline;gap:6px;min-width:0}
      .papilot-unit-note-num{flex:none;color:var(--primary);font-size:11.5px;font-weight:600;font-variant-numeric:tabular-nums}
      .papilot-unit-note-text{flex:1 1 auto;min-width:0;color:var(--text);word-break:break-word}
      .papilot-inline-options{display:flex;flex-direction:column;gap:6px;padding-inline-start:20px;margin-block-start:4px}
      .papilot-inline-tabs{display:inline-flex;align-items:center;align-self:flex-start;max-width:100%;flex-wrap:nowrap;overflow-x:auto;scrollbar-width:none;gap:2px;padding:3px;border:1px solid color-mix(in srgb,var(--line) 80%,transparent);border-radius:8px;background:var(--bg-muted)}
      .papilot-inline-tabs::-webkit-scrollbar{display:none}
      .papilot-inline-tab{position:relative;display:inline-flex;align-items:center;flex:none;gap:5px;padding:4px 10px;border:0;border-radius:6px;background:transparent;color:var(--text-2);font:500 11.5px/1.35 var(--sans);white-space:nowrap;cursor:pointer}
      .papilot-inline-tab .note-option-label{display:inline-flex;align-items:center;gap:5px}
      .papilot-opt-model{color:inherit}
      .papilot-opt-sep{color:var(--text-3);font-weight:400}
      .papilot-opt-tag{color:var(--text-3);font-weight:400}
      .papilot-inline-tab[aria-selected=true] .papilot-opt-tag{color:var(--text-2)}
      .papilot-opt-star{color:var(--accent,var(--primary));font-size:11px;line-height:1}
      .papilot-opt-warn{display:inline-grid;place-items:center;width:14px;height:14px;border-radius:50%;border:1px solid var(--amber-line,#fcd99a);background:var(--amber-soft,#fff5e0);color:var(--amber-text,#a15c00);font-size:10px;font-weight:700;line-height:1}
      .papilot-opt-delta{padding:0 5px;border:1px solid var(--line);border-radius:4px;background:var(--bg-subtle,var(--bg));font-size:10px;font-weight:500;font-variant-numeric:tabular-nums;color:var(--text-2);line-height:1.45}
      .papilot-opt-delta[data-delta="shorter"]{border-color:color-mix(in srgb,var(--green) 26%,transparent);background:var(--green-soft);color:var(--green)}
      .papilot-inline-tab:hover:not(:disabled):not([aria-selected=true]){color:var(--text);background:color-mix(in srgb,var(--text) 5%,transparent)}
      .papilot-inline-tab[aria-selected=true]{background:var(--thumb,var(--bg));color:var(--text);box-shadow:0 0 0 1px var(--line),0 1px 2px rgb(0 0 0/.07)}
      .papilot-inline-tab:focus-visible{outline:2px solid var(--primary);outline-offset:-1px}
      .papilot-inline-tab:disabled{opacity:.45;cursor:default}
      .papilot-inline-note-detail{display:flex;align-items:center;flex-wrap:wrap;gap:6px 8px;padding:6px 10px;border:1px solid color-mix(in srgb,var(--line) 85%,transparent);border-radius:6px;background:var(--bg)}
      .papilot-inline-note-detail[data-recommended="true"]{border-inline-start:2.5px solid var(--accent,var(--primary));background:color-mix(in srgb,var(--accent,var(--primary)) 4%,var(--bg))}
      .papilot-inline-note-detail[data-caution="true"]{border-color:var(--amber-line,#fcd99a);border-inline-start:2.5px solid var(--amber,#f5a524);background:var(--amber-soft,#fff5e0)}
      .papilot-inline-caution{display:inline-flex;align-items:center;padding:1px 6px;border:1px solid var(--amber-line,#fcd99a);border-radius:4px;background:var(--bg);color:var(--amber-text,#a15c00);font-size:10.5px;font-weight:600;line-height:1.4}
      .papilot-inline-reason{flex:1 1 200px;min-width:0;font-size:11.5px;line-height:1.45;color:var(--text-2)}
      .papilot-inline-close:focus-visible,.note-return-toggle:focus-visible{outline:2px solid var(--primary);outline-offset:1px}
      .papilot-inline-comment{display:flex;align-items:flex-start;gap:6px;flex:1 1 100%;margin-top:2px}
      .papilot-inline-comment textarea{flex:1 1 auto;min-width:0;padding:5px 8px;border:1px solid var(--line-strong,var(--line));border-radius:5px;background:var(--bg);color:var(--text);font:12px/1.4 var(--sans);resize:vertical}
      .papilot-inline-close,.note-return-toggle{display:inline-flex;align-items:center;justify-content:center;flex:none;width:24px;height:24px;padding:0;border:0;border-radius:4px;background:transparent;color:var(--text-2);cursor:pointer}
      .papilot-inline-close:hover,.note-return-toggle:hover{background:var(--bg-muted);color:var(--text)}
      .note-return-toggle[data-returned=true]{color:var(--primary);background:var(--accent-soft)}
      .note-disposition{display:inline-flex;align-items:center;margin-left:auto;flex:none}
      .sr-only{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap}
      .papilot-inline-error,.note-return-error{font-size:11.5px;color:var(--red)}
      .papilot-inline-error button{margin-left:6px;padding:1px 6px;border:1px solid var(--line);border-radius:4px;background:var(--bg);color:var(--text);font:inherit;cursor:pointer}
      .papilot-inline-hint{font-size:11.5px;color:var(--text-2)}
      .papilot-inline-spinner{display:inline-block;width:10px;height:10px;border:1.5px solid currentColor;border-top-color:transparent;border-radius:50%;animation:papilot-spin .6s linear infinite}
      .papilot-compare-toggle-host{display:contents}
      .compare-actions button.papilot-compare-note-toggle{--compare-icon:url("data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2.2' stroke-linecap='round' stroke-linejoin='round'><path d='M15 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z'/><path d='M14 3v5h6'/><path d='M8 13h8'/><path d='M8 17h5'/></svg>");color:var(--text-2)}
      .compare-actions button.papilot-compare-note-toggle[aria-expanded="true"]{background:var(--accent-soft);color:var(--primary)}
      .papilot-compare-notes{position:absolute;inset-block-start:0;inset-inline-start:calc(100% + 8px);display:flex;flex-direction:column;gap:8px;inline-size:min(290px,max(190px,calc((100vw - var(--papilot-rail,0px))/2 - 52px)));max-block-size:280px;overflow-y:auto;padding:10px 12px;border:1px solid var(--line-strong,var(--line));border-radius:10px;background:var(--bg);box-shadow:0 4px 16px rgb(0 0 0/.14);font:12px/1.45 var(--sans);color:var(--text-2);text-align:start}
      .papilot-compare-notes[data-papilot-flip="up"]{inset-block-start:auto;inset-block-end:0}
      .papilot-compare-notes:empty{display:none}
      .papilot-compare-notes .papilot-inline-options{padding-inline-start:0;gap:5px}
      .papilot-compare-notes .papilot-inline-tabs{border:0;padding:2px}
      .papilot-compare-notes .papilot-inline-note-detail{padding:0;border:0;border-radius:0;background:transparent}
      .papilot-compare-notes .papilot-inline-note-detail[data-recommended="true"]{padding-inline-start:8px;border-inline-start:2px solid var(--accent,var(--primary));background:transparent}
      .papilot-compare-notes .papilot-inline-note-detail[data-caution="true"]{padding-inline-start:8px;border-inline-start:2px solid var(--amber,#f5a524);background:transparent}
      .papilot-compare-note-tabs{display:flex;align-items:center;gap:4px;flex-wrap:nowrap;overflow-x:auto;scrollbar-width:none}
      .papilot-compare-note-tabs::-webkit-scrollbar{display:none}
      .papilot-compare-note-tabs button{flex:none;min-width:24px;height:20px;padding:0 6px;border:0;border-radius:5px;background:transparent;color:var(--text-3);font:500 11px/20px var(--sans);font-variant-numeric:tabular-nums;cursor:pointer;transition:background-color .15s,color .15s}
      .papilot-compare-note-tabs button:hover:not([aria-pressed=true]){color:var(--text);background:color-mix(in srgb,var(--text) 6%,transparent)}
      .papilot-compare-note-tabs button[aria-pressed=true]{color:var(--primary);background:var(--accent-soft);font-weight:600}
      .papilot-compare-note-tabs button:focus-visible{outline:2px solid var(--primary);outline-offset:-1px}
      @keyframes papilot-spin{to{transform:rotate(360deg)}}
      @media(prefers-reduced-motion:reduce){.papilot-inline-spinner{animation:none}.papilot-inline-tab,.papilot-compare-note-tabs button{transition:none}}
      @media(forced-colors:active){
        .papilot-inline-tabs{border-color:CanvasText}
        .papilot-inline-tab[aria-selected=true],.papilot-compare-note-tabs button[aria-pressed=true],.compare-actions button.papilot-compare-note-toggle[aria-expanded="true"]{background:SelectedItem;color:SelectedItemText;border-color:Highlight;outline:1px solid Highlight;forced-color-adjust:none}
        .papilot-opt-warn,.papilot-inline-caution,.papilot-compare-notes{border:1px solid CanvasText;color:CanvasText;background:Canvas}
        .papilot-inline-tab:focus-visible,.papilot-compare-note-tabs button:focus-visible{outline:2px solid Highlight}
      }
      @media(pointer:coarse){
        .papilot-note-links button,.papilot-compare-note-tabs button{min-height:30px;min-width:28px;padding:0 8px}
        .papilot-inline-tab{min-block-size:36px;min-inline-size:44px;padding:4px 12px;font-size:12px}
        .note-return-toggle,.papilot-inline-close{width:32px;height:32px}
      }
    `}</style>, doc.head)}
    {places.flatMap(place =>
      place.chipSlots.map(chip =>
        createPortal(
          <>{chip.notes.map(n => `#${n.index + 1}`).join(',')}</>,
          chip.slot,
          `chip:${place.round}:${place.stop}:${chip.unit}`,
        ),
      ),
    )}
    {places.map(place => {
      if (!place.slot || !place.unlinkedNotes.length) return null;
      return createPortal(
        <span>
          {place.unlinkedNotes.map(note => (
            <button
              key={note.key}
              type="button"
              title={note.note.comment}
              data-state={place.cardState}
              data-unit-match={place.isCurrent ? 'true' : undefined}
              aria-label={t('Show note {n}: {comment}', { n: note.index + 1, comment: note.note.comment })}
              onClick={event => { event.stopPropagation(); focusAt(place, note); }}
            >
              <span className="papilot-note-num">#{note.index + 1}</span>
            </button>
          ))}
        </span>,
        place.slot,
        `${place.round}:${place.stop}`,
      );
    })}
    {places.map(place => {
      if (!place.isCurrent) return createPortal(null, place.activeNoteSlot, `active-note:${place.round}:${place.stop}`);
      const focusedUnlinked = place.unlinkedNotes.filter(note => note.key === links.focus?.key);
      const activeChip = place.activeUnit ? place.chipSlots.find(c => c.unit === place.activeUnit) : undefined;
      const activeUnits = activeChip?.units ?? (place.activeUnit ? [place.activeUnit] : null);
      const unitMatched = activeUnits
        ? place.notes.filter(note => note.changes.some(change => change.round === place.round && change.units.some(id => activeUnits.includes(id))))
        : place.notes;
      const matching = focusedUnlinked.length
        ? focusedUnlinked
        : unitMatched.length
          ? unitMatched
          : place.unlinkedNotes;
      return createPortal(
        matching.length ? <>{matching.map(note => <InlineNoteBar key={note.key} note={note}/>)}</> : null,
        place.activeNoteSlot,
        `active-note:${place.round}:${place.stop}`,
      );
    })}
    {comparePlaces.map(place => {
      const key = `${place.round}:${place.stop}`;
      const open = !collapsedCompare[key];
      const summary = place.notes.map(n => `#${n.index + 1}: ${n.note.comment}`).join(' · ');
      const label = place.notes.length === 1
        ? t('Show note {n}: {comment}', { n: place.notes[0].index + 1, comment: place.notes[0].note.comment })
        : summary;
      return place.toggleSlot
        ? createPortal(
            <button
              type="button"
              className="papilot-compare-note-toggle"
              aria-expanded={open}
              title={summary}
              aria-label={label}
              onClick={event => {
                event.stopPropagation();
                setCollapsedCompare(prev => ({ ...prev, [key]: open }));
              }}
            />,
            place.toggleSlot,
            `compare-toggle:${key}`,
          )
        : null;
    })}
    {comparePlaces.map(place => {
      const key = `${place.round}:${place.stop}`;
      const open = !collapsedCompare[key];
      return place.panelSlot
        ? createPortal(
            open ? <CompareNotePopover notes={place.notes} focusKey={links.focus?.key} focusSequence={links.focus?.sequence}/> : null,
            place.panelSlot,
            `compare-notes:${key}`,
          )
        : null;
    })}
  </>;
}

function CompareNotePopover({ notes, focusKey, focusSequence }: { notes: NoteResult[]; focusKey?: string; focusSequence?: number }) {
  const [selectedKey, setSelectedKey] = useState<string>(() => (focusKey && notes.some(n => n.key === focusKey) ? focusKey : notes[0]?.key ?? ''));
  const lastFocusSeq = useRef<number | undefined>(focusSequence);
  useEffect(() => {
    if (focusSequence === undefined || focusSequence === lastFocusSeq.current) return;
    if (focusKey && notes.some(n => n.key === focusKey)) {
      lastFocusSeq.current = focusSequence;
      setSelectedKey(focusKey);
    }
  }, [focusKey, focusSequence, notes]);
  const active = notes.find(n => n.key === selectedKey) ?? notes[0];
  if (!active) return null;
  return <>
    {notes.length > 1 && <div className="papilot-compare-note-tabs" onClick={event => event.stopPropagation()}>
      {notes.map((note, index) => {
        const isSelected = note.key === active.key;
        return <button
          key={note.key}
          type="button"
          aria-pressed={isSelected}
          title={note.note.comment}
          aria-label={t('Show note {n}: {comment}', { n: note.index + 1, comment: note.note.comment })}
          onClick={event => { event.stopPropagation(); setSelectedKey(note.key); }}
          onKeyDown={event => {
            const offset = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0;
            if (!offset && event.key !== 'Home' && event.key !== 'End') return;
            event.preventDefault();
            const next = event.key === 'Home' ? 0 : event.key === 'End' ? notes.length - 1 : (index + offset + notes.length) % notes.length;
            setSelectedKey(notes[next].key);
            const target = event.currentTarget.parentElement?.children[next] as HTMLButtonElement | undefined;
            target?.focus();
          }}
        >#{note.index + 1}</button>;
      })}
    </div>}
    <InlineNoteBar key={active.key} note={active}/>
  </>;
}
