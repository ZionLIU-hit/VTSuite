import React, { useEffect, useRef } from 'react';

export function downloadHistoryDiagnostics(filename: string, contents: unknown) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(contents, null, 2)], { type: 'application/json' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function HistoryDialog({ title, onClose, className = '', modal = true, children }: {
  title: string;
  onClose(): void;
  className?: string;
  modal?: boolean;
  children: React.ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (modal) dialog.showModal(); else dialog.show();
    return () => dialog.close();
  }, [modal]);
  return <dialog ref={ref} className={`vh-dialog ${className}`} aria-label={title} aria-modal={modal}
    onCancel={event => { event.preventDefault(); onClose(); }}
    onKeyDown={event => {
      if (!modal && event.key === 'Escape' && !event.defaultPrevented) { event.preventDefault(); onClose(); return; }
      if (event.key !== 'Enter' || event.defaultPrevented || event.nativeEvent.isComposing) return;
      const input = event.target;
      if (!(input instanceof HTMLInputElement) || input.type !== 'text') return;
      const action = event.currentTarget.querySelector<HTMLButtonElement>('footer button.vtm-confirm-action:not(:disabled)');
      if (action) { event.preventDefault(); action.click(); }
    }}>{children}</dialog>;
}
