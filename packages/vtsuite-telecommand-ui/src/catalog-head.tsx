import { widthTransfer } from '../../vtsuite-library-ui/src/column-width.js';
import React, { useEffect, useLayoutEffect, useMemo, useRef } from 'react';

type Column = { label: string; tooltip?: string; min: number; basis: number; max?: number; grow?: number; className?: string };
const columns: Record<'bin' | 'preset' | 'picker', Column[]> = {
  bin: [
    { label: '', min: 30, basis: 30 },
    { label: '编号', min: 78, basis: 128 },
    { label: '指令名称', tooltip: '指令名称 / 文件', min: 90, basis: 124, grow: 3 },
    { label: '内容', min: 44, basis: 76 },
    { label: '发送接口', min: 78, basis: 120, grow: 1 },
    { label: '封装', min: 84, basis: 155, grow: 2 },
    { label: '操作', min: 75, basis: 86 },
  ],
  picker: [
    { label: '', min: 36, basis: 36 },
    { label: '编号', min: 76, basis: 140, grow: 1 },
    { label: '指令名称 / 文件', min: 132, basis: 220, grow: 4 },
    { label: '所属分类 / 目录', min: 124, basis: 172, grow: 2 },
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
const clamp = (column: Column, value: number) => Math.max(column.min, Math.min(column.max ?? maxWidth, Math.round(value)));

export function catalogWidths(kind: Kind, available: number, saved: Widths, visible: boolean[]) {
  return fitTableColumns(columns[kind], available, saved, visible);
}

export function fitTableColumns(schema: Column[], available: number, saved: Widths, visible: boolean[]) {
  available = Math.floor(available);
  const widths = fitColumns(schema, available, saved, visible);
  // Refit from the saved preferences, never persist a temporary sidebar resize.
  shrinkToPane(schema, widths, available);
  // Older drags could leave a gap.
  let gap = Math.floor(available) - widths.reduce((a, b) => a + b, 0);
  if (gap > 0) {
    for (const [i, column] of schema.entries()) {
      if (!widths[i] || !column.grow) continue;
      const extra = Math.min(gap, (column.max ?? maxWidth) - widths[i]);
      widths[i] += extra;
      gap -= extra;
      if (!gap) break;
    }
  }
  // Also fill fixed-schema tables, and very wide panes exceeding the normal drag limits.
  if (gap > 0) {
    const fill = widths.findIndex((width, i) => width && schema[i].label && schema[i].grow);
    const index = fill >= 0 ? fill : widths.findIndex((width, i) => width && schema[i].label);
    if (index >= 0) widths[index] += gap;
  }
  return widths;
}

function shrinkToPane(schema: Column[], widths: number[], available: number) {
  let excess = widths.reduce((a, b) => a + b, 0) - Math.floor(available);
  if (excess <= 0) return;
  const room = widths.map((width, i) => Math.max(0, width - schema[i].min));
  let total = room.reduce((a, b) => a + b, 0);
  for (const [i, capacity] of room.entries()) {
    if (!capacity) continue;
    const reduction = Math.min(capacity, Math.round(excess * capacity / total));
    widths[i] -= reduction;
    total -= capacity;
    excess -= reduction;
  }
}

// Move one separator. Hidden columns take no space, and the table edges stay fixed.
export function resizeCatalogColumns(kind: Kind, initial: number[], index: number, requested: number) {
  return resizeTableColumns(columns[kind], initial, index, requested);
}

export function resizeTableColumns(schema: Column[], initial: number[], index: number, requested: number) {
  const right = initial.findIndex((width, i) => i > index && width > 0);
  if (!initial[index] || !schema[index].label || right < 0) return initial;
  const delta = widthTransfer(initial[index], initial[right], requested - initial[index],
    schema[index].min, schema[right].min, schema[index].max ?? maxWidth, schema[right].max ?? maxWidth);
  const next = initial.slice();
  next[index] += delta;
  next[right] -= delta;
  return next;
}

function fitColumns(schema: Column[], available: number, saved: Widths, visible: boolean[]) {
  const widths = schema.map((c, i) => !visible[i] ? 0 :
    (c.label || i > 0) && Number.isFinite(saved[i]) ? clamp(c, saved[i]!) : c.basis);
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
  return <TableHeader catalog={kind} schema={columns[kind]} storageKey={'vtsuite.catalog.columns.v1.' + kind}
    selection={selection} onResizeStart={onResizeStart}/>;
}

/** Defaults are used before the first drag. A drag freezes other visible widths in pixels. */
export function TableHead({ name, titles, tooltips, bases = [], minimum = [], grow, selection, storageKey }: {
  name: string; titles: readonly string[]; tooltips?: Partial<Record<number, string>>; bases?: readonly number[]; minimum?: readonly number[];
  grow?: readonly number[]; selection?: React.ReactNode; storageKey?: string;
}) {
  const signature = JSON.stringify([titles, tooltips, bases, minimum, grow]);
  const schema = useMemo(() => titles.map((label, i) => {
    const basis = bases[i] ?? 130;
    return { label, tooltip: tooltips?.[i], basis, max: storageKey ? 3000 : maxWidth, min: minimum[i] ?? Math.min(56, basis), grow: grow ? grow[i] ?? 0 : basis };
  }), [signature, storageKey]);
  return <TableHeader schema={schema} storageKey={storageKey ?? 'vtsuite.tc.columns.v1.' + name + '.' + titles.length}
    selection={selection}/>;
}

export function freezeVisibleColumns(saved: Widths, widths: number[]) {
  return widths.map((width, i) => width > 0 ? width : saved[i] ?? null);
}

function TableHeader({ schema, catalog, storageKey: key, selection, onResizeStart }: {
  catalog?: Kind;
  schema: Column[]; storageKey: string; selection?: React.ReactNode; onResizeStart?: () => void;
}) {
  const row = useRef<HTMLTableRowElement>(null);
  const start = useRef(onResizeStart);
  start.current = onResizeStart;
  useLayout(() => {
    const header = row.current!;
    const table = header.closest('table')!;
    let pane = table.parentElement!;
    while (pane.parentElement && getComputedStyle(pane).display === 'contents') pane = pane.parentElement;
    table.dataset.tcColumns = '';
    table.style.tableLayout = 'fixed';
    table.style.minWidth = '0';
    table.style.maxWidth = 'none';
    table.style.borderSpacing = '0';
    const cells = Array.from(header.cells);
    const memoryGrid = table.classList.contains('vtc-mem-grid');
    const defaultFloor = memoryGrid ? schema.reduce((sum, col) => sum + col.basis, 0) : 0;
    for (const cell of cells) {
      cell.style.boxSizing = 'border-box';
      cell.style.maxWidth = 'none';
      if (memoryGrid) {
        cell.style.position = 'sticky';
        cell.style.top = '0';
      } else if (getComputedStyle(cell).position === 'static') cell.style.position = 'relative';
    }
    let saved: Widths = [];
    try {
      const value = JSON.parse(localStorage.getItem(key) ?? '[]');
      // Retain pre-split BIN column widths, moving the saved action width right.
      if (key === 'vtsuite.catalog.columns.v1.bin' && Array.isArray(value) && value.length === 6)
        value.splice(5, 0, null);
      if (Array.isArray(value)) saved = schema.map((_, i) => Number.isFinite(value[i]) ? value[i] : null);
    } catch { /* Storage is optional in embedded clients. */ }
    let widths: number[] = [];
    let cancel: (() => void) | undefined;
    const draw = (values: number[]) => {
      widths = values;
      table.style.width = values.reduce((a, b) => a + b, 0) + 'px';
      cells.forEach((cell, i) => {
        cell.style.width = values[i] + 'px';
        const grip = cell.querySelector<HTMLElement>('.vtc-width-handle');
        if (grip) {
          const right = values.findIndex((w, j) => j > i && w > 0);
          grip.hidden = right < 0;
          grip.setAttribute('aria-valuenow', String(values[i]));
          if (right >= 0) grip.setAttribute('aria-valuemax', String(Math.min(schema[i].max ?? maxWidth,
            values[i] + values[right] - schema[right].min)));
        }
      });
    };
    const available = () => {
      const style = getComputedStyle(pane);
      return Math.max(defaultFloor, pane.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight));
    };
    const layout = () => {
      if (!pane.clientWidth || cancel) return;
      const visible = cells.map(c => getComputedStyle(c).display !== 'none');
      const space = available();
      draw(fitTableColumns(schema, space, saved, visible));
    };
    const persist = () => {
      saved = freezeVisibleColumns(saved, widths);
      try { localStorage.setItem(key, JSON.stringify(saved)); } catch { /* session only */ }
    };
    const resize = (index: number, width: number, initial = widths) => {
      draw(resizeTableColumns(schema, initial, index, width));
    };
    const reset = (index: number) => {
      const defaults = fitTableColumns(schema, available(), [], cells.map(c => getComputedStyle(c).display !== 'none'));
      resize(index, defaults[index]);
      persist();
    };
    const listeners = new AbortController();
    const options = { signal: listeners.signal };
    // Opening details or resizing the split editors can change the scrollbars
    // during the same resize delivery. Redraw those tables on the next frame.
    let frame: number | undefined;
    const deferLayout = schema === columns.picker || table.classList.contains('vte-send-table') ||
      pane.matches('.vtc-pt-scroll, .vtc-pt-grid, .vtc-replace-scroll, .vtc-original-editor-table-scroll');
    const observer = new ResizeObserver(deferLayout ? () => {
      if (frame === undefined) frame = requestAnimationFrame(() => { frame = undefined; layout(); });
    } : layout);
    observer.observe(pane);
    layout();
    cells.forEach((cell, index) => {
      const handle = cell.querySelector<HTMLElement>('.vtc-width-handle');
      if (!handle) return;
      handle.addEventListener('click', e => e.stopPropagation(), options);
      handle.addEventListener('keydown', e => {
        if (cancel || !['ArrowLeft', 'ArrowRight', 'Home'].includes(e.key)) return;
        e.preventDefault();
        e.stopPropagation();
        if (e.key === 'Home') { reset(index); return; }
        resize(index, widths[index] + (e.key === 'ArrowRight' ? 1 : -1) * (e.shiftKey ? 20 : 4));
        persist();
      }, options);
      handle.addEventListener('dblclick', e => {
        e.preventDefault();
        e.stopPropagation();
        if (!cancel) { reset(index); }
      }, options);
      handle.addEventListener('pointerdown', e => {
        if (cancel || e.button !== 0 || !e.isPrimary || !widths[index]) return;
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
        pane.dataset.tcColumnDrag = '';
        const finish = (commit: boolean) => {
          drag.abort();
          cancel = undefined;
          if (handle.hasPointerCapture(pointerId)) handle.releasePointerCapture(pointerId);
          delete handle.dataset.dragging;
          pane.style.removeProperty('--vtc-drag-extent');
          delete pane.dataset.tcColumnDrag;
          if (!commit) draw(initial);
          else if (widths[index] !== initial[index]) persist();
          layout();
        };
        cancel = () => finish(false);
        const move = (event: PointerEvent) => {
          if (event.pointerId !== pointerId) return;
          resize(index, initial[index] + event.clientX - clientX + pane.scrollLeft - scroll, initial);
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
    return () => {
      observer.disconnect();
      if (frame !== undefined) cancelAnimationFrame(frame);
      listeners.abort();
      cancel?.();
    };
  }, [key, schema, catalog]);

  return <thead><tr ref={row}>{schema.map((c, i) => <th scope="col" key={i} title={c.tooltip || c.label || undefined} className={c.className}>
    {c.label ? <>{c.label}{i < schema.length - 1 && <span className="vtc-width-handle" role="separator" aria-orientation="vertical"
      aria-label={'调整' + c.label + '列宽'} tabIndex={0} aria-valuemin={c.min} aria-valuemax={c.max ?? maxWidth}
      title="拖动调整相邻两列，双击恢复默认宽度"/>}</> : selection}
  </th>)}</tr></thead>;
}
