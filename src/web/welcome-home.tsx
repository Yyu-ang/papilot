import { useId } from 'react';
import type { ConnectState } from '../shared.ts';
import { BrandIcon } from './brand-icon.tsx';
import { canUseBrowserClerk, useConnectAuth } from './connect/provider.tsx';
import { Icon } from './icons.tsx';
import { t } from './i18n.ts';
import { PapilotMark } from './papilot-mark.tsx';
import './welcome-home.css';

export function WelcomeHome({
  hosted,
  isPlayground,
  gitAvailable,
  overleafSync,
  connect,
  onCreatePaper,
  onBrowseTemplates,
  onImportPaper,
  onTryExample,
  onOpenConnect,
  onSyncOverleaf,
}: {
  hosted: boolean;
  isPlayground: boolean;
  gitAvailable: boolean;
  overleafSync: boolean;
  connect?: ConnectState;
  onCreatePaper: () => void;
  onBrowseTemplates: () => void;
  onImportPaper: () => void;
  onTryExample: () => void;
  onOpenConnect: () => void;
  onSyncOverleaf: () => void;
}) {
  const id = useId();
  const connectAuth = useConnectAuth();
  const showConnect = Boolean(!isPlayground && !hosted && connect?.enabled);
  const showOverleaf = !isPlayground && gitAvailable;
  const showIntegrations = showConnect || showOverleaf;

  const remoteDeviceSession = Boolean(connect?.remote && !canUseBrowserClerk(connect.clerkPublishableKey));
  const connectSignedIn = Boolean(remoteDeviceSession || (connectAuth.signedIn && connectAuth.user));
  const linkedToCurrentUser = Boolean(
    connect?.linked
    && !connect.linkRevoked
    && (remoteDeviceSession || (connectAuth.signedIn && connectAuth.user?.id && connect.cloudUserId === connectAuth.user.id)),
  );
  const connectOnline = Boolean(linkedToCurrentUser && connect?.tunnel?.state === 'connected');
  const connectAccount = connectAuth.signedIn && connectAuth.user
    ? (connectAuth.user.email || connectAuth.user.name)
    : (remoteDeviceSession ? connect?.label : undefined);

  const overleafLabel = overleafSync ? t('Overleaf sync…') : t('Sync with Overleaf');

  return <div className="home">
    <div className={'home-inner home-welcome' + (showIntegrations ? '' : ' is-single')}>
      <header className="home-header">
        <PapilotMark size={42} className="home-logo"/>
        <div className="home-heading">
          <h1>{t('Add your first document')}</h1>
          <p className="home-subtitle">{t('Annotate PDFs, delegate revisions to AI, and review typeset diffs.')}</p>
        </div>
      </header>

      <div className={'home-grid' + (showIntegrations ? '' : ' is-single')}>
        <section className="home-section" aria-labelledby={`${id}-start`}>
          <h2 id={`${id}-start`} className="home-section-title">{t('Start')}</h2>
          <div className="home-paper-actions">
            <button type="button" className="home-action is-primary" aria-label={t('New document')} aria-describedby={`${id}-new-desc`} onClick={onCreatePaper}>
              <span className="home-action-icon" aria-hidden="true"><Icon name="plus" size={16}/></span>
              <span className="home-action-copy">
                <span className="home-action-title">{t('New document')}</span>
                <span id={`${id}-new-desc`} className="home-action-desc">{t('Create a blank LaTeX, Typst, or Markdown document')}</span>
              </span>
            </button>

            <button type="button" className="home-action" aria-label={t('Templates')} aria-describedby={`${id}-tpl-desc`} onClick={onBrowseTemplates}>
              <span className="home-action-icon" aria-hidden="true"><Icon name="paper" size={16}/></span>
              <span className="home-action-copy">
                <span className="home-action-title">{t('Templates')}</span>
                <span id={`${id}-tpl-desc`} className="home-action-desc">{t('Browse conference, journal, and thesis templates')}</span>
              </span>
            </button>

            <button type="button" className="home-action" aria-label={t('Import or open')} aria-describedby={`${id}-imp-desc`} onClick={onImportPaper}>
              <span className="home-action-icon" aria-hidden="true"><Icon name="download" size={16}/></span>
              <span className="home-action-copy">
                <span className="home-action-title">{t('Import or open')}</span>
                <span id={`${id}-imp-desc`} className="home-action-desc">{t('Folder, ZIP archive, arXiv, or GitHub link')}</span>
              </span>
            </button>

            <button type="button" className="home-action" aria-label={t('Example project')} aria-describedby={`${id}-ex-desc`} onClick={onTryExample}>
              <span className="home-action-icon" aria-hidden="true"><Icon name="sparkles" size={16}/></span>
              <span className="home-action-copy">
                <span className="home-action-title">{t('Example project')}</span>
                <span id={`${id}-ex-desc`} className="home-action-desc">{t('Try PDF annotations and visual diff review')}</span>
              </span>
            </button>
          </div>
        </section>

        {showIntegrations && <section className="home-section home-side" aria-labelledby={`${id}-connect-sync`}>
          <h2 id={`${id}-connect-sync`} className="home-section-title">{t('Connect & sync')}</h2>
          <div className="home-integrations">
            {showConnect && (connectSignedIn ? <button type="button" className="home-card" aria-label={t('Papilot Connect')} aria-describedby={`${id}-connect-status ${id}-connect-desc`} onClick={onOpenConnect}>
              <span className="home-card-icon is-connect-compact" aria-hidden="true"><PapilotMark size={17}/></span>
              <span className="home-card-copy">
                <span className="home-card-head">
                  <span className="home-card-title-group">
                    <span className="home-card-title">{t('Papilot Connect')}</span>
                    <span id={`${id}-connect-status`} className={'home-card-status' + (connectOnline ? ' is-connected' : '')}>
                      {connectOnline && <span className="home-card-dot" aria-hidden="true"/>}
                      <span>{connectOnline ? t('Connected') : t('Signed in')}</span>
                    </span>
                  </span>
                  <span className="home-card-arrow" aria-hidden="true"><Icon name="arrowRight" size={14}/></span>
                </span>
                <span id={`${id}-connect-desc`} className="home-card-desc">{connectAccount || t('Manage linked computers and synced settings')}</span>
              </span>
            </button> : <button type="button" className="home-card is-featured" aria-label={t('Papilot Connect')} aria-describedby={`${id}-connect-desc`} onClick={onOpenConnect}>
              <span className="home-card-top">
                <span className="home-card-icon is-connect" aria-hidden="true"><PapilotMark size={20}/></span>
                <span className="home-card-copy">
                  <span className="home-card-title">{t('Papilot Connect')}</span>
                  <span id={`${id}-connect-desc`} className="home-card-desc">{t('Access your documents across your computers and devices, with synced settings.')}</span>
                </span>
              </span>
              <span className="home-card-footer">
                <span className="home-card-cta">
                  <span>{t('Sign in')}</span>
                  <Icon name="arrowRight" size={13}/>
                </span>
              </span>
            </button>)}

            {showOverleaf && <button type="button" className="home-card" aria-label={overleafLabel} aria-describedby={`${id}-overleaf-desc`} onClick={onSyncOverleaf}>
              <span className="home-card-icon is-overleaf" aria-hidden="true"><BrandIcon name="overleaf" size={16}/></span>
              <span className="home-card-copy">
                <span className="home-card-head">
                  <span className="home-card-title">{overleafLabel}</span>
                  <span className="home-card-arrow" aria-hidden="true"><Icon name="arrowRight" size={14}/></span>
                </span>
                <span id={`${id}-overleaf-desc`} className="home-card-desc">{t('Two-way sync with an existing Overleaf project')}</span>
              </span>
            </button>}
          </div>
        </section>}
      </div>
    </div>
  </div>;
}
