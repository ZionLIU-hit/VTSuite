import { describeExpectation, summarizeDispatch } from './review-text.js';
import { boundaryToExpectation, isInitialPhase, normalizePhases, readPhaseBindings, type PhaseBoundary, type PhaseRuleBinding } from './phases.js';
import type { Json, Step, Expectation } from './step.js';

const record = (v:unknown):Json => v && typeof v==='object' ? v as Json : {};
const rows = (v:unknown):Json[] => Array.isArray(v) ? v.map(record) : [];
const condition = (e?:Expectation) => describeExpectation(e).join('，');
const secs = (ms:unknown) => Number(ms) / 1000 + ' 秒';
const sentence = (s:string) => !s || /[。！？，；.!?]$/.test(s) ? s : s+'。';

function boundary(b?:PhaseBoundary) {
  if (!b) return '';
  const expr=condition(boundaryToExpectation(b))||'待补充遥测条件';
  return [b.timeout_ms?'在 '+secs(b.timeout_ms)+'内确认':'确认',expr,
    b.stable_for_ms?'连续满足 '+secs(b.stable_for_ms):''].filter(Boolean).join(' ');
}
function describeStep(step:Step) {
  const name=step.step_name||'未命名步骤';
  const trigger=condition(step.dispatch?.criteria_group??undefined);
  const when=summarizeDispatch(step.dispatch).replace('等待遥测条件满足',trigger?'等待 '+trigger:'等待遥测条件满足');
  const until=step.dispatch?.timeout_ms?'，最多等待 '+secs(step.dispatch.timeout_ms):'';
  const expected=condition(step.expectation);
  const action=({TEXT:name,VERDICT:expected?name:'等待「'+name+'」的判据满足',COMMAND:'发送「'+name+'」',
    CONDITIONAL_SINGLE:'按条件选择「'+name+'」的分支',JUMP:'执行跳转「'+name+'」',CALL:'执行引用细则「'+name+'」'})[step.step_kind];
  const check=expected?[(step.expectation?.timeout_ms?'在 '+secs(step.expectation.timeout_ms)+'内':'')+'确认 '+expected,
    step.expectation?.stable_for_ms?'连续满足 '+secs(step.expectation.stable_for_ms):'',
    step.expectation?.after_condition_delay_ms?'满足后再等待 '+secs(step.expectation.after_condition_delay_ms):''].filter(Boolean).join('，'):'';
  return sentence([when==='立即执行'?'':when+until,step.require_manual_confirm?'经人工确认后'+action:action,check].filter(Boolean).join('，'));
}

const symbols:Record<string,string>={equal:'=',enum_equal:'=',enum_not_equal:'≠',not_equal:'≠',less:'<',less_equal:'≤',
  greater:'>',greater_equal:'≥',approximately_equal:'≈',approximately_not_equal:'≉',counter_delta:'相邻计数差'};
function criteria(group:Json) {
  return rows(group.criteria).map(c=>{
    const target=c.enum_label??c.raw_target??c.value??'';
    const calc=record(c.calculation);
    const name=Array.isArray(calc.telemetry_ids)?String(calc.method)+'('+calc.telemetry_ids.join('、')+')':c.telemetry_name||c.telemetry_id;
    if(c.op==='counter_increment')return String(name)+(c.increment_mode==='none'?' 计数不增加':c.increment_mode==='any'?' 计数增加':' 计数增加 '+String(c.increment??1));
    if(c.op==='between'||c.op==='outside')return String(name)+(c.op==='between'?' 在 ':' 不在 ')+String(c.raw_lower??c.lower)+' 至 '+String(c.raw_upper??c.upper)+' 范围内';
    return [name,symbols[String(c.op)]??c.op,target].filter(v=>v!==undefined&&v!=='').join(' ');
  }).join(group.logic==='OR'?' 或 ':' 且 ');
}
function monitor(rule:Json, binding:PhaseRuleBinding|undefined, target:string, guard:string, ownerName?:string) {
  const range=record(rule.judgement_interval), start=record(range.start), end=record(range.end);
  const delay=binding?.start_delay_ms??Number(record(rule.timing).start_delay_ms??0);
  const mode=String(range.requirement);
  const action=({HOLD:'须始终满足',REACH:'须在时限内达到',CHECK_ONCE:'检查一次',PLOT_ONLY:'绘制',RECORD_CHANGES:'记录变化'} as Record<string,string>)[mode]??'监视';
  const expression=criteria(record(rule.assertion))||'待补充判据';
  const duration=binding?.end_mode==='DURATION'?binding.duration_ms:!binding&&end.type==='DURATION'?end.duration_ms:undefined;
  const phase=ownerName?'「'+ownerName+'」':'本阶段';
  const when=binding ? (delay?'进入'+phase+' '+secs(delay)+'后':
      binding.end_mode==='PHASE_END'?phase+'期间':'从'+phase+'开始') :
    [guard,start.type==='CONDITION'?'当 '+(criteria(start)||'开始条件')+' 成立时':'',delay?'延迟 '+secs(delay):''].filter(Boolean).join('，');
  const limit=duration?'持续 '+secs(duration):binding?.end_mode==='UNTIL_PHASE_END'?'直到「'+target+'」结束':
    binding?.end_mode==='SESSION_END'?'直到测试结束':binding&&delay?'直到本阶段结束':
    end.type==='CONDITION'?'直到 '+(criteria(end)||'结束条件')+' 成立':end.type==='START_FALSE'?'直到开始条件不再成立':'';
  const abort=rule.alarm_action==='ABORT_TEST';
  const test=rows(record(rule.assertion).criteria);
  const single=test.length===1?test[0]:undefined;
  const limits:Record<string,string>={less_equal:'不得超过',less:'应低于',greater_equal:'不得低于',greater:'应高于',equal:'应保持为',not_equal:'不得等于'};
  let requirement=action+' '+expression;
  if (mode==='HOLD'&&single&&!single.calculation&&single.target_configured!==false) {
    const op=String(single.op);
    const name=String(single.telemetry_name||single.telemetry_id||'所选遥测');
    const target=single.raw_target??single.value;
    if(op==='counter_increment'&&single.increment_mode==='none')requirement=name+' 的计数不得增加';
    else if(limits[op]&&target!=null)requirement=name+(single.value_source==='RAW'?' 的原码':'')+limits[op]+' '+target;
  }
  if(rule.alarm_direction==='WHEN_TRUE')requirement='在 '+expression+' 成立时触发';
  const timing=record(rule.timing);
  const qualifiers=[timing.continuous_satisfaction_ms?'须连续满足 '+secs(timing.continuous_satisfaction_ms):'',
    timing.abnormal_confirm_ms?'异常持续 '+secs(timing.abnormal_confirm_ms)+' 后确认':'',
    timing.maximum_data_age_ms?'数据有效期为 '+secs(timing.maximum_data_age_ms):''];
  const detail=sentence([when,limit,requirement,...qualifiers,abort?'主动执行时如有违例，终止测试':''].filter(Boolean).join('，'));
  return {name:String(rule.name||'未命名规则'),detail,abort,scope:guard?'步骤区间':binding?.end_mode==='UNTIL_PHASE_END'?'跨阶段':
    duration?'限时':binding?'阶段内':start.type==='CONDITION'||end.type==='CONDITION'?'条件触发':'全程'};
}

/** The UI and the Agent share the same interpretation of the saved or in-progress specification. */
export function workflowReading(spec:Json) {
  const phases=normalizePhases(spec.phases), snapshot=record(spec.monitoring_snapshot);
  const bindings=readPhaseBindings(snapshot), steps=rows(spec.steps) as Step[];
  const rules=rows(record(snapshot.profile).groups).flatMap(g=>rows(g.rules)).filter(r=>r.enabled!==false);
  const names=new Map(phases.map(p=>[p.phase_id,p.name]));
  const watches=rules.map(r=>{
    const b=bindings[String(r.rule_id)];
    const guard=rows(snapshot.step_scoped_guards).filter(g=>g.rule_id===r.rule_id).map(g=>{
      const from=steps.find(s=>s.step_id===g.start_step_id),to=steps.find(s=>s.step_id===g.end_step_id);
      return from&&to?'第 '+from.sequence+' 至 '+to.sequence+' 步期间':'步骤区间待核对';
    }).join('、');
    return {...monitor(r,b,names.get(b?.until_phase_id??'')??'待指定阶段',guard,names.get(b?.phase_id)),owner:b?.phase_id??''};
  });
  const end=record(spec.end_strategy??spec.endStrategy);
  const mode=end.mode??(rules.length?'MANUAL':'IMMEDIATE');
  const finish=mode==='MANUAL'?'流程完成后继续监视，由操作员手动结束。':
    mode==='FIXED_DURATION'?'流程完成后继续监视 '+(end.durationSeconds??Number(end.durationMs??60000)/1000)+' 秒，再结束测试。':
    mode==='UNTIL_CONDITION'?'当 '+(condition((end.criteriaGroup??end.criteria_group) as Expectation)||'待补充的结束条件')+' 成立后结束测试。':'流程完成后结束测试。';
  const main=phases.filter(p=>!isInitialPhase(p)&&!p.parent_phase_id);
  const route=main.map(p=>p.name);
  const lead=route.length ? (phases.some(isInitialPhase)?'完成初始设置后，':'')+'依次进行'+route.map(name=>'「'+name+'」').join('、')+'。' :
    steps.length ? '按编制顺序执行 '+steps.length+' 个步骤。' : rules.length?'本次只进行过程判读，没有顺序步骤。':'尚未添加执行步骤或判读规则。';
  const global=watches.filter(w=>!w.owner);
  const highlights=watches.filter(w=>w.abort||w.scope==='跨阶段'||w.scope==='限时');
  const actionList=(id:string)=>steps.filter(s=>(s.phase_id??'')===id).map(describeStep);
  const init=phases.find(isInitialPhase);
  const prep=String(spec.initial_state_note||init?.description||'');
  const sections=phases.map((p,i)=>{
    const next=phases.slice(i+1).find(n=>n.parent_phase_id===p.parent_phase_id);
    const start=p.enter?.mode==='CONDITION'?boundary(p.enter)+'，满足后进入本阶段。':'';
    const exit=p.exit;
    const stop=exit?.mode==='DURATION'?'本阶段持续 '+secs(exit.duration_ms)+'。':exit?.mode==='CONDITION'?boundary(exit)+'后结束本阶段。':
      exit?.mode==='PARENT_EXIT'?'随父阶段结束。':exit?.mode==='STEPS_COMPLETED'&&!isInitialPhase(p)?'完成本段步骤及子阶段后结束。':
      exit?.mode==='NEXT_PHASE'&&next?.enter?.mode==='CONDITION'?'持续至进入「'+next.name+'」。':'';
    return {title:p.name,initial:isInitialPhase(p),parent:names.get(p.parent_phase_id??''),start,stop,
      note:sentence(isInitialPhase(p)?prep:p.description??''),steps:actionList(p.phase_id),watches:watches.filter(w=>w.owner===p.phase_id)};
  });
  const free=actionList('');
  if(free.length)sections.push({title:main.length?'其余执行步骤':'执行步骤',parent:undefined,initial:false,note:'',start:'',stop:'',steps:free,watches:[]});
  const pendingLink=!snapshot.profile&&(snapshot.profile_id||snapshot.profileId)?'细则引用了判读库准则，请在判读库中核对具体要求。':'';
  return {title:String(spec.name||'未命名细则'),lead,finish,global,highlights,sections,pendingLink,prep:init?'':prep};
}

export function describeWorkflow(spec:Json):string {
  const r=workflowReading(spec);
  const lines=[r.title,r.lead];
  const key=[...r.global,...r.highlights.filter(w=>w.owner)];
  if(key.length)lines.push('重点判读\n'+key.map(w=>w.name+'：'+w.detail).join('\n'));
  lines.push('结束条件\n'+r.finish);
  if(r.prep)lines.push('初始设置\n'+r.prep);
  if(r.pendingLink)lines.push(r.pendingLink);

  for(const s of r.sections) {
    const body=[s.note,s.start,...s.steps.map((text,i)=>s.steps.length>1?(i+1)+'. '+text:text),...s.watches.filter(w=>!r.highlights.includes(w)).map(w=>w.name+'：'+w.detail),s.stop].filter(Boolean);
    if(!body.length&&s.watches.length)continue;
    lines.push((s.parent?s.parent+' / ':'')+s.title+'\n'+(body.join('\n')||'未配置步骤或监视。'));
  }
  return lines.join('\n\n');
}
