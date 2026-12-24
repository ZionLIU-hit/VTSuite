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
function duration(start?:number,end?:number) {
  return start == null || end == null || end < start ? '—' : formatDuration(end-start);
}
const kinds:Record<string,string> = {
  ALARM_STARTED:'告警',ALARM_OCCURRED:'告警',PROMPT_STARTED:'提示',PROMPT_OCCURRED:'提示',
  COUNTER_INCREASED:'计数触发',RULE_FAILED:'判读失败',VIOLATION_STARTED:'异常',VIOLATION_LOGGED:'记录异常',
};

export function CycleHistory({row,index,select,query}:{
  row:ProcessRow; index:number; select(index:number):void; query?(alarm?:Occurrence):void;
}) {
  const [limit,more] = useState(50);
  const current = row.cycles[index];
  if (!current) return null;
  const stop = current.active ? Date.now() : current.end;
  const events = current.occurrences;
  return <div className="vt-pr-cycle">
    <div className="vt-pr-cycle-head">
      <b>{row.plotOnly?'绘图区间':row.recording?'记录区间':'判读区间'}</b>
      <button disabled={!index} onClick={()=>select(index-1)}>上一区间</button>
      <select aria-label="查看历史区间" value={index} onChange={e=>select(Number(e.target.value))}>
        {row.cycles.map((c,i)=><option key={i} value={i}>第 {i+1} 次 · {timeText(c.start)} · {c.state}
          {c.alarm?' · 有异常':''}</option>)}
      </select>
      <button disabled={index===row.cycles.length-1} onClick={()=>select(index+1)}>下一区间</button>
      <span>{timeText(current.start,true)} – {current.active?'现在':timeText(current.end,true)}</span>
      <span>持续 {duration(current.start,stop)}</span>
      {!row.plotOnly && <span>{row.recording?'变化 '+current.changes+' 次':'触发 '+events.length+' 次'}</span>}
      {query && current.start!=null && <button type="button" className="vt-lookup-history"
        title="查询该区间所有关联遥测，前后各扩展 5 秒" onClick={()=>query()}>区间查历史</button>}
    </div>
    {!row.plotOnly && current.measured && <div>末次实测　{current.measured}</div>}
    {!!events.length && <div className="vt-pr-alarms" data-query={!!query}>
      <div className="vt-pr-alarm"><b>触发</b><b>发生时间</b><b>恢复时间</b><b>持续时长</b><b>实测（触发 → 恢复）</b>{query && <b>历史</b>}</div>
      {events.slice(-limit).reverse().map((event,i)=>{
        const recovered = event.recovered != null;
        return <div className="vt-pr-alarm" key={events.length-i}>
          <span>#{events.length-i} {kinds[event.kind]}</span>
          <time>{timeText(event.start,true)}</time>
          <span>{recovered ? timeText(event.recovered,true) : event.ongoing ? current.active ? '尚未恢复' : '结束时未恢复' : '—'}</span>
          <span>{event.ongoing || recovered ? duration(event.start,event.recovered ?? stop) : '瞬时'}</span>
          <span>{event.measured || '—'}{recovered && ' → ' + (event.recoveredValue || '—')}</span>
          {query && event.start!=null && <button type="button" className="vt-lookup-history"
            aria-label={'第 '+(events.length-i)+' 次触发查历史'} title="查询本次触发至恢复的遥测，前后各扩展 5 秒"
            onClick={()=>query(event)}>查历史</button>}
        </div>;
      })}
      {events.length>limit && <button onClick={()=>more(n=>n+100)}>更早的触发</button>}
    </div>}
  </div>;
}

export async function readArchivePlot(history:ArchiveContext | undefined, archive:ReportRun | undefined,
  row:ProcessRow, cycle:ProcessCycle, mode:CurveMode) {
  if (!archive?.databasePath) throw Error('本次运行未关联录制数据库，无法显示历史曲线。');
  if (!history) throw Error('历史查询插件未加载。');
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
