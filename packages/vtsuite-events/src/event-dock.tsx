import React, { useEffect, useLayoutEffect, useRef } from 'react';
import { createPortal } from 'react-dom';

const useBrowserLayout = typeof window === 'undefined' ? useEffect : useLayoutEffect;
const owner = new WeakMap<HTMLElement, HTMLElement>();
type Bounds = Pick<DOMRect, 'left' | 'right' | 'top' | 'bottom'>;

// The panel may be detached from the main window. Keep the icon rail and
// the optional agent column outside the event log in either window.
export function eventBounds(anchor: Bounds, main: Bounds, sidebar?: Bounds, explorer?: Bounds) {
  const height = anchor.bottom - anchor.top;
  const top = Math.min(anchor.top, main.bottom - height);
  const extend = !!sidebar && !!explorer && explorer.right > explorer.left
    && explorer.left < anchor.left && explorer.right <= anchor.left + 1 && sidebar.bottom > top;
  const left = extend ? Math.max(0, explorer.left) : anchor.left;
  return { left, top, width: anchor.right - left, height, reserve: extend ? sidebar.bottom - top : 0 };
}

export function resizeEventHeight(height: number) {
  return Math.max(120, Math.min(420, Math.round(height)));
}

// The explorer and workbench belong to different DSH slots, each with its
// own overflow clipping. Reserve space in both and render a single timeline.
export function EventDock({ active = true, collapsed, height, children }: {
  active?: boolean; collapsed: boolean; height: number; children: React.ReactNode;
}) {
  const space = useRef<HTMLDivElement>(null);
  const panel = useRef<HTMLElement>(null);
  const syncLayout = useRef<() => void>();
  useBrowserLayout(() => {
    const anchor = space.current, node = panel.current;
    if (!active || !anchor || !node || !anchor.parentElement) return;
    const main = anchor.parentElement;
    const doc = anchor.ownerDocument;
    let sidebar: HTMLElement | null = null;
    let explorer: HTMLElement | null = null;
    const release = () => {
      if (sidebar && owner.get(sidebar) === anchor) {
        sidebar.style.removeProperty('--vt-event-space');
        owner.delete(sidebar);
      }
    };
    const sync = () => {
      if (!anchor.isConnected || !anchor.offsetHeight || !anchor.offsetWidth) {
        node.hidden = true;
        release();
        return;
      }
      if (!explorer?.isConnected) {
        release();
        explorer = doc.querySelector<HTMLElement>('.vt-sidebar > .vt-explorer');
        sidebar = explorer?.parentElement ?? null;
        if (sidebar && explorer) {
          // The explorer itself shrinks when the dock grows. Only watch the
          // outer sidebar geometry and explicit visibility to avoid feedback.
          observer.observe(sidebar);
          visibility.observe(explorer, { attributes: true, attributeFilter: ['hidden'] });
        }
      }
      const rect = eventBounds(anchor.getBoundingClientRect(), main.getBoundingClientRect(),
        sidebar?.getBoundingClientRect(), explorer?.getBoundingClientRect());
      node.hidden = false;
      Object.assign(node.style, { left: rect.left + 'px', top: rect.top + 'px', width: rect.width + 'px', height: rect.height + 'px' });
      if (sidebar && rect.reserve) {
        owner.set(sidebar, anchor);
        sidebar.style.setProperty('--vt-event-space', rect.reserve + 'px');
      } else release();
    };
    // A resize also relays out the virtualized trees and table headers.
    // Coalesce notifications and write geometry outside the observer loop.
    let frame = 0;
    const schedule = () => {
      if (!frame) frame = window.requestAnimationFrame(() => { frame = 0; sync(); });
    };
    const observer = new ResizeObserver(schedule);
    const visibility = new MutationObserver(schedule);
    observer.observe(anchor);
    observer.observe(main);
    window.addEventListener('resize', schedule);
    syncLayout.current = sync;
    return () => {
      syncLayout.current = undefined;
      visibility.disconnect();
      observer.disconnect();
      window.removeEventListener('resize', schedule);
      window.cancelAnimationFrame(frame);
      release();
    };
  }, [active]);
  useBrowserLayout(() => { syncLayout.current?.(); }, [active, collapsed, height]);
  if (!active) return null;
  const content = <section ref={panel} className={'vte-panel vte-docked' + (collapsed ? ' is-collapsed' : '')}
    aria-label="运行记录">{children}</section>;
  return <div className="vte-space" ref={space} style={{ height: collapsed ? 36 : height }}>
    {typeof document === 'undefined' ? content : createPortal(content, document.body)}
  </div>;
}
