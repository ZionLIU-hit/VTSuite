import React, { useEffect, useRef, useState } from 'react';
import { PlotCalloutContent, PlotPointCallout, formatCompactCalloutText, formatPlotState, type PlotCalloutInfo } from './plot-callout.js';
import type { Definition, PlotSample } from './controller.js';

export interface LiveLabelTarget { seriesKey: string; sample: PlotSample }
export interface LiveReading extends PlotCalloutInfo { x: number; y: number }
export interface LiveLabelMenu { left: number; top: number; target?: LiveLabelTarget }
type Pin = { target: LiveLabelTarget; id: string; offsetX: number; offsetY: number };

// tm.samples.read omits displayValue. Resolve only the displayed point against its
// own packet definition, never the current table value (which may be newer).
export function livePlotState(sample: PlotSample, key: string, definition?: Definition) {
  const mapping = definition?.enumMapping;
  if (!mapping) return;
  const rawText = sample.rawValues?.[key];
  const raw = rawText === 'null' || rawText === '' ? undefined : rawText;
  const engineering = sample.values[key];
  const lookup = raw ?? engineering;
  if (lookup == null || !Object.hasOwn(mapping, String(lookup))) return;
  return formatPlotState(raw, engineering, mapping[String(lookup)]);
}

export function livePlotCopyText(info: LiveReading) {
  if (info.paired) {
    const rows = info.paired.map((value, i) => {
      const id = info.pairedIds?.[i];
      return `${'XYZ'[i]}${id ? ' ' + id : ''}: ${value}`;
    });
    return [info.name, info.timeText, ...rows].join('\n');
  }
  return formatCompactCalloutText(info.name, info.telemetryId, info.timeText, info.fullValueText, info.unit);
}

const samePoint = (a: LiveLabelTarget, b: LiveLabelTarget) => a.sample === b.sample && a.seriesKey === b.seriesKey;

export function LivePlotLabels({ hover, selected, menu, setMenu, resolve, clearSelection, samples, width, height, error }: {
  hover?: LiveLabelTarget; selected?: LiveLabelTarget; menu?: LiveLabelMenu;
  setMenu(next?: LiveLabelMenu): void; clearSelection(): void;
  resolve(target: LiveLabelTarget): LiveReading | undefined;
  samples: PlotSample[]; width: number; height: number; error(message: string): void;
}) {
  const [pins, setPins] = useState<Pin[]>([]);
  const [settled, setSettled] = useState<LiveLabelTarget>();
  const drag = useRef<{ id: string; x: number; y: number }>();
  const menuNode = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!hover) { setSettled(undefined); return; }
    const timer = window.setTimeout(() => setSettled(hover), 350);
    return () => window.clearTimeout(timer);
  }, [hover?.sample, hover?.seriesKey]);
  useEffect(() => {
    if (!pins.length) return;
    // Appending live batches preserves sample object identity. Prune only on rollover.
    const retained = new Set(samples);
    setPins(current => current.filter(pin => retained.has(pin.target.sample)));
  }, [samples[0]]);
  useEffect(() => {
    if (!menu) return;
    const close = (event: PointerEvent) => {
      if (!menuNode.current?.contains(event.target as Node)) setMenu();
    };
    const escape = (event: KeyboardEvent) => { if (event.key === 'Escape') setMenu(); };
    window.addEventListener('pointerdown', close, true);
    window.addEventListener('keydown', escape);
    return () => {
      window.removeEventListener('pointerdown', close, true);
      window.removeEventListener('keydown', escape);
    };
  }, [menu, setMenu]);
  const render = (target: LiveLabelTarget, variant: 'hover' | 'selected' | 'pinned', pin?: Pin) => {
    const reading = resolve(target);
    if (!reading) return null;
    return <PlotPointCallout key={pin?.id ?? variant}
      anchor={reading} color={reading.color} seriesId={target.seriesKey}
      containerW={width} containerH={height} offsetX={pin?.offsetX} offsetY={pin?.offsetY}
      className={'vh-plot-callout is-' + variant} data-pinned-id={pin?.id}
      onContextMenu={event => {
        event.preventDefault();
        event.stopPropagation();
        const rect = event.currentTarget.parentElement!.getBoundingClientRect();
        setMenu({ left: event.clientX - rect.left, top: event.clientY - rect.top, target });
      }}
      onPointerDown={pin && (event => {
        if (event.button !== 0) return;
        event.stopPropagation();
        drag.current = { id: pin.id, x: event.clientX - pin.offsetX, y: event.clientY - pin.offsetY };
        event.currentTarget.setPointerCapture(event.pointerId);
      })}
      onPointerMove={pin && (event => {
        const d = drag.current;
        if (d?.id !== pin.id || !event.currentTarget.hasPointerCapture(event.pointerId)) return;
        const offsetX = event.clientX - d.x, offsetY = event.clientY - d.y;
        setPins(current => current.map(item => item.id === pin.id ? { ...item, offsetX, offsetY } : item));
      })}
      onLostPointerCapture={() => { drag.current = undefined; }}>
      <PlotCalloutContent {...reading}/>
    </PlotPointCallout>;
  };
  const visibleHover = hover && settled && samePoint(hover, settled) ? hover : undefined;
  const active = visibleHover ?? selected;
  const target = menu?.target;
  const pinned = target && pins.find(pin => samePoint(pin.target, target));
  const reading = target && resolve(target);
  const copy = async (info: LiveReading) => {
    try { await navigator.clipboard.writeText(livePlotCopyText(info)); }
    catch { error('无法复制时间和值。'); }
  };
  return <>
    {pins.map(pin => render(pin.target, 'pinned', pin))}
    {active && !pins.some(pin => samePoint(pin.target, active)) && render(active, visibleHover ? 'hover' : 'selected')}
    {menu && (reading || pins.length > 0 || selected) && <div ref={menuNode} role="menu" className="vtm-data-label-menu"
      style={{left: Math.max(0, Math.min(menu.left, width - 160)), top: Math.max(0, Math.min(menu.top, height - 150))}}
      onClick={() => setMenu()}>
      {pinned ? <button role="menuitem" onClick={() => setPins(current => current.filter(item => item.id !== pinned.id))}>删除此标签</button>
        : reading && target && <button role="menuitem" onClick={() => {
          if (!samples.includes(target.sample)) return;
          const id = crypto.randomUUID();
          setPins(current => [...current, { target, id, offsetX: 0, offsetY: 0 }]);
          if (selected && samePoint(target, selected)) clearSelection();
        }}>固定数据标签</button>}
      {reading && <button role="menuitem" onClick={() => void copy(reading)}>复制时间和值</button>}
      {selected && <button role="menuitem" onClick={clearSelection}>清除选中</button>}
      {pins.length > 0 && <button role="menuitem" onClick={() => setPins([])}>清空数据标签</button>}
    </div>}
  </>;
}
