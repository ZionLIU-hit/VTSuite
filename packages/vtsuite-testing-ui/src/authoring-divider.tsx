import React, { useEffect, useRef } from 'react';

const storageKey = 'vtsuite.testing.authoring.';
const thickness = 7;

// Measure the edit grid itself: a pinned command drawer already owns its share.
export function authoringSplit(width: number, height: number) {
  const stacked = width < 620;
  const space = Math.max(0, (stacked ? height : width) - thickness);
  const min = stacked ? Math.min(162, Math.floor(space * .45)) : 220;
  const max = Math.max(min, space - (stacked ? 175 : 340));
  const initial = stacked ? height * .32 : Math.min(345, Math.max(235, width * .25));
  const fit = (value = initial) => Math.min(max, Math.max(min, Math.round(value)));
  return { stacked, min, max, fit };
}

export function AuthoringDivider() {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const grip = ref.current!;
    const grid = grip.parentElement!;
    grid.style.setProperty('--vt-grip-size', thickness + 'px');
    const saved = new Map<string, number>();
    for (const axis of ['width', 'height']) {
      try {
        const value = Number(localStorage.getItem(storageKey + axis));
        if (Number.isFinite(value) && value > 0) saved.set(axis, value);
      } catch { /* session only */ }
    }
    let layout = authoringSplit(grid.clientWidth, grid.clientHeight);
    let axis = layout.stacked ? 'height' : 'width';
    let size: number;
    let drag: { id: number; start: number; size: number } | undefined;
    const draw = (value?: number) => {
      size = layout.fit(value);
      grid.style.setProperty('--vt-navigator-size', size + 'px');
      grip.setAttribute('aria-valuenow', String(size));
    };
    const resize = () => {
      layout = authoringSplit(grid.clientWidth, grid.clientHeight);
      axis = layout.stacked ? 'height' : 'width';
      drag = undefined;
      grip.setAttribute('aria-orientation', layout.stacked ? 'horizontal' : 'vertical');
      grip.setAttribute('aria-valuemin', String(layout.min));
      grip.setAttribute('aria-valuemax', String(layout.max));
      draw(saved.get(axis));
    };
    const save = (value?: number) => {
      draw(value);
      if (value == null) saved.delete(axis); else saved.set(axis, size);
      try {
        if (value == null) localStorage.removeItem(storageKey + axis);
        else localStorage.setItem(storageKey + axis, String(size));
      } catch { /* session only */ }
    };
    const cancel = () => { drag = undefined; draw(saved.get(axis)); };
    const pos = (e: PointerEvent) => layout.stacked ? e.clientY : e.clientX;
    const events = new AbortController();
    const options = { signal: events.signal };
    const observer = new ResizeObserver(resize);
    resize();
    observer.observe(grid);
    grip.addEventListener('pointerdown', e => {
      if (e.button || !e.isPrimary) return;
      e.preventDefault();
      grip.focus({preventScroll: true});
      grip.setPointerCapture(e.pointerId);
      drag = {id:e.pointerId, start:pos(e), size};
    }, options);
    grip.addEventListener('pointermove', e => {
      if (drag?.id === e.pointerId) draw(drag.size + pos(e) - drag.start);
    }, options);
    grip.addEventListener('pointerup', e => {
      if (drag?.id !== e.pointerId) return;
      const next = layout.fit(drag.size + pos(e) - drag.start);
      if (next === drag.size) return cancel();
      drag = undefined;
      save(next);
    }, options);
    grip.addEventListener('lostpointercapture', cancel, options);
    grip.addEventListener('pointercancel', cancel, options);
    grip.addEventListener('dblclick', () => save(), options);
    grip.addEventListener('keydown', e => {
      if (e.key === 'Escape' && drag) return cancel();
      if (drag) return;
      const [less, more] = layout.stacked ? ['ArrowUp', 'ArrowDown'] : ['ArrowLeft', 'ArrowRight'];
      if (![less, more, 'Home'].includes(e.key)) return;
      e.preventDefault();
      if (e.key === 'Home') save();
      else save(size + (e.key === less ? -1 : 1) * (e.shiftKey ? 20 : 4));
    }, options);
    return () => { events.abort(); observer.disconnect(); };
  }, []);
  return <div ref={ref} className="vt-author-divider" role="separator" tabIndex={0}
    aria-label="调整步骤和过程判读列表与详情的分栏" aria-orientation="vertical"
    title="拖动或按方向键调整分栏，双击或按 Home 恢复默认"/>;
}
