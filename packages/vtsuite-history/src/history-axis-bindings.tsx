import { useSearchHighlight, ClearSearch } from '../../vtsuite-library-ui/src/search-highlight.js';
import React, { useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createSearchMatcher } from '../../vtsuite-library/src/search/matcher.js';
import type { HistoryColumn } from './controller.js';

export type AxisBinding = { id: string; mode: 'decoded' | 'raw' };

export function bindVariable(rows: AxisBinding[], index: number, id: string, unique: boolean) {
  const next = [...rows];
  const other = rows.findIndex(row => row.id === id);
  if (unique && other >= 0) [next[index], next[other]] = [rows[other]!, rows[index]!];
  else next[index] = { ...rows[index]!, id };
  return next;
}

function optionsFor(columns: HistoryColumn[]) {
  const counts = new Map<string, number>();
  const options = columns.map(c => {
    const id = String(c.telemetryId || c.id);
    const name = c.name && c.name !== id ? c.name + ' · ' + id : id;
    counts.set(name, (counts.get(name) ?? 0) + 1);
    return { id:c.id, name, origin:[c.referenceSourceId,c.packetId,c.id].filter(Boolean).join(' / ') };
  });
  return options.map(c => ({ ...c, label: counts.get(c.name)! > 1 ? c.name + ' · ' + c.origin : c.name }));
}

function VariablePicker({ value, label, options, change }: {
  value: string; label: string; options: ReturnType<typeof optionsFor>; change(id: string): void;
}) {
  const uid = useId();
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const [search, setSearch] = useState<string>();
  const [index, setIndex] = useState(0);
  const open = search !== undefined;
  const highlight = useSearchHighlight(search ?? '');
  const current = options.find(option => option.id === value);
  const matches = useMemo(() => {
    if (!search) return options;
    const match = createSearchMatcher(search);
    return options.filter(c => match([c.name, c.origin, c.id])).map(c =>
      match([c.label]) ? c : { ...c, label: c.name + ' · ' + c.origin });
  }, [options, search]);
  function show() {
    if (open) return;
    setIndex(Math.max(0, options.findIndex(c => c.id === value)));
    setSearch('');
  }
  function close() { setSearch(undefined); }
  function choose(id: string) { close(); change(id); }
  useLayoutEffect(() => {
    const anchor = input.current, menu = list.current;
    if (!open || !anchor || !menu) return;
    const win = anchor.ownerDocument.defaultView!;
    const place = () => {
      const rect = anchor.getBoundingClientRect();
      const below = win.innerHeight - rect.bottom - 10, above = rect.top - 10;
      const up = below < 170 && above > below;
      menu.style.left = rect.left + 'px';
      menu.style.width = Math.min(Math.max(rect.width, 300), win.innerWidth - rect.left - 6) + 'px';
      menu.style.maxHeight = Math.max(36, Math.min(248, up ? above : below)) + 'px';
      menu.style.top = up ? 'auto' : rect.bottom + 3 + 'px';
      menu.style.bottom = up ? win.innerHeight - rect.top + 3 + 'px' : 'auto';
    };
    place();
    win.addEventListener('resize', place);
    win.addEventListener('scroll', place, true);
    return () => { win.removeEventListener('resize', place); win.removeEventListener('scroll', place, true); };
  }, [open, Boolean(search)]);
  useLayoutEffect(() => {
    const menu = list.current, row = menu?.children[index] as HTMLElement | undefined;
    if (!row || !menu) return;
    if (row.offsetTop < menu.scrollTop) menu.scrollTop = row.offsetTop;
    if (row.offsetTop + row.offsetHeight > menu.scrollTop + menu.clientHeight)
      menu.scrollTop = row.offsetTop + row.offsetHeight - menu.clientHeight;
  }, [open, index, matches]);
  return <div className="vh-axis-variable vh-input-row" onBlur={event => {
    if (!event.currentTarget.contains(event.relatedTarget)) close();
  }}>
    <input ref={input} role="combobox" autoComplete="off" aria-autocomplete="list" aria-label={label}
      aria-expanded={open} aria-controls={open ? uid : undefined}
      aria-activedescendant={open && matches[index] ? uid + '-' + index : undefined}
      value={search ?? current?.label ?? value} title={current?.label}
      placeholder="搜索名称、ID 或来源" onFocus={show} onClick={show}
      onChange={event => { setIndex(0); setSearch(event.target.value); }}
      onKeyDown={event => {
        if (event.nativeEvent.isComposing) return;
        if (event.key === 'Escape' && open) { event.preventDefault(); close(); }
        if (event.key === 'Enter') {
          event.preventDefault();
          if (!open) show();
          else if (matches[index]) choose(matches[index]!.id);
        }
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
          event.preventDefault();
          if (!open) show();
          else if (matches.length) setIndex((index + (event.key === 'ArrowDown' ? 1 : -1) + matches.length) % matches.length);
        }
      }}/>
    <ClearSearch value={search ?? ''} onClear={() => { setSearch(''); setIndex(0); }}/>
    {open && <div role="listbox" ref={list} id={uid} className="vh-axis-menu" aria-label={label}
      onMouseDown={event => event.preventDefault()}>
      {matches.map((c,i) => <div key={c.id} id={uid + '-' + i} role="option" aria-selected={index === i}
        title={c.label} onClick={() => choose(c.id)}>{highlight(c.label)}</div>)}
      {!matches.length && <div>没有匹配的变量</div>}
    </div>}
  </div>;
}

export function AxisBindings({ xyz, rows, columns, onChange }: {
  xyz: boolean; rows: AxisBinding[]; columns: HistoryColumn[]; onChange(rows: AxisBinding[]): void;
}) {
  const options = useMemo(() => optionsFor(columns), [columns]);
  const swap = (i: number, j: number) => {
    const next = [...rows];
    [next[i], next[j]] = [rows[j]!, rows[i]!];
    onChange(next);
  };
  return <div className="vh-figure-trajectory-axes" role="group" aria-label={xyz ? '轨迹轴变量和值模式' : 'XY 轴变量和值模式'}>
    <span/><strong>变量</strong><strong>值模式</strong><span/>
    {rows.map((row, i) => {
      const axis = i === 0 ? 'X' : i === 1 ? 'Y' : xyz ? 'Z' : 'Y' + i;
      const label = (xyz ? '轨迹 ' : 'XY ') + axis + ' 轴';
      return <React.Fragment key={axis}>
        <strong>{axis} 轴</strong>
        <VariablePicker label={label + '变量'} value={row.id} options={options}
          change={id => onChange(bindVariable(rows, i, id, !xyz))}/>
        <select aria-label={label + '值模式'} value={row.mode} onChange={e => {
          const mode = e.target.value as AxisBinding['mode'];
          onChange(rows.map((r,j) => i === j ? {...r, mode} : r));
        }}><option value="decoded">解码值</option><option value="raw">原码</option></select>
        {i === 0 ? <span/> : <div className="vh-axis-swaps">
          <button type="button" className="vh-btn small" aria-label={'交换 X 和 ' + axis + ' 轴'}
            onClick={() => swap(0,i)}>X ⇄ {axis}</button>
          {xyz && i === 2 && <button type="button" className="vh-btn small" aria-label="交换 Y 和 Z 轴"
            onClick={() => swap(1,2)}>Y ⇄ Z</button>}
        </div>}
      </React.Fragment>;
    })}
  </div>;
}
