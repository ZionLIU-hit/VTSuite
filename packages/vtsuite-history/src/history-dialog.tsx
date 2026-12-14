import React, { useEffect, useRef, useState } from 'react';

export function downloadHistoryDiagnostics(filename: string, contents: unknown) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(contents, null, 2)], { type: 'application/json' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function HistoryDialog({ title, onClose, className = '', modal = true, draggable = true, initialPosition, onActivate, children }: {
  title: string;
  onClose(): void;
  className?: string;
  modal?: boolean;
  draggable?: boolean;
  initialPosition?: { left?: number; right?: number; top?: number };
  onActivate?(): void;
  children: React.ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const [position, setPosition] = useState<{ x: number; y: number }>();
  const dragRef = useRef<{ startX: number; startY: number; left: number; top: number; width: number }>();
  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    setPosition(undefined);
    if (modal) dialog.showModal(); else dialog.show();
    return () => dialog.close();
  }, [modal]);
  const handlePointerDown = (event: React.PointerEvent<HTMLDialogElement>) => {
    if (!draggable || event.button !== 0) return;
    const target = event.target as HTMLElement | null;
    if (!target?.closest('header') || target.closest('button, input, select, textarea, a')) return;
    const dialog = ref.current;
    if (!dialog) return;
    const rect = dialog.getBoundingClientRect();
    dragRef.current = { startX: event.clientX, startY: event.clientY, left: rect.left, top: rect.top, width: rect.width };
    dialog.setPointerCapture(event.pointerId);
    event.preventDefault();
  };
  const handlePointerMove = (event: React.PointerEvent<HTMLDialogElement>) => {
    const drag = dragRef.current;
    if (!drag || !event.currentTarget.hasPointerCapture(event.pointerId)) return;
    const x = Math.max(4, Math.min(window.innerWidth - Math.min(drag.width, 120), drag.left + (event.clientX - drag.startX)));
    const y = Math.max(4, Math.min(window.innerHeight - 44, drag.top + (event.clientY - drag.startY)));
    setPosition({ x, y });
  };
  const handlePointerUp = (event: React.PointerEvent<HTMLDialogElement>) => {
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
    dragRef.current = undefined;
  };
  const style: React.CSSProperties | undefined = position
    ? { position: 'fixed', left: position.x, top: position.y, right: 'auto', bottom: 'auto', margin: 0 }
    : initialPosition
      ? {
        position: 'fixed', margin: 0,
        ...(initialPosition.left !== undefined ? { left: initialPosition.left, right: 'auto' } : {}),
        ...(initialPosition.right !== undefined ? { right: initialPosition.right, left: 'auto' } : {}),
        ...(initialPosition.top !== undefined ? { top: initialPosition.top, bottom: 'auto' } : {}),
      }
      : undefined;
  return <dialog ref={ref} className={`vh-dialog ${className}`} aria-label={title} aria-modal={modal} style={style}
    onPointerDown={event => { onActivate?.(); handlePointerDown(event); }} onFocus={onActivate}
    onPointerMove={handlePointerMove} onPointerUp={handlePointerUp} onPointerCancel={handlePointerUp}
    onCancel={event => { event.preventDefault(); event.stopPropagation(); onClose(); }}
    onKeyDown={event => {
      if (!modal && event.key === 'Escape' && !event.defaultPrevented) { event.preventDefault(); onClose(); return; }
      if (event.key !== 'Enter' || event.defaultPrevented || event.nativeEvent.isComposing) return;
      const input = event.target;
      if (!(input instanceof HTMLInputElement) || input.type !== 'text') return;
      const action = event.currentTarget.querySelector<HTMLButtonElement>('footer button.vtm-confirm-action:not(:disabled)');
      if (action) { event.preventDefault(); action.click(); }
    }}>{children}</dialog>;
}
