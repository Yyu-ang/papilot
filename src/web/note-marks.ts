import type { CSSProperties } from 'react';
import type { Annotation, InFlightMark } from '../shared.ts';
import { t } from './i18n.ts';
import { groupName } from './note-groups.tsx';

export type Rect = Annotation['rect'];
export { hasPdfAnchor } from '../notes.ts';

// Number tags sit in the page margin level with the first marked line, on the
// side nearer the mark. Narrow pages stack colliding numbers down the margin;
// wider pages have room for named quick notes and horizontal groups.
const tagWidth = (name?: string) => name ? 30 + [...name].reduce((width, letter) => width + (letter.charCodeAt(0) > 0x2e80 ? 12 : 7), 0) : 20;

export function tagSpots(tags: { rect: Rect; name?: string }[], narrowHeight?: number): CSSProperties[] {
  if (narrowHeight) {
    const spots = tags.map(({ rect }) => ({ side: (rect[0] + rect[2]) / 2 > 0.5 ? 'right' : 'left', top: (rect[1] + rect[3]) / 2 * narrowHeight }));
    for (const side of ['left', 'right']) {
      const column = spots.filter(spot => spot.side === side).sort((a, b) => a.top - b.top);
      // Keep 20px markers apart, including notes on nearby wrapped lines.
      for (let i = 0; i < column.length; i++) column[i].top = Math.max(column[i].top, i ? column[i - 1].top + 24 : 10);
      for (let i = column.length - 1; i >= 0; i--) column[i].top = Math.min(column[i].top, i < column.length - 1 ? column[i + 1].top - 24 : narrowHeight - 10);
    }
    return spots.map(spot => ({ [spot.side]: 8, top: `${spot.top / narrowHeight * 100}%` }) as CSSProperties);
  }
  const placed: { side: 'left' | 'right'; top: number; width: number }[] = [];
  return tags.map(({ rect, name }) => {
    const side: 'left' | 'right' = (rect[0] + rect[2]) / 2 > 0.5 ? 'right' : 'left', top = (rect[1] + rect[3]) / 2;
    const offset = placed.filter(spot => spot.side === side && Math.abs(spot.top - top) < 0.015).reduce((sum, spot) => sum + spot.width + 4, 0);
    placed.push({ side, top, width: tagWidth(name) });
    return { [side]: 8 + offset, top: `${top * 100}%` } as CSSProperties;
  });
}

export function tagLabel(note: Annotation, label: number) {
  if (note.aiReview) return t('Suggestion {n}: {comment}', { n: label, comment: note.comment });
  if (note.stamp) return t('Quick note {n}: {name}', { n: label, name: note.stamp });
  if (note.kind === 'delete') return note.comment ? t('Replacement {n}: {text}', { n: label, text: note.comment }) : t('Deletion {n}', { n: label });
  return t('Note {n}: {comment}', { n: label, comment: note.group ? groupName(note.group) : note.comment });
}

export function flightStatus(mark: InFlightMark) {
  if (mark.status === 'reviewing' || mark.ready) return t('Ready for review');
  if (mark.status === 'waiting_input') return t('Needs your reply');
  if (mark.status === 'interrupted') return t('Paused');
  if (mark.status === 'failed' || mark.status === 'uncertain') return t('Needs attention');
  return t('Running');
}
