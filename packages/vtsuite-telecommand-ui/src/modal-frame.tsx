import React from 'react';
import type { LibraryController } from '../../vtsuite-library-ui/src/client.js';
import { TelecommandController } from './controller.js';
import { useTc } from './components.js';
export interface ModalProps { controller: TelecommandController; library: LibraryController; pickDirectory(): Promise<string | null> }
export function Frame({ title, controller, children, footer, wide = false, onClose, className = '' }: { title: string; controller: TelecommandController; children: React.ReactNode; footer: React.ReactNode; wide?: boolean; onClose?: () => void; className?: string }) {
  const state = useTc(controller);
  const close = onClose ?? (() => controller.patch({ modal: null }));
  return <div className="vtc-modal-mask" data-draft={['protocol-file','field-editor','save-bin','catalog-edit','create-category','command-new','command-clone'].includes(state.modal?.kind ?? '') || undefined} onKeyDown={e => { if (e.key === 'Escape' && !state.busy) { e.stopPropagation(); close(); } }}><section className={'vtc-modal ' + (wide ? 'is-wide ' : '') + className} role="dialog" aria-modal="true" aria-label={title}><header><h2>{title}</h2><button aria-label="关闭对话框" disabled={!!state.busy} onClick={close}>×</button></header><div className="vtc-modal-content">{children}{state.error && <p className="vtc-form-error" role="alert">{state.error}</p>}</div><footer>{footer}</footer></section></div>;
}
export function Cancel({ controller }: { controller: TelecommandController }) { return <button disabled={!!controller.getSnapshot().busy} onClick={() => controller.patch({ modal: null })}>取消</button>; }
