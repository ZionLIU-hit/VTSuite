import React, { useEffect, useRef, useState } from 'react';
import type { EventRequest, VTSuiteEvent } from './types.js';
import styles from './styles.css';
import { businessValue, eventStatus, formatEventTimestamp, presentEvent } from './presentation.js';
import { EventExportDialog } from './export-dialog.js';
export interface EventPanelProps { sendOnly?: boolean; modelId: string; modelCode?: string; request: EventRequest; onPickDirectory?(): Promise<string | null>; onReviewRequest?(requestId: string): void; collapsed?: boolean; height?: number; onCollapsedChange?(value: boolean): void; onHeightChange?(value: number): void }
/** Reusable public Event Store view. It owns no telecommand history database. */
export function EventPanel(props: EventPanelProps) {
  const { modelId, request, onReviewRequest } = props;
  const [localCollapsed, setLocalCollapsed] = useState(false), [localHeight, setLocalHeight] = useState(220), [category, setCategory] = useState(props.sendOnly ? 'send' : 'business');
  const collapsed = props.collapsed ?? localCollapsed, height = props.height ?? localHeight;
  const setCollapsed = (value: boolean) => props.onCollapsedChange ? props.onCollapsedChange(value) : setLocalCollapsed(value);
  const setHeight = (value: number) => props.onHeightChange ? props.onHeightChange(value) : setLocalHeight(value);
  const [events, setEvents] = useState<VTSuiteEvent[]>([]), [selected, setSelected] = useState<VTSuiteEvent | null>(null), [error, setError] = useState(''), [exported, setExported] = useState('');
  const [exportOpen, setExportOpen] = useState(false), [clearEpoch, setClearEpoch] = useState(0), [clearing, setClearing] = useState(false);
  const querySignal = useRef<AbortSignal>();
  const clearDisplay = async () => { setClearing(true); try { const result = await request('clear', { modelId }); if (result.status !== 'OK') throw new Error(result.message ?? result.status); setEvents([]); setSelected(null); setClearEpoch(v => v + 1); } catch(e) { setError(String(e)); } finally { setClearing(false); } };
  const drag = useRef<{ y: number; height: number } | null>(null);
  useEffect(() => {
    if (!modelId || collapsed) return;
    const stop = new AbortController(); let timer: ReturnType<typeof setTimeout> | undefined, cursor = 0;
    querySignal.current = stop.signal;
    setEvents([]); setSelected(null); setError(''); setExported('');
    const receive = async (initial: boolean) => {
      try {
        const result = await request(initial ? 'query' : 'subscribe', { modelId, category, limit: 100, ...(initial ? { latest: true } : { after: cursor }) }, stop.signal);
        if (stop.signal.aborted) return;
        if (result.status !== 'OK') throw new Error(result.message ?? result.status);
        cursor = result.cursor ?? cursor;
        setEvents(old => { const rows = initial ? [] : old.filter(e => e.seq > Number(result.displayBoundary ?? 0)), ids = new Set(rows.map(e => e.eventId)); return [...rows, ...(result.events ?? []).filter(e => !ids.has(e.eventId))].slice(-1200); }); setError('');
        timer = setTimeout(() => void receive(false), !initial && result.hasMore ? 0 : 750);
      } catch (e) { if (!stop.signal.aborted) { setError(e instanceof Error ? e.message : String(e)); timer = setTimeout(() => void receive(false), 2000); } }
    };
    void receive(true);
    return () => { stop.abort(); if (timer) clearTimeout(timer); };
  }, [modelId, category, collapsed, request, clearEpoch]);
  useEffect(() => {
    if (!selected?.detailsDeferred || !modelId || collapsed) return;
    const stop = new AbortController(), eventId = selected.eventId;
    void request('describe', { modelId, eventId }, stop.signal).then(result => {
      if (stop.signal.aborted) return;
      if (result.status !== 'OK' || !result.event) throw new Error(result.message ?? result.status);
      setSelected(current => current?.eventId === eventId ? result.event! : current);
    }).catch(error => {
      if (!stop.signal.aborted) setSelected(current => current?.eventId === eventId ? { ...current, detailsDeferred: false, details: { ...current.details, detailsReadError: String(error) } } : current);
    });
    return () => stop.abort();
  }, [selected?.eventId, selected?.detailsDeferred, modelId, collapsed, request]);
  const older = async () => {
    const signal = querySignal.current;
    if (!signal || signal.aborted) return;
    try {
      const result = await request('query', { modelId, category, latest: true, before: events[0]?.seq, limit: 100 }, signal);
      if (signal.aborted) return;
      if (result.status !== 'OK') throw new Error(result.message ?? result.status);
      setEvents(old => { const ids = new Set(old.map(e => e.eventId)); return [...(result.events ?? []).filter(e => !ids.has(e.eventId)), ...old]; });
    } catch (error) {
      if (!signal.aborted) setError(error instanceof Error ? error.message : String(error));
    }
  };
  const beginExport = () => setExportOpen(true);
  return <section className={'vte-panel ' + (collapsed ? 'is-collapsed' : '')} aria-label="VTSuite 事件记录" style={{ height: collapsed ? 36 : height }}>
    <style>{styles}</style>
    <div className="vte-resize" role="separator" aria-label="调整事件记录高度" aria-orientation="horizontal" tabIndex={0}
      onPointerDown={e => { drag.current = { y: e.clientY, height }; e.currentTarget.setPointerCapture(e.pointerId); }}
      onPointerMove={e => { if (drag.current) setHeight(Math.max(120, Math.min(420, drag.current.height + drag.current.y - e.clientY))); }} onPointerUp={() => { drag.current = null; }}
      onKeyDown={e => { if (e.key === 'ArrowUp' || e.key === 'ArrowDown') { e.preventDefault(); setHeight(Math.max(120, Math.min(420, height + (e.key === 'ArrowUp' ? 20 : -20)))); } }} onPointerCancel={() => { drag.current = null; }} onLostPointerCapture={() => { drag.current = null; }}/>
    <header><button className="vte-title" aria-expanded={!collapsed} onClick={() => setCollapsed(!collapsed)}>{collapsed ? '▸' : '▾'} {props.sendOnly ? '发令记录' : '事件记录'}</button>{!props.sendOnly && <div className="vte-filters" role="group" aria-label="事件分类">{[['business', '全部'], ['send', '发令'], ['verdict', '判读'], ['alert', '告警'], ['diagnostic', '系统诊断']].map(([value, label]) => <button key={value} aria-pressed={category === value} onClick={() => setCategory(value)}>{label}</button>)}</div>}<button disabled={!modelId || clearing} title="清空当前型号的事件显示；历史归档仍可导出，新事件继续显示" onClick={() => void clearDisplay()}>清空显示</button><button disabled={!modelId} onClick={beginExport}>导出 JSONL</button></header>
    {!collapsed && <><div className="vte-body"><div className="vte-timeline" aria-label="统一事件时间线">{error && <p role="alert">{error}</p>}{!events.length && !error && <p className="vte-empty">{category === 'verdict' ? '当前型号暂无匹配判读事件。' : '当前型号暂无匹配事件。'}</p>}{[...events].reverse().map(event => {
      const displayTime = formatEventTimestamp(event.timestampUtc);
      return <button key={event.eventId} className={'vte-event ' + (selected?.eventId === event.eventId ? 'is-selected' : '')} onClick={() => setSelected(event)}>
        <time className="vte-event-time" dateTime={displayTime ? event.timestampUtc : undefined} title={displayTime?.tooltip} aria-label={displayTime ? `${displayTime.date} ${displayTime.time} ${displayTime.timeZone}` : '时间无效'}>
          {displayTime ? <><span>{displayTime.date}</span><span>{displayTime.time}</span></> : <span>时间无效</span>}
        </time><span className={'vte-severity ' + event.severity}/><span><strong>{event.source==='monitoring'?(event.details?.rule_name?String(event.details.rule_name)+' · ':'')+eventStatus(event.status):event.summary}</strong><small>{eventStatus(event.status)}</small></span>
      </button>;
    })}{!!events.length && <button className="vte-older" onClick={() => void older()}>加载更早记录</button>}</div><div className="vte-detail" aria-label="事件详情">{selected ? <><EventDetails event={selected}/>{selected.requestId && onReviewRequest && <button onClick={() => onReviewRequest(selected.requestId!)}>查看发送请求</button>}{selected.detailsDeferred && <p>正在按需读取完整事件…</p>}<details className="vte-technical"><summary>技术详情</summary><pre>{JSON.stringify(selected, null, 2)}</pre></details></> : <p className="vte-empty">选择事件查看详情</p>}</div></div>{exported && <div className="vte-exported" role="status">已导出至 {exported}</div>}</>}
    {exportOpen && <EventExportDialog modelId={modelId} modelCode={props.modelCode} category={category} request={request} onPickDirectory={props.onPickDirectory} onClose={() => setExportOpen(false)} onComplete={setExported}/>}
  </section>;
}
function EventDetails({ event }: { event: VTSuiteEvent }) {
  const view = presentEvent(event);
  return <><strong>{view.name}</strong><dl><dt>时间</dt><dd>{view.time}</dd><dt>目标</dt><dd>{view.target}</dd><dt>状态</dt><dd>{view.status}</dd></dl>
    {!!view.parameters.length && <table className="vte-parameters"><thead><tr><th>参数</th><th>实际值</th></tr></thead><tbody>{view.parameters.map(([name, value]) => <tr key={name}><td>{name}</td><td>{businessValue(value)}</td></tr>)}</tbody></table>}
    {view.reason && <p role="status">{view.reason}</p>}{view.commandHex && <details><summary>指令 HEX</summary><pre>{view.commandHex}</pre></details>}{view.wireHex && <details><summary>{view.wireLabel}</summary><pre>{view.wireHex}</pre></details>}</>;
}
export type { VTSuiteEvent, EventRequest, EventResult, EventExportDestination } from './types.js';
