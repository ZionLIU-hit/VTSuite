import React, { useEffect, useRef, useState } from 'react';
import type { EventRequest, VTSuiteEvent } from './types.js';
import { businessValue, rowTimestamp, eventGroups, mergeEventPage, isSend, sendEventRow, presentEvent } from './presentation.js';
import { EventExportDialog } from './export-dialog.js';
import { EventHistoryButton, EventRow, RunSendRows } from './event-rows.js';
import { offersHistory, hasHistorySample } from './event-history.js';
import { groupRunSends, runKey, useRunBoundaries, useRunNames } from './run-sends.js';
import { EventDock, resizeEventHeight } from './event-dock.js';
import { EventTable } from './event-table.js';
import { useEventSelection } from './event-selection.js';
import { SendPackets } from './send-packets.js';
import { verdictView } from './verdict.js';
export interface EventPanelProps {
  active?: boolean; modelId: string; modelCode?: string; request: EventRequest;
  onPickDirectory?(): Promise<string | null>; onReviewRequest?(requestId: string): void;
  onHistory?(payload: Record<string, unknown>): void;
  collapsed?: boolean; height?: number; onCollapsedChange?(value: boolean): void; onHeightChange?(value: number): void;
}
/** Reusable public Event Store view. It owns no telecommand history database. */
export function EventPanel(props: EventPanelProps) {
  return <ModelEvents key={props.modelId} {...props}/>;
}
function ModelEvents(props: EventPanelProps) {
  const { modelId, request, onReviewRequest } = props;
  const [foreground, setForeground] = useState(() => typeof document === 'undefined' || !document.hidden);
  useEffect(() => {
    const changed = () => setForeground(!document.hidden);
    document.addEventListener('visibilitychange', changed);
    return () => document.removeEventListener('visibilitychange', changed);
  }, []);
  const [localCollapsed, setLocalCollapsed] = useState(false), [localHeight, setLocalHeight] = useState(220), [category, setCategory] = useState('business');
  const collapsed = props.collapsed ?? localCollapsed, height = props.height ?? localHeight;
  const setCollapsed = (value: boolean) => props.onCollapsedChange ? props.onCollapsedChange(value) : setLocalCollapsed(value);
  const setHeight = (value: number) => props.onHeightChange ? props.onHeightChange(value) : setLocalHeight(value);
  const [events, setEvents] = useState<VTSuiteEvent[]>([]), [selected, setSelected] = useState<VTSuiteEvent | null>(null), [error, setError] = useState(''), [exported, setExported] = useState('');
  const [exportOpen, setExportOpen] = useState(false), [clearEpoch, setClearEpoch] = useState(0), [clearing, setClearing] = useState(false);
  const watching = foreground && !collapsed && props.active !== false;
  const querySignal = useRef<AbortSignal>();
  const page = useRef({initial:true, cursor:0, cancelRevision:0});
  const [hasOlder, setHasOlder] = useState(false), [loadingOlder, setLoadingOlder] = useState(false);
  const retained = useRef(1200);
  // Collapsing unmounts the timeline. Keep its position local to this panel.
  const scroll = useRef({top:0, left:0});
  const restoreTimeline = React.useCallback((node: HTMLDivElement | null) => {
    if (!node) return;
    node.scrollTop = scroll.current.top;
    node.scrollLeft = scroll.current.left;
  }, []);
  const drag = useRef<{ y: number; height: number } | null>(null);
  useEffect(() => {
    page.current = {initial:true, cursor:0, cancelRevision:0};
    scroll.current = {top:0, left:0};
    setHasOlder(false); setLoadingOlder(false); retained.current = 1200;
    setEvents([]); setSelected(null); setError(''); setExported('');
  }, [modelId, category, request, clearEpoch]);
  useEffect(() => {
    if (!modelId || !watching) return;
    const stop = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    querySignal.current = stop.signal;
    setLoadingOlder(false);
    const receive = async (initial: boolean) => {
      const { cursor, cancelRevision } = page.current;
      try {
        const result = await request(initial ? 'query' : 'subscribe', { modelId, category, limit: 100, ...(initial ? { latest: true } : { after: cursor }) }, stop.signal);
        if (stop.signal.aborted) return;
        if (result.status !== 'OK') throw new Error(result.message ?? result.status);
        // Cancelling a pending request adds no event. Resync the visible page
        // once so a request already shown on another screen also disappears.
        const revision = Number(result.cancelRevision ?? 0);
        if (!initial && revision !== cancelRevision && (category === 'send' || category === 'business')) {
          setClearEpoch(value => value + 1);
          return;
        }
        page.current = {initial:false, cursor: result.cursor ?? cursor, cancelRevision:revision};
        if (initial) setHasOlder(!!result.hasMore);
        setEvents(old => {
          const rows = mergeEventPage(initial ? [] : old, result.events ?? [], Number(result.displayBoundary ?? 0));
          return rows.length > retained.current ? rows.slice(-retained.current) : rows;
        });
        setError('');
        timer = setTimeout(() => void receive(false), !initial && result.hasMore ? 0 : 750);
      } catch (e) { if (!stop.signal.aborted) { setError(e instanceof Error ? e.message : String(e)); timer = setTimeout(() => void receive(initial), 2000); } }
    };
    void receive(page.current.initial);
    return () => { stop.abort(); if (timer) clearTimeout(timer); };
  }, [modelId, category, watching, request, clearEpoch]);
  useEffect(() => {
    if (!selected?.detailsDeferred || !modelId || !watching) return;
    const stop = new AbortController(), eventId = selected.eventId;
    void request('describe', { modelId, eventId }, stop.signal).then(result => {
      if (stop.signal.aborted) return;
      if (result.status !== 'OK' || !result.event) throw new Error(result.message ?? result.status);
      setSelected(current => current?.eventId === eventId ? { ...result.event!, details: { ...current.details, ...result.event!.details } } : current);
    }).catch(error => {
      if (!stop.signal.aborted) setSelected(current => current?.eventId === eventId ? { ...current, detailsDeferred: false, details: { ...current.details, detailsReadError: String(error) } } : current);
    });
    return () => stop.abort();
  }, [selected?.eventId, selected?.detailsDeferred, modelId, watching, request]);
  const older = async () => {
    const signal = querySignal.current;
    if (!signal || signal.aborted || loadingOlder) return;
    setLoadingOlder(true);
    try {
      const result = await request('query', { modelId, category, latest: true, before: events[0]?.seq, limit: 100 }, signal);
      if (signal.aborted) return;
      if (result.status !== 'OK') throw new Error(result.message ?? result.status);
      retained.current += result.events?.length ?? 0;
      setHasOlder(!!result.hasMore);
      setEvents(old => mergeEventPage(old, result.events ?? [], Number(result.displayBoundary ?? 0)));
    } catch (error) {
      if (!signal.aborted) setError(error instanceof Error ? error.message : String(error));
    } finally {
      if (!signal.aborted) setLoadingOlder(false);
    }
  };
  const groups = React.useMemo(() => eventGroups(events), [events]);
  const { rows, runs } = React.useMemo(() => groupRunSends(groups, category), [groups, category]);
  const multi = useEventSelection(request, modelId, rows, props.onHistory, !collapsed && props.active !== false);
  const inspect = React.useCallback((event: VTSuiteEvent | null) => {
    if (event) multi.anchor.current = event.eventId;
    setSelected(event);
  }, [multi.anchor]);
  const clearDisplay = async () => {
    setClearing(true);
    try {
      const result = await request('clear', { modelId });
      if (result.status !== 'OK') throw new Error(result.message ?? result.status);
      multi.clear();
      setEvents([]);
      setSelected(null);
      setClearEpoch(v => v + 1);
    } catch(e) { setError(String(e)); } finally { setClearing(false); }
  };
  const boundaries = useRunBoundaries(request, modelId, runs, watching);
  const runNames = useRunNames(request, modelId, runs, watching);
  const active = selected && groups.find(group => group.phases.some(item => item.eventId === selected.eventId));
  useEffect(() => {
    if (selected && active?.latest.eventId !== selected.eventId) setSelected(active?.latest ?? null);
  }, [active, selected]);
  const sendTable = category === 'send';
  return <EventDock active={props.active} collapsed={collapsed} height={height}>
    {!collapsed && <div className="vte-resize" role="separator" aria-label="调整运行记录高度" aria-orientation="horizontal" tabIndex={0}
      aria-valuemin={120} aria-valuemax={420} aria-valuenow={height}
      onPointerDown={e => {
        if (e.button !== 0 || !e.isPrimary) return;
        drag.current = { y: e.clientY, height: e.currentTarget.parentElement!.offsetHeight };
        e.currentTarget.setPointerCapture(e.pointerId);
      }}
      onPointerMove={e => {
        if (drag.current && e.isPrimary) setHeight(resizeEventHeight(drag.current.height + drag.current.y - e.clientY));
      }}
      onPointerUp={() => { drag.current = null; }}
      onKeyDown={e => {
        if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
        e.preventDefault();
        setHeight(resizeEventHeight(e.currentTarget.parentElement!.offsetHeight + (e.key === 'ArrowUp' ? 20 : -20)));
      }}
      onPointerCancel={() => { drag.current = null; }} onLostPointerCapture={() => { drag.current = null; }}/>}
    <header>
      <button className="vte-title" aria-expanded={!collapsed} onClick={() => setCollapsed(!collapsed)}>{collapsed ? '▸' : '▾'} 运行记录</button>
      {!collapsed && props.onHistory && multi.checked.size > 0 && <div className="vte-multi-tools">
        <button type="button" className="vte-multi-open" disabled={multi.busy} onClick={() => void multi.open()}
          title={multi.checked.size === 1 ? '查询所选记录前后各 5 秒' : '查询所选记录的时间范围和期间发令'}>
          {multi.busy ? '查询中' : '查历史'}（{multi.checked.size}）
        </button>
        <button type="button" onClick={multi.clear} title="清除所有分类中已勾选的记录">清除选择</button>
      </div>}
      <div className="vte-filters" role="group" aria-label="事件分类">
        {filters.map(([value, label]) => <button key={value} aria-pressed={category === value} onClick={() => setCategory(value)}>{label}</button>)}
      </div>
      <button disabled={!modelId || clearing} title="清空本型号所有分类的显示，保留历史归档" onClick={() => void clearDisplay()}>清空显示</button>
      <button disabled={!modelId} onClick={() => setExportOpen(true)}>导出 JSONL</button>
    </header>
    {!collapsed && <>
      {multi.error && <div className="vte-multi-error" role="alert">{multi.error}</div>}
      <div className={'vte-body' + (active ? ' has-detail' : '')}>
        <div className="vte-timeline" aria-label={sendTable ? '发令记录列表' : '统一事件时间线'}
          ref={restoreTimeline} onScroll={({currentTarget}) => {
            scroll.current = {top:currentTarget.scrollTop, left:currentTarget.scrollLeft};
          }}>
          {error && <p role="alert">{error}</p>}
          <EventTable sendTable={sendTable} verdictTable={category === 'verdict'}
            selection={props.onHistory && <input type="checkbox" aria-label="全选当前列表可查记录"
              title="全选已加载且展开的可查记录。Ctrl 单击多选，Shift 单击连续选择"
              disabled={!multi.visibleIds.size} checked={multi.visibleCount > 0 && multi.visibleCount === multi.visibleIds.size}
              ref={node => { if (node) node.indeterminate = multi.visibleCount > 0 && multi.visibleCount < multi.visibleIds.size; }}
              onChange={() => multi.check()}/>}>
            <tbody>{rows.map(row => 'groups' in row
              ? <RunSendRows key={'run-' + row.runId} batch={row} {...boundaries.get(row.runId)}
                  specificationName={runNames.get(runKey(modelId, row.runId))}
                  active={active} onSelect={inspect} onHistory={multi.directHistory}
                  expanded={multi.expanded.has(row.runId)} onToggle={multi.toggleRun} selection={props.onHistory && multi}/>
              : <EventRow key={row.latest.eventId} event={row.latest} selected={active === row}
                  checked={multi.visibleIds.has(row.latest.eventId) ? multi.checked.has(row.latest.eventId) : undefined}
                  onCheck={props.onHistory && multi.check}
                  flagged={row.phases.some(item => item.severity !== 'info')} onSelect={inspect} onHistory={multi.directHistory}/>)}</tbody>
          </EventTable>
          {(hasOlder || events.length >= retained.current) && <button className="vte-older" disabled={loadingOlder} onClick={() => void older()}>加载更早记录</button>}
          {!groups.length && !error && <p className="vte-empty">{sendTable ? '暂无发令记录' : category === 'verdict' ? '当前型号暂无匹配判读事件。' : '当前型号暂无匹配事件。'}</p>}
        </div>
        {active && selected && <div key={selected.eventId} className="vte-detail" aria-label={isSend(selected) ? '发令详情' : '事件详情'}>
          <button className="vte-close" aria-label="关闭详情" onClick={() => setSelected(null)}>×</button>
          <EventDetails event={selected} phases={active.phases} onHistory={multi.directHistory}/>
          {selected.requestId && onReviewRequest && selected.status === 'PENDING_AUTH' &&
            <button onClick={() => onReviewRequest(selected.requestId!)}>查看发送请求</button>}
          {selected.detailsDeferred && <p>正在按需读取完整事件…</p>}
          {!!selected.details?.detailsReadError && <p role="alert">{String(selected.details.detailsReadError)}</p>}
        </div>}
      </div>
      {exported && <div className="vte-exported" role="status">已导出至 {exported}</div>}
    </>}
    {exportOpen && <EventExportDialog modelId={modelId} modelCode={props.modelCode} category={category} request={request} onPickDirectory={props.onPickDirectory} onClose={() => setExportOpen(false)} onComplete={setExported}/>}
  </EventDock>;
}
const filters = [['business', '全部'], ['send', '发令'], ['verdict', '判读'], ['alert', '告警'], ['diagnostic', '系统诊断']];
function EventDetails({ event, phases, onHistory }: { event: VTSuiteEvent; phases: VTSuiteEvent[]; onHistory?: EventPanelProps['onHistory'] }) {
  const view = presentEvent(event);
  const verdict = verdictView(event);
  const command = isSend(event) ? sendEventRow(event) : null;
  const stamp = command ?? rowTimestamp(event);
  const confirmed = verdict?.confirmed ? rowTimestamp({ ...event, details: undefined, timestampUtc: verdict.confirmed }) : undefined;
  const target = command ? [command.endpoint, command.address].filter(Boolean).join(' · ') : view.target;
  const history = onHistory && stamp.utc && offersHistory(event) ? onHistory : undefined;
  return <><strong>{command?.name ?? view.name}</strong>
    {history && <EventHistoryButton event={event} name={command?.name ?? view.name} onHistory={history}/>}
    <dl>
    {(command || verdict) && <><dt>编号</dt><dd>{command?.code ?? verdict?.code}</dd></>}
    <dt>时间</dt><dd>{stamp.date} {stamp.time}</dd>
    {confirmed?.utc && confirmed.utc !== stamp.utc && <><dt>确认</dt><dd>{confirmed.date} {confirmed.time}</dd></>}
    <dt>{command ? '接口' : verdict ? '来源' : '目标'}</dt><dd>{target}</dd>
    {verdict?.run && <><dt>{event.source === 'testing' ? '试验' : '准则'}</dt><dd>{verdict.run}</dd></>}
    <dt>结果</dt><dd>{view.status}</dd></dl>
    {command && <SendPackets event={event}/>}
    {!!view.parameters.length && <table className="vte-parameters"><thead><tr><th>{verdict ? '遥测变量' : '参数'}</th><th>{verdict ? '实测值' : '实际值'}</th></tr></thead>
      <tbody>{view.parameters.map(([name, value], index) => {
        const sample = verdict?.readings[index]?.evidence;
        return <tr key={index}><td>{name}</td><td>
          {history && sample && hasHistorySample(sample) &&
            <EventHistoryButton event={event} name={name} single={sample} onHistory={history}/>}
          {businessValue(value)}</td></tr>;
      })}</tbody></table>}
    {view.reason && <p role="status">{view.reason}</p>}
    {command ? <details className="vte-phases"><summary>请求记录 · {phases.length}</summary>
      {event.requestId && <small>{event.requestId}</small>}
      {phases.map(phase => {
        const time = rowTimestamp(phase);
        return <p key={phase.eventId} data-severity={phase.severity} title={phase.eventId}><time dateTime={time.utc}>{time.date} {time.time}</time> {phase.summary}</p>;
      })}
    </details> : <details className="vte-technical"><summary>技术详情</summary><pre>{JSON.stringify(event, null, 2)}</pre></details>}
  </>;
}
export type { VTSuiteEvent, EventRequest, EventResult, EventExportDestination } from './types.js';
