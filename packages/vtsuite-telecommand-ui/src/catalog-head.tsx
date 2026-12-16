import React, { useEffect, useLayoutEffect, useRef } from 'react';

type Column = { label: string; min: number; basis: number; grow?: number; className?: string };
const columns: Record<'bin' | 'preset', Column[]> = {
  bin: [
    { label: '', min: 30, basis: 30 },
    { label: '编号', min: 62, basis: 128 },
    { label: '指令名称 / 文件', min: 96, basis: 124, grow: 3 },
    { label: '内容', min: 55, basis: 76 },
    { label: '发送接口', min: 94, basis: 132, grow: 1 },
    { label: '操作', min: 86, basis: 86 },
  ],
  preset: [
    { label: '指令名称', min: 100, basis: 148, grow: 3 },
    { label: '编号', min: 62, basis: 124, className: 'vtc-preset-id' },
    { label: '参数 / 初值', min: 88, basis: 128, grow: 2 },
    { label: '终端', min: 60, basis: 102, className: 'vtc-preset-node' },
    { label: '操作', min: 60, basis: 60 },
  ],
};
type Kind = keyof typeof columns;
type Widths = (number | null)[];
const maxWidth = 1400;
const clamp = (column: Column, value: number) => Math.max(column.min, Math.min(maxWidth, Math.round(value)));

// A manually sized column never participates in the automatic distribution.
// Hidden preset columns keep their saved widths when the pane is narrow.
export function catalogWidths(kind: Kind, available: number, saved: Widths, visible: boolean[]) {
  const schema = columns[kind];
  const widths = schema.map((c, i) => !visible[i] ? 0 :
    c.label && Number.isFinite(saved[i]) ? clamp(c, saved[i]!) : c.basis);
  let extra = available - widths.reduce((a, b) => a + b, 0);
  const adjustable = schema.map((c, i) => widths[i] && !Number.isFinite(saved[i]) ? c.grow ?? 0 : 0);
  let weight = adjustable.reduce((a, b) => a + b, 0);
  for (const [i, part] of adjustable.entries()) {
    if (!part) continue;
    const change = Math.round(extra * part / weight);
    const width = clamp(schema[i], widths[i] + change);
    extra -= width - widths[i];
    widths[i] = width;
    weight -= part;
  }
  return widths;
}

const useLayout = typeof window === 'undefined' ? useEffect : useLayoutEffect;

export function CatalogHead({ kind, selection, onResizeStart }: {
  kind: Kind; selection?: React.ReactNode; onResizeStart?: () => void;
}) {
  const row = useRef<HTMLTableRowElement>(null);
  const start = useRef(onResizeStart);
  start.current = onResizeStart;
  const schema = columns[kind];
  useLayout(() => {
    const header = row.current!;
    const table = header.closest('table')!;
    const pane = table.parentElement!;
    const cells = Array.from(header.cells);
    const key = 'vtsuite.catalog.columns.v1.' + kind;
    let saved: Widths = [];
    try {
      const value = JSON.parse(localStorage.getItem(key) ?? '[]');
      if (Array.isArray(value)) saved = schema.map((_, i) => Number.isFinite(value[i]) ? value[i] : null);
    } catch { /* Storage is optional in embedded clients. */ }
    let widths: number[] = [];
    let cancel: (() => void) | undefined;
    const draw = (values: number[]) => {
      widths = values;
      table.style.width = values.reduce((a, b) => a + b, 0) + 'px';
      cells.forEach((cell, i) => {
        cell.style.width = values[i] + 'px';
        if (schema[i].label) cell.lastElementChild?.setAttribute('aria-valuenow', String(values[i]));
      });
    };
    const layout = () => {
      if (!pane.clientWidth || cancel) return;
      draw(catalogWidths(kind, pane.clientWidth, saved, cells.map(c => getComputedStyle(c).display !== 'none')));
    };
    const persist = (index: number, width: number | null) => {
      saved[index] = width;
      try { localStorage.setItem(key, JSON.stringify(saved)); } catch { /* session only */ }
    };
    const listeners = new AbortController();
    const options = { signal: listeners.signal };
    const observer = new ResizeObserver(layout);
    observer.observe(pane);
    layout();
    cells.forEach((cell, index) => {
      const handle = cell.querySelector<HTMLElement>('.vtc-width-handle');
      if (!handle) return;
      const resize = (width: number) => {
        const next = widths.slice();
        next[index] = clamp(schema[index], width);
        draw(next);
      };
      handle.addEventListener('keydown', e => {
        if (cancel || !['ArrowLeft', 'ArrowRight', 'Home'].includes(e.key)) return;
        e.preventDefault();
        e.stopPropagation();
        if (e.key === 'Home') { persist(index, null); layout(); return; }
        resize(widths[index] + (e.key === 'ArrowRight' ? 1 : -1) * (e.shiftKey ? 20 : 4));
        persist(index, widths[index]);
      }, options);
      handle.addEventListener('dblclick', e => {
        e.preventDefault();
        e.stopPropagation();
        if (!cancel) { persist(index, null); layout(); }
      }, options);
      handle.addEventListener('pointerdown', e => {
        if (cancel || e.button !== 0 || !e.isPrimary) return;
        e.preventDefault();
        e.stopPropagation();
        start.current?.();
        const { pointerId, clientX } = e;
        handle.setPointerCapture(pointerId);
        const initial = widths.slice();
        const scroll = pane.scrollLeft;
        const drag = new AbortController();
        const opts = { signal: drag.signal };
        handle.dataset.dragging = '';
        // Preserve the horizontal scroll range while shrinking at the far edge.
        pane.style.setProperty('--vtc-drag-extent', table.offsetWidth + 'px');
        const finish = (commit: boolean) => {
          drag.abort();
          cancel = undefined;
          if (handle.hasPointerCapture(pointerId)) handle.releasePointerCapture(pointerId);
          delete handle.dataset.dragging;
          pane.style.removeProperty('--vtc-drag-extent');
          if (!commit) draw(initial);
          else if (widths[index] !== initial[index]) persist(index, widths[index]);
        };
        cancel = () => finish(false);
        const move = (event: PointerEvent) => {
          if (event.pointerId !== pointerId) return;
          resize(initial[index] + event.clientX - clientX + pane.scrollLeft - scroll);
        };
        handle.addEventListener('pointermove', move, opts);
        handle.addEventListener('pointerup', event => {
          if (event.pointerId !== pointerId) return;
          move(event);
          finish(true);
        }, opts);
        for (const name of ['pointercancel', 'lostpointercapture'] as const) {
          handle.addEventListener(name, event => { if (event.pointerId === pointerId) finish(false); }, opts);
        }
        window.addEventListener('blur', cancel, opts);
        window.addEventListener('keydown', event => {
          if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); finish(false); }
        }, { ...opts, capture: true });
      }, options);
    });
    return () => { observer.disconnect(); listeners.abort(); cancel?.(); };
  }, [kind, schema]);

  return <thead><tr ref={row}>{schema.map(c => <th scope="col" key={c.label} className={c.className}>
    {c.label ? <>{c.label}<span className="vtc-width-handle" role="separator" aria-orientation="vertical"
      aria-label={'调整' + c.label + '列宽'} tabIndex={0} aria-valuemin={c.min} aria-valuemax={maxWidth}
      title="拖动调整列宽，双击恢复默认宽度"/></> : selection}
  </th>)}</tr></thead>;
}
