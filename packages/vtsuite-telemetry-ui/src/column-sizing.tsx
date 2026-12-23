import React, { useContext, useEffect, useMemo, useRef, useState } from 'react';
import type { TelemetryController, TmState } from './controller.js';
import { fitTableWidths, resizeNeighbor, resizeColumn, type DisplayColumn } from './table.js';

type Owner = { controller: TelemetryController; state: Pick<TmState, 'modelId' | 'tableDisplay'> };
type Widths = Record<string, number>;
export const TableOwner = React.createContext<Owner | undefined>(undefined);

// Snapshot the rendered header on the first drag. This includes any spare space
// distributed by the browser, so the other columns stay exactly where they were.
export function useColumnSizing(columns: DisplayColumn[], preference: string, owner?: Owner, viewportWidth?: number) {
  const context = useContext(TableOwner);
  const source = owner ?? context;
  const [local, setLocal] = useState<Widths>({});
  const [draft, preview] = useState<Widths>();
  const cleanup = useRef<() => void>();
  const model = source?.state.modelId;
  const signature = columns.map(c => c.key).join('|');
  useEffect(() => {
    preview(undefined);
    return () => cleanup.current?.();
  }, [model, preference, signature]);
  const saved: Widths = source?.state.tableDisplay[preference] ?? local;
  const widths = useMemo(() => {
    if (viewportWidth !== undefined) return fitTableWidths(columns, draft ?? saved, viewportWidth);
    return columns.map(({key,width}) => {
      const value = draft?.[key] ?? saved[key];
      return Number.isFinite(value) && value > 0 ? value : width;
    });
  }, [columns, draft, saved, viewportWidth]);
  const fixed = viewportWidth !== undefined || !!draft || columns.some(c => saved[c.key] > 0);
  const style: React.CSSProperties = { width: widths.reduce((a,b) => a+b, 0), minWidth: viewportWidth !== undefined ? 0 : '100%', tableLayout: 'fixed' };
  const commit = (next: Widths) => {
    if (!source) setLocal(next);
    else if (source.controller.getSnapshot().modelId === model) source.controller.display({ [preference]: next });
  };
  function grip(index: number, className = 'vtm-column-resizer') {
    const column = columns[index];
    const neighbor = resizeNeighbor(columns, index);
    if (!neighbor) return null;
    const snapshot = (handle: HTMLElement) => {
      const cells = handle.parentElement!.parentElement!.children;
      const result = { ...saved };
      columns.forEach((c, i) => {
        if (c.key !== 'gutter') result[c.key] = viewportWidth !== undefined ? widths[i] : cells[i]?.getBoundingClientRect().width || widths[i];
      });
      return result;
    };
    const start = (event: React.PointerEvent<HTMLSpanElement>) => {
      if (event.button !== 0) return;
      event.preventDefault(); event.stopPropagation();
      cleanup.current?.();
      const initial = snapshot(event.currentTarget);
      const { clientX, pointerId } = event;
      const measure = (e: PointerEvent) => resizeColumn(initial, column, e.clientX - clientX, neighbor);
      const move = (e: PointerEvent) => { if (e.pointerId === pointerId) preview(measure(e)); };
      const stop = () => {
        window.removeEventListener('pointermove', move);
        window.removeEventListener('pointerup', finish);
        window.removeEventListener('pointercancel', cancel);
        window.removeEventListener('blur', cancel);
        window.removeEventListener('keydown', escape, true);
        cleanup.current = undefined;
      };
      const cancel = () => { stop(); preview(undefined); };
      const escape = (e: KeyboardEvent) => {
        if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); cancel(); }
      };
      const finish = (e: PointerEvent) => {
        if (e.pointerId !== pointerId) return;
        cancel();
        if (clientX !== e.clientX) commit(measure(e));
      };
      cleanup.current = stop;
      window.addEventListener('pointermove', move);
      window.addEventListener('pointerup', finish);
      window.addEventListener('pointercancel', cancel);
      window.addEventListener('blur', cancel);
      window.addEventListener('keydown', escape, true);
    };
    return <span className={className} role="separator" aria-orientation="vertical" tabIndex={0}
      aria-label={'调整 ' + (column.label || '操作') + ' 列宽'} aria-valuenow={Math.round(widths[index])}
      onClick={e => e.stopPropagation()} onPointerDown={start}
      onDoubleClick={e => {
        e.stopPropagation();
        const initial = snapshot(e.currentTarget);
        commit(resizeColumn(initial, column, column.width - initial[column.key], neighbor));
      }}
      onKeyDown={e => {
        if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
        e.preventDefault(); e.stopPropagation();
        commit(resizeColumn(snapshot(e.currentTarget), column, e.key === 'ArrowLeft' ? -8 : 8, neighbor));
      }}/>;
  }
  return { widths, fixed, style, grip };
}

export function SizingTable({ id, labels, sizes, children, className = 'vtm-settings-table', wrapped = true }: {
  id:string; labels:string[]; sizes:number[]; children:React.ReactNode; className?:string; wrapped?:boolean;
}) {
  const columns = labels.map((label,i) => ({ label, key:String(i), width:sizes[i] ?? 126 }));
  const { widths, style, grip } = useColumnSizing(columns, id + 'ColumnWidths');
  const table = <table className={className + ' vtm-sized-table'} style={style}>
    <colgroup>{widths.map((width,i) => <col key={i} style={{width}}/>)}</colgroup>
    <thead><tr>{labels.map((label,i) => <th scope="col" key={i}>{label}{grip(i)}</th>)}</tr></thead>
    {children}
  </table>;
  return wrapped ? <div className="vtm-sized-scroll">{table}</div> : table;
}
