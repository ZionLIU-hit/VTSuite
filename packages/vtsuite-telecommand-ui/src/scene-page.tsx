import { useSearchHighlight, ClearSearch } from '../../vtsuite-library-ui/src/search-highlight.js';
import { SceneProtocols } from './scene-protocol-entry.js';
import { TableHead } from './catalog-head.js';
import React, {useEffect, useMemo, useRef, useState, useSyncExternalStore} from 'react';
import {createSearchMatcher} from '../../vtsuite-library/src/search/matcher.js';
import {controlSceneProtocols} from './control-parameters.js';
import type {TelecommandController} from './controller.js';
import type {SceneDraft, SceneRow} from './scene-workspace.js';
import type {TestBridge} from './pending.js';

type Props={controller:TelecommandController;model:string};
function useDraft({controller,model}:Props) {
  return useSyncExternalStore(controller.scenes.subscribe,()=>controller.scenes.get(model));
}
function groupsOf(rows:SceneRow[]){
  const groups=new Map<string,number>();
  for(const r of rows)groups.set(r.group,(groups.get(r.group)??0)+1);
  return [...groups];
}
export function SceneSidebar(props:Props){
  const d=useDraft(props), [query,search]=useState('');
  const groups=useMemo(()=>groupsOf(d.rows),[d.rows]);
  const highlight=useSearchHighlight(query);
  const match=createSearchMatcher(query);
  return <section className="vt-scenes-side">
    <button className="vs-all-protocols" onClick={()=>props.controller.patch({page:'generate',mode:'protocol',protocolTab:'generate'})}>‹ 全部遥控协议</button>
    <SceneProtocols {...props} current query=""/>
    <header>参数分组 <small>{groups.length}</small></header>
    {d.rows.length>0 && <span className="vs-group-search">
      <input type="search" aria-label="搜索分组" placeholder="搜索分组" value={query} onChange={e=>search(e.target.value)}/>
      <ClearSearch value={query} onClear={()=>search('')} />
    </span>}
    <div>{d.rows.length===0?<p>加载底表后显示分组</p>:[['',d.rows.length] as const,...groups].map(([name,count])=>
      name&&!match([name])?null:<button type="button" disabled={!!d.busy||!!d.preview} key={name} aria-pressed={d.group===name}
        onClick={()=>props.controller.scenes.patch(props.model,{group:name,query:'',cursor:0})}>
        <span title={name}>{name?highlight(name):'全部分组'}</span><small>{count}</small></button>)}</div>
  </section>;
}
function Value({r,value,onChange}:{r:SceneRow;value:string;onChange:(v:string)=>void}){
  if(r.options.length)return <select aria-label={r.name} value={value} onChange={e=>onChange(e.target.value)}>
    {!r.options.some(o=>o.value===value)&&<option value={value}>{value||'请选择'}</option>}
    {r.options.map((o,i)=><option key={i} value={o.value}>{o.label} ({o.value})</option>)}</select>;
  return <input aria-label={r.name} value={value} spellCheck={false} onChange={e=>onChange(e.target.value)}
    onFocus={e=>e.target.select()}/>;
}
const display=(r:SceneRow,value:string)=>{
  const option=r.options.find(o=>o.value===value);
  return option?option.label+' ('+value+')':value;
};
const PAGE=80;
export function ScenePage(props:Props & { testing?:TestBridge }) {
  const {controller,model,testing}=props, workspace=controller.scenes, d=useDraft(props);
  const tc=useSyncExternalStore(controller.subscribe,controller.getSnapshot,controller.getSnapshot);
  const protocols=useMemo(()=>controlSceneProtocols(tc.protocolDraft?.commands??[]),[tc.protocolDraft?.commands]);
  const [saving,setSaving]=useState(false);
  const [title,rename]=useState('');
  const table=useRef<HTMLDivElement>(null);
  const run=(action:Parameters<typeof workspace.run>[1],options?:Parameters<typeof workspace.run>[2])=>void workspace.run(model,action,options);
  const set=(patch:Partial<SceneDraft>)=>workspace.patch(model,patch);
  useEffect(()=>{run('get');setSaving(false);},[model,d.kind]);
  useEffect(()=>{setSaving(false);},[d.key]);
  const groups=useMemo(()=>groupsOf(d.rows),[d.rows]);
  const highlight=useSearchHighlight(d.preview?'':d.query);
  const {visible,changed}=useMemo(()=>{
    const match=createSearchMatcher(d.query);
    let changed=0;
    const visible:number[]=[];
    d.rows.forEach((r,i)=>{
      const value=d.edits.get(i)??r.value;
      const different=value!==r.base;
      if(different)changed++;
      if(d.preview?different:(!d.group||d.group===r.group)&&(!d.onlyChanged||different)&&match([r.name,r.alias,r.group,r.note,r.type,r.unit,r.index]))visible.push(i);
    });
    return {visible,changed};
  },[d.rows,d.query,d.onlyChanged,d.group,d.edits,d.preview]);
  const start=Math.max(0,Math.min(d.cursor,Math.floor((visible.length-1)/PAGE)*PAGE));
  useEffect(()=>{if(table.current)table.current.scrollTop=0;},[start,d.query,d.group,d.onlyChanged,d.preview,d.key]);
  const discard=()=>!d.dirty||window.confirm('当前场景有未保存的修改，继续将丢弃这些修改。');
  const hasRows=!!d.rows.length, baseName=d.baseName.replace(/\.xlsx$/i,'').slice(0,56);
  const label=d.name||baseName;
  const group=d.group||undefined;
  const action=(dest:'bin'|'pending'|'testing')=>run('generate',{name:label,dest,testing});
  return <section className="vt-scenes" aria-label="动力学场景">
    <fieldset disabled={!!d.busy} aria-busy={!!d.busy}>
      <div className="vs-bar vs-top">
        <strong>{d.kind==='dynamics'?'动力学':'模拟源'}场景协议模板</strong>
        {protocols.length>0&&<select aria-label="打开主控场景协议" value="" disabled={!!tc.busy||!!d.preview}
          onChange={event=>{
            const id=event.target.value;
            if(!id)return;
            controller.patch({mode:'protocol',page:'generate',protocolTab:'generate'});
            void controller.selectCommand(id,true,'generate');
          }}>
          <option value="" disabled>主控场景协议…</option>
          {protocols.map(p=><option key={p.command_id} value={p.command_id}>{p.category? p.category+' / ':''}{p.name}</option>)}
        </select>}
        {hasRows&&<><span className="vs-source" title={d.baseName}>{d.baseName}</span>
          {!d.preview&&<button className="vs-link" onClick={()=>{if(discard())run('base');}}>更换协议（XLSX）</button>}</>}
      </div>
      {d.error&&<div role="alert" className="vs-error">{d.error}<button aria-label="关闭提示" onClick={()=>set({error:''})}>×</button></div>}
      {d.notice&&<div role="status" className="vs-note">{d.notice}<button aria-label="关闭提示" onClick={()=>set({notice:''})}>×</button></div>}
      {!hasRows?<div className="vs-empty">
        <strong>{d.kind==='dynamics'?'神州动力学初始化':'模拟源场景初始化'}</strong>
        <p>{d.kind==='dynamics'?'从完整工作簿加载底表，按分组编辑或导入场景。':'加载 GNSS 模拟源配置工作簿，编辑场景参数。'}</p>
        <button className="vs-primary" onClick={()=>run('base')}>{d.busy?d.busy+'…':'导入场景协议（XLSX）'}</button>
      </div>:<>
        {d.preview?<div className="vs-bar vs-summary">
          <button onClick={()=>set({preview:undefined,cursor:0,notice:''})}>‹ 返回编辑</button>
          <strong>{label}</strong><span>完整报文</span>
          <b>{d.preview.count} 帧</b><span>{d.preview.bytes.toLocaleString()} 字节</span>
          <code title={d.preview.hash}>{d.preview.hash.slice(0,8).toUpperCase()}</code>
        </div>:<>
          <div className="vs-bar">
            <select aria-label="选择场景" value={d.saved} onChange={e=>{if(discard())run('restore',{name:e.target.value});}}>
              <option value="">底表初值</option>{d.names.map(n=><option key={n}>{n}</option>)}
            </select>
            {d.dirty&&<small className="vs-dirty">{d.name&&!d.saved?d.name+' · ':''}未保存</small>}
            <span className="vs-space"/>
            <button onClick={()=>run('merge',{group})} title={group?'只合并当前分组':'可同时选择多个分组工作簿'}>{group?'导入本组':'导入场景'}</button>
            <button onClick={()=>run('export',{group,name:label})}>{group?'导出本组':'导出 XLSX'}</button>
            <button onClick={()=>{rename(d.name);setSaving(true);}}>保存场景</button>
          </div>
          {saving&&<div className="vs-bar vs-save">
            <input autoFocus aria-label="场景名称" placeholder="输入场景名称" maxLength={56} value={title} onChange={e=>rename(e.target.value)}
              onKeyDown={e=>{if(e.key==='Escape')setSaving(false);}}/>
            <button onClick={()=>setSaving(false)}>取消</button>
            <button className="vs-primary" disabled={!title.trim()} onClick={async()=>{
              await workspace.run(model,'save',{name:title.trim()});
              if(!workspace.get(model).error)setSaving(false);
            }}>{title.trim()===d.saved&&d.saved?'更新场景':'另存场景'}</button>
          </div>}
          <div className="vs-bar vs-filter">
            <input type="search" aria-label="搜索参数" placeholder="搜索参数、分组、备注" value={d.query} onChange={e=>set({query:e.target.value,cursor:0})}/>
            <ClearSearch value={d.query} onClear={()=>set({query:'',cursor:0})} />
            {groups.length>1&&<select aria-label="分组" value={d.group} onChange={e=>set({group:e.target.value,cursor:0})}>
              <option value="">全部分组</option>{groups.map(([name])=><option key={name}>{name}</option>)}
            </select>}
            <label><input type="checkbox" checked={d.onlyChanged} onChange={e=>set({onlyChanged:e.target.checked,cursor:0})}/>仅看修改 ({changed})</label>
            <span className="vs-space"/>
            <button className="vs-link" disabled={!changed} onClick={()=>{if(discard())run('restore',{name:''});}}>恢复底表</button>
          </div>
        </>}
        <div ref={table} className="vs-scroll">
          {visible.length?<table><TableHead name="scene-parameters" titles={['参数','分组','底表值',d.preview?'场景值':'当前值','单位','类型','备注']} bases={[170,119,140,180,64,82,102]} minimum={[110,76,101,124,50,60,80]}/>
          <tbody>{visible.slice(start,start+PAGE).map(i=>{
            const r=d.rows[i],value=d.edits.get(i)??r.value,diff=value!==r.base;
            return <tr key={i} data-changed={diff}>
              <td title={'序号 '+r.index+' · 字节位置 '+r.offset+' · '+r.name}>{highlight(r.alias||r.name)}{r.alias&&r.alias!==r.name&&<small>{highlight(r.name)}</small>}</td>
              <td title={r.group}>{highlight(r.group)}</td><td title={display(r,r.base)}>{display(r,r.base)}</td>
              <td>{d.preview?<strong>{display(r,value)}</strong>:<div className="vs-value"><Value r={r} value={value} onChange={v=>workspace.edit(model,i,v)}/>
                <button className="vs-link" title="恢复本项底表值" aria-label={'恢复 '+r.name} disabled={!diff} onClick={()=>workspace.edit(model,i,r.base)}>↶</button></div>}</td>
              <td>{highlight(r.unit)}</td><td>{highlight(r.type)}</td><td title={r.note}>{highlight(r.note)}</td></tr>;
          })}</tbody></table>:<div className="vs-empty">{d.preview?'与底表一致，将生成完整场景。':'没有匹配的参数'}</div>}
        </div>
        <footer className="vs-bar">
          <small>{d.busy?d.busy+'…':d.preview?'修改 '+changed+' 项 / 共 '+d.rows.length+' 项':
            (visible.length?start+1:0)+'–'+Math.min(start+PAGE,visible.length)+' / '+visible.length+' 项'}</small>
          {visible.length>PAGE&&<><button disabled={!start} onClick={()=>set({cursor:start-PAGE})}>上一页</button>
            <button disabled={start+PAGE>=visible.length} onClick={()=>set({cursor:start+PAGE})}>下一页</button></>}
          <span className="vs-space"/>
          {d.preview?<><button onClick={()=>action('bin')}>生成 BIN</button>
            <button disabled={!testing} onClick={()=>action('testing')}>转入测试细则</button>
            <button className="vs-primary" onClick={()=>action('pending')}>加入待发区</button></>:
            <button className="vs-primary" onClick={()=>{setSaving(false);run('preview',{name:label});}}>预览完整场景</button>}
        </footer>
      </>}
    </fieldset>
  </section>;
}
