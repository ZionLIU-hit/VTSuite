import React, {useId, useState} from 'react';
import {Dialog} from './components.js';
import {ExpectationEditor, RowEditor, useCriterionRowEditor, type TelemetryPicker, type CriterionValidator} from './step-editor.js';
import {SecondsField} from './seconds-field.js';
import {GroupOptions, MaxAgeField} from './editor-card.js';
import {
  aiItemOf, boundaryToExpectation, buildPhaseMonitoringTemplate, createTestPhase, describePhaseBoundary,
  describePhaseRuleBinding, duplicatePhaseSubtree, insertTemplateIntoSpecification,
  isInitialPhase, laterPhasesFor, markAiItemReviewed, normalizePhases, phaseDisplayName, readPhaseBindings, stepKinds,
  syncStepsWithPhases, type Json, type PhaseBoundary, type PhaseRuleBinding, type Specification, type StepKind, type TestPhase,
} from './model.js';
import { AiBadge } from './ai-provenance-ui.js';
import type {MonitorRule} from './companion-monitoring.js';

export type TemplateCall = (method: string, args?: Json) => Promise<Json>;
export const phaseOptions = (phases: TestPhase[]) => phases.map(p =>
  <option key={p.phase_id} value={p.phase_id}>{phaseDisplayName(phases,p.phase_id)}</option>);

export function movePhase(spec: Specification, id: string, delta: number) {
  const phases = normalizePhases(spec.phases);
  const focus = phases.find(p => p.phase_id === id);
  const siblings = phases.filter(p => p.parent_phase_id === focus?.parent_phase_id);
  const i = siblings.findIndex(p => p.phase_id === id);
  if (i < 0 || !siblings[i+delta]) return spec;
  const a = phases.indexOf(siblings[i]), b = phases.indexOf(siblings[i+delta]);
  [phases[a], phases[b]] = [phases[b], phases[a]];
  const ordered = normalizePhases(phases);
  return {...spec, phases:ordered, steps:syncStepsWithPhases(spec.steps,ordered)};
}

function Boundary({value, side, parent, definitions, browse, validate, change}:{
  value:PhaseBoundary; side:'enter'|'exit'; parent:boolean; definitions:Json[]; browse?:TelemetryPicker;
  validate?:CriterionValidator; change(value:PhaseBoundary):void;
}) {
  const id=useId(), {editing,edit,leaveRow}=useCriterionRowEditor();
  const enter=side==='enter';
  const group=boundaryToExpectation(value);
  const choices=enter ? [['AFTER_PREVIOUS','轮到本阶段时'],['CONDITION','遥测条件满足时']] :
    [['NEXT_PHASE','下一阶段进入时'],['STEPS_COMPLETED','步骤及子阶段完成后'],['DURATION','持续指定时间'],['CONDITION','遥测条件满足时'],
      parent ? ['PARENT_EXIT','随父阶段结束'] : ['SESSION_END','直到测试结束']];
  return <section className="vt-phase-boundary" data-criterion-group={side} onFocusCapture={leaveRow} onClick={leaveRow}>
    <div className="vt-phase-fields vt-phase-time"><strong>{enter?'进入阶段':'结束阶段'}</strong>
      <select aria-label={enter?'阶段进入方式':'阶段结束方式'} value={value.mode==='IMMEDIATE'?'AFTER_PREVIOUS':value.mode}
        onChange={e=>{const mode=e.target.value as PhaseBoundary['mode'];change({mode,...(mode==='DURATION'?{duration_ms:10000}:mode==='CONDITION'?{atoms:[],logic:'AND',timeout_ms:0}:{})})}}>
        {choices.map(([key,label])=><option key={key} value={key}>{label}</option>)}</select>
      {value.mode==='DURATION' && <SecondsField label="持续" unitAfter minimumMs={1} value={value.duration_ms} onChange={duration_ms=>change({...value,duration_ms})}/>}
      {value.mode==='CONDITION' && <SecondsField label="等待上限" unitAfter minimumMs={0} value={value.timeout_ms} onChange={timeout_ms=>change({...value,timeout_ms})}/>}
      {value.mode==='CONDITION' && <>
        <SecondsField label="连续满足" unitAfter minimumMs={0} value={value.stable_for_ms} onChange={stable_for_ms=>change({...value,stable_for_ms})}/>
        <MaxAgeField value={value.max_age_ms} onChange={max_age_ms=>change({...value,max_age_ms})}/>
        <GroupOptions value={group} timing={false} update={g=>change({...value,logic:g.logic})}/>
      </>}
    </div>
    {value.mode==='CONDITION' && <RowEditor.Provider value={{editing,edit,definitions}}>
      <ExpectationEditor criteriaOnly expectation={group} groupKey={id} definitions={definitions} browse={browse} validate={validate}
        update={g=>change({...value,logic:g.logic,atoms:g.atoms})}/>
      {!group.atoms.length && <small>添加遥测判据。等待上限为 0 表示不限时。</small>}
    </RowEditor.Provider>}
    {value.mode==='NEXT_PHASE' && <small>本段步骤完成后等下一阶段进入，末段随{parent?'父阶段':'测试'}结束。</small>}
  </section>;
}

export function RuleScope({phases,binding,change}:{phases:TestPhase[];binding?:PhaseRuleBinding;change(b?:PhaseRuleBinding):void}) {
  const later=binding?laterPhasesFor(phases,binding.phase_id):[];
  const end=binding?.end_mode==='UNTIL_PHASE_END'?'until/'+binding.until_phase_id:binding?.end_mode;
  return <div className="vt-phase-fields vt-phase-scope vt-phase-time" data-duration={end==='DURATION'||undefined}>
    <label><span>起始阶段</span><select aria-label="起始阶段" title="选择阶段后，从该阶段进入时开始计时。未绑定阶段时，按开始方式判读。" value={binding?.phase_id??''} onChange={e=>{
      const phase_id=e.target.value;
      if(!phase_id)return change(undefined);
      if(binding && (binding.end_mode!=='UNTIL_PHASE_END'||laterPhasesFor(phases,phase_id).some(p=>p.phase_id===binding.until_phase_id))){
        change({...binding,phase_id});
      }else change({phase_id,end_mode:'PHASE_END',start_delay_ms:binding?.start_delay_ms});
    }}>
      <option value="">不绑定阶段</option>{phaseOptions(phases)}</select></label>
    {binding && <>
      <SecondsField label="进入后延迟" minimumMs={0} unitAfter value={binding.start_delay_ms} onChange={start_delay_ms=>change({...binding,start_delay_ms})}/>
      <label className="vt-end-choice"><span>结束方式</span>
        <select aria-label="结束方式" value={end} title={describePhaseRuleBinding(binding,phases)} onChange={e=>{
          const value=e.target.value;
          const start={phase_id:binding.phase_id,start_delay_ms:binding.start_delay_ms};
          if(value.startsWith('until/'))change({...start,end_mode:'UNTIL_PHASE_END',until_phase_id:value.slice(6)});
          else if(value==='DURATION')change({...start,end_mode:'DURATION',duration_ms:binding.duration_ms??10000});
          else if(value==='CONDITION'||value==='PHASE_END'||value==='SESSION_END')change({...start,end_mode:value});
        }}>
          <option value="PHASE_END">本阶段结束</option>
          <option value="DURATION">持续指定时间</option>
          <option value="CONDITION">条件满足或本阶段结束</option>
          <option value="SESSION_END">测试结束</option>
          {binding.end_mode==='UNTIL_PHASE_END'&&!later.some(p=>p.phase_id===binding.until_phase_id)&&<option value={end} disabled>请重新选择结束阶段</option>}
          {!!later.length&&<optgroup label="后续阶段结束">{later.map(p=><option key={p.phase_id} value={'until/'+p.phase_id}>至{phaseDisplayName(phases,p.phase_id)}结束</option>)}</optgroup>}
        </select>
      </label>
      {binding.end_mode==='DURATION'&&<SecondsField label="持续" unitAfter minimumMs={1} value={binding.duration_ms} onChange={duration_ms=>change({...binding,duration_ms})}/>}
    </>}
  </div>;
}

export function PhaseEditor({phase,spec,update,select,definitions,browse,validate,addRule,addStep,saveTemplate,reference}:{
  phase:TestPhase;spec:Specification;update(s:Specification):void;select(id:string):void;definitions:Json[];
  browse?:TelemetryPicker;validate?:CriterionValidator;addRule(id:string):void;addStep(id:string,kind:StepKind):void;saveTemplate(id:string):void;reference(id:string):void;
}) {
  const phases=spec.phases??[], initial=isInitialPhase(phase), id=phase.phase_id;
  const peers=phases.filter(p=>p.parent_phase_id===phase.parent_phase_id);
  const index=peers.findIndex(p=>p.phase_id===id);
  const patch=(delta:Partial<TestPhase>)=>{
    const next=phases.map(p=>p.phase_id===id?{...p,...delta}:p);
    update(markAiItemReviewed({...spec,phases:next,steps:syncStepsWithPhases(spec.steps,next),...(initial && 'description' in delta ? {initial_state_note:delta.description} : {})}, id, true));
  };
  const inUse=spec.steps.some(s=>s.phase_id===id)||phases.some(p=>p.parent_phase_id===id)||
    Object.values(readPhaseBindings(spec.monitoring_snapshot)).some(b=>b.phase_id===id||b.until_phase_id===id);
  const unassigned=spec.steps.filter(s=>!s.phase_id);
  return <section className="vt-test-inspector vt-phase-editor">
    <header><strong>{phase.parent_phase_id?'子阶段设置':'阶段设置'}</strong>
      <button disabled={index<=0} onClick={()=>update(movePhase(spec,id,-1))}>上移</button>
        <button disabled={index===peers.length-1} onClick={()=>update(movePhase(spec,id,1))}>下移</button>
        <button onClick={()=>{const copy=duplicatePhaseSubtree(spec,id);if(copy){update(copy.specification);select(copy.newPhaseId)}}}>复制阶段</button>
        <button onClick={()=>saveTemplate(id)}>另存为判读模板</button>
        <button title={inUse?'先移走步骤、监视和子阶段，解除跨阶段引用':'删除空阶段'} disabled={inUse} onClick={()=>{update({...spec,phases:phases.filter(p=>p.phase_id!==id),...(initial?{initial_state_note:undefined}:{})});select('')}}>删除</button>
    </header>
    <div className="vt-test-inspector-body">
      <label className="vt-phase-name"><span>阶段名称</span><input value={phase.name} onChange={e=>patch({name:e.target.value})}/></label>
      <label className="vt-phase-name"><span>阶段说明</span>
        <input type="text" title={phase.description??(initial?spec.initial_state_note:'')} value={phase.description??(initial?spec.initial_state_note:'')??''}
          placeholder="描述这一阶段要完成的动作和预期状态"
          onChange={e=>patch({description:e.target.value})}/></label>
      {(['enter','exit'] as const).map(side=><Boundary key={side} side={side} parent={!!phase.parent_phase_id}
          value={phase[side]??{mode:side==='enter'?'AFTER_PREVIOUS':initial?'STEPS_COMPLETED':'NEXT_PHASE'}} change={v=>patch({[side]:v})}
          definitions={definitions} browse={browse} validate={validate}/>)}
      <div className="vt-phase-add"><strong>顺序步骤</strong><span>按序推进，判读通过后继续</span>
        <div><button onClick={()=>addStep(id,'COMMAND')}>＋ 发令</button><button onClick={()=>addStep(id,'VERDICT')}>＋ 单步判读</button><button onClick={()=>addStep(id,'TEXT')}>＋ 说明</button></div>
        {!!unassigned.length&&<details><summary>从未分阶段的步骤中移入（{unassigned.length}）</summary>
          {unassigned.map(s=><button key={s.step_id} onClick={()=>update({...spec,steps:syncStepsWithPhases(spec.steps.map(row=>row===s?{...row,phase_id:id}:row),phases)})}>{s.sequence}. {s.step_name||stepKinds[s.step_kind]}</button>)}</details>}
      </div>
      <div className="vt-phase-add"><strong>阶段监视</strong><span>与步骤同时判读，可指定持续时间或后续结束阶段</span>
        <div><button onClick={()=>addRule(id)}>＋ 监视规则</button><button onClick={()=>reference(id)}>引用准则…</button>
          <button onClick={()=>{const next=createTestPhase(phases,{parentPhaseId:id});update({...spec,phases:next.phases});select(next.phase.phase_id)}}>＋ 子阶段</button></div>
      </div>
    </div>
  </section>;
}

export function PhaseOutline({spec, rules, focus, stepId, ruleId, end, endLabel, onlyAi, pick, selectStep, selectRule, selectEnd, update, addRule, templates}:{
  spec:Specification;rules:MonitorRule[];focus:string;stepId:string;ruleId:string;end:boolean;endLabel:string;onlyAi?:boolean;
  pick(id:string):void;selectStep(id:string):void;selectRule(id:string):void;selectEnd():void;update(s:Specification):void;
  addRule(id:string):void;templates():void;
}) {
  const phases=spec.phases??[];
  const bindings=readPhaseBindings(spec.monitoring_snapshot);
  const tree=React.useRef<HTMLDivElement>(null);
  const [fold,setFold]=useState<Set<string>>(new Set());
  const [menu,setMenu]=useState<{x:number;y:number}>();
  React.useEffect(()=>{
    if(!menu)return;
    const close=()=>setMenu(undefined);
    window.addEventListener("pointerdown",close);
    window.addEventListener("blur",close);
    return()=>{window.removeEventListener("pointerdown",close);window.removeEventListener("blur",close)};
  },[menu]);
  React.useLayoutEffect(()=>{
    const parent=phases.find(p=>p.phase_id===focus)?.parent_phase_id;
    if(parent && fold.has('phase/'+parent))setFold(prev=>{const next=new Set(prev);next.delete('phase/'+parent);return next});
    const active=tree.current?.querySelector('.vt-phase-tree .vt-phase-head[data-current=true],.vt-phase-tree [aria-current]');
    active?.scrollIntoView({block:'nearest'});
  },[focus,stepId,ruleId]);
  const block=(id:string,title:string,subtitle:string,number:string,kind='phase'):React.ReactNode=>{
    const allRows=spec.steps.filter(s=>kind!=='global'&&(s.phase_id??'')===id);
    const allWatches=rules.filter(r=>kind==='global'?!bindings[r.id]:!!id&&bindings[r.id]?.phase_id===id);
    const rows=onlyAi?allRows.filter(s=>!!aiItemOf(spec,s.step_id)):allRows;
    const watches=onlyAi?allWatches.filter(r=>!!aiItemOf(spec,r.id)):allWatches;
    const children=phases.filter(p=>p.parent_phase_id===id);
    const phaseAi=kind==='phase'&&id?aiItemOf(spec,id):undefined;
    const childNodes=children.map((p,i)=>phaseBlock(p,number+'.'+(i+1))).filter(Boolean);
    if (onlyAi && !phaseAi && !rows.length && !watches.length && !childNodes.length) return null;
    const key=kind+'/'+id;
    const toggle=()=>setFold(old=>{const n=new Set(old);if(n.has(key))n.delete(key);else n.add(key);return n});
    const open=()=>{
      if(kind!=='phase')return toggle();
      if(fold.has(key))toggle();
      pick(id);
    };
    const hint=[title,subtitle,rows.length?rows.length+' 个步骤':'',watches.length?watches.length+' 条监视':''].filter(Boolean).join(' · ');
    return <div key={key} className="vt-phase-block" data-kind={kind}>
      <div className="vt-phase-head" data-current={!!id&&id===focus} data-ai-row={phaseAi ? (phaseAi.reviewed ? 'reviewed' : phaseAi.blocking ? 'blocking' : 'unreviewed') : undefined} title={hint}>
        <button className="vt-fold-slot" aria-label={(fold.has(key)?'展开':'折叠')+title} aria-expanded={!fold.has(key)} onClick={toggle}>
          <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true"><path d="M3 4.5 6 7.5 9 4.5" fill="none" stroke="currentColor" strokeWidth="1.5"/></svg>
        </button>
        <button className="vt-phase-title" onClick={open} title={hint}>{kind==='global'?<b className="vt-parallel" aria-hidden="true">∥</b>:number&&<b>{number}</b>}<strong>{title}</strong><AiBadge item={phaseAi} compact/></button>
        {kind==='global'&&<button className="vt-watch-add" title="新增全程判读规则" aria-label="新增全程监视" onClick={()=>{if(fold.has(key))toggle();addRule('')}}>＋</button>}
      </div>
      {!fold.has(key)&&<div className="vt-phase-lines">
        {rows.map(s=>{const ai=aiItemOf(spec,s.step_id); return <button key={s.step_id} data-insert-index={s.sequence-1} className="vt-phase-row" aria-current={s.step_id===stepId?'step':undefined}
          data-ai-row={ai ? (ai.reviewed ? 'reviewed' : ai.blocking ? 'blocking' : 'unreviewed') : undefined}
          title={['第 '+s.sequence+' 步',s.step_name||'未命名步骤',s.description].filter(Boolean).join(' · ')}
          onClick={()=>selectStep(s.step_id)}><span className="vt-outline-name">{s.step_name||'未命名步骤'}</span><AiBadge item={ai} compact/><small>{s.step_kind==='VERDICT'?'单步判读':stepKinds[s.step_kind]}</small></button>;})}
        {watches.map(r=>{const ai=aiItemOf(spec,r.id); return <button key={r.id} className="vt-phase-row vt-phase-watch" aria-current={r.id===ruleId?'true':undefined}
          data-ai-row={ai ? (ai.reviewed ? 'reviewed' : ai.blocking ? 'blocking' : 'unreviewed') : undefined}
          onClick={()=>selectRule(r.id)} title={[r.name,describePhaseRuleBinding(bindings[r.id],phases),r.summary].filter(Boolean).join(' · ')}>
          <span className="vt-outline-name">{r.name||'未命名监视'}</span><AiBadge item={ai} compact/><small>{r.enabled?'监视':'已停用'}</small></button>;})}
        {childNodes}
      </div>}
    </div>
  };
  const phaseBlock=(p:TestPhase,number:string)=>block(p.phase_id,p.name,
    [describePhaseBoundary(p.enter,'enter',isInitialPhase(p)),describePhaseBoundary(p.exit,'exit',isInitialPhase(p)),p.description].filter(Boolean).join(' · '),number);
  const roots=phases.filter(p=>!p.parent_phase_id);
  const showFree=!roots.length||spec.steps.some(s=>!s.phase_id);
  const addNewPhase=()=>{const n=createTestPhase(phases);update({...spec,phases:n.phases});pick(n.phase.phase_id)};
  const toggleAll=()=>setFold(fold.size?new Set():new Set(["global/","free/",...phases.map(p=>"phase/"+p.phase_id)]));
  const openMenuAt=(x:number,y:number)=>setMenu({x:Math.min(x,window.innerWidth-160),y:Math.min(y,window.innerHeight-140)});
  return <>
    <div className="vt-phase-tree" ref={tree} onContextMenu={e=>{e.preventDefault();openMenuAt(e.clientX,e.clientY);}}>
      {block('','全程判读','与各阶段并行，按每条规则的起止条件判读，不占阶段编号','','global')}
      {roots.map((p,i)=>phaseBlock(p,String(i+1)))}
      {showFree&&block('',roots.length?'未分阶段的步骤':'顺序步骤','可先编写，再移入阶段','','free')}
    </div>
    {menu&&<div className="vt-phase-context-menu" role="menu" style={{left:menu.x,top:menu.y}} onPointerDown={e=>e.stopPropagation()}>
      <button type="button" role="menuitem" onClick={()=>{setMenu(undefined);addNewPhase();}}>＋ 新建阶段</button>
      <button type="button" role="menuitem" onClick={()=>{setMenu(undefined);templates();}}>判读模板…</button>
      <button type="button" role="menuitem" onClick={()=>{setMenu(undefined);toggleAll();}}>{fold.size?"展开全部":"折叠全部"}</button>
    </div>}
    <div className="vt-phase-end-wrap">
      <button type="button" className="vt-end-row" aria-current={end?"step":undefined}
        data-ai-row={aiItemOf(spec,"end_strategy") ? (aiItemOf(spec,"end_strategy")?.reviewed ? "reviewed" : aiItemOf(spec,"end_strategy")?.blocking ? "blocking" : "unreviewed") : undefined}
        onClick={selectEnd} title={endLabel}><strong>结束条件</strong><AiBadge item={aiItemOf(spec,"end_strategy")} compact/></button>
      <button type="button" className="vt-phase-more-btn" title="右键阶段树或点击此处：新建阶段 / 判读模板" aria-label="阶段操作菜单"
        onClick={e=>{const r=e.currentTarget.getBoundingClientRect();openMenuAt(r.left,r.top-108);}}>⋯</button>
    </div>
  </>;
}

export function PhaseTemplates({spec,focus,call,close,insert}:{spec:Specification;focus:string;call:TemplateCall;close():void;insert(spec:Specification,id:string):void}) {
  const [name,setName]=useState(spec.phases?.find(p=>p.phase_id===focus)?.name??spec.name);
  const [scope,setScope]=useState(focus);
  const [list,setList]=useState<Json[]>([]);
  const [error,setError]=useState('');
  const [busy,setBusy]=useState(false);
  React.useEffect(()=>{let live=true;call('test.phaseTemplate.list').then(r=>{if(live)setList(r.templates as Json[])},e=>{if(live)setError(e.message)});return()=>{live=false}},[call]);
  return <Dialog title="型号判读模板" close={close} actions={<button onClick={close}>关闭</button>}>
    <div className="vt-phase-templates"><strong>保存为模板</strong>
      <div className="vt-phase-fields"><select aria-label="模板范围" value={scope} onChange={e=>setScope(e.target.value)}><option value="">全部判读</option>{phaseOptions(spec.phases??[])}</select>
        <input aria-label="模板名称" value={name} onChange={e=>setName(e.target.value)}/>
        <button disabled={busy||!name.trim()} onClick={async()=>{setBusy(true);setError('');try{
          const template=buildPhaseMonitoringTemplate(spec,{phaseId:scope||undefined,name});
          const r=await call('test.phaseTemplate.save',{template});setList([r.template as Json,...list]);
        }catch(e){setError((e as Error).message)}finally{setBusy(false)}}}>另存为模板</button></div>
      <small>保存阶段条件和判读规则，不含发令步骤。单阶段模板若未包含跨段终点，将改为随本阶段结束。</small>
      {error&&<p role="alert">{error}</p>}<strong>从模板插入</strong>
      {!list.length&&<p>当前型号暂无判读模板。</p>}
      {list.map(t=><div className="vt-phase-fields" key={String(t.templateId)}><span>{String(t.name)}</span>
        <button disabled={busy} onClick={()=>{const result=insertTemplateIntoSpecification(spec,t);insert(result.specification,result.insertedPhaseIds[0]??'')}}>插入副本</button></div>)}
    </div>
  </Dialog>;
}
