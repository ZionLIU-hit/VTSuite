import React, {useEffect, useId, useLayoutEffect, useMemo, useRef, useState} from 'react';
import {formatReceiveTime} from '../../vtsuite-telemetry-ui/src/plot-clock.js';
import type {HistoryCommandMarker} from './history-command-markers.js';

export function CommandMenu({markers, pending, onDismiss}: {
  markers: readonly HistoryCommandMarker[]; pending?: boolean; onDismiss?(): void;
}) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const id = useId();
  if (!markers.length) return null;
  const label = (pending ? '待查发令 ' : '发令 ') + markers.length + ' 条';
  return <div className="vh-command-menu">
    <button type="button" className="vh-command-trigger" ref={trigger} aria-haspopup="dialog"
      aria-expanded={open} aria-controls={open ? id : undefined} onClick={() => setOpen(!open)}
      title={pending ? '已定位发令区间，选择遥测后查询' : '查看本页发令时刻和指令名称'}>
      <svg aria-hidden="true" width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round"><path d="M2 2.5 14 8 2 13.5 4 8 2 2.5ZM4 8h6"/></svg>
      <span>{label}</span>
      <svg aria-hidden="true" width="11" height="11" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.5"><path d="m2 4 4 4 4-4"/></svg>
    </button>
    {onDismiss && <button className="vh-command-dismiss" type="button" aria-label="关闭记录定位"
      title="解除本次发令定位" onClick={onDismiss}>×</button>}
    {open && <CommandList id={id} markers={markers} trigger={trigger} close={setOpen}/>}
  </div>;
}

function CommandList({id, markers, trigger, close}: {
  id: string; markers: readonly HistoryCommandMarker[]; trigger: React.RefObject<HTMLButtonElement | null>;
  close(value:false): void;
}) {
  const panel = useRef<HTMLDivElement>(null);
  const [search, setSearch] = useState('');
  const rows = useMemo(() => {
    const crossDay = formatReceiveTime(markers[0]!.timeNs,3).slice(0,10) !== formatReceiveTime(markers.at(-1)!.timeNs,3).slice(0,10);
    return markers.map(({timeNs,name},i) => ({index:i+1, name, timeNs, time:formatReceiveTime(timeNs,3).slice(crossDay ? 5 : 11)}));
  }, [markers]);
  const needle = search.trim().toLowerCase();
  const visible = needle ? rows.filter(row => row.time.includes(needle) || row.name.toLowerCase().includes(needle)) : rows;

  useLayoutEffect(() => {
    const el = panel.current!, button = trigger.current!;
    // The top layer keeps the menu outside the clipping of split panes and floating results.
    if (el.showPopover) {
      el.setAttribute('popover','manual');
      el.showPopover();
    }
    const place = () => {
      const rect = button.getBoundingClientRect();
      if (!rect.width) { close(false); return; }
      const below = window.innerHeight - rect.bottom - 12;
      const above = rect.top - 12;
      const up = below < 260 && above > below;
      el.style.left = Math.max(6, Math.min(window.innerWidth - el.offsetWidth - 6, rect.right - el.offsetWidth)) + 'px';
      el.style.maxHeight = Math.min(400, Math.max(0, up ? above : below)) + 'px';
      el.style.top = up ? 'auto' : rect.bottom + 5 + 'px';
      el.style.bottom = up ? window.innerHeight - rect.top + 5 + 'px' : 'auto';
    };
    place();
    (el.querySelector('input') ?? el).focus({preventScroll:true});
    const dismiss = () => close(false);
    const outside = (event: Event) => {
      if (event.target instanceof Node && !el.contains(event.target) && !button.contains(event.target)) dismiss();
    };
    const observer = new ResizeObserver(place);
    observer.observe(button.parentElement!.parentElement!);
    window.addEventListener('pointerdown',outside,true);
    window.addEventListener('focusin',outside,true);
    window.addEventListener('resize',place);
    window.addEventListener('blur',dismiss);
    return () => {
      observer.disconnect();
      window.removeEventListener('pointerdown',outside,true);
      window.removeEventListener('focusin',outside,true);
      window.removeEventListener('resize',place);
      window.removeEventListener('blur',dismiss);
      if (el.hasAttribute('popover') && el.matches(':popover-open')) el.hidePopover();
    };
  }, [trigger,close]);
  useEffect(() => { panel.current?.querySelector('ol')?.scrollTo(0,0); }, [search]);
  const done = () => { close(false); trigger.current?.focus({preventScroll:true}); };
  return <div className="vh-commands" ref={panel} role="dialog" aria-label="区间发令清单" id={id} tabIndex={-1}
    onPointerDown={e=>e.stopPropagation()} onKeyDown={e=>{
      if (e.key==='Escape') { e.preventDefault(); e.stopPropagation(); done(); }
    }}>
    <div className="vh-commands-head"><strong>发令记录</strong><small>{needle ? visible.length + ' / ' : ''}{markers.length} 条</small>
      <button type="button" aria-label="关闭发令清单" onClick={done}>×</button></div>
    {markers.length > 8 && <input type="search" aria-label="筛选区间发令" value={search}
      placeholder="筛选指令名或时刻" onChange={e=>setSearch(e.target.value)}/>}
    <ol tabIndex={0} aria-label="发送时刻及指令名称">{visible.map(({timeNs,name,index,time})=>
      <li key={index} title={formatReceiveTime(timeNs,9) + ' · ' + name}>
        <b>{index}</b><time>{time}</time><span>{name}</span>
      </li>)}</ol>
    {!visible.length && <p role="status">没有匹配的发令记录</p>}
  </div>;
}
