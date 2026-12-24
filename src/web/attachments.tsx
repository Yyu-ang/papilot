import { Resource, ResourceLink, useHasExternalResourceLink, useResourceLink } from './resources.tsx';
import { useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { Attachment } from '../shared.ts';
import { AttachmentDraft, attachmentDrafts as drafts, type UploadAttachment } from './attachment-draft.ts';
import { browserStorage } from './storage.ts';
import { Icon } from './icons.tsx';
import { t, tn, useLanguage } from './i18n.ts';
import { openImageLightbox, useLightboxScope } from './image-lightbox.tsx';
import {
  FILE_CARDS_FOLD_AT,
  imageCollageLayout,
  isImageAttachment,
  partitionAttachments,
  visibleFileAttachments,
  type ImageCollageLayout,
} from './attachments-layout.ts';
import './attachments.css';

export {
  FILE_CARDS_FOLD_AT,
  imageCollageLayout,
  isImageAttachment,
  partitionAttachments,
  visibleFileAttachments,
  type ImageCollageLayout,
};

export function useAttachmentDraft(key: string) {
  const draft = useMemo(() => {
    let draft = drafts.get(key);
    if (!draft) { draft = new AttachmentDraft(key, browserStorage); drafts.set(key, draft); }
    return draft;
  }, [key]);
  return { draft, ...useSyncExternalStore(draft.subscribe, draft.getSnapshot) };
}
export const attachmentUrl = (file: Attachment) => `/api/projects/${encodeURIComponent(file.projectId)}/attachments/${encodeURIComponent(file.id)}`;
const sizeLabel = (size: number) => size < 1024 * 1024 ? `${Math.max(1, Math.round(size / 1024))} KB` : `${(size / 1024 / 1024).toFixed(1)} MB`;

function FileIcon({ file }: { file?: Attachment }) {
  return file?.mime.startsWith('image/') ? <Resource route={attachmentUrl(file)}>{url => <img src={url} alt="" loading="lazy"/>}</Resource> : <Icon name={file?.mime === 'application/pdf' ? 'pdf' : 'paper'} size={20}/>;
}

export function DraftAttachments({ draft, upload, discard, disabled }: { draft: AttachmentDraft; upload: UploadAttachment; discard: (file: Attachment) => void; disabled?: boolean }) {
  const { entries, error } = useSyncExternalStore(draft.subscribe, draft.getSnapshot);
  return <>
    {entries.length > 0 && <ul className="composer-attachments" aria-label={t('Attachments')}>{entries.map(entry => <li className={'attachment' + (entry.error ? ' attachment-failed' : '')} key={entry.key}>
      <span className="attachment-icon">{entry.uploading ? <span className="spinner"/> : <FileIcon file={entry.attachment}/>}</span>
      <span className="attachment-info"><span className="attachment-name" title={entry.name}>{entry.name}</span><small title={entry.error} role={entry.uploading ? 'status' : entry.error ? 'alert' : undefined}>{entry.uploading ? t('Uploading…') : entry.error || sizeLabel(entry.size)}</small></span>
      {entry.error && <button type="button" className="icon-button" aria-label={t('Retry uploading {name}', { name: entry.name })} disabled={disabled} onClick={() => void draft.upload(entry.key, upload)}><Icon name="refresh" size={14}/></button>}
      <button type="button" className="icon-button" aria-label={t('Remove attachment {name}', { name: entry.name })} disabled={disabled} onClick={() => { draft.remove(entry.key); if (entry.attachment) discard(entry.attachment); }}><Icon name="close" size={14}/></button>
    </li>)}</ul>}
    {error && <p className="attachment-error" role="alert">{error}</p>}
  </>;
}

function MessageImageGallery({ images }: { images: readonly Attachment[] }) {
  useLanguage();
  const resolveLink = useResourceLink();
  const useExternalLink = useHasExternalResourceLink();
  const taskId = useLightboxScope();
  const galleryRef = useRef<HTMLDivElement>(null);
  const layout = imageCollageLayout(images.length);
  const oddGrid = images.length > 3 && images.length % 2 === 1;

  const openAt = (index: number, ownerDocument: Document) => {
    const resolvedById = new Map<string, string>();
    galleryRef.current?.querySelectorAll<HTMLElement>('[data-attachment-id]').forEach(tile => {
      const id = tile.dataset.attachmentId;
      const src = tile.querySelector('img')?.getAttribute('src');
      if (id && src) resolvedById.set(id, src);
    });
    const items = images.map(file => {
      const route = attachmentUrl(file);
      const src = resolvedById.get(file.id) || resolveLink(route);
      return {
        src,
        name: file.name,
        mimeType: file.mime,
        downloadUrl: resolveLink(route),
      };
    });
    openImageLightbox({ images: items, index, ownerDocument, taskId });
  };

  return (
    <div ref={galleryRef} className="message-image-gallery" data-layout={layout} role="group" aria-label={t('Image attachments')}>
      {images.map((file, index) => {
        const isTallFirst = layout === 'trio' && index === 0;
        const isWideLast = oddGrid && index === images.length - 1;
        const content = (
          <Resource route={attachmentUrl(file)}>
            {url => url
              ? <img src={url} alt={file.name} loading="lazy" decoding="async"/>
              : <span className="attachment-image-placeholder">{file.name}</span>}
          </Resource>
        );
        if (useExternalLink) {
          return (
            <ResourceLink
              key={file.id}
              route={attachmentUrl(file)}
              className="attachment attachment-image-tile"
              data-attachment-id={file.id}
              data-span-rows={isTallFirst ? '2' : undefined}
              data-span-cols={isWideLast ? '2' : undefined}
              aria-label={t('Open attachment {name}', { name: file.name })}
              title={t('Open attachment {name}', { name: file.name })}
            >
              {content}
            </ResourceLink>
          );
        }
        return (
          <button
            key={file.id}
            type="button"
            className="attachment attachment-image-tile"
            data-attachment-id={file.id}
            data-span-rows={isTallFirst ? '2' : undefined}
            data-span-cols={isWideLast ? '2' : undefined}
            aria-label={t('Preview {name}', { name: file.name })}
            title={file.name}
            onClick={event => openAt(index, event.currentTarget.ownerDocument)}
          >
            {content}
          </button>
        );
      })}
    </div>
  );
}

export function MessageAttachments({
  files,
  standalone = false,
  aboveBubble = false,
}: {
  files?: Attachment[];
  standalone?: boolean;
  aboveBubble?: boolean;
}) {
  useLanguage();
  const [expanded, setExpanded] = useState(false);
  if (!files?.length) return null;
  const { images, others } = partitionAttachments(files);
  const { shown, hiddenCount, foldable } = visibleFileAttachments(others, expanded);
  const className = 'message-attachments'
    + (standalone ? ' message-attachments-standalone' : '')
    + (aboveBubble ? ' message-attachments-above' : '');

  return (
    <div className={className} aria-label={t('Attachments')}>
      {images.length > 0 && <MessageImageGallery images={images}/>}
      {others.length > 0 && (
        <ul className="message-file-attachments">
          {shown.map(file => (
            <li key={file.id}>
              <ResourceLink className="attachment" route={attachmentUrl(file)} title={t('Open attachment {name}', { name: file.name })}>
                <span className="attachment-icon"><FileIcon file={file}/></span>
                <span className="attachment-info">
                  <span className="attachment-name">{file.name}</span>
                  <small>{sizeLabel(file.size)}</small>
                </span>
                <Icon name="external" size={13}/>
              </ResourceLink>
            </li>
          ))}
          {foldable && (
            <li className="message-attachments-fold">
              <button
                type="button"
                className="message-attachments-toggle"
                aria-expanded={expanded}
                onClick={() => setExpanded(value => !value)}
              >
                {expanded ? t('Show less') : tn(hiddenCount, 'Show {n} more', 'Show {n} more')}
              </button>
            </li>
          )}
        </ul>
      )}
    </div>
  );
}
