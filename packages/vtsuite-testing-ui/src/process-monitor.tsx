import React, { useEffect, useMemo, useRef, useState } from 'react';
import type { Json } from '../../vtsuite-monitoring/src/model.js';
import { sampleText } from '../../vtsuite-monitoring/src/counter.js';
import { REQ_LABELS } from './companion-monitoring.js';
import { isLive, type Call, type Run } from './model.js';
import { changeText, eventTime, loadRuleSet, processRows, variableKey, type ProcessRow, type RuleSet } from './process-runtime.js';
import { readSamples, SampleWindow, type SampleCall, type Trace } from './process-samples.js';
import { CurveModeSelect } from '../../vtsuite-library-ui/src/judgement-output.js';
import type { CurveMode } from '../../vtsuite-library-ui/src/report-types.js';
import { selectCurves } from './process-samples.js';
import { ProcessChart } from './process-chart.js';
import { cycleHistory, eventHistory } from './run-history.js';
import type { Occurrence } from './process-runtime.js';
import { ArchivedChart, CycleHistory, timeText } from './process-history.js';
export { timeText } from './process-history.js';
export type {SampleCall} from './process-samples.js';

const errorText = (e:unknown) => e instanceof Error ? e.message : String(e);
const names:Record<string,string> = {
  EVENT_STARTED:'开始记录',EVENT_ENDED:'结束记录',JUDGEMENT_CYCLE_STARTED:'开始判读',JUDGEMENT_CYCLE_ENDED:'结束判读',
  ALARM_STARTED:'告警', ALARM_OCCURRED:'告警',ALARM_RECOVERED:'告警恢复', PROMPT_STARTED:'提示',PROMPT_OCCURRED:'提示',PROMPT_RECOVERED:'提示恢复',
  RULE_FAILED:'判读失败', VIOLATION_STARTED:'异常开始',VIOLATION_ENDED:'异常结束',VIOLATION_LOGGED:'记录异常',
  TELEMETRY_VALUE_CHANGED:'数值变化',TELEMETRY_STATE_CHANGED:'状态变化',COUNTER_INCREASED:'计数增加',
};
export function EventDetail({row,index,plot,query,queryEvent}:{
  row:ProcessRow;index:number;plot?():void; query?(alarm?:Occurrence):void; queryEvent?(event:Json):void;
}) {
  const [limit,setLimit] = useState(50);
  const currentCycle = row.cycles[index];
  const events = currentCycle?.events ?? row.events;
  const list = events.slice(-limit).reverse();
  return <div className="vt-pr-events vt-scope">
    {row.variables.length > 4 && <details className="vt-pr-vars"><summary>关联遥测（{row.variables.length}）</summary>
      <div className="vt-pr-var-grid">{row.variables.map((v, i) =>
        <span key={variableKey(v) + ':' + i} title={[v.name, v.telemetryId].filter(Boolean).join(' · ')}>
          {v.name || v.telemetryId}{v.name && v.telemetryId && v.name !== v.telemetryId && <small>{v.telemetryId}</small>}
        </span>)}</div>
    </details>}
    <CycleHistory row={row} index={index} plot={plot} query={query}/>
    {!list.length && <div className="vt-pr-empty-note">暂无判读事件</div>}
    {!!list.length && <details className="vt-pr-event-fold" open={row.recording}><summary>区间事件（{events.length}）</summary>
    {list.map((e:Json,i)=>{
      const v = e.evidence ?? {};
      const time = eventTime(e);
      return <div key={e.event_id || i} className="vt-pr-event">
        <time className="vt-num" title={e.observed_at_utc || e.occurred_at_utc}>{time!=null ? timeText(time,true) : ''}</time>
        <span>{row.plotOnly && e.kind.endsWith('_STARTED') ? '绘图区间开始' :
          row.plotOnly && e.kind.endsWith('_ENDED') ? '绘图区间结束' : names[e.kind] || e.message || e.kind}</span>
        <span>{row.plotOnly ? '' : v.previous_value != null || v.previous_display != null ? changeText(e) :
          (v.criteria ?? []).map((c:Json)=>sampleText(c, '计算值', true)).filter(Boolean).join('，')
          || v.indeterminate_reason_text || e.message || ''}
          {queryEvent && time!=null && <button type="button" className="vt-link-btn vt-lookup-history" onClick={()=>queryEvent(e)}>查历史</button>}</span>
      </div>;
    })}
    {events.length>limit && <button type="button" className="vt-btn" onClick={()=>setLimit(n=>n+100)}>更早的记录</button>}
    </details>}
  </div>;
}

function EventIntervals({row,plot,query,queryEvent}:{
  row:ProcessRow; plot(row:ProcessRow,index:number):void;
  query?(index:number,alarm?:Occurrence):void; queryEvent?(event:Json):void;
}) {
  const [limit,setLimit]=useState(10);
  const count=row.cycles.length;
  if (!count) return <EventDetail row={row} index={-1} queryEvent={queryEvent}/>;
  return <>
    {row.cycles.slice(-limit).reverse().map((_,offset)=>{
      const index=count-1-offset;
      return <EventDetail key={index} row={row} index={index} queryEvent={queryEvent}
        query={query && (alarm=>query(index,alarm))}
        plot={count>1 && row.variables.length ? ()=>plot(row,index) : undefined}/>;
    })}
    {count>limit && <button type="button" onClick={()=>setLimit(n=>n+10)}>更早的生效区间</button>}
  </>;
}

function tracesFor(store:SampleWindow,row:ProcessRow,start?:number,end?:number) {
  if (start == null) return [];
  return store.read(row.variables,start,end,
    new Set(row.criteria.filter(c=>c.value_source==='RAW').map(c=>c.telemetry_id)),
    new Set(row.criteria.filter(c=>c.value_source!=='RAW').flatMap(c=>c.calculation?.telemetry_ids ?? [c.telemetry_id])));
}

function useTraces(rows:ProcessRow[], data:RuleSet|undefined, sampleCall:SampleCall|undefined, active:boolean) {
  const store = useRef(new SampleWindow());
  const [tick,refresh] = useState(0);
  const [error,setError] = useState('');
  const refs = new Map(rows.flatMap(r=>r.variables.map(v=>[variableKey(v),v] as const)));
  const subscription = JSON.stringify([...refs.values()].map(({sourceId,packetId,telemetryId})=>({sourceId,packetId,telemetryId})));
  const running = rows.some(r=>r.active);
  const latest = rows.reduce((t,r)=>Math.max(t,r.end ?? r.start ?? 0),0);
  useEffect(()=>{
    if (!active || !sampleCall || subscription==='[]') return;
    const controller = new AbortController();
    const {signal} = controller;
    const references = JSON.parse(subscription);
    const chunks = Array.from({length:Math.ceil(references.length/1000)},(_,i)=>({
      refs:references.slice(i*1000,i*1000+1000),buffer:new SampleWindow(),
    }));
    for (const {buffer,refs} of chunks) {
      const seed = new SampleWindow();
      seed.epoch = store.current.epoch;
      for (const [k,v] of store.current.series) {
        const [source,packet,id]=JSON.parse(k);
        if (refs.some((ref:Json)=>ref.telemetryId===id && (!ref.packetId || packet===ref.packetId) &&
            (!ref.sourceId || source===ref.sourceId))) seed.series.set(k,v);
      }
      buffer.seed(seed);
    }
    let timer:ReturnType<typeof setTimeout>;
    let resourceId = data?.resourceId;
    let lastRead = 0;
    async function poll() {
      if (signal.aborted) return;
      let more = false;
      try {
        if (!document.hidden) {
          if (!resourceId) resourceId = (await sampleCall!('tm.runtime.status',{},signal)).activeResourceId;
          for (const {buffer,refs} of chunks) {
            const before = buffer.cursor;
            await readSamples(sampleCall!,buffer,refs,resourceId || '',data?.version,signal);
            if (signal.aborted) return;
            if (before !== buffer.cursor) more = true;
          }
          const merged = new SampleWindow();
          for (const {buffer} of chunks) for (const [key,trace] of buffer.series) merged.series.set(key,trace);
          merged.epoch=chunks[0].buffer.epoch;
          store.current = merged;
          setError('');
          if (more || !lastRead) refresh(n=>n+1);
          lastRead++;
        }
      } catch(e) {
        if (signal.aborted) return;
        setError(errorText(e));
      }
      if (running || document.hidden || more && lastRead<10) timer=setTimeout(poll,running ? 500 : 160);
    }
    void poll();
    return ()=>{controller.abort();clearTimeout(timer);};
  },[active,sampleCall,subscription,data?.version,data?.resourceId,running,latest]);
  return useMemo(()=>{
    const byRule = new Map<string,Trace[]>();
    for (const row of rows) if (row.start != null)
      byRule.set(row.rule.id,tracesFor(store.current,row,row.start,row.end));
    return {byRule,error,store:store.current};
  },[rows,tick,error]);
}

function actual(row:ProcessRow,traces?:Trace[]) {
  if (row.plotOnly) return row.variables.length<2 ? '单条曲线' : row.rule.report.plotLayout==='overlay' ? '同图显示' : '分图显示 · 共用时间轴';
  if (row.recording) return row.changes+' 次变化'+(row.measured ? ' · '+row.measured : '');
  const values = traces?.map(t=>{
    const p = t.points.at(-1);
    return p?.value == null ? '' : t.label+'='+Number(p.value.toPrecision(7))+(t.unit ? ' '+t.unit : '');
  }).filter(Boolean);
  return row.active && values?.length ? values.join('，') : row.measured || '—';
}

export function ProcessMonitor({run,call,archived,expanded,active,sampleCall,onGroups,onHistory,historyRows}:{
  historyRows?:{current:ProcessRow[]};
  onHistory?(entry?:Json):void;
  onGroups?(runId:string,groups:Record<string,string>):void;
  run:Run;call:Call;archived:boolean;expanded:boolean;active:boolean;sampleCall?:SampleCall;
}) {
  const groupListener = useRef(onGroups);
  groupListener.current = onGroups;
  const [data,setData] = useState<RuleSet>();
  const [error,setError] = useState('');
  const [retry,setRetry] = useState(0);
  const [filter,setFilter] = useState('all');
  const [inspect,setInspect] = useState('');
  const [manual,setManual] = useState<Record<string,boolean>>({});
  const [small,setSmall] = useState(false);
  const [focus,setFocus] = useState('');
  const [selectedCycles,setCycles] = useState<Record<string,number>>({});
  const indexOf = (row:ProcessRow) => Math.min(selectedCycles[row.rule.id] ?? Infinity,row.cycles.length-1);
  const selectCycle = (row:ProcessRow,index:number) => {
    setCycles(prev=>({...prev,[row.rule.id]:index}));
    if (row.variables.length) {
      setManual(prev=>({...prev,[row.rule.id]:true}));
      setFocus(row.rule.id); setSmall(false);
    }
  };
  const [modes,setModes] = useState<Record<string,CurveMode>>({});
  const live = isLive(run.status);
  const archive = archived || !live;
  const needed = !archive || expanded || !!historyRows;
  useEffect(()=>{
    if (!needed || !active) return;
    const controller = new AbortController();
    const {signal} = controller;
    setError('');
    void loadRuleSet(call,run,archive,signal).then(set=>{
      if (signal.aborted) return;
      setData(set);
      if (set.stepGroups) groupListener.current?.(run.runId,set.stepGroups);
    }).catch(e=>{if (!signal.aborted) setError(errorText(e));});
    return ()=>controller.abort();
  },[call,run.runId,run.specificationId,run.publicationRevision,archive,needed,active,retry]);
  const events = data?.events ?? run.monitorEvents;
  const rows = useMemo(()=>processRows(data?.rules ?? [],Array.isArray(events) ? events : [],run.status,run.finishedAtUtc),
    [data,events,run.status,run.finishedAtUtc]);
  // The drawer shares the exact same frozen bindings and paged event list.
  useEffect(()=>{
    if (!historyRows) return;
    historyRows.current=rows;
    return ()=>{historyRows.current=[];};
  },[historyRows,rows]);
  const plots = rows.filter(row=>row.cycles.length && row.variables.length && (manual[row.rule.id] ?? (!archived && row.automatic)));
  const chosen = plots.find(r=>r.rule.id===focus) ?? plots.find(r=>r.active) ?? plots[0];
  const subscriptions = useMemo(()=>rows.filter(row=>row.start!=null && row.variables.length &&
    (row.active && expanded || (manual[row.rule.id] ?? row.automatic))),[rows,manual,expanded]);
  const {byRule,error:sampleError,store} = useTraces(subscriptions,data,sampleCall,active && !archive && !!data);
  const index = chosen ? indexOf(chosen) : -1;
  const cycle = chosen?.cycles[index];
  const historical = archived || !!data?.archive?.databasePath || (archive && !store.series.size);
  const mode = chosen ? modes[chosen.rule.id] ?? chosen.rule.report.curveMode ?? 'inputs' : 'inputs';
  const curves = useMemo(()=>chosen && cycle && !historical ? selectCurves(chosen,
    tracesFor(store,chosen,cycle.start,cycle.end),mode) : [],[chosen,cycle,historical,mode,store]);
  const records = rows.filter(row=>row.recording).length;
  const plotCount = rows.filter(row=>row.plotOnly).length;
  const phaseOrder = new Map<string,number>((Array.isArray(run.phases) ? run.phases : []).map((p,i)=>[p.phase_id,i+1]));
  const order = (row:ProcessRow)=>phaseOrder.get(data?.phases?.[row.rule.id]?.id ?? '') ?? 0;
  const filtered = rows.filter(r=>filter==='all' || (filter==='plots' ? r.plotOnly : filter==='records' ? r.recording : filter==='active' ? r.active : r.alarm)).sort((a,b)=>order(a)-order(b));
  if (!expanded && !chosen) return null;
  return <section className={'vt-pr'+(expanded?' expanded':'')} aria-label="细则过程判读">
    {expanded && <>
      <div className="vt-pr-tools" role="group" aria-label="筛选过程判读">
        {([['all','全部',rows.length],['active','进行中',rows.filter(r=>r.active).length],['records','变化记录',records],
          ...(plotCount ? [['plots','仅绘图',plotCount] as const] : []),['alarms','异常',rows.filter(r=>r.alarm).length]] as const).map(([key,label,n])=>
          <button key={key} aria-pressed={filter===key} onClick={()=>setFilter(key)}>{label} <span>{n}</span></button>)}
        <span>{archived ? '本次运行档案' : live ? '随细则运行' : '本次运行结果'}</span>
      </div>
      {error && <div role="alert" className="vt-test-inline-alert">{error}<button onClick={()=>setRetry(n=>n+1)}>重新读取</button></div>}
      <div className="vt-pr-list">
        {!filtered.length ? <p>{!data && !error ? '正在读取过程判读…' : rows.length ? '没有符合筛选条件的规则' : '本次运行没有过程判读规则。'}</p>
          : <table><thead><tr><th>规则 / 模式</th><th>生效区间</th><th>内容 / 实测</th><th>状态</th>
            <th>{onHistory ? '曲线 / 历史' : '曲线'}</th></tr></thead>
            <tbody>{filtered.map((row,index)=>{
              const r = row.rule;
              const scope = data?.phases?.[r.id];
              const heading = phaseOrder.size && (!index || order(filtered[index-1]) !== order(row))
                ? scope?.name || '全程 / 自定义区间' : '';
              const selected = inspect === r.id;
              const chart = plots.includes(row);
              const activeCycle = row.cycles.at(-1);
              const stateTone = row.alarm || row.state === '失败' ? 'bad'
                : row.active ? 'active'
                : row.state === '通过' || row.state === '已完成' ? 'good'
                : 'pending';
              return <React.Fragment key={r.id}>
                {heading && <tr><td className="vt-run-phase-heading" colSpan={5}>{heading}</td></tr>}
                <tr className="vt-pr-row" data-expanded={selected || undefined}
                data-alarm={row.alarm} data-latest-alarm={row.cycles.at(-1)?.alarm} data-active={row.active}
                onClick={()=>setInspect(selected?'':r.id)}>
                <td><button type="button" aria-expanded={selected} title={[r.sourceName,r.groupName,r.name].filter(Boolean).join(' / ')}
                  onClick={e=>{e.stopPropagation();setInspect(selected?'':r.id);}}>
                  <span className="vt-pr-chevron" aria-hidden="true">{selected?'▾':'▸'}</span> {r.name}</button>
                  <small>{r.localGroup && r.localGroup+' · '}{REQ_LABELS[r.requirement] || '过程判读'}{row.cycle>1 && ' · '+row.cycle+' 个区间'}</small></td>
                <td>{scope ? (phaseOrder.size ? scope.interval : [scope.name,scope.interval].filter(Boolean).join(" · ")) : r.intervalText}<small>{row.start!=null && timeText(row.start)+' – '+(row.active?'现在':timeText(row.end))}</small></td>
                <td>{row.variables.length > 4 || r.summary.length > 90 ? <>
                  <div className="vt-pr-summary" title={r.summary}>{r.summary}</div>
                  <small>{row.variables.length > 4 ? `共 ${row.variables.length} 项遥测 · ` : ''}{actual(row, byRule.get(r.id))}</small>
                </> : <>{r.summary}<small>{actual(row,byRule.get(r.id))}</small></>}</td>
                <td><span className="vt-pr-state-badge" data-tone={stateTone}>{row.state}</span>{!!row.occurrences && <small>{row.cycle>1?'累计':'触发'} {row.occurrences} 次</small>}
                  {row.alarm && !row.occurrences && row.state!=='失败' && <small>曾触发异常</small>}</td>
                <td className="vt-pr-row-actions" onClick={e=>e.stopPropagation()}><button className="vt-pr-show" disabled={!row.variables.length || !row.cycles.length} aria-pressed={chart}
                  onClick={()=>{setManual(prev=>({...prev,[r.id]:!chart}));if (!chart){setFocus(r.id);setSmall(false);}}}>{chart?'隐藏':'显示'}</button>
                  {onHistory && <button type="button" className="vt-lookup-history"
                    disabled={activeCycle?.start == null}
                    title={activeCycle?.start == null ? '规则尚未进入生效窗口' : '按当前窗口与规则变量直接查询历史'}
                    onClick={() => activeCycle && onHistory(cycleHistory(run, row, activeCycle))}>查历史</button>}</td>
              </tr>
              {selected && <tr className="vt-pr-detail-row"><td colSpan={5}>
                <EventIntervals row={row} plot={selectCycle}
                  query={onHistory && ((index,alarm)=>onHistory(cycleHistory(run,row,row.cycles[index],alarm)))}
                  queryEvent={onHistory && (event=>onHistory(eventHistory(run,event,row.events,[row])))}/>
              </td></tr>}
              </React.Fragment>;
            })}</tbody></table>}
      </div>
    </>}
    {chosen && cycle && <div className={'vt-pr-plot'+(small?' collapsed':'')}>
      <div className="vt-pr-plot-head">
        <strong>{historical?'历史曲线':cycle.active?'实时曲线':'区间曲线'}</strong>
        {plots.length>1 ? <select aria-label="切换过程判读曲线" value={chosen.rule.id} onChange={e=>{setFocus(e.target.value);setSmall(false);}}>
          {plots.map(r=><option key={r.rule.id} value={r.rule.id}>{r.rule.name} · {r.state}</option>)}
        </select> : <span>{chosen.rule.name}</span>}
        {chosen.criteria.some(c=>c.calculation?.telemetry_ids?.length) &&
          <CurveModeSelect value={mode} onChange={m=>setModes(prev=>({...prev,[chosen.rule.id]:m}))}/>}
        <small>{timeText(cycle.start)} – {cycle.active?'现在':timeText(cycle.end)}</small>
        {onHistory && cycle.start!=null && <button type="button" className="vt-lookup-history" title="查询当前曲线区间所有关联遥测"
          onClick={()=>onHistory(cycleHistory(run,chosen,cycle))}>区间查历史</button>}
        <button aria-expanded={!small} onClick={()=>setSmall(v=>!v)}>{small?'展开':'收起'}</button>
      </div>
      {!small && (historical ? active && <ArchivedChart key={JSON.stringify([chosen.rule.id,index,mode])} archive={data?.archive}
        row={chosen} cycle={cycle} mode={mode}/> : <ProcessChart key={JSON.stringify([chosen.rule.id,index])}
        row={{...chosen,active:cycle.active,start:cycle.start,end:cycle.end}} traces={curves}
        error={cycle.start==null || !cycle.active && cycle.end==null ? '此区间缺少有效的起止时间。' : sampleError}/>)}
    </div>}
  </section>;
}
