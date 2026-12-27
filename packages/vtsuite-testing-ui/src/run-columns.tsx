import { widthTransfer } from '../../vtsuite-library-ui/src/column-width.js';
import React, { useEffect, useRef } from 'react';

const columns = ['步骤', '说明', '耗时', '相对开始', '状态'];
const minimum = [210, 110, 70, 88, 122];
const storage = 'vtsuite.testing.runColumns.v2';

// A divider transfers space between its two neighbours. Keep both outer edges fixed.
export function resizeRunColumns(widths: number[], index: number, delta: number) {
  const next = widths.slice();
  if (index < 0 || index >= widths.length - 1) return next;
  const shift = widthTransfer(widths[index], widths[index + 1], delta, minimum[index], minimum[index+1]);
  next[index] += shift;
  next[index + 1] -= shift;
  return next;
}

export function RunColumns({ history }: { history?: boolean }) {
  const header = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const head = header.current!;
    const area = head.parentElement!;
    const cells = Array.from(head.children) as HTMLElement[];
    const read = () => cells.map(cell => cell.getBoundingClientRect().width);
    // Keep the outer edges pinned to the container width while preserving
    // dragged proportions across resizes.
    const draw = (widths: number[]) => {
      const tracks = widths.map((width, i) =>
        'minmax(' + minimum[i] + 'px, ' + Math.max(minimum[i], width).toFixed(2) + 'fr)');
      area.style.setProperty('--run-columns', tracks.join(' '));
    };
    const save = (widths: number[]) => {
      draw(widths);
      try { localStorage.setItem(storage, JSON.stringify(widths)); } catch { /* session only */ }
    };
    const clear = () => {
      area.style.removeProperty('--run-columns');
    };
    try {
      const widths = JSON.parse(localStorage.getItem(storage) || 'null');
      if (Array.isArray(widths) && widths.length === columns.length &&
          widths.every((width, i) => Number.isFinite(width) && width >= minimum[i] && width <= 8192)) draw(widths);
    } catch { /* use responsive defaults */ }
    const events = new AbortController();
    const options = { signal: events.signal };
    const observer = new ResizeObserver(() => {
      const widths = read();
      cells.slice(0, -1).forEach((cell, i) => {
        const grip = cell.lastElementChild!;
        grip.setAttribute('aria-valuenow', String(Math.round(widths[i])));
        grip.setAttribute('aria-valuemax', String(Math.round(widths[i] + widths[i + 1] - minimum[i + 1])));
      });
    });
    cells.forEach(cell => observer.observe(cell));
    cells.slice(0, -1).forEach((cell, index) => {
      const grip = cell.lastElementChild as HTMLElement;
      let drag: { pointer: number; x: number; widths: number[]; previous: string } | undefined;
      const cancel = () => {
        if (drag) area.style.setProperty('--run-columns', drag.previous);
        drag = undefined;
      };
      const reset = () => {
        clear();
        try { localStorage.removeItem(storage); } catch { /* session only */ }
      };
      grip.addEventListener('pointerdown', e => {
        if (e.button || !e.isPrimary) return;
        e.preventDefault();
        grip.focus({ preventScroll: true });
        grip.setPointerCapture(e.pointerId);
        drag = { pointer: e.pointerId, x: e.clientX, widths: read(), previous: area.style.getPropertyValue('--run-columns') };
      }, options);
      grip.addEventListener('pointermove', e => {
        if (drag?.pointer === e.pointerId) draw(resizeRunColumns(drag.widths, index, e.clientX - drag.x));
      }, options);
      grip.addEventListener('pointerup', e => {
        if (drag?.pointer !== e.pointerId) return;
        const next = resizeRunColumns(drag.widths, index, e.clientX - drag.x);
        if (next[index] === drag.widths[index]) return cancel();
        save(next);
        drag = undefined;
      }, options);
      grip.addEventListener('lostpointercapture', cancel, options);
      grip.addEventListener('dblclick', reset, options);
      grip.addEventListener('keydown', e => {
        if (e.key === 'Escape') cancel();
        if (drag || !['Home', 'ArrowLeft', 'ArrowRight'].includes(e.key)) return;
        e.preventDefault();
        if (e.key === 'Home') reset();
        else {
          const widths = read();
          const next = resizeRunColumns(widths, index, (e.key === 'ArrowLeft' ? -1 : 1) * (e.shiftKey ? 20 : 4));
          if (next[index] !== widths[index]) save(next);
        }
      }, options);
    });
    return () => { events.abort(); observer.disconnect(); clear(); };
  }, []);
  return <div ref={header} className="vt-run-columns">
    {columns.map((label, i) => <span key={label} title={i === 3 ? '从用例启动到本步开始的时间' : undefined}>
      {i === columns.length - 1 ? <><span>{label}</span>{history && <span>操作</span>}</> : label}
      {i < columns.length - 1 && <i role="separator" tabIndex={0}
        aria-label={'调整' + label + '与' + columns[i + 1] + '列宽'} aria-orientation="vertical"
        aria-valuemin={minimum[i]} title="拖动调整相邻两列，双击恢复默认布局"/>}
    </span>)}
  </div>;
}

const readingStorage = 'vtsuite.testing.readingColumns.v1';
const readingDefaults = [34, 150, 100, 100, 68, 42];
const readingMins = [28, 72, 56, 56, 48, 34];

export function resizeReadingColumns(widths: number[], index: number, delta: number, hasHistory: boolean) {
  const mins = hasHistory ? readingMins : readingMins.slice(0, -1);
  const next = widths.slice();
  if (index < 0 || index >= next.length - 1) return next;
  const shift = widthTransfer(next[index], next[index + 1], delta, mins[index], mins[index + 1]);
  next[index] += shift;
  next[index + 1] -= shift;
  return next;
}

export function ReadingTable({ label, history, children }: {
  label: string; history?: boolean; children: React.ReactNode;
}) {
  const tableRef = useRef<HTMLTableElement>(null);
  const labels = history ? ['#', '遥测', '预期', '实测', '状态', '操作'] : ['#', '遥测', '预期', '实测', '状态'];
  const keys = history ? ['index', 'name', 'expected', 'actual', 'status', 'history'] : ['index', 'name', 'expected', 'actual', 'status'];
  const mins = history ? readingMins : readingMins.slice(0, -1);

  useEffect(() => {
    const table = tableRef.current!;
    const grid = table.closest('.vt-reading-grid') as HTMLElement | null;
    if (!grid) return;
    const cols = Array.from(table.querySelectorAll('col')) as HTMLElement[];
    const headers = Array.from(table.querySelectorAll('th')) as HTMLElement[];
    const storageKey = readingStorage + (history ? '.h' : '');
    const apply = (weights: number[]) => {
      const total = weights.reduce((sum, w) => sum + w, 0) || 1;
      weights.forEach((w, i) => {
        grid.style.setProperty('--reading-col-' + keys[i], ((w / total) * 100).toFixed(3) + '%');
      });
    };
    const save = (widths: number[]) => {
      apply(widths);
      try { localStorage.setItem(storageKey, JSON.stringify(widths)); } catch { /* session only */ }
    };
    const clear = () => {
      keys.forEach(key => grid.style.removeProperty('--reading-col-' + key));
      try { localStorage.removeItem(storageKey); } catch { /* session only */ }
    };
    try {
      const stored = JSON.parse(localStorage.getItem(storageKey) || 'null');
      if (Array.isArray(stored) && stored.length === cols.length &&
          stored.every((w, i) => Number.isFinite(w) && w >= mins[i] * 0.5 && w <= 4096)) apply(stored);
    } catch { /* use defaults */ }

    const readWidths = () => headers.map(cell => cell.getBoundingClientRect().width);
    const events = new AbortController();
    const options = { signal: events.signal };
    headers.slice(0, -1).forEach((cell, index) => {
      const grip = cell.querySelector('[role="separator"]') as HTMLElement | null;
      if (!grip) return;
      let drag: { pointer: number; x: number; widths: number[]; previous: string[] } | undefined;
      const cancel = () => {
        if (drag) keys.forEach((key, i) => {
          const prev = drag!.previous[i];
          if (prev) grid.style.setProperty('--reading-col-' + key, prev);
          else grid.style.removeProperty('--reading-col-' + key);
        });
        drag = undefined;
      };
      grip.addEventListener('pointerdown', e => {
        if (e.button || !e.isPrimary) return;
        e.preventDefault();
        e.stopPropagation();
        grip.focus({ preventScroll: true });
        grip.setPointerCapture(e.pointerId);
        drag = {
          pointer: e.pointerId, x: e.clientX, widths: readWidths(),
          previous: keys.map(key => grid.style.getPropertyValue('--reading-col-' + key)),
        };
      }, options);
      grip.addEventListener('pointermove', e => {
        if (drag?.pointer !== e.pointerId) return;
        apply(resizeReadingColumns(drag.widths, index, e.clientX - drag.x, !!history));
      }, options);
      grip.addEventListener('pointerup', e => {
        if (drag?.pointer !== e.pointerId) return;
        const next = resizeReadingColumns(drag.widths, index, e.clientX - drag.x, !!history);
        if (next[index] === drag.widths[index]) return cancel();
        save(next);
        drag = undefined;
      }, options);
      grip.addEventListener('lostpointercapture', cancel, options);
      grip.addEventListener('dblclick', e => { e.stopPropagation(); clear(); }, options);
      grip.addEventListener('keydown', e => {
        if (e.key === 'Escape') cancel();
        if (drag || !['Home', 'ArrowLeft', 'ArrowRight'].includes(e.key)) return;
        e.preventDefault();
        if (e.key === 'Home') clear();
        else {
          const widths = readWidths();
          const next = resizeReadingColumns(widths, index, (e.key === 'ArrowLeft' ? -1 : 1) * (e.shiftKey ? 20 : 4), !!history);
          if (next[index] !== widths[index]) save(next);
        }
      }, options);
    });
    return () => { events.abort(); };
  }, [history]);

  const defaults = history ? readingDefaults : readingDefaults.slice(0, -1);
  const sum = defaults.reduce((a, b) => a + b, 0);
  return <div className="vt-reading-scroll"><table ref={tableRef} aria-label={label}>
    <colgroup>
      {keys.map((key, i) => <col key={key} className={'vt-reading-col-' + key}
        style={{ width: `var(--reading-col-${key}, ${((defaults[i] / sum) * 100).toFixed(2)}%)` }}/>)}
    </colgroup>
    <thead><tr>{labels.map((text, i) => <th key={keys[i]} className={keys[i] === 'status' ? 'vt-reading-status' : keys[i] === 'history' ? 'vt-reading-history' : undefined}>
      <span>{text}</span>
      {i < labels.length - 1 && <i role="separator" tabIndex={0} className="vt-reading-grip"
        aria-label={'调整' + text + '与' + labels[i + 1] + '列宽'} aria-orientation="vertical"
        title="拖动调整相邻两列，双击恢复默认宽度"/>}
    </th>)}</tr></thead>
    <tbody>{children}</tbody>
  </table></div>;
}
