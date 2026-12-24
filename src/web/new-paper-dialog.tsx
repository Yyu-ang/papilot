import { useEffect, useId, useRef, useState } from 'react';
import type { ComponentProps } from 'react';
import { CreatePaperPanel } from './create-paper-dialog.tsx';
import { ImportPanel } from './import-dialog.tsx';
import { Icon } from './icons.tsx';
import { t } from './i18n.ts';
import './new-paper-dialog.css';

type Tab = 'blank' | 'import' | 'templates';
type Props = Omit<ComponentProps<typeof ImportPanel>, 'onBusyChange'> & {
  initialTab?: Tab;
  preset?: { id: string; version: string };
  example?: boolean;
};
export function NewPaperDialog({ initialTab = 'blank', preset, example, onClose, ...props }: Props) {
  const dialog = useRef<HTMLDialogElement>(null), id = useId();
  const content = useRef<HTMLElement>(null), backdropPointer = useRef<number | null>(null), dismissOnClick = useRef(false);
  const [tab, setTab] = useState<Tab>(preset || example ? 'templates' : initialTab);
  const [importVisited, setImportVisited] = useState(initialTab === 'import');
  const [createVisited, setCreateVisited] = useState(Boolean(preset || example) || initialTab !== 'import');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    const element = dialog.current!;
    element.showModal();
    element.querySelector<HTMLInputElement>('[role="tabpanel"]:not([hidden]) input:not([hidden])')?.focus();
    return () => element.close();
  }, []);
  function select(next: Tab) {
    if (busy) return;
    if (next === 'import') setImportVisited(true);
    else setCreateVisited(true);
    setTab(next);
  }
  function close() {
    if (busy) return;
    // Close while the element is still connected so the browser can return
    // focus before React unmounts the dialog.
    dialog.current?.close();
    onClose();
  }
  const tabs = [
    { value: 'blank', label: t('Blank'), icon: 'plus' },
    { value: 'import', label: t('Import or open'), icon: 'download' },
    { value: 'templates', label: t('Templates'), icon: 'paper' },
  ] as const;
  return <dialog ref={dialog} className="modal-backdrop new-paper-backdrop" aria-labelledby={id + '-title'}
    onCancel={event => { if (event.target !== event.currentTarget) return; event.preventDefault(); close(); }}
    onPointerDown={event => {
      if (!event.isPrimary) return;
      dismissOnClick.current = false;
      backdropPointer.current = event.button === 0 && event.target === event.currentTarget ? event.pointerId : null;
    }}
    onPointerCancel={event => {
      if (backdropPointer.current !== event.pointerId) return;
      backdropPointer.current = null;
      dismissOnClick.current = false;
    }}
    onPointerUp={event => {
      if (backdropPointer.current !== event.pointerId) return;
      backdropPointer.current = null;
      if (event.target !== event.currentTarget) return;
      const bounds = content.current?.getBoundingClientRect();
      // Touch can keep the original pointer target even after moving into the dialog;
      // defer dismissal until click so touch compatibility events stay absorbed by the backdrop.
      dismissOnClick.current = Boolean(bounds && (event.clientX < bounds.left || event.clientX > bounds.right || event.clientY < bounds.top || event.clientY > bounds.bottom));
    }}
    onClick={event => {
      const dismiss = dismissOnClick.current;
      dismissOnClick.current = false;
      if (dismiss && event.target === event.currentTarget) close();
    }}>
    <section ref={content} className="modal new-paper-dialog">
      <button type="button" className="modal-close icon-button" aria-label={t('Close')} disabled={busy} onClick={close}><Icon name="close"/></button>
      <h2 id={id + '-title'}>{props.source === 'overleaf' && tab === 'import' ? t('Sync with Overleaf') : t('New document')}</h2>
      <div className="new-paper-tabs" role="tablist" aria-label={t('Document source')} onKeyDown={event => {
        if (busy || !['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
        const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
        const current = buttons.indexOf(event.target as HTMLButtonElement);
        if (current < 0) return;
        event.preventDefault();
        const next = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1 : (current + (event.key === 'ArrowRight' ? 1 : -1) + buttons.length) % buttons.length;
        buttons[next].focus(); select(tabs[next].value);
      }}>
        {tabs.map(item => <button key={item.value} type="button" role="tab" id={id + '-' + item.value} aria-selected={tab === item.value} tabIndex={tab === item.value ? 0 : -1} disabled={busy} onClick={() => select(item.value)}><Icon name={item.icon} size={15}/>{item.label}</button>)}
      </div>
      <div role="tabpanel" aria-labelledby={id + '-' + (tab === 'templates' ? 'templates' : 'blank')} hidden={tab === 'import'}>
        {createVisited && <CreatePaperPanel api={props.api} onDone={props.onDone} preset={preset} example={example} tab={tab === 'templates' ? 'templates' : 'blank'} active={tab !== 'import'} onBusyChange={setBusy}/>}
      </div>
      <div role="tabpanel" aria-labelledby={id + '-import'} hidden={tab !== 'import'}>
        {importVisited && <ImportPanel {...props} onClose={close} onBusyChange={setBusy}/>}
      </div>
    </section>
  </dialog>;
}
