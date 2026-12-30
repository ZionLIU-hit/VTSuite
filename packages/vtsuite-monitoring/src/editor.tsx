import { useTelemetrySearch } from '../../vtsuite-library-ui/src/telemetry-search.js';
import {RuleTree} from './rule-tree.js';
import {calculationExpression,criterionView,variableName,WithId} from './criterion-view.js';
import {counterChoice,modeForChoice} from './counter.js';
import {PlotEditor} from './plot-editor.js';
import {moveRules,ungrouped,ungroupedId,plotVariables,plotReport,persistableProfile} from './model.js';
import { useSearchHighlight, ClearSearch } from '../../vtsuite-library-ui/src/search-highlight.js';
import { criterionTelemetryOptions, telemetryOptionId, telemetryOptionText } from '../../vtsuite-library-ui/src/telemetry-options.js';
import { ReportSettings } from '../../vtsuite-library-ui/src/judgement-output.js';
import React,{useEffect,useRef,useState,useContext} from 'react';
import { MonitorController,type MonitorState } from './controller.js';
import {comparisonParts,copy,uid,newRule,newCriterion,independent,modes,methods,operations,intervalSummary,changeMode,inlineCriterion,normalizeCriterion,switchOperand,isDiscrete,selectionBasket,type Json} from './model.js';
export const DialogErrorContext=React.createContext('');
export function Modal({title,headerAction,children,footer,onClose,wide=false,variant=''}:{title:string;headerAction?:React.ReactNode;children:React.ReactNode;footer?:React.ReactNode;onClose():void;wide?:boolean;variant?:'criterion'|'rule-dialog'|'profile-dialog'|''}){
 const error=useContext(DialogErrorContext);const ref=useRef<HTMLDialogElement>(null);useEffect(()=>{ref.current?.showModal();return()=>ref.current?.close();},[]);
 return <dialog ref={ref} className={'vtsm-dialog '+variant+' '+(wide?'wide':'')+(['容差','高级设置'].includes(title)?' compact':title.includes('条件')?' boundary':'')} aria-label={title} onCancel={e=>{e.preventDefault();onClose();}}><header><strong>{title}</strong>{headerAction}<button onClick={onClose} aria-label={'关闭'+title}>×</button></header><div className="vtsm-dialog-body">{error&&<p className="vtsm-error" role="alert">{error}</p>}{children}</div>{footer&&<footer>{footer}</footer>}</dialog>;
}
export function Choice({label,value,items,onChange,disabled=false,disabledItems=[]}:{label:string;value:string;items:string[][];onChange(v:string):void;disabled?:boolean;disabledItems?:string[]}){return <label>{label}<select aria-label={label} value={value} disabled={disabled} onChange={e=>onChange(e.target.value)}>{items.map(([key,text])=><option key={key} value={key} disabled={disabledItems.includes(key)}>{text}</option>)}</select></label>;}
function Seconds({label,value,onChange,optional=false}:{label:string;value?:number;onChange(v:number|undefined):void;optional?:boolean}){
 const [enabled,setEnabled]=useState(value!==undefined&&value>0),remembered=useRef(value??1000);
 return <label className="vtsm-seconds">{optional&&<input type="checkbox" aria-label={'启用'+label} checked={enabled} onChange={e=>{if(!e.target.checked&&value!==undefined)remembered.current=value;setEnabled(e.target.checked);onChange(e.target.checked?remembered.current:undefined);}}/>}<span>{label}</span><input type="number" aria-label={label} min={label==='时长'||label==='数据有效期'?0.001:0} step={0.001} required disabled={optional&&!enabled} value={Number.isFinite(value??0)?(value??0)/1000:''} onChange={e=>{const n=e.target.value===''?NaN:Number(e.target.value)*1000;remembered.current=n;onChange(n);}}/><span>s</span></label>;
}
function InlineExpression({row, view, index, definitions}: {row:Json;definitions:Json[];view:ReturnType<typeof criterionView>;index:number}) {
 const {name,detail,summary}=view;
 const raw=row.value_source==='RAW'||row.op==='counter_increment';
 const subject=row.calculation?calculationExpression(row.calculation,definitions):name;
 const {operator,threshold}=comparisonParts(row);
 if(row.calculation){
  const expression=subject+' '+operator+' '+threshold;
  return <><span>{index+1}</span><span className="vt-formula-label">公式</span>
    <span className="vt-formula-expression" title={expression+' · '+row.calculation.telemetry_ids.join(', ')}>{expression}</span></>;
 }
 const special=row.content_type==='CHANGE_EVENT'||row.op==='counter_increment'||row.op==='counter_delta'||!operator;
 return <>
  <span>{index+1}</span><span title={detail?subject+' · '+detail:subject}>{subject}</span>
  <span>{raw?'原码':row.op?.startsWith('enum_')?'对查':'工程值'}</span>
  {special?<span className="vt-special-expression" title={summary}>{summary.startsWith(subject+' ')?summary.slice(subject.length+1):summary}</span>
   :<><span>{operator}</span><span title={threshold}>{threshold}</span></>}
 </>;
}
export function CriteriaTable({title,value,onChange,onEdit,record=false,definitions=[],inline,addTools}:{addTools?:React.ReactNode;inline?:React.ReactNode;title:string;value:Json;onChange(v:Json):void;onEdit(index:number):void;record?:boolean;definitions?:Json[]}){
 const [selected,setSelected]=useState(-1);useEffect(()=>{if(selected>=value.criteria.length)setSelected(-1);},[value.criteria.length,selected]);
 const move=(delta:number)=>{const list=[...value.criteria];if(selected+delta<0||selected+delta>=list.length)return;[list[selected],list[selected+delta]]=[list[selected+delta],list[selected]];onChange({...value,criteria:list});setSelected(selected+delta);};
 return <section className="vtsm-criteria-block">
  <header>
   <strong>{title}</strong><span>{value.criteria.length} 项</span>
   {!record&&<Choice label="组合逻辑" value={value.logic} items={[["AND","全部满足（AND）"],["OR","任一满足（OR）"]]} onChange={logic=>onChange({...value,logic})}/>}
   {!inline&&<div className="vtsm-table-actions">
    <button disabled={selected<0||!value.criteria[selected]} onClick={()=>onEdit(selected)}>编辑</button>
    <button disabled={selected<0} onClick={()=>onChange({...value,criteria:[...value.criteria,independent(value.criteria[selected])]})}>复制</button>
    <button disabled={selected<=0} onClick={()=>move(-1)}>上移</button>
    <button disabled={selected<0||selected===value.criteria.length-1} onClick={()=>move(1)}>下移</button>
    <button disabled={selected<0} onClick={()=>{onChange({...value,criteria:value.criteria.filter((_:Json,i:number)=>i!==selected)});setSelected(-1);}}>删除</button>
    <span aria-hidden="true" className="vtsm-actions-divider"/>
    <button className="vtsm-add-criterion" onClick={()=>onEdit(-1)}>+ 新增判据</button>
   </div>}
  </header>
  <div className="vtsm-criteria-scroll">
   {inline ?? (!value.criteria.length ? <div className="vtsm-criteria-empty-box" data-label="遥测变量">暂无判据，点击右上角「+ 新增判据」添加</div> : <>
    <div className="vtsm-criteria-grid-head" aria-hidden="true"><span>遥测变量</span><span>{record?'变化记录':'判据'}</span></div>
    <div className="vtsm-criteria-grid" role="listbox" aria-label={title+'列表'}>
     {value.criteria.map((c:Json,index:number)=>{
      const {name,detail,summary}=criterionView(c,definitions);
      return <div key={c.criterion_id} role="option" aria-selected={selected===index}
       className={'vtsm-criteria-card'+(selected===index?' selected':'')}
       onClick={()=>setSelected(index)} onDoubleClick={()=>onEdit(index)}>
       <span className="vtsm-criteria-card-idx">{index+1}</span>
       <span className="vtsm-criteria-card-name" title={detail?name+' · '+detail:name}><WithId text={name} detail={detail}/></span>
       <span className="vtsm-criteria-card-expr" title={record?'记录实际变化':summary}>{record?'记录实际变化':summary}</span>
      </div>;
     })}
    </div>
   </>)}
  </div>
  {addTools}
 </section>;
}
export interface Picker {readonly manual?:boolean;readonly remote?:boolean;definitions():Json[];browse(max:number,ids:string[],done:(defs:Json[]|null)=>void,title?:string):void;}
export interface SingleRuleActions {
  schedule?:React.ReactNode;
  phaseBound?:boolean;
  nameRef?: React.Ref<HTMLInputElement>;
  onSaveDraft():void;
}
export function ProfileEditor({controller:c,state:s,picker,single}:{controller:MonitorController;state:MonitorState;picker:Picker;single?:SingleRuleActions}){
 const root=useRef<HTMLDivElement>(null);
 const e=s.editor!,p=e.profile;const groupName=useRef<HTMLInputElement>(null);
 const group=p.groups.find((g:Json)=>g.group_id===e.selected||g.rules.some((r:Json)=>r.rule_id===e.selected)),rule=group?.rules.find((r:Json)=>r.rule_id===e.selected);
 const updateRule=(fn:(r:Json)=>void)=>c.modify(profile=>{const r=profile.groups.flatMap((g:Json)=>g.rules).find((r:Json)=>r.rule_id===e.selected);if(r)fn(r);});
 const [editing,setEditing]=useState<{which:string;index:number}>();
 const plot = rule?.judgement_interval?.requirement === 'PLOT_ONLY';
 const compare = !plot && rule?.judgement_interval?.requirement !== 'RECORD_CHANGES';
 const setMode = (mode:string, ids:string[] = [e.selected]) => {
  try {
   c.modify(profile => {
    for (const g of profile.groups) for (const r of g.rules)
     if (ids.includes(r.rule_id)) Object.assign(r,changeMode(r,mode));
   });
   setEditing(undefined);c.patch({error:''});
  } catch (error) { c.patch({error:error instanceof Error ? error.message : String(error)}); }
 };
 const browsePlots = () => {
  const modelId = s.modelId;
  c.patch({browsing:true,error:''});
  picker.browse(0,rule.assertion.criteria.map((item:Json)=>item.telemetry_id),defs=>{
   c.patch({browsing:false},modelId);
   const live = c.getSnapshot();
   if (!defs || live.modelId !== modelId || !live.editor || live.editor.selected !== e.selected || live.editor.profile !== e.profile) return;
   try {
    const criteria = plotVariables(defs,rule.assertion.criteria);
    updateRule(r => { r.assertion.criteria = criteria; r.report = plotReport(r.report,criteria); });
   } catch (error) { c.patch({error:error instanceof Error ? error.message : String(error)}); }
  },'选择绘图变量');
 };
 const close=()=>e.dirty?c.patch({dialog:{kind:'close-editor'}}):c.patch({editor:undefined});
 useEffect(()=>{const key=(event:KeyboardEvent)=>{if((event.ctrlKey||event.metaKey)&&event.key.toLowerCase()==='s'){if(single&&(!root.current?.contains(event.target as Node)||document.querySelector('dialog[open]')))return;if(e.criterion||e.boundary||s.dialog||s.browsing){event.preventDefault();return;}event.preventDefault();if(single)single.onSaveDraft();else void c.save();}};window.addEventListener('keydown',key);return()=>window.removeEventListener('keydown',key);},[e,s.dialog,s.browsing,single]);
 const criterion=(index:number,which='assertion')=>{c.patch({error:''});const table=which==='assertion'?rule.assertion:e.boundary.value;c.edit({criterion:{index,which,value:copy(table.criteria[index]??newCriterion()),ruleId:rule.rule_id}});};
 const treeAction=(action:string,arg?:string,confirmed=false)=>{
  if((action==='rule'||action==='ungroupedRule')&&!picker.remote&&!picker.definitions().length){c.patch({error:'请先加载遥测协议，再新增规则。'});return;}
  if((action==='mode'||action==='interval')&&!confirmed){c.patch({dialog:{kind:'confirm',title:'批量设置规则',message:'将所选规则的'+(action==='mode'?'判读模式':'判读区间')+'统一修改，继续吗？',action:()=>treeAction(action,arg,true)}});return;}
  if(action==='mode')return setMode(arg!,e.selection?.length ? e.selection : [e.selected]);
  if(action==='merge'){
    const selected=p.groups.flatMap((g:Json)=>g.rules.filter((r:Json)=>(e.selection??[]).includes(r.rule_id)).map((r:Json)=>({group:g.group_id,rule:r})));
    if(selected.some((item:Json)=>item.rule.judgement_interval.requirement==='PLOT_ONLY')){
      c.patch({error:'仅绘图规则请通过“浏览选取绘图变量”添加多项遥测。'});return;
    }
    if(new Set(selected.map((v:Json)=>v.group)).size>1){c.patch({error:'只能合并同一规则分组中的规则。请先把规则移到同一分组。'});return;}
    const settings=(r:Json)=>JSON.stringify([r.enabled,r.severity,r.alarm_action,r.alarm_direction,r.judgement_interval,r.timing]);
    if(!confirmed&&selected.some((v:Json)=>settings(v.rule)!==settings(selected[0].rule))){c.patch({dialog:{kind:'confirm',title:'合并规则',message:'所选规则的模式、区间或告警设置不同。合并后保留第一条规则的设置，其余规则只追加判读内容。继续吗？',action:()=>treeAction(action,arg,true)}});return;}
  }
  if(action==='delete'&&!confirmed){c.patch({dialog:{kind:'confirm',title:'删除规则或分组',message:!rule&&group.rules.length?`删除分组“${group.name}”及其中的 ${group.rules.length} 条规则？`:`删除“${rule?.name??group?.name}”？`,action:()=>treeAction(action,arg,true)}});return;}
  c.modify(profile=>{
  const g=profile.groups.find((g:Json)=>g.group_id===group?.group_id),r=g?.rules.find((r:Json)=>r.rule_id===rule?.rule_id);
  if(action==='group'){
   const names=new Set(profile.groups.map((g:Json)=>g.name));let name='新分组';
   for(let n=2;names.has(name);n++)name='新分组 '+n;
   const next={group_id:uid('group'),name,rules:[]};
   profile.groups.push(next);c.edit({selected:next.group_id,selection:[]});
   requestAnimationFrame(()=>groupName.current?.select());
  }
  if(action==='rule'||action==='ungroupedRule'){
   const target=action==='rule'&&g?g:ungrouped(profile);
   const next=newRule();target.rules.push(next);c.edit({selected:next.rule_id,selection:[]});
  }
  if(action==='copy'&&g){const next=independent(r??g);next.name+=' 副本';(r?g.rules:profile.groups).push(next);c.edit({selected:next.rule_id??next.group_id,selection:[]});}
  if(action==='delete'&&g){if(r)g.rules=g.rules.filter((v:Json)=>v.rule_id!==r.rule_id);else profile.groups=profile.groups.filter((v:Json)=>v.group_id!==g.group_id);c.edit({selected:r?g.group_id:profile.groups[0]?.group_id,selection:[]});}
  if((action==='up'||action==='down')&&g){const list=r?g.rules:profile.groups,index=list.indexOf(r??g),next=index+(action==='up'?-1:1);if(next>=0&&next<list.length)[list[index],list[next]]=[list[next],list[index]];}
  if(action==='move'&&r&&arg)moveRules(profile,e.selection?.length?e.selection:[r.rule_id],arg);
  const selected=profile.groups.flatMap((g:Json)=>g.rules).filter((r:Json)=>(e.selection?.length?e.selection:[e.selected]).includes(r.rule_id));
  if(action==='interval')for(const r of selected){if(arg==='COPY_FIRST'){const mode=r.judgement_interval.requirement;r.judgement_interval=copy(selected[0].judgement_interval);r.judgement_interval.requirement=mode;}else{r.judgement_interval.start.type=arg==='FULL'?'IMMEDIATE':'CONDITION';r.judgement_interval.end.type=arg==='FULL'?'SESSION_END':'START_FALSE';}}
  if(action==='merge'&&selected.length>1){selected[0].assertion.criteria=selected.flatMap((r:Json)=>r.assertion.criteria.map(independent));selected[0].assertion.logic='AND';for(const g of profile.groups)g.rules=g.rules.filter((r:Json)=>!selected.slice(1).includes(r));c.edit({selected:selected[0].rule_id,selection:[]});}
 });};
 const openBoundary=(which:string)=>c.edit({boundary:{which,value:copy(rule.judgement_interval[which])}});
 const inlineGroup=(r:Json,which:string)=>which==='assertion'?r.assertion:r.judgement_interval[which];
 const editInline=(which:string,index:number,calculated=false)=>{
  c.patch({error:''});
  if(index<0){
   index=inlineGroup(rule,which).criteria.length;
   const row=newCriterion();
   if(calculated)row.calculation={method:'DIFFERENCE',telemetry_ids:[]};
   updateRule(r=>inlineGroup(r,which).criteria.push({...row,_editingCondition:true}));
  }
  setEditing({which,index});
 };
 const addAssertions=()=>{
  const modelId=s.modelId;
  c.patch({browsing:true,error:''});
  picker.browse(30,[],defs=>{
   c.patch({browsing:false},modelId);
   if(!defs?.length||c.getSnapshot().modelId!==modelId||c.getSnapshot().editor?.profile!==e.profile)return;
   const index=rule.assertion.criteria.length;
   updateRule(r=>r.assertion.criteria.push(...defs.map(d=>({...newCriterion(d),_editingCondition:true}))));
   setEditing({which:'assertion',index});
  },'选择判读遥测');
 };
 const inlineRows=(which:string)=>{
  const rows:Json[]=inlineGroup(rule,which).criteria;
  const label=which==='start'?'开始条件':which==='end'?'结束条件':'判据';
  const record=which==='assertion'&&rule.judgement_interval.requirement==='RECORD_CHANGES';
  const change=(fn:(items:Json[])=>void)=>updateRule(r=>fn(inlineGroup(r,which).criteria));
  const defs=picker.definitions();
  if(!rows.length)return <div className="vtsm-boundary-empty" data-label="遥测变量">{which==='assertion'?'暂无判据':'尚未配置条件'}</div>;
  return <div className="vt-condition-grid" aria-label={label+'列表'} role="group">
   {rows.map((value,index)=>{
    const title=label+' '+(index+1);
    const active=editing?.which===which&&editing.index===index;
    const display=inlineCriterion(value,record,picker.manual?undefined:defs);
    const view=criterionView(display,defs);
    const move=(to:number)=>{change(items=>items.splice(to,0,...items.splice(index,1)));setEditing({which,index:to});};
    const remove=()=>{change(items=>items.splice(index,1));setEditing(undefined);c.patch({error:''});};
    return <div key={value.criterion_id??index} className="vt-condition-item" data-editing={active||undefined}
     onKeyDown={event=>{
      if(!active||event.defaultPrevented||event.nativeEvent.isComposing)return;
      if(event.key==='Escape'||(event.key==='Enter'&&event.target instanceof HTMLInputElement&&event.target.getAttribute('role')!=='combobox')){
       event.preventDefault();event.stopPropagation();setEditing(undefined);
      }
     }}>
     {active?<CriterionEditor controller={c} state={s} picker={picker} inline={{
       title,remove,done:()=>setEditing(undefined),draft:{which,index,ruleId:rule.rule_id,value},
       change:next=>change(items=>items[index]={...next,_editingCondition:true}),
       actions:<>
        <button type="button" aria-label={'复制'+title} onClick={()=>{
         change(items=>items.splice(index+1,0,independent(value)));setEditing({which,index:index+1});
        }}>复制</button>
        {rows.length>1&&<>
         <button type="button" aria-label={'上移'+title} disabled={!index} onClick={()=>move(index-1)}>↑</button>
         <button type="button" aria-label={'下移'+title} disabled={index===rows.length-1} onClick={()=>move(index+1)}>↓</button>
        </>}
       </>
     }}/>:<>
       <button type="button" className="vt-condition-read" title={view.title} aria-label={title+'，'+view.summary}
        onClick={()=>editInline(which,index)}>
        <InlineExpression row={display} view={view} index={index} definitions={defs}/>
       </button>
       <button type="button" className="vt-condition-remove" aria-label={'删除'+title} onClick={remove}>×</button>
     </>}
     {display._editingCondition&&<small className="vt-condition-error" role="status">{display._editingCondition}</small>}
    </div>;
   })}
  </div>;
 };
 const conditionRow=(which:'start'|'end')=>{
  const boundary=rule.judgement_interval[which];
  if (single) {
   if (boundary.type!=='CONDITION') return null;
   const label=which==='start'?'开始':'结束';
   return <div className="vtsm-condition-row">
    <Choice label={label+'判据'} value={boundary.logic} items={[['AND','全部满足（AND）'],['OR','任一满足（OR）']]}
      onChange={logic=>updateRule(r=>r.judgement_interval[which].logic=logic)}/>
    <button aria-label={'新增'+label+'条件'} onClick={()=>editInline(which,-1)}>+ 新增条件</button>
   </div>;
  }
  return <div className="vtsm-condition-row" aria-hidden={boundary.type!=='CONDITION'}>
   {boundary.type==='CONDITION'&&<>
    <span className="vtsm-condition-summary"><span>{boundary.criteria.length?boundary.criteria.length+' 项 · '+(boundary.logic==='AND'?'全部满足':'任一满足'):'尚未设置'}</span></span>
    <button aria-label={which==='start'?'编辑开始条件':'编辑结束条件'} onClick={()=>openBoundary(which)}>编辑条件</button>
   </>}
  </div>;
 };
 const changeBoundary=(which:'start'|'end',type:string)=>updateRule(r=>{
  if(editing?.which===which)setEditing(undefined);
  r.judgement_interval[which].type=type;
 });
 const conditionSummaryList=(which:'start'|'end')=>{
  const field=rule.judgement_interval[which];
  if(!single||field.type!=='CONDITION')return null;
  return <div className="vtsm-boundary-table">{inlineRows(which)}</div>;
 };
 if(s.browsing)return null;
 const enabled=rule&&<label><input type="checkbox" checked={rule.enabled} onChange={event=>updateRule(r=>r.enabled=event.target.checked)}/>启用此规则</label>;
 const startChoice=rule&&<Choice label={single?'开始方式':'开始'} value={rule.judgement_interval.start.type} items={[["IMMEDIATE","立即开始"],["CONDITION","条件满足"]]} onChange={v=>changeBoundary('start',v)}/>;
 const endChoice=rule&&<Choice label={single?'结束方式':'结束'} disabledItems={rule.judgement_interval.start.type==='CONDITION'?[]:['START_FALSE']} value={rule.judgement_interval.end.type} items={[["DURATION","持续时间"],["CONDITION","条件满足"],["START_FALSE","开始条件不再满足"],["SESSION_END","本次监视结束"]]} onChange={v=>changeBoundary('end',v)}/>;
 const duration=rule?.judgement_interval.end.type==='DURATION'&&<Seconds label="时长" value={rule.judgement_interval.end.duration_ms??50000} onChange={v=>updateRule(r=>r.judgement_interval.end.duration_ms=v)}/>;
 const form=<>{!single && <>
 <div className="vtsm-profile-row"><label>{e.template?'监视模板':'监视准则'}<input value={p.name} onChange={event=>c.modify(p=>p.name=event.target.value)}/></label><label>说明<input value={p.description} onChange={event=>c.modify(p=>p.description=event.target.value)}/></label></div>
 <div className="vtsm-reminder"><label><input type="checkbox" checked={p.update_reminder?.enabled??false} onChange={event=>c.modify(p=>p.update_reminder={...p.update_reminder,enabled:event.target.checked})}/>启用无更新提醒</label><label>阈值<input type="number" min={0} value={p.update_reminder?.threshold_seconds??10} disabled={!p.update_reminder?.enabled} onChange={event=>c.modify(p=>p.update_reminder={...p.update_reminder,threshold_seconds:(event.target.value===''?NaN:Number(event.target.value))})}/> s</label><small>只提示遥测未更新，不影响规则判读和告警</small></div>
 </>}
 <div className={single?'vtsm-single-rule':'vtsm-editor-grid'}>
 {!single && <RuleTree editor={e} select={patch=>c.edit(patch)} action={treeAction} rename={()=>groupName.current?.select()}/>}
 <div className="vtsm-rule-form" key={e.selected}>{rule?<>
 <section className="vtsm-rule-basics">
  {single ? <div className="vtsm-inline-title"><strong>基本信息</strong>{enabled}</div> : <strong>基本信息</strong>}
  <div className="vtsm-info-grid">
  <div className="vtsm-profile-row"><label>规则名称<input ref={single?.nameRef} value={rule.name} onChange={event=>updateRule(r=>r.name=event.target.value)}/></label><label>说明<input value={rule.description} onChange={event=>updateRule(r=>r.description=event.target.value)}/></label></div>
  <div className="vtsm-modes"><Choice label="判读模式" value={rule.judgement_interval.requirement} items={modes} onChange={setMode}/>{compare&&<div className="vtsm-handling"><Choice label="异常处理" value={rule.alarm_action} items={[["ALARM","告警"],["PROMPT","提示"],["LOG","条件记录"],["ABORT_TEST","终止测试"]]} onChange={v=>updateRule(r=>r.alarm_action=v)}/>{rule.judgement_interval.requirement==='HOLD'&&<Choice label="触发条件" value={rule.alarm_direction} items={[["WHEN_FALSE","判据不满足时"],["WHEN_TRUE","判据满足时"]]} onChange={v=>updateRule(r=>r.alarm_direction=v)}/>}</div>}</div>
  </div>
 </section>
 <section className="vtsm-schedule">
  <strong>{plot?'绘图时段':'判读时机与约束'}</strong>
  {single?.phaseBound?single.schedule:single?<div className="vt-phase-scope vt-rule-interval">
   {single.schedule}
   {startChoice}{endChoice}
  </div>:<>
   <div className="vtsm-interval-line">{startChoice}<div className="vtsm-boundary-slot">{conditionRow('start')}</div></div>
   <div className="vtsm-interval-line">{endChoice}<div className="vtsm-boundary-slot">{duration}{conditionRow('end')}</div></div>
  </>}
  {single&&!single.phaseBound&&rule.judgement_interval.start.type==='CONDITION'&&<>
    {conditionRow('start')}{conditionSummaryList('start')}
  </>}
  {single&&rule.judgement_interval.end.type==='CONDITION'&&<>
    {conditionRow('end')}{conditionSummaryList('end')}
  </>}
  <div className="vtsm-time-line">
   <span>时间约束</span>
   <div className="vtsm-time-fields" data-full-timing={!!single&&rule.judgement_interval.requirement==='HOLD'||undefined}>
   {single&&!single.phaseBound&&<Seconds label="开始延迟" value={rule.timing.start_delay_ms??0} onChange={v=>updateRule(r=>r.timing.start_delay_ms=v??0)}/>}
   {single?.phaseBound?<label className="vt-inactive-window" title="进入窗口只在按遥测条件开始时生效"><span>进入窗口</span><input disabled aria-label="进入窗口" value="随阶段进入"/></label>:
    (!single||rule.judgement_interval.start.type==='CONDITION')&&<Seconds label="进入窗口" value={rule.judgement_interval.start.entry_window_ms} onChange={v=>updateRule(r=>r.judgement_interval.start.entry_window_ms=v)}/>}
   {single&&!single.phaseBound&&duration}
   {compare&&<Seconds optional label="数据有效期" value={rule.timing.maximum_data_age_ms} onChange={v=>updateRule(r=>{if(v===undefined)delete r.timing.maximum_data_age_ms;else r.timing.maximum_data_age_ms=v;})}/>}
   {compare&&<div className="vtsm-extra-time">
   {rule.judgement_interval.requirement==='HOLD'?<><Seconds optional label="异常确认" value={rule.timing.abnormal_confirm_ms} onChange={v=>updateRule(r=>r.timing.abnormal_confirm_ms=v??0)}/><Seconds optional label="恢复确认" value={rule.timing.recovery_confirm_ms} onChange={v=>updateRule(r=>r.timing.recovery_confirm_ms=v??0)}/></>:rule.judgement_interval.requirement==='REACH'&&<Seconds key="continuous" label="连续满足" value={rule.timing.continuous_satisfaction_ms} onChange={v=>updateRule(r=>r.timing.continuous_satisfaction_ms=v??0)}/>}
   </div>}
   </div>
  </div>
 </section>
 {plot ? <PlotEditor rule={rule} update={updateRule} browse={browsePlots}/> : <>
 <CriteriaTable inline={single?inlineRows('assertion'):undefined} addTools={single&&<div className="vt-monitor-add">
   <button type="button" aria-label="新增判据，单参" onClick={()=>editInline('assertion',-1)}>＋ 单参</button>
   {rule.judgement_interval.requirement!=='RECORD_CHANGES'&&<button type="button" onClick={()=>editInline('assertion',-1,true)}>＋ 公式</button>}
   {!picker.manual&&<button type="button" onClick={addAssertions}>浏览遥测…</button>}
 </div>} definitions={picker.definitions()} title="判读内容" value={rule.assertion} record={rule.judgement_interval.requirement==='RECORD_CHANGES'} onChange={v=>updateRule(r=>r.assertion=v)} onEdit={index=>single?editInline('assertion',index):criterion(index)}/>
 <ReportSettings processRule={!!single && rule.judgement_interval.requirement !== 'RECORD_CHANGES'} scope={rule.rule_id} value={rule.report}
   calculated={rule.assertion.criteria.some((item:Json)=>item.calculation?.telemetry_ids?.length)} onChange={value=>updateRule(r=>r.report=value)}
   browse={select=>{
     const modelId=s.modelId;
     c.patch({browsing:true});
     picker.browse(30,[],rows=>{
       c.patch({browsing:false},modelId);
       const live=c.getSnapshot();
       if(rows?.length && live.modelId===modelId && live.editor && live.editor.selected===e.selected && live.editor.profile===e.profile) select(rows);
     },'选择对比曲线');
   }}/>
 </>}
 </>:group?<><label className="vtsm-group-name">规则分组名称<input ref={groupName} readOnly={group.group_id===ungroupedId} value={group.name} onChange={event=>c.modify(p=>p.groups.find((g:Json)=>g.group_id===group.group_id).name=event.target.value)}/></label><p>分组用于组织规则。每条规则可设置判读区间、时间约束、判读内容和告警动作。</p></>:<p>选择分组或新增规则。</p>}</div></div></>;
 return <>{single ? <div ref={root} className="vtsm-dialog rule-dialog vtsm-inline-rule"
   onClickCapture={event=>{
    if(editing && !(event.target as HTMLElement).closest('.vt-condition-item'))setEditing(undefined);
   }}>
  {s.error && !e.criterion && !e.boundary && <p className="vtsm-error" role="alert">{s.error}</p>}
  {form}
 </div> : <Modal wide variant="profile-dialog"
  headerAction={enabled}
  title={(e.template?'监视模板编辑器':'监视准则编辑器')+(e.dirty?' *':'')} onClose={close} footer={<><button onClick={()=>treeAction('group')}>新增分组</button><button onClick={()=>treeAction('rule')}>新增规则</button><button onClick={()=>c.patch({dialog:{kind:'insert-templates',ids:[]}})}>插入模板…</button><button onClick={()=>void c.run('应用当前规则',async()=>{if(!rule)return;const current={...p,name:p.name.trim()||'准则草稿',groups:[{...group,rules:[rule]}]};const result=await c.request('validate',{profile:persistableProfile(current)});if(result.validation.errors?.length)throw new Error(result.validation.errors.join('\n'));c.patch({error:''});})}>应用当前规则</button><span className="vtsm-flex"/><button onClick={close}>取消</button><button onClick={()=>c.patch({dialog:{kind:'profile-save-as',profile:copy(p),template:e.template,name:p.name+' 副本'}})}>另存为</button><button disabled={!!s.busy} onClick={()=>void c.save(true)}>保存</button></>}>
 {form}
 </Modal>}
 {e.boundary&&<Modal title={e.boundary.which==='start'?'编辑开始条件':'编辑结束条件'} onClose={()=>{c.edit({boundary:undefined});c.patch({error:''});}} footer={<><button onClick={()=>{c.edit({boundary:undefined});c.patch({error:''});}}>取消</button><button onClick={()=>{if(!e.boundary.value.criteria.length){c.patch({error:'请至少配置一条条件判据。'});return;}c.patch({error:''});updateRule(r=>r.judgement_interval[e.boundary.which]=e.boundary.value);c.edit({boundary:undefined});}}>保存条件</button></>}><CriteriaTable definitions={picker.definitions()} title={e.boundary.which==='start'?'开始条件':'结束条件'} value={e.boundary.value} onChange={value=>c.edit({boundary:{...e.boundary,value}})} onEdit={index=>criterion(index,e.boundary.which)}/></Modal>}
 {e.criterion&&<CriterionEditor controller={c} state={s} picker={picker}/>}
 </>;
}
// Dialog bodies scroll, so anchor the list in the same top layer as the dialog.
function CriterionList({id,active,children}:{id:string;active:number;children:React.ReactNode}){
 const ref=useRef<HTMLDivElement>(null);
 React.useLayoutEffect(()=>{
  const list=ref.current!,anchor=list.parentElement!;
  list.setAttribute('popover','manual');
  list.showPopover?.();
  const place=()=>{
   const box=anchor.getBoundingClientRect();
   const below=window.innerHeight-box.bottom;
   const above=below<180 && box.top>below;
   const width=Math.min(Math.max(250,box.width),window.innerWidth-16);
   Object.assign(list.style,{
    width:width+'px',left:Math.max(8,Math.min(box.left,window.innerWidth-width-8))+'px',
    top:above?'auto':box.bottom+4+'px',bottom:above?window.innerHeight-box.top+4+'px':'auto',
    maxHeight:Math.min(240,Math.max(0,(above?box.top:below)-12))+'px'
   });
  };
  place();
  const observer=new ResizeObserver(place);
  observer.observe(anchor);
  window.addEventListener('resize',place);
  const scroll=(e:Event)=>{if(e.target!==list)place();};
  window.addEventListener('scroll',scroll,true);
  return ()=>{
   observer.disconnect();
   window.removeEventListener('resize',place);
   window.removeEventListener('scroll',scroll,true);
   if(list.hidePopover && list.matches(':popover-open'))list.hidePopover();
  };
 },[]);
 React.useLayoutEffect(()=>{
  const list=ref.current!;
  if(active<0)list.scrollTop=0;
  else list.children[active]?.scrollIntoView({block:'nearest'});
 },[active]);
 return <div ref={ref} className="vtsm-options" id={id} role="listbox" onMouseDown={e=>e.preventDefault()}>{children}</div>;
}

function optionKeys(event:React.KeyboardEvent<HTMLInputElement>,count:number,active:number,
                    highlight:(i:number)=>void,choose:(i:number)=>void,close:()=>void){
 if(event.nativeEvent.isComposing)return;
 if(event.key==='Escape')close();
 else if(event.key==='ArrowDown'&&count)highlight(Math.min(active+1,count-1));
 else if(event.key==='ArrowUp'&&count)highlight(active<=0?count-1:active-1);
 else if(event.key==='Enter'&&active>=0&&active<count)choose(active);
 else return;
 event.preventDefault();
 event.stopPropagation();
}

export function CriterionTarget({value,mapping,onChange}:{value:string;mapping:Json;onChange:(code:string)=>void}){
 const listId=React.useId(),input=useRef<HTMLInputElement>(null);
 const [open,setOpen]=useState(false),[editing,setEditing]=useState(false),[active,setActive]=useState(-1);
 const entries=React.useMemo(()=>Object.entries(mapping).map(([key,name])=>[key,String(name)]),[mapping]);
 const current=entries.findIndex(([key])=>key===value);
 const query=editing?value.trim().toLocaleLowerCase():'';
 const items=query?entries.filter(([key,name])=>key.toLocaleLowerCase().includes(query)||name.toLocaleLowerCase().includes(query)):entries;
 const expanded=open && items.length>0;
 const display=!open&&current>=0?value+' · '+entries[current][1]:value;
 const start=()=>{setOpen(true);setEditing(false);setActive(current);};
 const choose=(index:number)=>{onChange(items[index][0]);input.current?.blur();setOpen(false);};
 if(!entries.length)return <input aria-label="目标值" placeholder="目标值" title="输入数值或 0x 原码" value={value} onChange={e=>onChange(e.target.value)}/>;
 return <div className="vtsm-combo vtsm-enum">
  <input ref={input} aria-label="目标值" role="combobox" autoComplete="off" aria-autocomplete="list"
   aria-expanded={expanded} aria-controls={expanded?listId:undefined}
   aria-activedescendant={expanded&&active>=0?listId+'-'+active:undefined}
   placeholder="输入码值或选择对查" value={display} title={display}
   onFocus={e=>{start();e.target.select();}} onClick={()=>{if(!open)start();}}
   onBlur={()=>setOpen(false)}
   onChange={e=>{onChange(e.target.value);setEditing(true);setActive(-1);setOpen(true);}}
   onKeyDown={e=>{
    if(!open)return;
    if(e.key==='Enter'&&!e.nativeEvent.isComposing&&active<0&&items.length===1&&!Number.isFinite(Number(value))){
     e.preventDefault();choose(0);return;
    }
    optionKeys(e,items.length,active,setActive,choose,()=>input.current?.blur());
   }}/>
  {expanded&&<CriterionList id={listId} active={active}>
   {items.map(([code,name],i)=><button key={code} id={listId+'-'+i} type="button" tabIndex={-1}
    role="option" aria-selected={code===value} className={i===active?'active':''} onClick={()=>choose(i)}>
    <span className="vtsm-code">{code}</span><span>{name}</span>
   </button>)}
  </CriterionList>}
 </div>;
}

interface InlineCondition {
 title:string;
 remove():void;
 done():void;
 draft:Json;
 change(value:Json):void;
 actions:React.ReactNode;
}

function CriterionOptions({anchor,close,children}:{anchor:React.RefObject<HTMLButtonElement>;close():void;children:React.ReactNode}){
 const panel=useRef<HTMLDivElement>(null);
 React.useLayoutEffect(()=>{
  const node=panel.current!,button=anchor.current!;
  node.setAttribute('popover','manual');
  node.showPopover();
  const place=()=>{
   const rect=button.getBoundingClientRect();
   const below=window.innerHeight-rect.bottom-12,above=rect.top-12;
   const up=below<node.scrollHeight&&above>below;
   node.style.maxHeight=Math.max(0,up?above:below)+'px';
   node.style.top=(up?rect.top-node.offsetHeight-4:rect.bottom+4)+'px';
   node.style.left=Math.max(8,Math.min(rect.right-node.offsetWidth,window.innerWidth-node.offsetWidth-8))+'px';
  };
  const outside=(e:PointerEvent)=>{
   const target=e.target as Node;
   if(!node.contains(target)&&!button.contains(target))close();
  };
  place();
  const observer=new ResizeObserver(place);
  observer.observe(node);
  window.addEventListener('resize',place);
  document.addEventListener('scroll',place,true);
  document.addEventListener('pointerdown',outside,true);
  return ()=>{
   observer.disconnect();
   window.removeEventListener('resize',place);
   document.removeEventListener('scroll',place,true);
   document.removeEventListener('pointerdown',outside,true);
   if(node.matches(':popover-open'))node.hidePopover();
  };
 },[anchor,close]);
 return <div ref={panel} className="vt-condition-more" role="group" aria-label="判据选项" onKeyDown={event=>{
  if(event.key==='Escape'&&!event.defaultPrevented){event.stopPropagation();close();anchor.current?.focus();}
 }}>{children}</div>;
}

function CriterionEditor({controller:c,state:s,picker,inline}:{controller:MonitorController;state:MonitorState;picker:Picker;inline?:InlineCondition}){
 const e=s.editor!,draft=inline?.draft??e.criterion,v=draft.value;const [query,setQuery]=useState(''),[selected,setSelected]=useState(0),[extra,setExtra]=useState<Json>(),[pending,setPending]=useState<Json>();
 const operands=useRef<Json>();
 const setDraft=(next:Json)=>{
  if(!inline)return c.edit({criterion:next});
  operands.current=next.operandDrafts;
  inline.change(next.value);
 };
 const update=(patch:Json)=>setDraft({...draft,operandDrafts:inline?operands.current:draft.operandDrafts,value:{...v,...patch}});
 const method=v.calculation?.method??'SINGLE',ids:string[]=v.calculation?.telemetry_ids??(v.telemetry_id?[v.telemetry_id]:[]),max=method==='SINGLE'||method==='ABS'?1:method==='DIFFERENCE'?2:0;
 const definitions=picker.definitions(),definition=definitions.find(d=>d.id===v.telemetry_id),enumValues=definition?.enumMapping??{};
 const rule=e.profile.groups.flatMap((g:Json)=>g.rules).find((r:Json)=>r.rule_id===draft.ruleId),record=rule?.judgement_interval.requirement==='RECORD_CHANGES'&&draft.which==='assertion',change=record||v.content_type==='CHANGE_EVENT';
 const setIds=(defs:Json[])=>{const chosen=method==='SINGLE'?defs.slice(-1):[...new Map(defs.map(d=>[d.id,d])).values()];if(method==='SINGLE'){const d=chosen[0];update({telemetry_id:d?.id??'',telemetry_name:d?.name??'',telemetry_type:d?.dataType??'',calculation:undefined});}else update({telemetry_id:'',telemetry_name:'',calculation:{...v.calculation,method,telemetry_ids:chosen.map(d=>d.id)}});};
 const searchId=React.useId();
 const highlight=useSearchHighlight(query);
 const lookup=useTelemetrySearch(pending?'':query, definitions);
 const matches=React.useMemo(()=>pending?[]:criterionTelemetryOptions(lookup.rows,query),[query,pending,lookup.rows]);
 const exact=matches.filter(row=>row.id===query.trim());
 const toAdd=pending??(exact.length===1?exact[0].definition:picker.manual&&query.trim()?{id:query.trim()}:undefined);
 const add=(d:Json)=>{lookup.search?.remember?.(d);setIds(method==='SINGLE'?[d]:[...ids.map(id=>definitions.find(d=>d.id===id)??{id}),d]);setPending(undefined);setQuery('');};
 const browse=()=>{
   const modelId=s.modelId;
   c.patch({browsing:true});
   picker.browse(max,ids,defs=>{
     c.patch({browsing:false},modelId);
     const live=c.getSnapshot();
     if(defs && live.modelId===modelId && (inline?live.editor?.profile===e.profile:live.editor?.criterion===draft))setIds(defs);
   });
 };
 const target=(key:string,text:string)=>update({['_input_'+key]:text,target_configured:text.trim()!=='',
  ...(inline && !increment && method==='SINGLE' && /^0x/i.test(text.trim()) ? {value_source:'RAW',tolerance_mode:'none'} : {})});
 const text=(key:string)=>v['_input_'+key]!==undefined?v['_input_'+key]:v.target_configured===false?'':String(v.value_source==='RAW'?v[key==='value'?'raw_target':'raw_'+key]??'':v[key]??v.values?.[0]??'');
 const apply=()=>{
  if(!ids.length||max&&ids.length!==max){c.patch({error:max?`此判读方式需要 ${max} 项遥测。`:'请先选择遥测变量。'});return;}
  if(!change && draft.which==='assertion'){
   const other=rule.assertion.criteria.filter((_:Json,i:number)=>i!==draft.index);
   if((v.op==='counter_delta'&&(!adjacent||other.length))||other.some((row:Json)=>row.op==='counter_delta')){
    c.patch({error:'相邻计数变化只支持持续监视下的单项判读。'});return;
   }
  }
  let value:Json;try{value=normalizeCriterion(v,record,definition,definitions);}catch(error){c.patch({error:error instanceof Error?error.message:String(error)});return;}
  if(draft.which==='assertion')c.modify(p=>{const r=p.groups.flatMap((g:Json)=>g.rules).find((r:Json)=>r.rule_id===draft.ruleId);if(draft.index<0)r.assertion.criteria.push(value);else r.assertion.criteria[draft.index]=value;});
  else if(e.boundary){const boundary=copy(e.boundary);if(draft.index<0)boundary.value.criteria.push(value);else boundary.value.criteria[draft.index]=value;c.edit({boundary});}
  else c.modify(p=>{const r=p.groups.flatMap((g:Json)=>g.rules).find((r:Json)=>r.rule_id===draft.ruleId);const list=r.judgement_interval[draft.which].criteria;if(draft.index<0)list.push(value);else list[draft.index]=value;});
  c.edit({criterion:undefined});c.patch({error:''});
 };
 const searchListId=React.useId(),[searchActive,setSearchActive]=useState(-1),[focused,setFocused]=useState(false);
 const showResults=!picker.manual && focused && !!query.trim() && !pending;
 const pick=(d:Json)=>{
  if(method==='SINGLE')add(d);
  else{setPending(d);setQuery([telemetryOptionId(d),telemetryOptionText(d.name)].filter(Boolean).join(' · '));}
  setSearchActive(-1);
 };
 const move=(delta:number)=>{
  const next=[...ids],i=Math.min(selected,ids.length-1);
  if(i<0||i+delta<0||i+delta>=ids.length)return;
  [next[i],next[i+delta]]=[next[i+delta],next[i]];
  setIds(next.map(id=>definitions.find(d=>d.id===id)??{id}));setSelected(i+delta);
 };
 const close=()=>{c.edit({criterion:undefined});c.patch({error:''});};
 const increment=v.op==='counter_increment';
 const noCount=increment&&(v.increment_mode==='any'||v.increment_mode==='none');
 const adjacent=draft.which==='assertion'&&rule?.judgement_interval.requirement==='HOLD';
 const compact=!!inline&&method==='SINGLE';
 const formula=!!inline&&method!=='SINGLE'&&!change&&v.op!=='counter_delta';
 const simple=!!inline&&!change&&v.op!=='counter_delta';
 const allowApprox=simple&&method!=='SPREAD'&&!isDiscrete(definition)&&v.value_source!=='RAW';
 const available=operations.filter(([key])=>modeForChoice(key)?method==='SINGLE':
   key==='counter_delta'?method==='SINGLE'&&(adjacent||v.op==='counter_delta'):true);
 if(allowApprox)available.splice(2,0,['approximately_equal','≈'],['approximately_not_equal','≉']);
 const selectOperation=(op:string)=>{
   if(allowApprox && (op==='approximately_equal'||op==='approximately_not_equal')){
     update({op,tolerance_mode:['absolute_and_percentage','percentage'].includes(v.tolerance_mode)?v.tolerance_mode:'absolute',
       absolute_tolerance:v.absolute_tolerance??0,relative_tolerance:v.relative_tolerance??0});
     return;
   }
   const mode=modeForChoice(op);
   if(mode)update({op:'counter_increment',increment_mode:mode,increment:mode==='exact'?1:undefined,counter_increment:undefined,
     _input_value:mode==='exact'?'1':undefined,value_source:'RAW',target_configured:true,tolerance_mode:'none'});
   else if(op==='counter_delta')update({op,increment_mode:undefined,increment:undefined,value:0,_input_value:'0',value_source:'ENGINEERING',target_configured:true,delta_operator:'less_equal',tolerance_mode:'none'});
   else if(increment||v.op==='counter_delta')update({op,_input_value:'',value_source:'ENGINEERING',target_configured:false,increment_mode:undefined,increment:undefined,delta_operator:undefined,counter:undefined});
   else update(simple?{op,tolerance_mode:'none',relative_tolerance:undefined,absolute_tolerance:undefined}:{op});
 };
 const range=v.op==='between'||v.op==='outside';
 const tolerance=['equal','not_equal','approximately_equal','approximately_not_equal'].includes(v.op)&&!isDiscrete(definition)&&v.value_source!=='RAW';
 const chosen=compact&&v.telemetry_id?[...new Set([telemetryOptionText(v.telemetry_name),telemetryOptionId(definition??{id:v.telemetry_id})].filter(Boolean))].join(' · '):'';
 const showExtra=(kind:string)=>setExtra(inline&&extra?.kind===kind?undefined:
   {kind,value:kind==='tolerance'?{...copy(v),tolerance_mode:v.tolerance_mode==='percentage'?'percentage':'absolute'}:copy(v)});
 const [more,setMore]=useState(formula&&!ids.length);
 const menuButton=useRef<HTMLButtonElement>(null);
 const closeMore=React.useCallback(()=>setMore(false),[]);
 const expression=formula?calculationExpression(v.calculation,definitions):'';
 const approximate=allowApprox&&tolerance&&(v.op.startsWith('approximately_')||['absolute','percentage','absolute_and_percentage'].includes(v.tolerance_mode));
 const combined=v.tolerance_mode==='absolute_and_percentage';
 const percentage=v.tolerance_mode==='percentage';
 const opKey=approximate?(v.op.endsWith('not_equal')?'approximately_not_equal':'approximately_equal'):
   increment?counterChoice(v.increment_mode):v.op==='approximately_not_equal'?'not_equal':
   ['approximately_equal','enum_equal','enum_in'].includes(v.op)?'equal':v.op;
 const methodField=<Choice label="判读方式" value={method} items={methods} onChange={m=>{setSelected(0);setPending(undefined);setQuery('');setDraft(switchOperand(inline?{...draft,operandDrafts:operands.current}:draft,m));}}/>;
 const kindField=draft.which==='assertion'&&<Choice label="内容类型" value={v.content_type??'STANDARD'} items={[["STANDARD","常规判据"],["CHANGE_EVENT","变化事件"]]} onChange={type=>{if(type==='CHANGE_EVENT'&&method!=='SINGLE'){c.patch({error:'变化事件需要直接绑定单个遥测变量，请先改用单个遥测。'});return;}update({content_type:type});}}/>;
 const operandFields=<>
  <div className="vtsm-criterion-row">
   {simple&&!formula?<span className="vt-condition-index">{draft.index+1}</span>:<label htmlFor={searchId}>{picker.manual?'遥测 ID':'遥测变量'}</label>}
   <div className="vtsm-criterion-controls vtsm-picker">
    {picker.manual&&compact?<input id={searchId} aria-label="遥测 ID" value={v.telemetry_id??''}
      placeholder="输入遥测 ID" onChange={event=>update({telemetry_id:event.target.value.trim()})}/>:
    <div className="vtsm-combo">
     <input id={searchId} aria-label="搜索遥测变量" role="combobox" aria-autocomplete="list" autoComplete="off"
      aria-expanded={showResults} aria-controls={showResults?searchListId:undefined}
      aria-activedescendant={showResults&&searchActive>=0?searchListId+'-'+searchActive:undefined}
      placeholder={picker.manual?'输入遥测 ID':chosen||(simple?'名称或 ID':'搜索 ID、名称、变量名')} title={chosen||undefined} value={compact&&!focused?chosen:query} onFocus={()=>setFocused(true)} onClick={()=>setFocused(true)}
      onBlur={()=>{setFocused(false);if(compact)setQuery('');}} onChange={event=>{setQuery(event.target.value);setPending(undefined);setFocused(true);setSearchActive(-1);}}
      onKeyDown={event=>{if(showResults && event.key==='Enter' && matches.length===1 && !event.nativeEvent.isComposing){
        event.preventDefault();event.stopPropagation();pick(matches[0].definition);return;
      }
      if(showResults)optionKeys(event,matches.length,searchActive,setSearchActive,i=>pick(matches[i].definition),()=>setFocused(false));}}/>
     <ClearSearch value={query} onClear={()=>{setQuery('');setPending(undefined);setSearchActive(-1);}}/>
     {showResults&&<CriterionList id={searchListId} active={searchActive}>
      {!matches.length&&<div role="status">{lookup.error||(lookup.pending?'正在搜索…':!lookup.search&&!definitions.length?'请先加载遥测协议':'没有匹配的遥测')}</div>}
      {matches.map(({definition:d,id,name,detail},i)=><button key={d.id+'-'+i} type="button" id={searchListId+'-'+i} tabIndex={-1}
        role="option" aria-selected={i===searchActive} onClick={()=>pick(d)}>
        <span className="vtsm-code">{highlight(id)}</span><span>{highlight(name)}{detail&&<small> · {highlight(detail)}</small>}</span>
      </button>)}
     </CriterionList>}
    </div>}
    {!compact&&<button disabled={!toAdd} onClick={()=>{if(toAdd)add(toAdd);}}>添加</button>}
    {!picker.manual&&<button type="button" onClick={browse} title="浏览选取遥测" aria-label="浏览选取遥测">{simple&&!formula?
     <svg width="14" height="14" aria-hidden="true" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.6"><circle cx="7.5" cy="7.5" r="4.9"/><path d="M11 11l4.5 4.5"/></svg>:'浏览选取…'}</button>}
    {picker.manual&&compact&&!simple&&<input aria-label="遥测名称" value={v.telemetry_name??''} placeholder="遥测名称" onChange={event=>update({telemetry_name:event.target.value})}/>}
   </div>
  </div>
  {!compact&&<div className="vtsm-criterion-row">
   <span>已选 {ids.length} 项</span>
   <div className="vtsm-criterion-controls vtsm-selected">
    <div className="vtsm-selected-box">{ids.length?ids.map((id,i)=>{
     const name=variableName(definitions,id,method==='SINGLE'?v.telemetry_name:undefined);
     const code=telemetryOptionId(definitions.find(d=>d.id===id)??{id});
     const display=telemetryOptionText(name)||code||'已选遥测';
     const label=code&&display!==code?display+' · '+code:display;
     return <div key={id} className="vtsm-chip">
      <button aria-pressed={Math.min(selected,ids.length-1)===i} title={label} onClick={()=>setSelected(i)}><WithId text={display} detail={code}/></button>
      <button aria-label={'移除 '+(code||display)} onClick={()=>{setSelected(Math.max(0,Math.min(selected-(i<selected?1:0),ids.length-2)));setIds(ids.filter(v=>v!==id).map(id=>definitions.find(d=>d.id===id)??{id}));}}>×</button>
     </div>;
    }):<span className="vtsm-selected-placeholder">尚未选择遥测</span>}</div>
    {method!=='SINGLE'&&ids.length>1&&<div className="vtsm-updown">{[-1,1].map(delta=><button key={delta} disabled={selected+delta<0||selected+delta>=ids.length} onClick={()=>move(delta)}>{delta<0?'上移':'下移'}</button>)}</div>}
    <button disabled={!ids.length} onClick={()=>{setSelected(0);setIds([]);}}>清空已选</button>
   </div>
  </div>}
  {method==='SPREAD' && <small>最大值减最小值。选择两个遥测时，比较两者差值的绝对值。</small>}
  {method==='DIFFERENCE' && <small>按已选顺序用第一项减第二项。限制绝对差值可选“多变量一致性”。</small>}
 </>;
 const fields=<>
  {!record&&!simple&&<div className="vtsm-criterion-pair">
   {methodField}
   <div className="vtsm-criterion-controls">
    {kindField}
    {(method!=='SINGLE'||v.op==='counter_delta')&&<button onClick={()=>showExtra('advanced')}>高级设置…</button>}
   </div>
  </div>}
  {formula?<><span className="vt-condition-index">{draft.index+1}</span>
    <button type="button" className="vt-formula-source" aria-label="编辑公式" title={expression+' · '+ids.join(', ')}
      onClick={()=>setMore(true)}><span>ƒx</span>{expression}</button></>:operandFields}
  {change?<div className="vtsm-change-fields">
   {([['minimum_delta','最小变化量'],['minimum_event_interval_ms','最小事件间隔']] as const).map(([key,label])=>
    <div key={key}>
     <label><input type="checkbox" disabled={key==='minimum_delta'&&isDiscrete(definition)} checked={v[key]!==undefined}
      onChange={event=>update({[key]:event.target.checked?0:undefined})}/>{label}</label>
     <input aria-label={label} type="number" min={0} disabled={v[key]===undefined}
      value={Number.isFinite(v[key]??0)?v[key]??0:''} onChange={event=>update({[key]:event.target.value===''?NaN:Number(event.target.value)})}/>
     {key==='minimum_event_interval_ms'&&<span>ms</span>}
    </div>)}
  </div>:<>
   <div className="vtsm-criterion-pair vt-condition-compare">
    {simple?<>{!formula&&<select aria-label="值类型" disabled={increment} value={increment?'RAW':v.value_source??'ENGINEERING'}
      onChange={event=>update({value_source:event.target.value,target_configured:false,_input_value:'',_input_lower:'',_input_upper:'',tolerance_mode:'none',
        raw_target:undefined,raw_lower:undefined,raw_upper:undefined})}>
      <option value="ENGINEERING">工程值</option><option value="RAW">原码</option>
    </select>}
    <select disabled={method==='SPREAD'} aria-label="判据" title={approximate?'带容差比较':available.find(([key])=>key===opKey)?.[1]} value={opKey} onChange={e=>selectOperation(e.target.value)}>
      {available.map(([key,label])=><option key={key} value={key}>{label}</option>)}
    </select></>:<Choice label="判据" disabled={method==='SPREAD'} value={opKey} items={available} onChange={selectOperation}/>}
    {noCount?<small>相对基线的计数增量 {v.increment_mode==='any'?'＞ 0':'＝ 0'}</small>:<div className="vtsm-criterion-controls">
     {!simple&&<span>{increment?'增加次数':range?'目标范围':'目标值'}</span>}
     {increment?<input aria-label="增加次数" type="number" min={1} step={1} value={v._input_value??v.increment??''} onChange={event=>target('value',event.target.value)}/>:range?<div className="vtsm-limits">
      <input aria-label="下限" placeholder="下限" value={text('lower')} onChange={event=>target('lower',event.target.value)}/>
      <span>～</span>
      <input aria-label="上限" placeholder="上限" value={text('upper')} onChange={event=>target('upper',event.target.value)}/>
     </div>:<CriterionTarget key={v.telemetry_id} mapping={v.op==='counter_delta'||v.value_source==='RAW'?{}:enumValues} value={text('value')} onChange={value=>target('value',value)}/>}
     {!simple&&tolerance&&<button onClick={()=>showExtra('tolerance')}>{v.tolerance_mode&&v.tolerance_mode!=='none'?`容差 (${v.tolerance_mode==='percentage'?(v.relative_tolerance??0)*100+'%':v.absolute_tolerance??0})`:'容差…'}</button>}
    </div>}
   </div>
   {v.op==='counter_delta'&&<div className="vtsm-criterion-pair"><Choice label="增量比较" value={v.delta_operator??'less_equal'} items={operations.slice(0,6)} onChange={delta_operator=>update({delta_operator})}/></div>}
  </>}
 </>;
 return <>{inline?<div role="group" aria-label={inline.title} className="vtsm-inline-condition" data-compact={simple||undefined}
    data-range={range||undefined} data-formula={formula||undefined}>
  {!simple&&<div className="vt-condition-top"><strong>{inline.title}</strong><div className="vtsm-condition-actions">
    {inline.actions}<button type="button" onClick={inline.remove}>删除</button>
    <button type="button" aria-label={'收起'+inline.title} onClick={inline.done}>收起</button>
  </div></div>}
  {fields}
  {simple&&<>
   {approximate&&<div className="vt-test-tolerance" data-combined={combined||undefined}>
     {!percentage&&<input type="number" min={0} step="any" aria-label="绝对容差" title="绝对容差"
       value={Number.isNaN(v.absolute_tolerance)?'':v.absolute_tolerance??0}
       onChange={event=>update({absolute_tolerance:event.target.valueAsNumber})}/>}
     {(percentage||combined)&&<input type="number" min={0} step="any" aria-label="相对容差（%）" title="相对容差（%）"
       value={Number.isNaN(v.relative_tolerance)?'':Number(((v.relative_tolerance??0)*100).toPrecision(12))}
       onChange={event=>update({relative_tolerance:event.target.valueAsNumber/100})}/>}
     <select aria-label="容差类型" title={percentage?'相对容差（百分比）':combined?'绝对和相对容差':'绝对容差'} value={combined||percentage?v.tolerance_mode:'absolute'} onChange={event=>update({
       tolerance_mode:event.target.value,absolute_tolerance:event.target.value==='absolute'?0:undefined,
       relative_tolerance:event.target.value==='percentage'?0:undefined,
     })}>
       <option value="absolute" title="绝对容差">绝对</option><option value="percentage" title="相对容差（百分比）">%</option>
       {combined&&<option value="absolute_and_percentage">绝对+%</option>}
     </select>
   </div>}
   <div className="vt-condition-buttons">
    <button type="button" title="完成" aria-label={'收起'+inline.title} onClick={inline.done}><svg width="14" height="14" aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M2 8l4 4 8-8"/></svg></button>
    <button type="button" title="删除" aria-label={'删除'+inline.title} onClick={inline.remove}>×</button>
    <button ref={menuButton} type="button" title="判据选项" aria-label={'更多设置 '+inline.title} aria-expanded={more} onClick={()=>setMore(!more)}>⋯</button>
   </div>
   {more&&<CriterionOptions anchor={menuButton} close={closeMore}>
     <div className="vt-criterion-tools">
       {methodField}{!formula&&kindField}
       {picker.manual&&!formula&&<label>遥测名称<input aria-label="遥测名称" placeholder="遥测名称" value={v.telemetry_name??''} onChange={event=>update({telemetry_name:event.target.value})}/></label>}
       <div className="vt-condition-actions">{inline.actions}</div>
     </div>
     {formula&&<>
       {operandFields}
       <label>最大采样时差<input type="number" min={-1} value={v.calculation.maximum_skew_ms??-1}
         onChange={event=>update({calculation:{...v.calculation,maximum_skew_ms:event.target.valueAsNumber}})}/> ms（-1 继承默认）</label>
     </>}
   </CriterionOptions>}
  </>}

  {extra?.kind==='advanced'&&!change&&<div className="vt-inline-extra">
    {v.op==='counter_delta'&&<label>计数回绕位宽<input type="number" min={0} max={53} value={v.counter?.wrap_bits??0}
      onChange={event=>update({counter:{reset_policy:'REBASE',wrap_bits:event.target.valueAsNumber}})}/>（0 不回绕）</label>}
  </div>}
 </div>:<Modal variant="criterion" title={draft.index<0?'新增判据':'编辑判据'} onClose={close}
  footer={<><button onClick={close}>取消</button><button aria-label="应用判据" onClick={apply}>确定</button></>}>
  {fields}
 </Modal>}{!inline&&extra&&<Modal title={extra.kind==='tolerance'?'容差':'高级设置'} onClose={()=>setExtra(undefined)} footer={<><button onClick={()=>setExtra(undefined)}>取消</button><button onClick={()=>{const values=extra.value;const nums=extra.kind==='tolerance'?[values.absolute_tolerance??0,values.relative_tolerance??0]:[values.calculation?.maximum_skew_ms??-1,values.counter?.wrap_bits??0];if(nums.some(v=>!Number.isFinite(v))||extra.kind==='tolerance'&&nums.some(v=>v<0)){c.patch({error:'请输入有效的设置数值。'});return;}update(values);c.patch({error:''});setExtra(undefined);}}>确定</button></>}>
 {extra.kind==='tolerance'?<><Choice label="容差类型" value={extra.value.tolerance_mode??'none'} items={[["absolute","绝对值"],["percentage","百分比"]]} onChange={mode=>setExtra({...extra,value:{...extra.value,tolerance_mode:mode}})}/><label>容差（0 表示不设置）<input type="number" min={0} step="any" value={extra.value.tolerance_mode==='percentage'?(extra.value.relative_tolerance??0)*100:extra.value.absolute_tolerance??0} onChange={event=>setExtra({...extra,value:{...extra.value,[extra.value.tolerance_mode==='percentage'?'relative_tolerance':'absolute_tolerance']:(event.target.value===''?NaN:Number(event.target.value))/(extra.value.tolerance_mode==='percentage'?100:1)}})}/></label></>:<>{method!=='SINGLE'&&<label>最大采样时差（-1 继承默认）<input type="number" min={-1} value={extra.value.calculation?.maximum_skew_ms??-1} onChange={event=>setExtra({...extra,value:{...extra.value,calculation:{...extra.value.calculation,maximum_skew_ms:(event.target.value===''?NaN:Number(event.target.value))}}})}/> ms</label>}{v.op==='counter_delta'&&<label>计数回绕位宽（0 不回绕）<input type="number" min={0} max={53} value={extra.value.counter?.wrap_bits??0} onChange={event=>setExtra({...extra,value:{...extra.value,counter:{reset_policy:'REBASE',wrap_bits:(event.target.value===''?NaN:Number(event.target.value))}}})}/></label>}<p>计数下降时重建基线；有效期由规则设置管理。</p></>}
 </Modal>}</>;
}
