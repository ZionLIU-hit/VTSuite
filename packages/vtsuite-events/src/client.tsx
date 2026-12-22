import React, { useEffect, useRef, useState } from 'react';
import type { EventRequest, VTSuiteEvent } from './types.js';
import styles from './styles.css';
import resizeStyles from './event-table.css';
import { businessValue, eventStatus, rowTimestamp, eventKind, eventGroups, mergeEventPage, isSend, sendEventRow, presentEvent } from './presentation.js';
import { EventExportDialog } from './export-dialog.js';
import { groupRunSends, useRunBoundaries, type EventGroup, type RunSends } from './run-sends.js';
import { EventTable } from './event-table.js';
import { SendPackets } from './send-packets.js';
export interface EventPanelProps { active?: boolean; modelId: string; modelCode?: string; request: EventRequest; onPickDirectory?(): Promise<string | null>; onReviewRequest?(requestId: string): void; collapsed?: boolean; height?: number; onCollapsedChange?(value: boolean): void; onHeightChange?(value: number): void }
/** Reusable public Event Store view. It owns no telecommand history database. */
export function EventPanel(props: EventPanelProps) {
  return <ModelEvents key={props.modelId} {...props}/>;
}
function ModelEvents(props: EventPanelProps) {
  const { modelId, request, onReviewRequest } = props;
  const panelActive = useRef(props.active);
  panelActive.current = props.active;
  const [localCollapsed, setLocalCollapsed] = useState(false), [localHeight, setLocalHeight] = useState(220), [category, setCategory] = useState('business');
  const collapsed = props.collapsed ?? localCollapsed, height = props.height ?? localHeight;
  const setCollapsed = (value: boolean) => props.onCollapsedChange ? props.onCollapsedChange(value) : setLocalCollapsed(value);
  const setHeight = (value: number) => props.onHeightChange ? props.onHeightChange(value) : setLocalHeight(value);
  const [events, setEvents] = useState<VTSuiteEvent[]>([]), [selected, setSelected] = useState<VTSuiteEvent | null>(null), [error, setError] = useState(''), [exported, setExported] = useState('');
  const [exportOpen, setExportOpen] = useState(false), [clearEpoch, setClearEpoch] = useState(0), [clearing, setClearing] = useState(false);
  const querySignal = useRef<AbortSignal>();
  const [hasOlder, setHasOlder] = useState(false), [loadingOlder, setLoadingOlder] = useState(false);
  const retained = useRef(1200);
  const clearDisplay = async () => { setClearing(true); try { const result = await request('clear', { modelId }); if (result.status !== 'OK') throw new Error(result.message ?? result.status); setEvents([]); setSelected(null); setClearEpoch(v => v + 1); } catch(e) { setError(String(e)); } finally { setClearing(false); } };
  const drag = useRef<{ y: number; height: number } | null>(null);
  useEffect(() => {
    if (!modelId || collapsed) return;
    const stop = new AbortController(); let timer: ReturnType<typeof setTimeout> | undefined, cursor = 0, cancelRevision = 0;
    querySignal.current = stop.signal;
    setHasOlder(false); setLoadingOlder(false); retained.current = 1200;
    setEvents([]); setSelected(null); setError(''); setExported('');
    const receive = async (initial: boolean) => {
      if (panelActive.current === false) {
        timer = setTimeout(() => void receive(initial), 750);
        return;
      }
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
        cancelRevision = revision;
        cursor = result.cursor ?? cursor;
        if (initial) setHasOlder(!!result.hasMore);
        setEvents(old => {
          const rows = mergeEventPage(initial ? [] : old, result.events ?? [], Number(result.displayBoundary ?? 0));
          return rows.length > retained.current ? rows.slice(-retained.current) : rows;
        });
        setError('');
        timer = setTimeout(() => void receive(false), !initial && result.hasMore ? 0 : 750);
      } catch (e) { if (!stop.signal.aborted) { setError(e instanceof Error ? e.message : String(e)); timer = setTimeout(() => void receive(initial), 2000); } }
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
      setSelected(current => current?.eventId === eventId ? { ...result.event!, details: { ...current.details, ...result.event!.details } } : current);
    }).catch(error => {
      if (!stop.signal.aborted) setSelected(current => current?.eventId === eventId ? { ...current, detailsDeferred: false, details: { ...current.details, detailsReadError: String(error) } } : current);
    });
    return () => stop.abort();
  }, [selected?.eventId, selected?.detailsDeferred, modelId, collapsed, request]);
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
  const boundaries = useRunBoundaries(request, modelId, runs);
  const active = selected && groups.find(group => group.phases.some(item => item.eventId === selected.eventId));
  useEffect(() => {
    if (selected && active?.latest.eventId !== selected.eventId) setSelected(active?.latest ?? null);
  }, [active, selected]);
  const sendTable = category === 'send';
  return <section className={'vte-panel ' + (collapsed ? 'is-collapsed' : '')} aria-label="运行记录" style={{ height: collapsed ? 36 : height }}>
    <style>{styles + resizeStyles}</style>
    <div className="vte-resize" role="separator" aria-label="调整运行记录高度" aria-orientation="horizontal" tabIndex={0}
      onPointerDown={e => { drag.current = { y: e.clientY, height }; e.currentTarget.setPointerCapture(e.pointerId); }}
      onPointerMove={e => { if (drag.current) setHeight(Math.max(120, Math.min(420, drag.current.height + drag.current.y - e.clientY))); }} onPointerUp={() => { drag.current = null; }}
      onKeyDown={e => { if (e.key === 'ArrowUp' || e.key === 'ArrowDown') { e.preventDefault(); setHeight(Math.max(120, Math.min(420, height + (e.key === 'ArrowUp' ? 20 : -20)))); } }} onPointerCancel={() => { drag.current = null; }} onLostPointerCapture={() => { drag.current = null; }}/>
    <header>
      <button className="vte-title" aria-expanded={!collapsed} onClick={() => setCollapsed(!collapsed)}>{collapsed ? '▸' : '▾'} 运行记录</button>
      <div className="vte-filters" role="group" aria-label="事件分类">
        {filters.map(([value, label]) => <button key={value} aria-pressed={category === value} onClick={() => setCategory(value)}>{label}</button>)}
      </div>
      <button disabled={!modelId || clearing} title="清空本型号所有分类的显示，保留历史归档" onClick={() => void clearDisplay()}>清空显示</button>
      <button disabled={!modelId} onClick={() => setExportOpen(true)}>导出 JSONL</button>
    </header>
    {!collapsed && <>
      <div className={'vte-body' + (active ? ' has-detail' : '')}>
        <div className="vte-timeline" aria-label={sendTable ? '发令记录列表' : '统一事件时间线'}>
          {error && <p role="alert">{error}</p>}
          <EventTable sendTable={sendTable}>
            <tbody>{rows.map(row => 'groups' in row
              ? <RunSendRows key={'run-' + row.runId} batch={row} {...boundaries.get(row.runId)}
                  active={active} onSelect={setSelected}/>
              : <EventRow key={row.latest.eventId} event={row.latest} selected={active === row}
                  flagged={row.phases.some(item => item.severity !== 'info')} onSelect={setSelected}/>)}</tbody>
          </EventTable>
          {(hasOlder || events.length >= retained.current) && <button className="vte-older" disabled={loadingOlder} onClick={() => void older()}>加载更早记录</button>}
          {!groups.length && !error && <p className="vte-empty">{sendTable ? '暂无发令记录' : category === 'verdict' ? '当前型号暂无匹配判读事件。' : '当前型号暂无匹配事件。'}</p>}
        </div>
        {active && selected && <div key={selected.eventId} className="vte-detail" aria-label={isSend(selected) ? '发令详情' : '事件详情'}>
          <button className="vte-close" aria-label="关闭详情" onClick={() => setSelected(null)}>×</button>
          <EventDetails event={selected} phases={active.phases}/>
          {selected.requestId && onReviewRequest && selected.status === 'PENDING_AUTH' &&
            <button onClick={() => onReviewRequest(selected.requestId!)}>查看发送请求</button>}
          {selected.detailsDeferred && <p>正在按需读取完整事件…</p>}
          {!!selected.details?.detailsReadError && <p role="alert">{String(selected.details.detailsReadError)}</p>}
        </div>}
      </div>
      {exported && <div className="vte-exported" role="status">已导出至 {exported}</div>}
    </>}
    {exportOpen && <EventExportDialog modelId={modelId} modelCode={props.modelCode} category={category} request={request} onPickDirectory={props.onPickDirectory} onClose={() => setExportOpen(false)} onComplete={setExported}/>}
  </section>;
}
const filters = [['business', '全部'], ['send', '发令'], ['verdict', '判读'], ['alert', '告警'], ['diagnostic', '系统诊断']];
const badges = {
  send: ['发令', 'M2 8 18 2l-6 16-3-7-7-3Zm7 3 9-9'],
  verdict: ['判读', 'M1 10h4l3-7 4 14 3-7h4'],
  alert: ['告警', 'M10 2 1.5 17h17L10 2Zm0 5v4m0 3v.2'],
  test: ['测试', 'M4 2h12v16H4zM7 7h6m-6 5 2 2 4-4'],
  report: ['报告', 'M3 2v15h15M7 13V9m4 4V4m4 9V7'],
  diagnostic: ['诊断', 'M18 10a8 8 0 1 1-16 0 8 8 0 0 1 16 0ZM10 9v5m0-8v.2'],
};
function EventBadge({ event }: { event: VTSuiteEvent }) {
  const kind = eventKind(event);
  const [label, path] = badges[kind];
  return <span className="vte-kind" data-kind={kind}>
    <svg width="14" height="14" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.7"
      strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={path}/></svg>
    {label}
  </span>;
}

function RunSendRows({ batch, start, end, active, onSelect }: {
  batch: RunSends; start?: VTSuiteEvent; end?: VTSuiteEvent; active?: EventGroup | null;
  onSelect(event: VTSuiteEvent | null): void;
}) {
  const [expanded, setExpanded] = useState(false);
  const { groups, flagged, runId } = batch;
  const first = rowTimestamp(start ?? groups.at(-1)!.latest);
  const last = rowTimestamp(end ?? groups[0].latest);
  const failed = end && ['FAIL', 'ERROR', 'ABORTED', 'TIMEOUT'].includes(end.status);
  const toggle = () => {
    if (expanded && active && groups.includes(active)) onSelect(null);
    setExpanded(!expanded);
  };
  return <>
    <tr className="vte-run-row">
      <td colSpan={7}>
        <button type="button" aria-expanded={expanded} title={'测试细则 · ' + runId} onClick={toggle}>
          <span aria-hidden="true">{expanded ? '▾' : '▸'}</span>
          <strong>细则发令</strong>
          <span>{start ? '开始' : '已加载首条'}</span>
          <time dateTime={first.utc} title={first.utc}>{first.date} {first.time}</time>
          {end || !start ? <>
            <span>→</span><span>{end ? '结束' : '已加载末条'}</span>
            <time dateTime={last.utc} title={last.utc}>{first.date !== last.date && last.date + ' '}{last.time}</time>
          </> : <span>尚无结束记录</span>}
          <span className="vte-run-count">已加载 {groups.length} 条</span>
          {!!flagged && <strong className="vte-run-warning">{flagged} 条异常</strong>}
          {failed && <strong className="vte-run-warning">{end.status === 'ABORTED' ? '运行中止' : '运行异常'}</strong>}
        </button>
      </td>
    </tr>
    {expanded && groups.map(({ latest, phases }) =>
      <EventRow key={latest.eventId} event={latest} selected={active?.latest === latest}
        flagged={phases.some(item => item.severity !== 'info')} onSelect={onSelect}/>)}
  </>;
}

const EventRow = React.memo(function EventRow({ event, selected, flagged, onSelect }: {
  event: VTSuiteEvent; selected: boolean; flagged: boolean; onSelect(event: VTSuiteEvent): void;
}) {
  const command = isSend(event) ? sendEventRow(event) : null;
  const date = command ?? rowTimestamp(event);
  const code = command?.code ?? String(event.details?.rule_id || event.stepId || '—');
  const name = command?.name ?? String(event.details?.rule_name || event.summary);
  const endpoint = command?.endpoint ?? (event.source === 'monitoring' ? '监视' : event.source);
  const content = command?.hex ?? (name === event.summary ? '—' : event.summary);
  const result = command?.status ?? eventStatus(event.status);
  return <tr aria-selected={selected} onClick={() => onSelect(event)}>
    <td><time dateTime={date.utc} title={date.utc} className="vte-event-time"><span>{date.date}</span><span>{date.time}</span></time></td>
    <td><EventBadge event={event}/></td>
    <td title={code}>{code}</td>
    <td><button title={name}>{name}</button></td>
    <td title={[endpoint, command?.address].filter(Boolean).join(' · ')}>{endpoint}</td>
    <td title={content + (event.detailsDeferred ? '　点击查看报文详情' : '')}>{command ? <>{content !== '—' && <small className="vte-layer">{command.layer}</small>}<code>{content}</code></> : content}</td>
    <td title={command?.reason ?? event.summary} data-severity={flagged ? 'warning' : event.severity}>{result}</td>
  </tr>;
});

function EventDetails({ event, phases }: { event: VTSuiteEvent; phases: VTSuiteEvent[] }) {
  const view = presentEvent(event);
  const command = isSend(event) ? sendEventRow(event) : null;
  const stamp = command ?? rowTimestamp(event);
  const target = command ? [command.endpoint, command.address].filter(Boolean).join(' · ') : view.target;
  return <><strong>{command?.name ?? view.name}</strong><dl>
    {command && <><dt>编号</dt><dd>{command.code}</dd></>}
    <dt>时间</dt><dd>{stamp.date} {stamp.time}</dd>
    <dt>{command ? '接口' : '目标'}</dt><dd>{target}</dd>
    <dt>结果</dt><dd>{view.status}</dd></dl>
    {command && <SendPackets event={event}/>}
    {!!view.parameters.length && <table className="vte-parameters"><thead><tr><th>参数</th><th>实际值</th></tr></thead><tbody>{view.parameters.map(([name, value]) => <tr key={name}><td>{name}</td><td>{businessValue(value)}</td></tr>)}</tbody></table>}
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
