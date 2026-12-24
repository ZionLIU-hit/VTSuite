import { widthTransfer } from '../../vtsuite-library-ui/src/column-width.js';
import React, { useEffect, useRef } from 'react';

const columns = ['步骤', '耗时', '相对开始', '状态'];
const minimum = [210, 70, 88, 122];
const storage = 'vtsuite.testing.runColumns.v1';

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
    // The first track fills the remaining width. The other tracks can shrink
    // down to their minima when a drawer opens or a wider layout is restored.
    const draw = (widths: number[]) => {
      const tracks = widths.map((width, i) => 'minmax(' + minimum[i] + 'px, ' + (i ? width + 'px' : '1fr') + ')');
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
    {columns.map((label, i) => <span key={label} title={i === 2 ? '从用例启动到本步开始的时间' : undefined}>
      {i === columns.length - 1 ? <><span>{label}</span>{history && <span>操作</span>}</> : label}
      {i < columns.length - 1 && <i role="separator" tabIndex={0}
        aria-label={'调整' + label + '与' + columns[i + 1] + '列宽'} aria-orientation="vertical"
        aria-valuemin={minimum[i]} title="拖动调整相邻两列，双击恢复默认布局"/>}
    </span>)}
  </div>;
}
