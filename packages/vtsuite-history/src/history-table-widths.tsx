import { widthTransfer } from '../../vtsuite-library-ui/src/column-width.js';
import React, { useEffect, useRef, useState } from 'react';

type Widths = Record<string, number>;
export function historyColumnWidths(keys: string[], viewport: number, saved: Widths): Widths {
  const dataColumns = keys.length - 1;
  const target = Math.max(280 + dataColumns * 110, Math.floor(viewport));
  const fallback = Math.max(110, Math.floor((target - 280) / Math.max(1, dataColumns)));
  const values = keys.map(key => saved[key] ?? (key === 'time' ? 280 : fallback));
  // Restore old layouts without keeping an empty strip or a stale oversized scroll area.
  let spare = target - values.reduce((sum, value) => sum + value, 0);
  if (spare < 0) {
    let room = values.reduce((sum, value) => sum + value - 64, 0);
    values.forEach((width, i) => {
      if (!room) return;
      const take = Math.min(width - 64, Math.round(-spare * (width - 64) / room));
      values[i] -= take;
      spare += take;
      room -= width - 64;
    });
  }
  if (spare > 0) {
    for (let i = dataColumns ? 1 : 0; i < values.length; ++i) {
      const add = Math.floor(spare / (values.length - i));
      values[i] += add;
      spare -= add;
    }
  }
  return Object.fromEntries(keys.map((key, index) => [key, values[index]]));
}

export function resizeHistoryColumns(keys: string[], widths: Widths, key: string, delta: number): Widths {
  const index = keys.indexOf(key);
  const right = keys[index + 1];
  if (index < 0 || !right) return widths;
  const transfer = widthTransfer(widths[key], widths[right], delta, 64, 64, 1600, 1600);
  return {...widths, [key]:widths[key] + transfer, [right]:widths[right] - transfer};
}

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
  const keys = ['time', ...columns.map(column => column.key)];
  const layout = historyColumnWidths(keys, viewport - indexWidth, widths);
  const widthOf = (key: string) => layout[key];
  const tableWidth = keys.reduce((sum, key) => sum + widthOf(key), indexWidth);
  const freeze = () => ({ ...widths, ...layout });
  const commit = (next: Widths) => {
    setSaved({ key: storageKey, widths: next });
    try { localStorage.setItem(storageKey, JSON.stringify(next)); } catch { /* session only */ }
  };
  const finish = (e: React.PointerEvent<HTMLDivElement>) => {
    const current = drag.current;
    if (!current || current.pointer !== e.pointerId) return;
    drag.current = undefined;
    if (current.storageKey === storageKey) {
      if (e.type === 'pointerup' && e.clientX !== current.x) {
        commit(resizeHistoryColumns(keys, current.start, current.key, e.clientX - current.x));
      } else setSaved({ key: storageKey, widths: current.start });
    }
    if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
  };
  const resizer = (key: string) => key === keys[keys.length - 1] ? null : <div className="vh-table-resizer" role="separator" aria-orientation="vertical"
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
      const next = resizeHistoryColumns(keys, current.start, key, e.clientX - current.x);
      if (next[key] === (current.next ?? current.start)[key]) return;
      current.next = next;
      setSaved({ key: storageKey, widths: current.next });
    }}
    onPointerUp={finish} onPointerCancel={finish} onLostPointerCapture={finish}
    onDoubleClick={e => { e.stopPropagation(); commit(resizeHistoryColumns(keys, freeze(), key, defaultWidth(key) - widthOf(key))); }}
    onKeyDown={e => {
      if (!['ArrowLeft','ArrowRight','Home'].includes(e.key)) return;
      e.preventDefault(); e.stopPropagation();
      const step = e.shiftKey ? 1 : 8;
      commit(resizeHistoryColumns(keys, freeze(), key, e.key === 'Home' ? defaultWidth(key) - widthOf(key) : e.key === 'ArrowLeft' ? -step : step));
    }}/>;
  const colgroup = <colgroup>{rowIndex && <col style={{ width: indexWidth }}/>}
    {keys.map(key => <col key={key} style={{ width: widthOf(key) }}/>)}</colgroup>;
  return { tableWidth, resizer, colgroup };
}
