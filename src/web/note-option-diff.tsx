import { Fragment, useEffect, useState } from 'react';
import type { Block, RoundDetail, Strip } from '../../engine/src/types.ts';
import { PdfStrip } from '../../engine/src/web/PdfStrip.tsx';
import { sourceActionLabel, unavailableComparisonMessage, type UnavailableComparisonReason } from '../../engine/src/web/comparison-notice.ts';
import { wordDiff } from '../../engine/src/web/model.ts';
import { t, useLanguage } from './i18n.ts';
import { noteComparisonCrop, noteComparisonScope } from './note-comparison-scope.ts';

// Keep nearby PDF context compact. Scan rendered pixels rather than text
// bounds so the visible crop retains figures and other non-text content.
const contentHeights = new Map<string, number>();
function CompactContext({ image, base, edge }: { image: Strip; base: string; edge: 'start' | 'end' }) {
  const { language } = useLanguage();
  const src = base + image.clean;
  const cacheKey = `${edge}:${src}`;
  const [height, setHeight] = useState(() => contentHeights.get(cacheKey) ?? image.height);
  useEffect(() => {
    const cached = contentHeights.get(cacheKey);
    setHeight(cached ?? image.height);
    if (image.height < 80 || cached !== undefined) return;
    let cancelled = false;
    const bitmap = new Image();
    bitmap.onload = () => {
      if (cancelled) return;
      try {
        const scale = Math.min(1, 1000 / image.width, 4096 / image.height);
        const canvas = document.createElement('canvas');
        canvas.width = Math.ceil(image.width * scale); canvas.height = Math.ceil(image.height * scale);
        const context = canvas.getContext('2d', { willReadFrequently: true });
        if (!context) return;
        context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
        const { data } = context.getImageData(0, 0, canvas.width, canvas.height);
        let bottom = -1;
        // Following context needs its nearby lines, not a distant page footer.
        const rows = edge === 'start' ? Math.min(canvas.height, Math.ceil(72 * scale)) : canvas.height;
        outer: for (let y = rows - 1; y >= 0; y--) for (let x = 0; x < canvas.width; x++) {
          const i = (y * canvas.width + x) * 4;
          if (data[i + 3] > 4 && Math.min(data[i], data[i + 1], data[i + 2]) < 254) { bottom = y; break outer; }
        }
        const end = Math.min(image.height, Math.max(6, (bottom + 1) / scale + 6));
        const compact = image.height - end > 24 ? end : image.height;
        if (contentHeights.size >= 256) contentHeights.delete(contentHeights.keys().next().value!);
        contentHeights.set(cacheKey, compact); setHeight(compact);
      } catch { /* Keep the complete strip if it cannot be inspected. */ }
    };
    bitmap.src = src;
    return () => { cancelled = true; bitmap.onload = null; };
  }, [src, cacheKey, edge, image.width, image.height]);
  // Keep the context nearest the change, without retaining a page's blank
  // tail or distant footer as empty space in this compact drawer.
  return <div className="note-comparison-context" data-edge={edge} style={{ aspectRatio: `${image.width} / ${height}` }}>
    <div style={{ paddingBottom: `${height / image.width * 100}%` }}><PdfStrip image={image} base={base} label={t('Unchanged context')} language={language} clean/></div>
  </div>;
}

/** Compare this note's groups in the complete candidate's native layout,
 * attributing highlights only to the note's exact edits. */
// A stale comparison is the previous one, kept in place while the selected
// option's loads so the drawer does not jump; it is dimmed and inert.
export function NoteOptionDiff({ detail, focus, stale = false, onShowSource }: { detail: RoundDetail; focus: string[]; stale?: boolean; onShowSource?: () => void }) {
  const { language } = useLanguage();
  const scoped = noteComparisonScope(detail, focus);
  const strips = (images: Strip[], label: string) => images.map((image, index) => {
    const { top, height } = noteComparisonCrop(image, focus);
    return <div key={`${image.src}:${index}`} className="note-comparison-crop" data-crop-top={top} style={{ position: 'relative', overflow: 'hidden', aspectRatio: `${image.width}/${height}` }}>
      <div style={{ position: 'absolute', insetInline: 0, top: `${-100 * top / height}%` }}>
        <PdfStrip image={image} base={detail.files} label={label} focus={focus} language={language}/>
      </div>
    </div>;
  });
  const block = (item: Block, index: number, blocks: Block[]) => {
    if (item.kind === 'gap') return <div key={index} className="note-comparison-gap" role="separator">⋯</div>;
    if (item.kind === 'context') return <CompactContext key={detail.files + item.image.clean} image={item.image} base={detail.files} edge={blocks[index + 1]?.kind === 'change' ? 'end' : 'start'}/>;
    const units = detail.units.filter(unit => item.units.includes(unit.id));
    const hasBefore = !item.identical && !item.reflow && item.before.length > 0;
    const hasAfter = item.after.length > 0;
    const binaryOnly = units.length > 0 && units.every(unit => unit.kind === 'binary');
    const reason: UnavailableComparisonReason | null = item.identical
      ? 'identical'
      : !hasBefore && !hasAfter
        ? (detail.sourceOnly ? 'baseline-failed' : binaryOnly ? 'binary' : 'unmapped')
        : null;
    return <div key={index} className="note-comparison-change" data-units={item.units.join(' ')} data-related={item.units.some(id => focus.includes(id))}>
      {hasBefore && <div className="note-comparison-side before">
        <span className="note-comparison-side-label">{t('Before')}</span>
        {strips(item.before, t('Before'))}
      </div>}
      {hasAfter && <div className="note-comparison-side after">
        <span className="note-comparison-side-label">{t('After')}</span>
        {strips(item.after, t('After'))}
      </div>}
      {reason && <div className="note-comparison-notice" data-reason={reason}>
        <p>{unavailableComparisonMessage(reason, language)}</p>
        {onShowSource && units.some(unit => unit.kind !== 'binary') && <button type="button" className="note-comparison-action" onClick={onShowSource}>{sourceActionLabel(language)}</button>}
      </div>}
    </div>;
  };
  return <div className="note-option-comparison" role="region" aria-label={t('Complete PDF comparison')} tabIndex={stale ? -1 : 0} data-revision={detail.after} data-stale={stale || undefined} inert={stale} aria-hidden={stale || undefined}>
    {scoped.sections.map((section, index) => <section key={`${section.node}:${index}`} aria-label={`${section.number} ${section.title}`}>{section.blocks.map(block)}</section>)}
    {scoped.loose.map(block)}
    {!scoped.sections.length && !scoped.loose.length && <p className="note-option-hint">{t('No visible change')}</p>}
  </div>;
}

/** The same groups as the PDF, including shared edits within those groups.
 * Only the focused note receives colored source marks. */
export function NoteOptionSource({ detail, focus, stale = false }: { detail: RoundDetail; focus: string[]; stale?: boolean }) {
  const scoped = noteComparisonScope(detail, focus);
  const lines = (start: number, end: number) => end <= start ? String(start) : `${start}–${end}`;
  return <div className="note-option-comparison note-option-source" role="region" aria-label={t('Source comparison')} tabIndex={stale ? -1 : 0} data-revision={detail.after} data-stale={stale || undefined} inert={stale} aria-hidden={stale || undefined}>
    {scoped.units.map(unit => {
      const related = focus.includes(unit.id), parts = wordDiff(unit.old_text, unit.new_text);
      return <section className="note-source-unit" key={unit.id} data-unit={unit.id} data-related={related}>
        <header><code>{unit.file}</code><span>{lines(unit.old_start, unit.old_end)} → {lines(unit.new_start, unit.new_end)}</span></header>
        {unit.kind === 'binary' ? <p>{t('Binary file changed.')}</p> : (['before', 'after'] as const).map(side => <div className={`note-source-side ${side}`} key={side}>
          <span>{side === 'before' ? t('Before') : t('After')}</span>
          <pre>{parts.filter(part => part.type !== (side === 'before' ? 'ins' : 'del')).map((part, index) => related && part.type === 'del' ? <del key={index}>{part.text}</del> : related && part.type === 'ins' ? <ins key={index}>{part.text}</ins> : <Fragment key={index}>{part.text}</Fragment>)}</pre>
        </div>)}
        {unit.truncated && <p>{t('Long change: the source is shortened.')}</p>}
      </section>;
    })}
  </div>;
}
