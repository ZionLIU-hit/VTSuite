import { TableHead } from './catalog-head.js';
import React, { useRef } from 'react';

type GridProps = {
  name: string;
  columns: ReadonlyArray<readonly [string, number]>;
  children: React.ReactNode;
};

export function MemoryGrid({ name, columns, children }: GridProps) {
  const key = 'vtc.memory.widths.' + name + '.' + columns.map(col => col[0]).join('|');
  return <table className="vtc-mem-grid" aria-label={name}>
    <TableHead name={name} titles={columns.map(c => c[0])} bases={columns.map(c => c[1])} storageKey={key}/>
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
