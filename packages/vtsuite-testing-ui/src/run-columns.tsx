import React, { useEffect, useRef } from 'react';

const columns = ['步骤', '耗时', '相对开始', '状态'];
const minimum = [210, 70, 88, 122];
const storage = 'vtsuite.testing.runColumns.v1';

// The timeline contains expandable sections, not table cells. Set a single
// explicit track list on their parent so moving an edge never shrinks a neighbour.
export function RunColumns() {
  const header = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const head = header.current!;
    const area = head.parentElement!;
    const cells = Array.from(head.children) as HTMLElement[];
    const read = () => cells.map(cell => Math.round(cell.getBoundingClientRect().width));
    const draw = (widths: number[]) => {
      area.style.setProperty('--run-columns', widths.map(w => w + 'px').join(' '));
      area.style.setProperty('--run-content', widths.reduce((a, b) => a + b, 0) + 'px');
    };
    const save = (widths: number[]) => {
      draw(widths);
      try { localStorage.setItem(storage, JSON.stringify(widths)); } catch { /* session only */ }
    };
    const clear = () => {
      area.style.removeProperty('--run-columns');
      area.style.removeProperty('--run-content');
    };
    try {
      const widths = JSON.parse(localStorage.getItem(storage) || 'null');
      if (Array.isArray(widths) && widths.length === columns.length &&
          widths.every((width, i) => Number.isFinite(width) && width >= minimum[i] && width <= 8192)) draw(widths);
    } catch { /* use responsive defaults */ }
    const events = new AbortController();
    const options = { signal: events.signal };
    const observer = new ResizeObserver(() => cells.forEach(cell => {
      cell.lastElementChild?.setAttribute('aria-valuenow', String(cell.offsetWidth));
    }));
    cells.forEach((cell, index) => {
      observer.observe(cell);
      const grip = cell.lastElementChild as HTMLElement;
      const resize = (base: number[], delta: number) =>
        base.map((w, i) => i === index ? Math.max(minimum[i], Math.min(8192, w + Math.round(delta))) : w);
      let drag: { pointer: number; x: number; widths: number[] } | undefined;
      const cancel = () => {
        if (drag) draw(drag.widths);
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
        drag = { pointer: e.pointerId, x: e.clientX, widths: read() };
      }, options);
      grip.addEventListener('pointermove', e => {
        if (drag?.pointer === e.pointerId) draw(resize(drag.widths, e.clientX - drag.x));
      }, options);
      grip.addEventListener('pointerup', e => {
        if (drag?.pointer !== e.pointerId) return;
        if (e.clientX !== drag.x) save(resize(drag.widths, e.clientX - drag.x));
        else if (read()[index] !== drag.widths[index]) draw(drag.widths);
        drag = undefined;
      }, options);
      grip.addEventListener('lostpointercapture', cancel, options);
      grip.addEventListener('dblclick', reset, options);
      grip.addEventListener('keydown', e => {
        if (e.key === 'Escape') cancel();
        if (drag || !['Home', 'ArrowLeft', 'ArrowRight'].includes(e.key)) return;
        e.preventDefault();
        if (e.key === 'Home') reset();
        else save(resize(read(), (e.key === 'ArrowLeft' ? -1 : 1) * (e.shiftKey ? 20 : 4)));
      }, options);
    });
    return () => { events.abort(); observer.disconnect(); clear(); };
  }, []);
  return <div ref={header} className="vt-run-columns">
    {columns.map((label, i) => <span key={label} title={i === 2 ? '从用例启动到本步开始的时间' : undefined}>
      {label}<i role="separator" tabIndex={0} aria-label={label + '列宽'} aria-orientation="vertical"
        aria-valuemin={minimum[i]} aria-valuemax={8192} title="拖动调整列宽，双击恢复默认布局"/>
    </span>)}
  </div>;
}
