import React, {useState} from 'react';
import type {ProcessRow} from './process-runtime.js';
import { thresholdsFor } from '../../vtsuite-monitoring/src/report-items.js';
import type {Trace} from './process-samples.js';

const colors = ['#2876ce','#c87628','#129078','#9655c4','#c54b70','#6f8f31'];
const seconds = (ms:number) => String(Math.round(ms*1000)/1e6);
const fmt = (v:number) => String(Number(v.toPrecision(6)));

type Props = {row:ProcessRow;traces:Trace[];error:string};
export function ProcessChart({row,traces,error}:Props) {
  // Inputs in the same unit share an axis. A small residual needs its own
  // scale, or it becomes unreadable beside the two much larger inputs.
  const [hover,setHover] = useState<number>();
  const separate = row.plotOnly && row.rule.report.plotLayout!=='overlay';
  const groups = new Map<string,Trace[]>();
  let left=Infinity, right=-Infinity;
  for (const trace of traces) {
    const key=row.plotOnly ? (separate ? trace.key : 'overlay') : JSON.stringify([!!trace.computed,!!trace.raw,trace.unit]);
    if (!groups.has(key)) groups.set(key,[]);
    groups.get(key)!.push(trace);
    if (trace.points.length) {
      left=Math.min(left,trace.points[0].t);
      right=Math.max(right,trace.points.at(-1)!.t);
    }
  }
  if (separate && !error) {
    // Preserve slots for delayed or missing channels.
    groups.clear();
    for (const variable of row.variables) {
      const hits=traces.filter(t=>t.id===variable.telemetryId);
      for (const hit of hits) groups.set(hit.key,[hit]);
      if (!hits.length) {
        const key='missing/'+variable.telemetryId;
        groups.set(key,[{key,label:variable.name || variable.telemetryId,unit:variable.unit || '',points:[]}]);
      }
    }
  }
  const shared={row,error,left,right,hover,setHover};
  if (error || !groups.size) return <ChartLane {...shared} traces={[]}/>;
  return <div className="vt-pr-lanes">{[...groups].map(([key,group])=>
    <ChartLane key={key} {...shared} traces={group}/>)}</div>;
}

function limits(row: ProcessRow, first?:Trace) {
  if (!first || row.plotOnly || row.recording || row.rule.report.showThresholds===false || row.criteria.length!==1) return [];
  const c = row.criteria[0];
  if (c.calculation) return first.computed ? thresholdsFor([{...c,calculation:undefined}]) : [];
  if (first.id !== c.telemetry_id || c.op==='counter_delta' || c.op==='counter_increment') return [];
  if (first.raw) {
    if (c.value_source!=='RAW') return [];
    const values = c.op==='between' || c.op==='outside' ? [c.raw_lower,c.raw_upper] : [c.raw_target];
    return values.filter(x=>x!=null && x!=='').map(Number).filter(Number.isSafeInteger);
  }
  return row.thresholds;
}

function ChartLane({row,traces,error,left,right,hover,setHover}:Props & {
  left:number;right:number;hover?:number;setHover(value:number|undefined):void;
}) {
  const [muted,setMuted] = useState<string[]>([]);
  const color = (t:Trace) => colors[Math.max(0, row.plotOnly
    ? row.variables.findIndex(v=>v.telemetryId===t.id) : traces.indexOf(t))%colors.length];
  const visible = traces.filter(t=>!muted.includes(t.key));
  let low = Infinity, high = -Infinity;
  for (const trace of visible) for (const p of trace.points) {
    if (p.value != null) {low = Math.min(low,p.value);high = Math.max(high,p.value);}
  }
  const valid = Number.isFinite(low);
  const thresholds = limits(row,traces[0]);
  for (const v of thresholds) {low=Math.min(low,v);high=Math.max(high,v);}
  // Show real discrete states, never fractional tick labels from padded limits.
  const isStep = (t:Trace) => row.plotOnly && t.id && row.rule.report.stepIds?.includes(t.id);
  const discrete = valid && visible.every(isStep) && Number.isSafeInteger(low) && Number.isSafeInteger(high);
  const states = discrete ? [...new Set([high,Math.round((high+low)/2),low])] : [];
  const margin = high>low ? (high-low)*.1 : Math.abs(low)*.05 || 1;
  high+=margin; low-=margin;
  const at = hover == null ? right : left+hover*(right-left);
  const x = (t:number) => (t-left)*1000/Math.max(1,right-left);
  const y = (v:number) => 100-(v-low)*100/(high-low);
  return <div className="vt-pr-chart">
    <div className="vt-pr-legend">
      {traces.map(t=>{
        let index=t.points.length-1;
        while(index>=0 && t.points[index].t>at) index--;
        const sample=t.points[index];
        return <button key={t.key} aria-pressed={!muted.includes(t.key)} title={t.label}
          onClick={()=>setMuted(prev=>prev.includes(t.key)?prev.filter(k=>k!==t.key):[...prev,t.key])}>
          <i style={{background:color(t)}}/>{t.label} <b>{sample?.value==null?'—':fmt(sample.value)} {t.unit}</b>
        </button>;
      })}
      {traces.some(t=>t.computed && t.contextIncomplete) &&
        <span title="缺少完整的接收来源、流代次或时钟信息，判读以原始记录为准。">计算曲线仅供显示</span>}
      {thresholds.length>0 && <span>阈值 {thresholds.map(fmt).join(' / ')}</span>}
    </div>
    {error ? <div role="status">{error}</div> : !valid ?
      <div role="status">{traces.length && !visible.length ? '点击图例显示曲线' :
        traces[0]?.computed?'暂无满足时间和数据质量要求的计算样本':row.active?'等待区间内的有效遥测样本…':'实时缓存中没有区间内的有效样本'}</div> :
      <div className="vt-pr-grid">
        {(discrete ? states : [high,(high+low)/2,low]).map((v,i)=><span key={i} style={{top:y(v)+'%'}}>{fmt(v)}</span>)}
        <svg preserveAspectRatio="none" viewBox="0 0 1000 100" role="img" aria-label={(row.plotOnly ? traces.map(t=>t.label).join('、') : row.rule.name)+'遥测曲线'}
          onPointerLeave={()=>setHover(undefined)} onPointerMove={e=>{
            const rect=e.currentTarget.getBoundingClientRect();
            setHover(Math.min(1,Math.max(0,(e.clientX-rect.left)/rect.width)));
          }}>
          {(discrete ? states.map(y) : [0,25,50,75,100]).map(v=><line key={v} x2="1000" y1={v} y2={v} stroke="currentColor" opacity=".24" vectorEffect="non-scaling-stroke"/>)}
          {thresholds.map((v,i)=><line key={i} y1={y(v)} y2={y(v)} x2="1000" stroke="#d97636" strokeDasharray="5 4" vectorEffect="non-scaling-stroke"/>)}
          {visible.map(t=>{
            const stepped = isStep(t);
            let d = '', move=true;
            for (const p of t.points) {
              if (p.value==null) {move=true;continue;}
              const start = move || p.gap;
              const px=x(p.t).toFixed(2), py=y(p.value).toFixed(2);
              d+=start ? 'M'+px+' '+py+'h0.01' : stepped ? 'H'+px+'V'+py : 'L'+px+' '+py;
              move=false;
            }
            return <path key={t.key} d={d} fill="none" stroke={color(t)} strokeWidth="1.8"
              strokeLinecap="round" strokeLinejoin="round" vectorEffect="non-scaling-stroke"/>;
          })}
          {hover!=null && <line x1={x(at)} x2={x(at)} y2="100" stroke="currentColor" vectorEffect="non-scaling-stroke"/>}
        </svg>
        <div className="vt-pr-axis"><span>{seconds(left-row.start!)} s</span>
          <span>{hover==null?(row.plotOnly?'绘图开始后 (s)':'判读开始后 (s)'):new Date(at).toLocaleTimeString('zh-CN',{hour12:false})+'.'+String(new Date(at).getMilliseconds()).padStart(3,'0')}</span>
          <span>{seconds(right-row.start!)} s</span>
        </div>
      </div>}
  </div>;
}
