import { useSearchHighlight, ClearSearch } from '../../vtsuite-library-ui/src/search-highlight.js';
import { createSearchMatcher } from '../../vtsuite-library/src/search/matcher.js';
import React,{useEffect,useState} from 'react';
import {Modal} from './editor.js';
import {newProfile,criteriaSummary,intervalSummary,type Json} from './model.js';
import type {MonitorController,MonitorState} from './controller.js';
export function TemplateInsert({controller:c,state:s,definitions,onClose}:{controller:MonitorController;state:MonitorState;definitions:Json[];onClose():void}){
 const [ids,setIds]=useState<string[]>([]),[query,setQuery]=useState(''),[tab,setTab]=useState('rules'),[preview,setPreview]=useState<Json>(),[error,setError]=useState(''),[loading,setLoading]=useState(false);
 const matches=createSearchMatcher(query);
 const highlight=useSearchHighlight(query);
 const selected=s.templates.filter(t=>ids.includes(t.templateId));
 useEffect(()=>{let cancelled=false;setPreview(undefined);setError('');if(!ids.length){setLoading(false);return;}setLoading(true);const seed=newProfile();seed.groups=[];
 void c.request('template.compose',{profile:seed,templateIds:s.templates.filter(t=>ids.includes(t.templateId)).map(t=>t.templateId)}).then(r=>{if(!cancelled)setPreview(r.profile);}).catch(e=>{if(!cancelled)setError(String(e));}).finally(()=>{if(!cancelled)setLoading(false);});return()=>{cancelled=true;};},[ids.join('|')]);
 const groups=preview?.groups??[],rules=groups.flatMap((g:Json)=>g.rules),unresolved=preview?.metadata?.unresolved_telemetry??[];
 const references=new Map<string,string>();for(const rule of rules)for(const group of [rule.assertion,rule.judgement_interval.start,rule.judgement_interval.end])for(const criterion of group.criteria??[])for(const id of criterion.calculation?.telemetry_ids??[criterion.telemetry_id])if(id)references.set(id,definitions.find(d=>d.id===id)?.name??criterion.telemetry_name??'');
 return <Modal wide title="插入监视模板" onClose={onClose} footer={<><button onClick={onClose}>取消</button><button disabled={!ids.length||loading||!!error||!!s.busy} onClick={()=>void c.run('插入模板',async()=>{const r=await c.request('template.compose',{profile:s.editor!.profile,templateIds:selected.map(t=>t.templateId)});c.edit({profile:r.profile,dirty:true});onClose();})}>插入当前准则</button></>}>
 <div className="vtsm-fields"><input style={{flex:1}} aria-label="搜索模板名称或文件夹" placeholder="搜索模板名称或文件夹" value={query} onChange={e=>setQuery(e.target.value)}/>
 <ClearSearch value={query} onClear={()=>setQuery('')}/></div>
 <div className="vtsm-template-insert"><div>{s.templates.filter(t=>matches([t.name,t.folder])).map(t=><label key={t.templateId}><input type="checkbox" checked={ids.includes(t.templateId)} onChange={e=>setIds(e.target.checked?[...ids,t.templateId]:ids.filter(id=>id!==t.templateId))}/><span>{highlight(t.name)}{t.folder && <> · {highlight(t.folder)}</>}</span></label>)}</div><section><div role="tablist"><button role="tab" aria-selected={tab==='rules'} onClick={()=>setTab('rules')}>规则预览</button><button role="tab" aria-selected={tab==='telemetry'} onClick={()=>setTab('telemetry')}>涉及遥测</button></div>{loading?<p>正在解析模板及遥测引用…</p>:tab==='rules'?groups.map((g:Json)=><details open key={g.group_id}><summary>{g.name} · {g.rules.length} 条规则</summary>{g.rules.map((r:Json)=><details open key={r.rule_id}><summary>{r.name} · {intervalSummary(r)}</summary>{[['开始条件',r.judgement_interval.start],['结束条件',r.judgement_interval.end],['判读内容',r.assertion]].map(([title,group])=><section key={String(title)}>{(group as Json).criteria?.length>0&&<><strong>{String(title)} ({(group as Json).logic})</strong>{(group as Json).criteria.map((criterion:Json)=><p key={criterion.criterion_id}>{criteriaSummary(criterion)}<small>{unresolved.find((v:Json)=>v.criterion_id===criterion.criterion_id)?.issue??'已解析'}</small></p>)}</>}</section>)}</details>)}</details>):<table><thead><tr><th>遥测 ID</th><th>名称</th></tr></thead><tbody>{[...references].map(([id,name])=><tr key={id}><td>{id}</td><td>{name}</td></tr>)}</tbody></table>}</section></div>
 {error&&<p role="alert">{error}</p>}<p>{ids.length?`将按列表顺序插入 ${ids.length} 个模板、${groups.length} 个分组、${rules.length} 条规则；${unresolved.length} 项引用未解析。`:'请勾选需要插入的模板，可同时勾选多个。'}</p><p>仅追加分组和规则；当前准则名称、协议绑定及无更新提醒设置保持当前值。</p>
 </Modal>;
}
