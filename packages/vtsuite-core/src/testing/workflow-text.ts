import { describeExpectation, summarizeDispatch } from './review-text.js';
import { boundaryToExpectation, describePhaseBoundary, describePhaseRuleBinding, isInitialPhase, normalizePhases, phaseDisplayName, readPhaseBindings } from './phases.js';
import type { Json, Step, Expectation } from './step.js';

const record = (v: unknown): Json => v && typeof v==='object' ? v as Json : {};
const rows = (v: unknown): Json[] => Array.isArray(v) ? v.map(record) : [];
const condition = (e?:Expectation) => describeExpectation(e).join('，');

/** Plain text is derived from the same draft as the editor. No additional model request. */
export function describeWorkflow(spec:Json):string {
  const phases=normalizePhases(spec.phases), snapshot=record(spec.monitoring_snapshot);
  const bindings=readPhaseBindings(snapshot);
  const rules=rows(record(snapshot.profile).groups).flatMap(g=>rows(g.rules)).filter(r=>r.enabled!==false);
  const steps=rows(spec.steps) as Step[];
  const lines:string[]=[];
  const watches=(id:string)=>{
    for(const r of rules){
      const b=bindings[String(r.rule_id)];
      if((b?.phase_id??'')!==id)continue;
      const assertion=record(r.assertion);
      const expression=rows(assertion.criteria).map(c=>{
        const symbol:Record<string,string>={equal:'=',not_equal:'≠',less:'<',less_equal:'≤',greater:'>',greater_equal:'≥',approximately_equal:'≈'};
        const target=c.value??c.raw_target??(c.lower!=null?[c.lower,c.upper].join(' ~ '):'');
        const calc=record(c.calculation);
        const operand=Array.isArray(calc.telemetry_ids)?String(calc.method)+'('+calc.telemetry_ids.join('、')+')':c.telemetry_name||c.telemetry_id;
        if(c.op==='counter_increment')return String(operand)+(c.increment_mode==='none'?' 计数不增加':c.increment_mode==='any'?' 计数增加':' 计数增加 '+String(c.increment??1));
        if(c.op==='between'||c.op==='outside')return String(operand)+(c.op==='between'?' 在 ':' 不在 ')+String(target)+' 范围内';
        return [operand,symbol[String(c.op)]??c.op,target].filter(v=>v!==undefined&&v!=='').join(' ');
      }).join(assertion.logic==='OR'?' 或 ':' 且 ');
      const mode=record(r.judgement_interval).requirement;
      const what=({HOLD:'持续检查',REACH:'限时达标',CHECK_ONCE:'检查一次',PLOT_ONLY:'绘图',RECORD_CHANGES:'记录变化'} as Record<string,string>)[String(mode)]??'监视';
      const range=record(r.judgement_interval), start=record(range.start), end=record(range.end);
      const window=b?describePhaseRuleBinding(b,phases):
        start.type==='CONDITION'||end.type==='CONDITION'?'按本规则的遥测条件启停':
        end.type==='DURATION'?'持续 '+Number(end.duration_ms)/1000+' 秒':'全程';
      lines.push('◎ '+String(r.name)+'　'+what+' '+(expression||'待补充判据')+'（'+window+'）'+(r.alarm_action==='ABORT_TEST'?'，主动执行时违例终止测试':''));
    }
  };
  const actions=(id:string)=>{
    for(const step of steps.filter(s=>(s.phase_id??'')===id)){
      const label=({TEXT:'说明',VERDICT:'等待判读',COMMAND:'发令',CONDITIONAL_SINGLE:'按条件选择',JUMP:'跳转',CALL:'引用细则'})[step.step_kind];
      const expected=condition(step.expectation);
      const trigger=condition(step.dispatch?.criteria_group??undefined);
      const when=summarizeDispatch(step.dispatch).replace('等待遥测条件满足',trigger?'等待 '+trigger:'等待遥测条件满足');
      lines.push(step.sequence+'. '+[when==='立即执行'?'':when, label+'「'+(step.step_name||'未命名步骤')+'」',expected?'要求 '+expected:'',
        step.expectation?.timeout_ms?'判读时限 '+step.expectation.timeout_ms/1000+' 秒':'',
        step.expectation?.stable_for_ms?'连续满足 '+step.expectation.stable_for_ms/1000+' 秒':''].filter(Boolean).join('，'));
    }
  };
  if(rules.some(r=>!bindings[String(r.rule_id)])){lines.push('全程判读与自定义区间');watches('')}
  const initial=phases.find(isInitialPhase);
  if(!initial&&spec.initial_state_note)lines.push('初始设置　'+spec.initial_state_note);
  for(const p of phases){
    const explain=(side:'enter'|'exit')=>{
      const value=p[side];
      if(value?.mode==='NEXT_PHASE'&&!phases.slice(phases.indexOf(p)+1).some(next=>next.parent_phase_id===p.parent_phase_id))
        return p.parent_phase_id?'随父阶段结束':'随测试结束';
      if(value?.mode!=='CONDITION')return describePhaseBoundary(value,side,isInitialPhase(p));
      return [condition(boundaryToExpectation(value))||'条件待补充',value.stable_for_ms?'连续满足 '+value.stable_for_ms/1000+' 秒':'',
        value.timeout_ms?'限时 '+value.timeout_ms/1000+' 秒':''].filter(Boolean).join('，');
    };
    lines.push(phaseDisplayName(phases,p.phase_id)+'　进入：'+explain('enter')+'。结束：'+explain('exit')+'。');
    if(p.description)lines.push(p.description);
    actions(p.phase_id);watches(p.phase_id);
  }
  if(steps.some(s=>!s.phase_id)){lines.push('顺序步骤');actions('')}
  const end=record(spec.end_strategy??spec.endStrategy);
  const mode=end.mode??(rules.length?'MANUAL':'IMMEDIATE');
  lines.push('结束条件　'+(mode==='MANUAL'?'手动结束监视':mode==='FIXED_DURATION'?'继续监视 '+(end.durationSeconds??Number(end.durationMs)/1000)+' 秒':
    mode==='UNTIL_CONDITION'?'等待 '+(condition((end.criteriaGroup??end.criteria_group) as Expectation)||'待补充条件'):'流程完成后结束'));
  return lines.join('\n');
}
