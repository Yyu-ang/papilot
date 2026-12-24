import './browser-resources.css';
import {
  createContext,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react';
import type { Attachment, BrowserResource, BrowserResourceKind } from '../shared.ts';
import type { UploadAttachment } from './attachment-draft.ts';
import { attachmentUrl } from './attachments.tsx';
import {
  BrowserResourceDraft,
  getBrowserResourceDraft,
  type DraftBrowserResourceEntry,
} from './browser-resource-draft.ts';
import { safeHttpUrl } from './browser-workflows.ts';
import { t, tn } from './i18n.ts';
import { Icon } from './icons.tsx';
import { Resource } from './resources.tsx';
import { browserStorage } from './storage.ts';

interface BrowserResourceActions {
  onOpenSource?: (resource: BrowserResource) => void;
}

const BrowserResourceActionsContext = createContext<BrowserResourceActions>({});

export function BrowserResourceActionsProvider({
  onOpenSource,
  children,
}: BrowserResourceActions & { children: ReactNode }) {
  const value = useMemo(() => ({ onOpenSource }), [onOpenSource]);
  return (
    <BrowserResourceActionsContext.Provider value={value}>
      {children}
    </BrowserResourceActionsContext.Provider>
  );
}

export function useBrowserResourceDraft(key: string) {
  const draft = useMemo(() => getBrowserResourceDraft(key, browserStorage), [key]);
  return { draft, ...useSyncExternalStore(draft.subscribe, draft.getSnapshot) };
}

function kindLabel(kind: BrowserResourceKind): string {
  switch (kind) {
    case 'figure': return t('Figure');
    case 'region': return t('Page region');
    case 'element': return t('Element');
    case 'paper': return t('Article');
    case 'reviews': return t('Reviews');
  }
}

function kindIconName(kind: BrowserResourceKind): 'image' | 'region' | 'globe' | 'book' | 'checklist' {
  switch (kind) {
    case 'figure': return 'image';
    case 'region': return 'region';
    case 'element': return 'globe';
    case 'paper': return 'book';
    case 'reviews': return 'checklist';
  }
}

function ResourceThumb({
  resource,
  localPreviewUrl,
  uploading,
}: {
  resource: BrowserResource;
  localPreviewUrl?: string;
  uploading?: boolean;
}) {
  const [faviconFailed, setFaviconFailed] = useState(false);

  if (localPreviewUrl) {
    return (
      <span className="browser-resource-thumb is-visual">
        <img src={localPreviewUrl} alt="" />
        {uploading && <span className="browser-resource-thumb-busy" aria-hidden="true"><span className="spinner" /></span>}
      </span>
    );
  }
  if (resource.image) {
    return (
      <span className="browser-resource-thumb is-visual">
        <Resource route={attachmentUrl(resource.image)}>
          {url => <img src={url} alt="" loading="lazy" />}
        </Resource>
      </span>
    );
  }
  if (uploading) {
    return (
      <span className="browser-resource-thumb">
        <span className="spinner" />
      </span>
    );
  }
  if (resource.favicon && !faviconFailed) {
    return (
      <span className="browser-resource-thumb is-favicon">
        <img
          src={resource.favicon}
          alt=""
          referrerPolicy="no-referrer"
          onError={() => setFaviconFailed(true)}
        />
      </span>
    );
  }
  return (
    <span className="browser-resource-thumb">
      <Icon name={kindIconName(resource.kind)} size={18} />
    </span>
  );
}

function BrowserResourcePreviewDialog({
  resource,
  localPreviewUrl,
  onClose,
}: {
  resource: BrowserResource | null;
  localPreviewUrl?: string;
  onClose: () => void;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const { onOpenSource } = useContext(BrowserResourceActionsContext);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (resource) {
      if (!dialog.open) dialog.showModal();
    } else if (dialog.open) {
      dialog.close();
    }
    if (!resource || 'closedBy' in HTMLDialogElement.prototype) return;
    const isOutside = (event: PointerEvent) => {
      const rect = dialog.getBoundingClientRect();
      return (
        event.clientX < rect.left
        || event.clientX > rect.right
        || event.clientY < rect.top
        || event.clientY > rect.bottom
      );
    };
    let pressedOutside = false;
    const onDown = (event: PointerEvent) => { pressedOutside = isOutside(event); };
    const onUp = (event: PointerEvent) => {
      if (pressedOutside && isOutside(event)) dialog.close();
      pressedOutside = false;
    };
    dialog.addEventListener('pointerdown', onDown);
    dialog.addEventListener('pointerup', onUp);
    return () => {
      dialog.removeEventListener('pointerdown', onDown);
      dialog.removeEventListener('pointerup', onUp);
    };
  }, [resource]);

  const meta = resource?.meta;
  const dims = meta?.dimensions ? `${meta.dimensions.width}×${meta.dimensions.height}` : '';
  const safeExternalUrl = resource ? safeHttpUrl(resource.url) : '';
  const badges = resource ? [
    meta?.venue,
    meta?.year,
    meta?.doi ? `DOI: ${meta.doi}` : '',
    meta?.arxiv ? `arXiv:${meta.arxiv}` : '',
    meta?.decision,
    typeof meta?.reviewCount === 'number' && meta.reviewCount > 0
      ? tn(meta.reviewCount, '{n} review', '{n} reviews')
      : '',
    meta?.tagName ? `<${meta.tagName}>` : '',
    dims,
  ].filter(Boolean) : [];

  return (
    <dialog
      ref={dialogRef}
      className="browser-resource-dialog"
      closedby="any"
      aria-labelledby={resource ? titleId : undefined}
      onClose={() => {
        if (dialogRef.current) dialogRef.current.returnValue = '';
        onClose();
      }}
    >
      {resource && (
        <>
          <div className="browser-resource-dialog-head">
            <div className="browser-resource-dialog-title-wrap">
              <span className="browser-resource-pill" data-kind={resource.kind}>
                <Icon name={kindIconName(resource.kind)} size={12} />
                {resource.badge || kindLabel(resource.kind)}
              </span>
              <h2 id={titleId} className="browser-resource-dialog-title">{resource.title}</h2>
              <span className="browser-resource-dialog-url" title={resource.url}>
                {resource.host}
              </span>
            </div>
            <div className="browser-resource-dialog-actions">
              {onOpenSource ? (
                <button
                  type="button"
                  className="button secondary compact"
                  onClick={() => {
                    dialogRef.current?.close();
                    onOpenSource(resource);
                  }}
                >
                  <Icon name="globe" size={13} />
                  {t('Open in browser')}
                </button>
              ) : safeExternalUrl ? (
                <a
                  className="button secondary compact"
                  href={safeExternalUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  <Icon name="external" size={13} />
                  {t('Open source')}
                </a>
              ) : null}
              <button
                type="button"
                className="icon-button"
                autoFocus
                aria-label={t('Close')}
                title={t('Close')}
                onClick={() => dialogRef.current?.close()}
              >
                <Icon name="close" size={16} />
              </button>
            </div>
          </div>

          <div className="browser-resource-dialog-body">
            {(localPreviewUrl || resource.image) && (
              <figure className="browser-resource-dialog-figure">
                {localPreviewUrl ? (
                  <img src={localPreviewUrl} alt={resource.title} />
                ) : resource.image ? (
                  <Resource route={attachmentUrl(resource.image)}>
                    {url => <img src={url} alt={resource.title} />}
                  </Resource>
                ) : null}
                {meta?.caption && <figcaption>{meta.caption}</figcaption>}
              </figure>
            )}

            {meta?.authors && meta.authors.length > 0 && (
              <p className="browser-resource-dialog-authors">
                {meta.authors.join(', ')}
              </p>
            )}

            {badges.length > 0 && (
              <ul className="browser-resource-dialog-meta" aria-label={t('Resource details')}>
                {badges.map((item, idx) => <li key={idx}>{item}</li>)}
              </ul>
            )}

            {resource.content ? (
              <pre className="browser-resource-dialog-content">{resource.content}</pre>
            ) : resource.excerpt ? (
              <p className="browser-resource-dialog-excerpt">{resource.excerpt}</p>
            ) : null}
          </div>
        </>
      )}
    </dialog>
  );
}

function ResourceCard({
  resource,
  localPreviewUrl,
  uploading,
  error,
  onPreview,
  onRetry,
  onRemove,
  disabled,
}: {
  resource: BrowserResource;
  localPreviewUrl?: string;
  uploading?: boolean;
  error?: string;
  onPreview: () => void;
  onRetry?: () => void;
  onRemove?: () => void;
  disabled?: boolean;
}) {
  const badgeText = resource.badge || kindLabel(resource.kind);
  const metaLine = uploading
    ? t('Saving preview…')
    : error || resource.subtitle || resource.excerpt || resource.host;

  return (
    <div
      className={'browser-resource-card' + (error ? ' is-failed' : '') + (resource.image || localPreviewUrl ? ' has-visual' : '')}
      data-browser-resource={resource.kind}
    >
      <button
        type="button"
        className="browser-resource-main"
        onClick={onPreview}
        title={t('Inspect browser resource: {title}', { title: resource.title })}
      >
        <ResourceThumb resource={resource} localPreviewUrl={localPreviewUrl} uploading={uploading} />
        <span className="browser-resource-info">
          <span className="browser-resource-eyebrow">
            <span className="browser-resource-badge" data-kind={resource.kind}>{badgeText}</span>
            {resource.host && <span className="browser-resource-host">{resource.host}</span>}
          </span>
          <span className="browser-resource-title">{resource.title}</span>
          {metaLine && (
            <span
              className="browser-resource-meta"
              role={uploading ? 'status' : error ? 'alert' : undefined}
            >
              {metaLine}
            </span>
          )}
        </span>
      </button>
      {(onRetry || onRemove) && (
        <span className="browser-resource-controls">
          {error && onRetry && (
            <button
              type="button"
              className="icon-button"
              aria-label={t('Retry saving {name}', { name: resource.title })}
              disabled={disabled}
              onClick={onRetry}
            >
              <Icon name="refresh" size={14} />
            </button>
          )}
          {onRemove && (
            <button
              type="button"
              className="icon-button"
              aria-label={t('Remove browser resource {title}', { title: resource.title })}
              disabled={disabled}
              onClick={onRemove}
            >
              <Icon name="close" size={14} />
            </button>
          )}
        </span>
      )}
    </div>
  );
}

export function DraftBrowserResources({
  draft,
  upload,
  discard,
  disabled,
}: {
  draft: BrowserResourceDraft;
  upload?: UploadAttachment;
  discard: (file: Attachment) => void;
  disabled?: boolean;
}) {
  const { entries, error } = useSyncExternalStore(draft.subscribe, draft.getSnapshot);
  const [previewKey, setPreviewKey] = useState<string | null>(null);
  const previewEntry: DraftBrowserResourceEntry | null = previewKey
    ? entries.find(entry => entry.key === previewKey) ?? null
    : null;

  return (
    <>
      {entries.length > 0 && (
        <ul className="composer-browser-resources" aria-label={t('Browser resources')}>
          {entries.map(entry => (
            <li key={entry.key}>
              <ResourceCard
                resource={entry.resource}
                localPreviewUrl={entry.localPreviewUrl}
                uploading={entry.uploading}
                error={entry.error}
                disabled={disabled}
                onPreview={() => setPreviewKey(entry.key)}
                onRetry={upload && entry.file ? () => void draft.upload(entry.key, upload) : undefined}
                onRemove={() => {
                  if (previewKey === entry.key) setPreviewKey(null);
                  const uploaded = draft.remove(entry.key);
                  if (uploaded) discard(uploaded);
                }}
              />
            </li>
          ))}
        </ul>
      )}
      {error && <p className="attachment-error" role="alert">{error}</p>}
      <BrowserResourcePreviewDialog
        resource={previewEntry?.resource ?? null}
        localPreviewUrl={previewEntry?.localPreviewUrl}
        onClose={() => setPreviewKey(null)}
      />
    </>
  );
}

export function MessageBrowserResources({ resources }: { resources?: BrowserResource[] }) {
  const [preview, setPreview] = useState<BrowserResource | null>(null);
  if (!resources?.length) return null;
  return (
    <>
      <ul className="message-browser-resources" aria-label={t('Browser resources')}>
        {resources.map(resource => (
          <li key={resource.id}>
            <ResourceCard
              resource={resource}
              onPreview={() => setPreview(resource)}
            />
          </li>
        ))}
      </ul>
      <BrowserResourcePreviewDialog
        resource={preview}
        onClose={() => setPreview(null)}
      />
    </>
  );
}
