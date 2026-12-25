import React from 'react';
import { eventKind, eventStatus, isSend, rowTimestamp, sendEventRow } from './presentation.js';
import { eventRunName, type EventGroup, type RunSends } from './run-sends.js';
import type { VTSuiteEvent } from './types.js';
import { verdictDetails, verdictView } from './verdict.js';
import { eventHistoryPayload, offersHistory } from './event-history.js';

type HistoryProps = { onHistory?(payload: Record<string, unknown>): void };

export function EventHistoryButton({ event, onHistory, name, single }: HistoryProps & {
  event: VTSuiteEvent; name: string; single?: Record<string, unknown>;
}) {
  const label = '查历史 · ' + name + '（前后各 5 秒）';
  return <button type="button" className="vte-history" title={label} aria-label={label} onClick={e => {
    e.stopPropagation();
    const payload = eventHistoryPayload(event, single);
    if (payload) onHistory?.(payload);
  }}>查历史</button>;
}

const badges = {
  send: ['发令', 'M2 8 18 2l-6 16-3-7-7-3Zm7 3 9-9'],
  verdict: ['判读', 'M1 10h4l3-7 4 14 3-7h4'],
  alert: ['告警', 'M10 2 1.5 17h17L10 2Zm0 5v4m0 3v.2'],
  test: ['细则', 'M4 2h12v16H4zM7 7h6m-6 5 2 2 4-4'],
  report: ['报告', 'M3 2v15h15M7 13V9m4 4V4m4 9V7'],
  diagnostic: ['诊断', 'M18 10a8 8 0 1 1-16 0 8 8 0 0 1 16 0ZM10 9v5m0-8v.2'],
};
function EventBadge({ kind }: { kind: ReturnType<typeof eventKind> }) {
  const [label, path] = badges[kind];
  return <span className="vte-kind" data-kind={kind}>
    <svg width="14" height="14" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.7"
      strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={path}/></svg>
    {label}
  </span>;
}

type Stamp = ReturnType<typeof rowTimestamp>;
function Identity({ date, kind, code, origin }: {
  date: Stamp; kind: ReturnType<typeof eventKind>; code: string; origin?: string;
}) {
  return <>
    <td><time dateTime={date.utc} title={[origin, date.utc].filter(Boolean).join(' · ')} className="vte-event-time">
      <span>{date.date}</span><span>{date.time}</span>
    </time></td>
    <td><EventBadge kind={kind}/></td>
    <td title={code}>{code}</td>
  </>;
}

const outcomes: Record<string, string> = {
  PASS: '测试通过', FAIL: '测试失败', ERROR: '运行异常', ABORTED: '运行中止', STOPPED: '已停止', TIMEOUT: '运行超时',
};

type RunProps = HistoryProps & {
  batch: RunSends; start?: VTSuiteEvent; end?: VTSuiteEvent; active?: EventGroup | null;
  specificationName?: string;
  onSelect(event: VTSuiteEvent | null): void;
  expanded?: boolean;
  onToggle?(runId: string): void;
  selection?: {
    checked: ReadonlyMap<string, VTSuiteEvent>; visibleIds: ReadonlySet<string>;
    check(event: VTSuiteEvent, shift: boolean): void;
  };
};

export function RunSendRows({ batch, start, end, specificationName, active, onSelect, onHistory,
  expanded = false, onToggle, selection }: RunProps) {
  const { groups, flagged, runId, sendCount = groups.filter(g => isSend(g.latest)).length, verdictCount = 0 } = batch;
  const allSends = verdictCount === 0;
  const countSummary = verdictCount > 0 && sendCount > 0
    ? `发令 ${sendCount} · 判读 ${verdictCount}`
    : verdictCount > 0 ? `判读 ${verdictCount} 条` : '';
  const first = rowTimestamp(start ?? groups.at(-1)!.latest);
  const last = rowTimestamp(end ?? groups[0].latest);
  // A page may contain just the middle of a run. Never turn the first or
  // last loaded command into a fabricated run boundary or a success.
  const origin = start ? '开始' : '已加载首条';
  const finish = end ? '结束' : start ? '尚无结束记录' : '已加载末条';
  const until = (first.date === last.date ? '' : last.date + ' ') + last.time;
  const content = [end || !start ? finish + ' ' + until : finish, countSummary, flagged ? flagged + ' 条异常' : ''].filter(Boolean).join(' · ');
  const status = end ? outcomes[end.status] ?? eventStatus(end.status) : start ? '待结束' : '部分记录';
  const severity = end && ['FAIL', 'ERROR', 'ABORTED', 'TIMEOUT'].includes(end.status) ? 'error'
    : flagged || end?.status === 'STOPPED' ? 'warning' : end?.severity ?? 'info';
  const name = eventRunName(start) || eventRunName(end) || batch.specificationName || specificationName
    || (sendCount > 0 ? '细则发令 · ' : '细则判读 · ') + runId.slice(-8);
  const description = [name, origin + ' ' + first.date + ' ' + first.time, content, status, runId].join(' · ');
  const toggle = () => {
    if (expanded && active && groups.includes(active)) onSelect(null);
    onToggle?.(runId);
  };
  const checked = selection ? groups.filter(g => selection.checked.has(g.latest.eventId)).length : 0;
  return <>
    <tr className="vte-run-row" onClick={toggle} title={description}>
      {selection && <td title={checked ? '已选 ' + checked + (allSends ? ' 条发令' : ' 条记录') : (allSends ? '展开后勾选发令' : '展开后勾选记录')}>{checked || ''}</td>}
      <Identity date={first} kind="test" code="—" origin={origin}/>
      <td><button type="button" aria-expanded={expanded} aria-label={description} title={name}>
        <span aria-hidden="true">{expanded ? '▾' : '▸'} </span>{name}
      </button></td>
      <td>测试细则</td>
      <td>{end || !start ? <>{finish} <time dateTime={last.utc}>{until}</time></> : finish}
        {countSummary && <> · {countSummary}</>}
        {!!flagged && <span className="vte-run-warning"> · {flagged} 条异常</span>}</td>
      <td title={end?.summary ?? status} data-severity={severity}>{status}</td>
    </tr>
    {expanded && groups.map(({ latest, phases }) =>
      <EventRow key={latest.eventId} event={latest} selected={active?.latest === latest} nested
        checked={selection?.visibleIds.has(latest.eventId) ? selection.checked.has(latest.eventId) : undefined}
        onCheck={selection?.check}
        flagged={phases.some(item => item.severity !== 'info')} onSelect={onSelect} onHistory={onHistory}/>)}
  </>;
}

export const EventRow = React.memo(function EventRow({ event, selected, flagged, onSelect, nested, onHistory, checked, onCheck }: HistoryProps & {
  event: VTSuiteEvent; nested?: boolean; selected: boolean; flagged: boolean; onSelect(event: VTSuiteEvent): void;
  checked?: boolean; onCheck?(event: VTSuiteEvent, shift: boolean): void;
}) {
  const command = isSend(event) ? sendEventRow(event) : null;
  const details = verdictDetails(event);
  const verdict = verdictView(event, details);
  const date = command ?? rowTimestamp(event);
  const code = command?.code ?? verdict?.code ?? String(event.details?.rule_id || event.stepId || '—');
  const name = command?.name ?? verdict?.name ?? String(event.details?.rule_name || event.summary);
  const endpoint = command?.endpoint ?? verdict?.source ?? (event.source === 'monitoring' ? '监视' : event.source === 'testing' ? '测试细则' : event.source);
  const result = command?.status ?? eventStatus(verdict?.kind ?? event.status, details ?? event.details);
  const content = command?.hex ?? verdict?.content ?? (name === event.summary ? '—' : event.summary);
  const severity = event.severity === 'error' || ['FAIL', 'ERROR', 'RULE_FAILED', 'STEP_FAILED', 'LOCAL_SEND_FAILED'].includes(event.status)
    ? 'error' : flagged || event.status === 'STATE_UNCERTAIN' ? 'warning' : event.severity;
  return <tr data-run-command={nested || undefined} aria-selected={selected} data-checked={checked || undefined}
    onMouseDown={e => { if (onCheck && (e.ctrlKey || e.metaKey || e.shiftKey)) e.preventDefault(); }}
    onClick={e => {
      if (onCheck && (e.ctrlKey || e.metaKey || e.shiftKey)) {
        if (checked !== undefined) onCheck(event, e.shiftKey);
      } else onSelect(event);
    }}>
    {onCheck && <td>{checked !== undefined &&
      <input type="checkbox" checked={checked} readOnly aria-label={'选择 ' + name + ' ' + date.time}
        title="勾选或 Ctrl 单击多选，Shift 单击连续选择"
        onClick={e => { e.stopPropagation(); onCheck(event, e.shiftKey); }}/>}</td>}
    <Identity date={date} kind={eventKind(event)} code={code}/>
    <td><div className="vte-event-name"><button type="button" title={name}>{name}</button>
      {onHistory && date.utc && offersHistory(event) && <EventHistoryButton event={event} name={name} onHistory={onHistory}/>}
    </div></td>
    <td title={[endpoint, command?.address ?? verdict?.run].filter(Boolean).join(' · ')}>{endpoint}</td>
    <td title={content + (event.detailsDeferred ? '　点击查看报文详情' : '')}>{command ? <>{content !== '—' && <small className="vte-layer">{command.layer}</small>}<code>{content}</code></> : content}</td>
    <td title={command?.reason ?? (verdict ? verdict.reason || result : event.summary)} data-severity={severity}
      data-recovered={verdict?.kind.endsWith('_RECOVERED') || undefined}>{result}</td>
  </tr>;
});
