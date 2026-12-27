import React from 'react';
import {workflowReading} from '../../vtsuite-core/src/testing/workflow-text.js';
import type {Specification} from './model.js';

export function WorkflowPreview({spec}:{spec:Specification}) {
  const r=workflowReading(spec);
  const watch=(rule:typeof r.global[number],i:number)=><li key={i} data-alert={rule.abort}>
    <strong>{rule.name}</strong>　{rule.detail}
  </li>;
  const important=[...r.global,...r.highlights.filter(w=>!!w.owner)].sort((a,b)=>Number(b.abort)-Number(a.abort));
  const highlight=(w:typeof important[number],i:number)=><div className="vt-reading-key" key={i} data-alert={w.abort}>
    <b>{w.abort?'终止条件':w.scope}</b><p><strong>{w.name}</strong>　{w.detail}</p>
  </div>;
  return <article className="vt-reading">
    <h3>{r.title}</h3>
    <p className="vt-reading-lead">{r.lead}</p>
    {!!important.length&&<section className="vt-reading-focus">
      <h4>重点判读</h4>
      {important.slice(0,4).map(highlight)}
      {important.length>4&&<details><summary>再看 {important.length-4} 条判读要求</summary>{important.slice(4).map(highlight)}</details>}
    </section>}
    {r.pendingLink&&<p>{r.pendingLink}</p>}
    <p className="vt-reading-end"><strong>结束条件</strong>{r.finish}</p>
    {r.prep&&<p><strong>初始设置</strong>　{r.prep}</p>}
    {!!r.sections.length&&<h4>执行过程</h4>}
    {r.sections.map((s,i)=>{
      const brief=s.start||s.note||s.steps[0]||s.stop||(s.watches.length?'监视'+s.watches.map(w=>w.name).join('、'):'尚未配置内容');
      const steps=brief===s.steps[0]?s.steps.slice(1):s.steps;
      const detail=!!(s.start&&s.note||steps.length||s.watches.length||s.stop&&brief!==s.stop);
      if(!detail)return <div key={i} className="vt-reading-line" data-child={!!s.parent}><strong>{s.parent?s.parent+' / ':''}{s.title}</strong><span>{brief}</span></div>;
      return <details key={i} data-child={!!s.parent}>
      <summary><strong>{s.parent?s.parent+' / ':''}{s.title}</strong>
        <span>{brief}</span></summary>
      <div>
        {s.start&&s.note&&<p>{s.note}</p>}
        {steps.length>0&&<ol start={brief===s.steps[0]?2:1}>{steps.map((text,n)=><li key={n}>{text}</li>)}</ol>}
        {s.watches.length>0&&<><strong>同时监视</strong><ul>{s.watches.map(watch)}</ul></>}
        {s.stop&&s.stop!==brief&&<p>{s.stop}</p>}
      </div>
    </details>})}
  </article>;
}
