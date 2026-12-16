import React, { useRef, useState } from 'react';

type GridProps = {
  name: string;
  columns: ReadonlyArray<readonly [string, number]>;
  children: React.ReactNode;
};

function loadWidths(key: string, count: number): number[] | undefined {
  try {
    const saved = JSON.parse(localStorage.getItem(key) ?? 'null');
    if (Array.isArray(saved) && saved.length === count && saved.every(w => Number.isFinite(w) && w >= 56 && w <= 3000)) return saved;
  } catch { /* Storage is optional in desktop webviews. */ }
}

export function MemoryGrid({ name, columns, children }: GridProps) {
  const key = 'vtc.memory.widths.' + name + '.' + columns.map(col => col[0]).join('|');
  return <ResizableTable key={key} name={name} columns={columns} storageKey={key}>{children}</ResizableTable>;
}

function ResizableTable({ name, columns, children, storageKey }: GridProps & { storageKey: string }) {
  const [sizes, setSizes] = useState(() => loadWidths(storageKey, columns.length));
  const drag = useRef<{ id: number; x: number; widths: number[] } | null>(null);
  const widths = sizes ?? columns.map(c => c[1]);
  const total = widths.reduce((sum, w) => sum + w, 0);
  const read = (target: HTMLElement) => Array.from(target.closest('tr')!.cells, cell => cell.getBoundingClientRect().width);
  const resize = (snapshot: number[], index: number, delta: number, save: boolean) => {
    const next = snapshot.slice();
    next[index] = Math.min(3000, Math.max(56, snapshot[index] + delta));
    setSizes(next);
    if (save) try { localStorage.setItem(storageKey, JSON.stringify(next)); } catch {}
  };
  return <table className="vtc-mem-grid" aria-label={name} style={{ tableLayout: 'fixed', minWidth: total, width: sizes ? total : '100%' }}>
    <colgroup>{widths.map((width, i) => <col key={i} style={{ width: sizes ? width : (width * 100 / total) + '%' }}/>)}</colgroup>
    <thead><tr>{columns.map(([title], i) => <th key={i} scope="col" title={title} style={{ position: 'sticky', top: 0, width: 'auto' }}>
      {title}
      <span className="vtc-mem-grip" role="separator" aria-label={'调整' + title + '列宽'} aria-orientation="vertical" tabIndex={0}
        title="拖动调整列宽，双击恢复默认列宽"
        style={{ position: 'absolute', top: 0, bottom: 0, right: 0, width: 8, touchAction: 'none', cursor: 'col-resize', userSelect: 'none', borderRight: '1px solid var(--tc-border)' }}
        onPointerDown={e => {
          if (e.button !== 0 || drag.current) return;
          e.stopPropagation(); e.preventDefault();
          e.currentTarget.setPointerCapture(e.pointerId);
          drag.current = { id: e.pointerId, x: e.clientX, widths: read(e.currentTarget) };
        }}
        onPointerMove={e => {
          const start = drag.current;
          if (start?.id === e.pointerId) resize(start.widths, i, e.clientX - start.x, false);
        }}
        onPointerUp={e => {
          const start = drag.current;
          if (start?.id !== e.pointerId) return;
          drag.current = null;
          resize(start.widths, i, e.clientX - start.x, true);
        }}
        onPointerCancel={e => {
          const start = drag.current;
          if (start?.id === e.pointerId) { drag.current = null; setSizes(start.widths); }
        }}
        onLostPointerCapture={() => { drag.current = null; }}
        onClick={e => e.stopPropagation()}
        onDoubleClick={e => { e.stopPropagation(); setSizes(undefined); try { localStorage.removeItem(storageKey); } catch {} }}
        onKeyDown={e => {
          if (!['ArrowLeft', 'ArrowRight'].includes(e.key)) return;
          e.preventDefault(); resize(read(e.currentTarget), i, e.key === 'ArrowLeft' ? -8 : 8, true);
        }}/>
    </th>)}</tr></thead>
    <tbody>{children}</tbody>
  </table>;
}

export function MemorySplitter({ ratio, onChange, reset = 50, label = '调整上下表格高度' }: { ratio: number; onChange: (value: number) => void; label?: string; reset?: number }) {
  const drag = useRef<{ id: number; ratio: number; y: number; height: number } | null>(null);
  const clamp = (n: number) => Math.round(Math.max(20, Math.min(80, n)));
  return <div role="separator" aria-label={label} aria-orientation="horizontal" aria-valuenow={ratio} aria-valuemin={20} aria-valuemax={80} tabIndex={0}
    style={{ display: 'grid', placeItems: 'center', cursor: 'row-resize', touchAction: 'none', userSelect: 'none' }}
    onPointerDown={event => {
      if (event.button !== 0 || drag.current) return;
      event.preventDefault();
      event.currentTarget.setPointerCapture(event.pointerId);
      const height = event.currentTarget.parentElement!.clientHeight - event.currentTarget.offsetHeight;
      drag.current = { id: event.pointerId, ratio, y: event.clientY, height: Math.max(1, height) };
    }}
    onPointerMove={event => {
      const start = drag.current;
      if (start?.id === event.pointerId) onChange(clamp(start.ratio + 100 * (event.clientY - start.y) / start.height));
    }}
    onPointerUp={e => {
      const start = drag.current;
      if (start?.id === e.pointerId) {
        drag.current = null;
        onChange(clamp(start.ratio + 100 * (e.clientY - start.y) / start.height));
      }
    }}
    onPointerCancel={() => { drag.current = null; }}
    onLostPointerCapture={() => { drag.current = null; }}
    onDoubleClick={() => onChange(reset)}
    onKeyDown={e => {
      if (!['ArrowUp', 'ArrowDown'].includes(e.key)) return;
      e.preventDefault(); onChange(clamp(ratio + (e.key === 'ArrowUp' ? -5 : 5)));
    }}>
    <span style={{ width: 40, height: 3, background: 'var(--tc-border)', borderRadius: 3 }} />
  </div>;
}
