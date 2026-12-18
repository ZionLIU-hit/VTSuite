import React, { useEffect, useRef, useState } from 'react';

type Widths = Record<string, number>;
const clamp = (width: number) => Math.max(64, Math.min(1600, Math.round(width)));

function savedWidths(key: string): Widths {
  try {
    const data = JSON.parse(localStorage.getItem(key) ?? '{}');
    return Object.fromEntries(Object.entries(data).filter((entry): entry is [string, number] =>
      typeof entry[1] === 'number' && entry[1] >= 64 && entry[1] <= 1600));
  } catch { return {}; }
}

export function useHistoryTableWidths(container: React.RefObject<HTMLDivElement>, columns: { key: string }[],
  storageKey: string, rowIndex: boolean) {
  const [viewport, setViewport] = useState(0);
  const [saved, setSaved] = useState(() => ({ key: storageKey, widths: savedWidths(storageKey) }));
  const widths = saved.key === storageKey ? saved.widths : savedWidths(storageKey);
  const drag = useRef<{ key: string; storageKey: string; pointer: number; x: number; start: Widths; next?: Widths }>();
  useEffect(() => {
    const element = container.current;
    if (!element || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => setViewport(element.clientWidth));
    observer.observe(element);
    return () => observer.disconnect();
  }, [container]);
  const indexWidth = rowIndex ? 42 : 0;
  const fitted = Math.max(110, Math.min(1600, Math.floor((viewport - 280 - indexWidth) / Math.max(1, columns.length))));
  const defaultWidth = (key: string) => key === 'time' ? 280 : fitted;
  const widthOf = (key: string) => widths[key] ?? defaultWidth(key);
  const keys = ['time', ...columns.map(column => column.key)];
  const tableWidth = keys.reduce((sum, key) => sum + widthOf(key), indexWidth);
  const freeze = () => ({ ...widths, ...Object.fromEntries(keys.map(key => [key, widthOf(key)])) });
  const commit = (next: Widths) => {
    setSaved({ key: storageKey, widths: next });
    try { localStorage.setItem(storageKey, JSON.stringify(next)); } catch { /* session only */ }
  };
  const finish = (e: React.PointerEvent<HTMLDivElement>) => {
    const current = drag.current;
    if (!current || current.pointer !== e.pointerId) return;
    drag.current = undefined;
    if (current.storageKey === storageKey && current.next) commit(current.next);
    if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
  };
  const resizer = (key: string) => <div className="vh-table-resizer" role="separator" aria-orientation="vertical"
    aria-label="调整列宽" tabIndex={0} aria-valuenow={widthOf(key)} aria-valuemin={64} aria-valuemax={1600}
    onPointerDown={e => {
      if (e.button !== 0 || drag.current) return;
      e.preventDefault(); e.stopPropagation();
      drag.current = { key, pointer: e.pointerId, x: e.clientX, start: freeze(), storageKey };
      e.currentTarget.setPointerCapture(e.pointerId);
    }}
    onPointerMove={e => {
      const current = drag.current;
      if (!current || current.pointer !== e.pointerId || current.key !== key || current.storageKey !== storageKey) return;
      const next = clamp(current.start[key]! + e.clientX - current.x);
      if (next === (current.next ?? current.start)[key]) return;
      current.next = { ...current.start, [key]: next };
      setSaved({ key: storageKey, widths: current.next });
    }}
    onPointerUp={finish} onPointerCancel={finish} onLostPointerCapture={finish}
    onDoubleClick={e => { e.stopPropagation(); commit({ ...freeze(), [key]: defaultWidth(key) }); }}
    onKeyDown={e => {
      if (!['ArrowLeft','ArrowRight','Home'].includes(e.key)) return;
      e.preventDefault(); e.stopPropagation();
      const step = e.shiftKey ? 1 : 8;
      commit({ ...freeze(), [key]: e.key === 'Home' ? defaultWidth(key) : clamp(widthOf(key) + (e.key === 'ArrowLeft' ? -step : step)) });
    }}/>;
  const colgroup = <colgroup>{rowIndex && <col style={{ width: indexWidth }}/>}
    {keys.map(key => <col key={key} style={{ width: widthOf(key) }}/>)}</colgroup>;
  return { tableWidth, resizer, colgroup };
}
