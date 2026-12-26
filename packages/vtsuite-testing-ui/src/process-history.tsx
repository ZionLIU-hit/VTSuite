import React, { useContext, useEffect, useState } from 'react';
import type { RenderReportPlot, ReportRun, CurveMode } from '../../vtsuite-library-ui/src/report-types.js';
import { archivePlotItem, type ProcessCycle, type ProcessRow, type Occurrence } from './process-runtime.js';
import { formatDuration } from './duration.js';

type ArchiveContext = {modelId:string; render:RenderReportPlot};
export const ProcessArchive = React.createContext<ArchiveContext | undefined>(undefined);

const clock = new Intl.DateTimeFormat('zh-CN',{hour:'2-digit',minute:'2-digit',second:'2-digit',hour12:false});
export function timeText(t?:number, precise=false) {
  if (t == null || !Number.isFinite(t)) return '—';
  return clock.format(t) + (precise ? '.' + String(new Date(t).getMilliseconds()).padStart(3,'0') : '');
}
function durationText(start?:number,end?:number) {
  return start == null || end == null || end < start ? '' : formatDuration(end-start);
}
function compactRangeTime(t?:number) {
  if (t == null || !Number.isFinite(t)) return '';
  return timeText(t, new Date(t).getMilliseconds() !== 0);
}
function renderMeasuredTokens(text?: string) {
  if (!text) return null;
  const parts = text.split(/[，,；;]+/).map(part => part.trim()).filter(Boolean);
  return <>{parts.map((part, idx) => {
    const eq = part.indexOf('=');
    if (eq > 0 && eq < part.length - 1) {
      return <span className="vt-telem-item" key={idx}>
        <span className="vt-telem-k">{part.slice(0, eq).trim()}</span>
        <span className="vt-telem-v">{part.slice(eq + 1).trim()}</span>
      </span>;
    }
    return <span className="vt-telem-item" key={idx}><span className="vt-telem-v">{part}</span></span>;
  })}</>;
}
const kinds:Record<string,string> = {
  ALARM_STARTED:'告警',ALARM_OCCURRED:'告警',PROMPT_STARTED:'提示',PROMPT_OCCURRED:'提示',
  COUNTER_INCREASED:'计数触发',RULE_FAILED:'判读失败',VIOLATION_STARTED:'异常',VIOLATION_LOGGED:'记录异常',
};

export function CycleHistory({row,index,select,query,inPanelHeader=false}:{
  row:ProcessRow; index:number; select(index:number):void; query?(alarm?:Occurrence):void; inPanelHeader?:boolean;
}) {
  const [limit,more] = useState(50);
  const current = row.cycles[index];
  if (!current) return null;
  const stop = current.active ? Date.now() : current.end;
  const dur = durationText(current.start, stop);
  const events = current.occurrences;
  const rangeLabel = current.start != null
    ? compactRangeTime(current.start) + ' – ' + (current.active ? '现在' : current.end != null ? compactRangeTime(current.end) : '')
    : '';
  return <div className="vt-pr-cycle">
    <div className="vt-toolbar">
      <div className="vt-ctrl-group">
        <button type="button" className="vt-btn" aria-label="上一区间" title="上一区间" disabled={!index} onClick={()=>select(index-1)}>‹</button>
        <select className="vt-select" aria-label="查看历史区间" value={index} onChange={e=>select(Number(e.target.value))}>
          {row.cycles.map((c,i)=><option key={i} value={i}>第 {i+1} 次 · {c.start != null ? timeText(c.start) : '未开始'} · {c.state}
            {c.alarm?' · 有异常':''}</option>)}
        </select>
        <button type="button" className="vt-btn" aria-label="下一区间" title="下一区间" disabled={index===row.cycles.length-1} onClick={()=>select(index+1)}>›</button>
      </div>
      <div className="vt-metrics">
        {rangeLabel && <span className="vt-num">{rangeLabel}</span>}
        {rangeLabel && dur && <span className="vt-divider" aria-hidden="true"/>}
        {dur && <span className="vt-num">持续 {dur}</span>}
        {!row.plotOnly && <>
          {(rangeLabel || dur) && <span className="vt-divider" aria-hidden="true"/>}
          <span className={'vt-pr-count-pill vt-num' + (!row.recording && events.length > 0 ? ' is-alert' : '')}>
            {row.recording?'变化 '+current.changes+' 次':'触发 '+events.length+' 次'}
          </span>
        </>}
        {!inPanelHeader && query && current.start!=null && <>
          <span className="vt-divider" aria-hidden="true"/>
          <button type="button" className="vt-link-btn vt-lookup-history"
            title="查询该区间所有关联遥测，前后各扩展 5 秒" onClick={()=>query()}>区间查历史</button>
        </>}
      </div>
    </div>
    {!row.plotOnly && !events.length && current.measured && <div className="vt-pr-latest">
      <span className="vt-kv-k">末次实测</span>
      <div className="vt-telem-list">{renderMeasuredTokens(current.measured)}</div>
    </div>}
    {!!events.length && <div className="vt-grid-table vt-pr-alarms" data-query={!!query}>
      <div className="vt-grid-head">
        <span>触发</span><span>发生时间</span><span>恢复时间</span><span className="vt-cell-right">持续时长</span>
        <span>实测（触发 → 恢复）</span>{query && <span className="vt-cell-right">历史</span>}
      </div>
      {events.slice(-limit).reverse().map((event,i)=>{
        const recovered = event.recovered != null;
        const alarmDur = event.ongoing || recovered ? durationText(event.start, event.recovered ?? stop) : '瞬时';
        const isAlarm = event.kind === 'ALARM_STARTED' || event.kind === 'ALARM_OCCURRED' || event.kind === 'RULE_FAILED' || event.kind === 'VIOLATION_STARTED' || event.kind === 'VIOLATION_LOGGED';
        return <div className="vt-grid-item" key={events.length-i}><div className="vt-grid-row">
          <span className="vt-num vt-pr-kind-cell"><i className={'vt-dot ' + (isAlarm ? 'vt-dot--fail' : 'vt-dot--run')} aria-hidden="true"/>#{events.length-i} {kinds[event.kind]}</span>
          <time className="vt-num">{event.start != null ? timeText(event.start,true) : ''}</time>
          <span className={recovered ? 'vt-num' : 'vt-pr-unrecovered'}>{recovered ? timeText(event.recovered,true) : event.ongoing ? current.active ? '尚未恢复' : '结束时未恢复' : ''}</span>
          <span className="vt-num vt-cell-right">{alarmDur}</span>
          <span className="vt-telem-list">
            <span className="vt-telem-group">{renderMeasuredTokens(event.measured)}</span>
            {recovered && event.recoveredValue && <><span className="vt-telem-arrow">→</span><span className="vt-telem-group is-recovered">{renderMeasuredTokens(event.recoveredValue)}</span></>}
          </span>
          {query && <span className="vt-cell-right">{event.start!=null && <button type="button" className="vt-link-btn vt-lookup-history"
            aria-label={'第 '+(events.length-i)+' 次触发查历史'} title="查询本次触发至恢复的遥测，前后各扩展 5 秒"
            onClick={()=>query(event)}>查历史</button>}</span>}
        </div></div>;
      })}
      {events.length>limit && <div className="vt-pr-more"><button type="button" className="vt-btn" onClick={()=>more(n=>n+100)}>更早的触发</button></div>}
    </div>}
  </div>;
}

export async function readArchivePlot(history:ArchiveContext | undefined, archive:ReportRun | undefined,
  row:ProcessRow, cycle:ProcessCycle, mode:CurveMode) {
  if (!archive?.databasePath) throw Error('本次运行未关联录制数据库，无法显示历史曲线。');
  if (!history) throw Error('历史查询服务尚未就绪。');
  if (archive.modelId && archive.modelId !== history.modelId) throw Error('运行档案与当前型号不符。');
  const image = await history.render({...archive,modelId:history.modelId},archivePlotItem(row,cycle,mode));
  if (!image.png) throw Error(image.warning || '该区间没有有效的历史样本。');
  return image;
}

export function ArchivedChart({archive,row,cycle,mode}:{
  archive?:ReportRun; row:ProcessRow; cycle:ProcessCycle; mode:CurveMode;
}) {
  const history = useContext(ProcessArchive);
  const [plot,setPlot] = useState<Awaited<ReturnType<RenderReportPlot>>>();
  const [error,setError] = useState('');
  const [retry,setRetry] = useState(0);
  const [zoom,setZoom] = useState(false);
  useEffect(()=>{
    let current = true;
    setPlot(undefined); setError('');
    void readArchivePlot(history,archive,row,cycle,mode)
      .then(image=>{if (current) setPlot(image);})
      .catch(e=>{if (current) setError(e instanceof Error ? e.message : String(e));});
    return ()=>{current=false;};
  },[history,archive,row,cycle,mode,retry]);
  return <div className="vt-pr-archive">
    {error ? <div role="status">{error}<button onClick={()=>setRetry(n=>n+1)}>重试</button></div> : !plot ?
      <div role="status">正在读取本次运行的历史曲线…</div> :
      <>{plot.warning && <div role="status">{plot.warning}</div>}
        <button type="button" title={zoom?'适应窗口':'放大历史曲线'} aria-pressed={zoom}
          onClick={()=>setZoom(value=>!value)}>
          <img alt={row.rule.name+'历史曲线'} src={'data:image/png;base64,'+plot.png}/>
        </button></>}
  </div>;
}
