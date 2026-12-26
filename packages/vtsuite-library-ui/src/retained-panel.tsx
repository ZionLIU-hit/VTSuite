import React, { createContext, useContext, useLayoutEffect, useRef, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import type { Context } from '@deepseek-ai/cordis';
import type { LibraryController } from './client.js';

const Visible = createContext(true);
export const usePanelVisible = () => useContext(Visible);

// DSH replaces the main slot on navigation. Keep the editor tree in the
// window's shell, moving only its portal container into the current main slot.
// A detached container is outside document focus, layout and hit testing.
export function retainedPanel<P extends object>(ctx: Pick<Context, 'slots'>, library: LibraryController,
    id: string, Component: React.ComponentType<P>) {
  type Visit = { props: P; model: string; visible: boolean };
  let visit: Visit | undefined;
  let container: HTMLDivElement;
  const listeners = new Set<() => void>();
  const subscribe = (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn); }; };
  const snapshot = () => visit;
  const update = (next: Visit) => {
    visit = next;
    for (const fn of listeners) fn();
  };

  function PanelTree() {
    const current = useSyncExternalStore(subscribe, snapshot);
    const shared = useSyncExternalStore(library.subscribe, library.getSnapshot);
    const owner = library.isPanelOwner(id);
    // The slot unmounts on suspension. Keep the editor in its detached portal,
    // invisible and unfocusable, until this window renews or loses its lease.
    const paused = library.windows.suspended && library.windows.find(id)?.windowId === library.windows.config?.windowId;
    if (!current || (!owner && !paused) || current.model !== shared.selectedId) return null;
    return createPortal(<Visible.Provider value={owner && current.visible}>
      <Component key={current.model} {...current.props}/>
    </Visible.Provider>, container);
  }
  ctx.slots.inject('shell.overlay', () => ctx.slots.register({ name: 'shell.overlay', id: id + '-workspace' }, PanelTree));

  return function PanelSlot(props: P) {
    const host = useRef<HTMLDivElement>(null);
    const { selectedId } = useSyncExternalStore(library.subscribe, library.getSnapshot);
    useLayoutEffect(() => {
      const anchor = host.current!;
      if (!container) {
        container = document.createElement('div');
        container.style.display = 'contents';
      }
      anchor.appendChild(container);
      return () => {
        if (container.parentNode !== anchor) return;
        container.remove();
        if (visit) update({ ...visit, visible: false });
      };
    }, []);
    useLayoutEffect(() => { update({ props, model: selectedId, visible: true }); }, [props, selectedId]);
    return <div ref={host} style={{display:'contents'}}/>;
  };
}

// Temporary navigation must never perform a discard. Closing a file or
// replacing the selected command still uses the editor's own discard dialog.
export function ProtocolLeavePrompt({ library, panel, dirty, busy, save, title }: {
  library: LibraryController; panel: string; dirty: boolean; busy?: boolean;
  save(go: () => void): void; title: string;
}) {
  const visible = usePanelVisible();
  const [next, setNext] = React.useState<() => void>();
  const dialog = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    if (!visible || !dirty) { setNext(undefined); return; }
    return library.beforePanelLeave(panel, go => setNext(() => go));
  }, [library, panel, visible, dirty]);
  useLayoutEffect(() => {
    const node = dialog.current;
    if (!node || !next || !visible) return;
    node.showModal();
    return () => node.close();
  }, [next, visible]);
  if (!next || !visible) return null;
  return <dialog ref={dialog} className="vt-dialog vt-protocol-leave" aria-label={title + '尚未保存'}
    onCancel={() => setNext(undefined)} onKeyDown={e => e.stopPropagation()}>
    <header><h2>{title}尚未保存</h2></header>
    <p>{busy ? '当前编辑还未完成。可以保留草稿并切换，回来后再继续。' : '切回来可以继续编辑。保留的草稿仅在当前窗口有效。'}</p>
    <footer>
      <button type="button" onClick={() => setNext(undefined)}>取消</button>
      <button type="button" onClick={() => { setNext(undefined); next(); }}>保留草稿并切换</button>
      <button type="button" className="vt-primary" disabled={busy}
        onClick={() => { setNext(undefined); save(next); }}>保存后切换</button>
    </footer>
  </dialog>;
}
