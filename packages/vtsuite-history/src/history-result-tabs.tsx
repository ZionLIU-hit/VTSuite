import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { historyTabKey, nsToLocalInput, type HistoryQueryTab } from './controller.js';
import { useDismissibleDetails } from './figure-tools.js';

const useBeforePaint = typeof document === 'undefined' ? useEffect : useLayoutEffect;
const minimumTabWidth = 136;
const tabGap = 2;
const overflowReserve = 38;

export function splitHistoryResultTabs(tabs: readonly HistoryQueryTab[], activeTabId: string, width: number) {
  const ordered = [...tabs].reverse();
  const fit = (available: number) => Math.max(1, Math.floor((available + tabGap) / (minimumTabWidth + tabGap)));
  if (ordered.length <= fit(width)) return { ordered, visible: ordered, hidden: [] };

  const visible = ordered.slice(0, fit(width - overflowReserve));
  const active = ordered.find(tab => historyTabKey(tab) === activeTabId);
  if (active && !visible.includes(active)) visible[visible.length - 1] = active;
  const shown = new Set(visible);
  return { ordered, visible, hidden: ordered.filter(tab => !shown.has(tab)) };
}

function description(tab: HistoryQueryTab) {
  const end = (BigInt(tab.toNs) - 1n).toString();
  const time = (ns: string) => nsToLocalInput(ns).replace('T', ' ');
  return `${tab.title}\n${tab.columns.length} 项遥测\n接收时间：${time(tab.fromNs)} ～ ${time(end)}`;
}

function ResultIcon({ plot }: { plot: boolean }) {
  return <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none"
    stroke={plot ? '#3479ae' : '#477e50'} strokeWidth="1.4">
    {plot ? <path d="M1.5 2v11.5H15M3 10l3.5-3.5L9 8l5-5" />
      : <><rect x="1.5" y="1.5" width="13" height="13" rx="1.2" /><path d="M2 5.5h12M6 2v12M2 10h12" /></>}
  </svg>;
}

export function HistoryResultTabs({ tabs, pane, activeTabId, onActivate, onClose, onMove, onFloat, onRename, onDetails }: {
  tabs: readonly HistoryQueryTab[];
  pane: 'left' | 'right';
  activeTabId: string;
  onActivate(id: string): void;
  onClose(id: string): void | Promise<void>;
  onMove(id: string): void;
  onFloat(id: string): void;
  onRename(tab: HistoryQueryTab): void;
  onDetails(id: string): void;
}) {
  const strip = useRef<HTMLDivElement>(null);
  const overflow = useRef<HTMLDetailsElement>(null);
  const tabElements = useRef(new Map<string, HTMLButtonElement>());
  const pendingFocus = useRef<string>();
  const closingFocusedTab = useRef<string>();
  const [width, setWidth] = useState(0);
  const [menu, setMenu] = useState<{ id: string; x: number; y: number; trigger: HTMLButtonElement }>();
  const menuElement = useRef<HTMLDivElement>(null);
  const menuTab = tabs.find(tab => historyTabKey(tab) === menu?.id);
  const dismissOverflow = useDismissibleDetails(overflow);
  const { ordered, visible, hidden } = useMemo(() => splitHistoryResultTabs(tabs, activeTabId, width), [tabs, activeTabId, width]);

  useBeforePaint(() => {
    const element = strip.current;
    if (!element) return;
    setWidth(element.clientWidth);
    if (typeof ResizeObserver === 'undefined') {
      const measure = () => setWidth(element.clientWidth);
      window.addEventListener('resize', measure);
      return () => window.removeEventListener('resize', measure);
    }
    const observer = new ResizeObserver(entries => setWidth(Math.floor(entries[0]?.contentRect.width ?? 0)));
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  useBeforePaint(() => {
    if (pendingFocus.current) {
      const element = tabElements.current.get(pendingFocus.current);
      if (element) { pendingFocus.current = undefined; element.focus(); }
    }
    if (closingFocusedTab.current && !tabs.some(tab => historyTabKey(tab) === closingFocusedTab.current)) {
      closingFocusedTab.current = undefined;
      if (document.activeElement === document.body) tabElements.current.get(activeTabId)?.focus();
    }
  }, [activeTabId, tabs, visible]);

  const activateAndFocus = (id: string) => {
    if (id === activeTabId) tabElements.current.get(id)?.focus();
    else pendingFocus.current = id;
    onActivate(id);
  };
  const closeTab = (event: React.MouseEvent<HTMLButtonElement>, id: string, inOverflow = false) => {
    if (document.activeElement === event.currentTarget) {
      closingFocusedTab.current = id;
      if (inOverflow) overflow.current?.querySelector('summary')?.focus();
    }
    void onClose(id);
  };
  const openMenu = (event: React.MouseEvent<HTMLElement> | React.KeyboardEvent<HTMLButtonElement>, id: string, keyboard = false) => {
    event.preventDefault();
    event.stopPropagation();
    const trigger = keyboard ? event.currentTarget as HTMLButtonElement : event.currentTarget.querySelector('button')!;
    const rect = trigger.getBoundingClientRect();
    const x = keyboard ? rect.left : (event as React.MouseEvent).clientX;
    const y = keyboard ? rect.bottom : (event as React.MouseEvent).clientY;
    setMenu({ id, x, y, trigger });
  };
  useBeforePaint(() => {
    if (!menu || !menuTab || !menuElement.current) return;
    const element = menuElement.current;
    element.style.left = Math.max(4, Math.min(menu.x, window.innerWidth - element.offsetWidth - 4)) + 'px';
    element.style.top = Math.max(4, Math.min(menu.y, window.innerHeight - element.offsetHeight - 4)) + 'px';
    element.querySelector<HTMLElement>('[role=menuitem]:not(:disabled)')?.focus();
  }, [menu, !!menuTab]);
  useEffect(() => {
    if (!menu) return;
    const dismiss = () => setMenu(undefined);
    const outside = (event: PointerEvent) => {
      if (!menuElement.current?.contains(event.target as Node)) dismiss();
    };
    window.addEventListener('pointerdown', outside);
    window.addEventListener('blur', dismiss);
    window.addEventListener('resize', dismiss);
    return () => {
      window.removeEventListener('pointerdown', outside);
      window.removeEventListener('blur', dismiss);
      window.removeEventListener('resize', dismiss);
    };
  }, [menu]);
  const runMenu = (action?: () => void) => {
    setMenu(undefined);
    const fallback = overflow.current?.querySelector('summary') ?? tabElements.current.get(activeTabId);
    (menu!.trigger.isConnected && menu!.trigger.getClientRects().length ? menu!.trigger : fallback)?.focus();
    action?.();
  };
  const closePaneTabs = async (keepId?: string) => {
    for (const tab of ordered) {
      const id = historyTabKey(tab);
      // Query and Agent figure tabs may share a native handle.
      if (id !== keepId) await onClose(id);
    }
  };
  const handleMenuKey = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      runMenu();
      return;
    }
    const items = [...event.currentTarget.querySelectorAll<HTMLElement>('[role=menuitem]:not(:disabled)')];
    const index = items.indexOf(document.activeElement as HTMLElement);
    const next = event.key === 'ArrowDown' ? (index + 1) % items.length
      : event.key === 'ArrowUp' ? (index + items.length - 1) % items.length
      : event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1 : -1;
    if (next < 0) return;
    event.preventDefault();
    items[next]?.focus();
  };
  const handleNavigation = (event: React.KeyboardEvent<HTMLButtonElement>, id: string) => {
    if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
      openMenu(event, id, true);
      return;
    }
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const index = ordered.findIndex(tab => historyTabKey(tab) === id);
    const last = ordered.length - 1;
    const next = event.key === 'ArrowRight' ? (index < last ? index + 1 : 0)
      : event.key === 'ArrowLeft' ? (index > 0 ? index - 1 : last)
      : event.key === 'Home' ? 0 : event.key === 'End' ? last : -1;
    if (!ordered[next]) return;
    event.preventDefault();
    activateAndFocus(historyTabKey(ordered[next]!));
  };

  return <div className="vh-tabs">
    <div ref={strip} className="vh-tab-strip" style={{ '--vh-tab-strip-width': `${width}px` } as React.CSSProperties}>
      <div className="vh-tab-list" role="tablist" aria-label="历史查询结果">
        {visible.map(tab => {
          const id = historyTabKey(tab);
          const active = id === activeTabId;
          return <div className="vh-result-tab" role="presentation" key={id} data-active={active} onContextMenu={event => openMenu(event, id)}>
            <button type="button" role="tab" data-history-tab-id={id} aria-selected={active} aria-haspopup="menu" tabIndex={active ? 0 : -1}
              ref={element => { if (element) tabElements.current.set(id, element); else tabElements.current.delete(id); }}
              aria-label={tab.title} title={description(tab)} onClick={() => onActivate(id)} onKeyDown={event => handleNavigation(event, id)}>
              <ResultIcon plot={tab.view === 'plot'} /><span>{tab.title}</span>
            </button>
            <button type="button" className="vh-result-tab-close" data-history-close-tab-id={id}
              aria-label={`关闭结果：${tab.title}`} title={`关闭「${tab.title}」`}
              onClick={event => closeTab(event, id)}>×</button>
          </div>;
        })}
      </div>
      {hidden.length > 0 && <details ref={overflow} className="vh-tabs-overflow" {...dismissOverflow}>
        <summary aria-label={`更多历史查询结果（${hidden.length}）`} title={`更多结果（${hidden.length}）`}>
          <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor"
            strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"><path d="m4 6 4 4 4-4" /></svg>
        </summary>
        <ul className="vh-tabs-overflow-list" aria-label="其他历史查询结果">
          {hidden.map(tab => {
            const id = historyTabKey(tab);
            return <li key={id} data-history-overflow-tab-id={id} onContextMenu={event => openMenu(event, id)}>
              <button type="button" className="vh-tabs-overflow-tab" aria-haspopup="menu" title={description(tab)} onKeyDown={event => {
                if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) openMenu(event, id, true);
              }} onClick={() => {
                if (overflow.current) overflow.current.open = false;
                activateAndFocus(id);
              }}><ResultIcon plot={tab.view === 'plot'} /><span>{tab.title}</span></button>
              <button type="button" className="vh-result-tab-close" data-history-close-tab-id={id}
                aria-label={`关闭结果：${tab.title}`} title={`关闭「${tab.title}」`}
                onClick={event => closeTab(event, id, true)}>×</button>
            </li>;
          })}
        </ul>
      </details>}
      {menu && menuTab && <div ref={menuElement} className="vh-copy-menu vh-tab-menu" role="menu" aria-label="历史查询标签操作"
        onKeyDown={handleMenuKey} onBlur={event => {
          if (!event.currentTarget.contains(event.relatedTarget)) setMenu(undefined);
        }}>
        {([
          [pane === 'left' ? '移到右侧并排' : '移到左侧', () => onMove(menu.id)],
          ['移出窗口', () => onFloat(menu.id)],
          ['重命名标签…', () => onRename(menuTab)],
          ['查询详情…', () => onDetails(menu.id)],
        ] as const).map(([label, action]) => <button key={label} type="button" role="menuitem" onClick={() => runMenu(action)}>{label}</button>)}
        <hr role="separator" />
        <button type="button" role="menuitem" onClick={() => runMenu(() => {
          closingFocusedTab.current = menu.id;
          void onClose(menu.id);
        })}>关闭</button>
        <button type="button" role="menuitem" disabled={ordered.length === 1} onClick={() => runMenu(() => {
          activateAndFocus(menu.id);
          void closePaneTabs(menu.id);
        })}>关闭其他</button>
        <button type="button" role="menuitem" onClick={() => runMenu(() => void closePaneTabs())}>清理标签</button>
      </div>}
    </div>
  </div>;
}
