import React,{useEffect,useMemo,useState} from 'react';
import {sourcePath} from '../../vtsuite-telecommand-ui/src/resource-tree.js';
import {binReferences,readBinStates} from './bin-diagnostics.js';
import {CommandBrowser} from './command-shelf.js';
import {Dialog} from './components.js';
import type {CommandOption} from './command-options.js';
import type {EditorResources} from './step-editor.js';
import type {Call,Payload,Specification} from './model.js';

function pathOf(id:string, fallback='') {
  return (sourcePath(id)?.relativePath || fallback || (id.startsWith('vts1.')?'':id)).replaceAll('\\','/');
}
const leaf=(path:string)=>path.split('/').at(-1) || '';

export function binLinkRows(spec:Specification, bins:CommandOption[]) {
  const steps=new Map(spec.steps.map(step=>[step.step_id,step]));
  const groups=new Map<string,Set<string>>();
  for(const ref of binReferences(spec.steps)){
    const step=steps.get(ref.stepId)!;
    const uses=groups.get(ref.id)??new Set<string>();
    uses.add(step.sequence+' · '+step.step_name);
    groups.set(ref.id,uses);
  }
  const byId=new Map(bins.map(row=>[row.id,row]));
  const byName=new Map<string,CommandOption[]>();
  for(const row of bins){
    const name=leaf(pathOf(row.id,row.path)).toLowerCase();
    if(!name)continue;
    const matches=byName.get(name)??[];
    matches.push(row);byName.set(name,matches);
  }
  return [...groups].map(([id,uses])=>{
    const path=pathOf(id);
    const matches=byName.get(leaf(path).toLowerCase())??[];
    const samePath=path.includes('/')?matches.filter(row=>pathOf(row.id,row.path).toLowerCase()===path.toLowerCase()):[];
    const candidates=samePath.length?samePath:matches;
    return {id,path,uses:[...uses],local:byId.get(id),candidates,
      reason:samePath.length?'同相对路径':'同文件名'};
  });
}

// Replace only the BIN reference. The original step, interface and scene constraints
// stay intact for the operator to review against the destination model.
export function rebindBins(spec:Specification, choices:ReadonlyMap<string,string>):Specification {
  const draft=structuredClone(spec);
  function visit(payload?:Payload) {
    if (!payload) return;
    const id=payload.bin_resource_id??payload.resourceId??payload.resource_id;
    const replacement=typeof id==='string'&&choices.get(id.trim());
    if(replacement && (!payload.command_source || ['bin','bin_artifact'].includes(payload.command_source))){
      payload.bin_resource_id=replacement;
      delete payload.resourceId;delete payload.resource_id;
    }
    payload.physical_commands?.forEach(visit);
    payload.conditional_branches?.forEach(branch=>visit(branch.payload));
  }
  draft.steps.forEach(step=>visit(step.payload));
  return draft;
}

export function BinLinks({spec,resources,call,close,apply}:{
  spec:Specification;resources:EditorResources;call:Call;close():void;apply(draft:Specification):void;
}) {
  const rows=useMemo(()=>binLinkRows(spec,resources.bins),[spec,resources.bins]);
  const [known,setKnown]=useState<Set<string>>();
  const [picked,setPicked]=useState(new Map<string,string>());
  const [browse,setBrowse]=useState('');
  useEffect(()=>{
    const request=new AbortController();
    setKnown(undefined);
    readBinStates(rows.filter(r=>!r.local).map(r=>r.id),call,request.signal).then(files=>{
      if(!request.signal.aborted)setKnown(new Set(files.filter(f=>!f.error&&!f.missing).map(f=>f.id)));
    },()=>{if(!request.signal.aborted)setKnown(new Set());});
    return ()=>request.abort();
  },[rows,call]);
  const local=new Map(resources.bins.map(r=>[r.id,r]));
  const pending=rows.filter(r=>!r.local&&!known?.has(r.id));
  const unique=pending.filter(r=>r.candidates.length===1);
  const valid=new Map([...picked].filter(([old,id])=>old!==id && local.has(id)));
  const choose=(id:string,value:string)=>{
    const next=new Map(picked);
    if(value)next.set(id,value);else next.delete(id);
    setPicked(next);
  };
  const loading=resources.loadingBins||!known;
  return <Dialog wide title="关联本机 BIN 指令" close={close} actions={<>
    <button type="button" disabled={loading||!unique.length} onClick={()=>{
      const next=new Map(picked);
      for(const r of unique)if(!valid.has(r.id))next.set(r.id,r.candidates[0].id);
      setPicked(next);
    }}>选中唯一候选（{unique.length}）</button>
    <span className="vt-test-spacer"/>
    <button onClick={close}>取消</button>
    <button className="vt-test-primary" disabled={loading||!valid.size}
      onClick={()=>apply(rebindBins(spec,valid))}>应用关联（{valid.size}）</button>
  </>}>
    <p className="vt-bin-note">同名文件的内容可能不同，请核对路径和指令。应用时只替换已选的 BIN 引用，保留原接口，送审前请核对本机接口和封装。</p>
    {resources.binError && <p role="alert">{resources.binError}</p>}
    <div className="vt-test-toolbar">
      {loading?'正在检查本机指令库…':'共 '+rows.length+' 个 BIN · 原引用可用 '+(rows.length-pending.length)+' 个 · 待关联 '+pending.length+' 个'}
      <span className="vt-test-spacer"/>
      <button onClick={()=>resources.refreshFiles?.(true)} disabled={loading}>刷新指令库</button>
    </div>
    {!loading&&!resources.bins.length&&<p role="status">请在当前型号的遥控页将 BIN 目录或文件加载到工作集，再刷新。</p>}
    <div className="vt-test-table-scroll"><table className="vt-test-table vt-bin-links">
      <thead><tr><th>引用步骤</th><th>原 BIN</th><th>本机指令库</th><th>操作</th></tr></thead>
      <tbody>{rows.map(row=>{
        const chosen=local.get(valid.get(row.id)??'');
        const available=row.local||known?.has(row.id);
        const candidate=!available&&row.candidates.length===1?row.candidates[0]:undefined;
        const target=chosen??row.local??candidate;
        return <tr key={row.id}>
          <td title={row.uses.join('、')}>{row.uses[0]}{row.uses.length>1?' 等 '+row.uses.length+' 步':''}</td>
          <td title={row.id}>{row.path||'单文件引用，需按步骤核对'}</td>
          <td>{chosen?'已选 · ':available?'原引用可用 ':loading?'检查中…':candidate?row.reason+' · ':
            row.candidates.length?'有 '+row.candidates.length+' 个候选，请选择':'未找到同名文件'}
            {target?.label}<small>{target&&pathOf(target.id,(target as CommandOption).path)}</small></td>
          <td>{chosen?<button onClick={()=>choose(row.id,'')}>撤销</button>:
            candidate&&<button disabled={loading} onClick={()=>choose(row.id,candidate.id)}>选用</button>}
            <button disabled={loading||!resources.bins.length} onClick={()=>setBrowse(row.id)}>浏览…</button></td>
        </tr>;
      })}</tbody>
    </table></div>
    {browse&&<CommandBrowser mode="bin" resources={resources} modelId={spec.model_id} value={picked.get(browse)}
      close={()=>setBrowse('')} insert={item=>{choose(browse,item.resourceId);setBrowse('')}}/>}
  </Dialog>;
}
