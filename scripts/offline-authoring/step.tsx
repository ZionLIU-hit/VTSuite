export {applyPhaseRuleBinding} from '../../packages/vtsuite-testing-ui/src/model.js';
import React, { useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { ProcessRuleEditor } from '../../packages/vtsuite-testing-ui/src/process-rule-editor.js';
import { summarizeMonitoringRules } from '../../packages/vtsuite-testing-ui/src/companion-monitoring.js';
import { RuleScope } from '../../packages/vtsuite-testing-ui/src/phase-outline.js';
import type { Json, PhaseRuleBinding } from '../../packages/vtsuite-testing-ui/src/model.js';
import { StepEditor } from '../../packages/vtsuite-testing-ui/src/step-editor.js';
import { makeStep, phaseDisplayName, syncStepsWithPhases, type Specification, type Step } from '../../packages/vtsuite-testing-ui/src/model.js';
import { specialDetails } from '../../packages/vtsuite-testing-ui/src/special-commands.js';

type Props = {
  spec:Specification; initial:Step;
  write(step:Step):void;
  insert(step:Step):void;
  remove():void;
};
function Inspector({spec,initial,write,insert,remove}:Props) {
  const [step,setStep]=useState(initial);
  const update=(next:Step)=>{write(next);setStep(next)};
  const phases=spec.phases??[];
  const add=(copy:boolean)=>{
    const fresh=makeStep(copy?step.step_kind:'COMMAND');
    insert(copy?{...structuredClone(step),step_id:fresh.step_id,step_name:step.step_name+' 副本',establishes_anchor:undefined}:
      {...fresh,phase_id:step.phase_id,step_name:'新步骤'});
  };
  return <div className="vt-test-shell"><main className="vt-test-main">
    <div className="vt-test-stage"><div className="vt-test-editor-pane"><div className="vt-test-step-config">
      <StepEditor step={step} update={update} definitions={[]}
        resources={{offline:true,protocols:[],firmware:[],bins:[],stepTargets:spec.steps.slice(step.sequence).map(s=>({id:s.step_id,label:s.step_name}))}}
        tools={<div className="vt-phase-fields vt-phase-scope vt-step-tools">
          <label><span>所属阶段</span><select value={step.phase_id??''} onChange={e=>{
            const id=e.target.value;
            update({...step,phase_id:id||undefined,step_group:undefined,
              dispatch:!id && step.dispatch?.anchor==='ANCHOR_PHASE'?{...step.dispatch,anchor:'PREVIOUS_STEP'}:step.dispatch});
          }}><option value="">未分阶段</option>
            {phases.map(p=><option key={p.phase_id} value={p.phase_id}>{phaseDisplayName(phases,p.phase_id)}</option>)}
          </select></label>
          <button onClick={()=>add(false)}>插入步骤</button><button onClick={()=>add(true)}>复制</button>
          <button onClick={remove}>删除</button>
        </div>}/>
    </div></div></div>
  </main></div>;
}

let root:Root|undefined;
export function unmount(){root?.unmount();root=undefined}
export function mount(target:HTMLElement,props:Props) {
  root=createRoot(target);
  root.render(<Inspector {...props}/>);
}
export function order(spec:Specification){spec.steps=syncStepsWithPhases(spec.steps,spec.phases??[])}
export function summary(step:Step) {
  const p=step.payload;
  if(!p)return '—';
  const special=specialDetails(p);
  const name=p.command_id||p.bin_resource_id||'—';
  if(special)return [name,special.label,...special.rows.map(row=>row.name+' '+row.value)].join('\n');
  if(p.special_command)return name+'\n专用条目未完成或码字不一致';
  const writes=Array.isArray(p.addresses)?p.addresses:p.memory_writes??[];
  if(writes.length)return [name,'内存修改',...writes.map(row=>{const r=row.manualBlock??row;return String(r.qualifiedName??r.address??r.symbolId??'')+' = '+String(r.values??r.value??'')})].join('\n');
  return [name,...Object.entries(p.parameters??{}).map(([key,v])=>key+' = '+(typeof v==='object'?JSON.stringify(v):v))].join('\n');
}

type RuleProps = {
  spec:Specification; id:string; binding?:PhaseRuleBinding;
  write(rule:Json):void; changeScope(binding?:PhaseRuleBinding):void;
  remove():void; save():void;
};
function RuleInspector({spec,id,binding:initial,write,changeScope,remove,save}:RuleProps) {
  const [binding,setBinding]=useState(initial);
  const rule=summarizeMonitoringRules(spec.monitoring_snapshot??{}).find(row=>row.id===id);
  const [picker,setPicker]=useState<{text:string;title:string;max:number;done(rows:Json[]|null):void}>();
  if(!rule)return <p>未找到该判读规则</p>;
  const ids=[...new Set(picker?.text.split(/[，,\s]+/).filter(Boolean))];
  return <div className="vt-test-shell"><main className="vt-test-main"><div className="vt-test-stage">
    <div className="vt-test-editor-pane"><div className="vt-test-step-config">
      <section className="vt-test-inspector vt-process-inspector" aria-label="过程判读">
        <header className="vt-process-head"><strong>过程判读</strong>
          <div className="vt-process-actions"><button onClick={remove}>删除规则</button></div>
        </header>
        <div className="vt-test-inspector-body">
          <ProcessRuleEditor key={[binding?.phase_id,binding?.end_mode].join('/')} existing={rule} definitions={[]} offline commit={write} onSaveDraft={save}
            phaseBound={!!binding} schedule={!!spec.phases?.length &&
              <RuleScope phases={spec.phases} binding={binding} change={next=>{changeScope(next);setBinding(next)}}/>}
            browseRule={(max,ids,done,title)=>{setPicker({text:ids.join(', '),max,title:title||'遥测变量',done});return undefined;}}/>
          {picker&&<div className="vt-test-toolbar"><label>{picker.title}
            <input value={picker.text} placeholder="遥测 ID，用逗号分隔" onChange={e=>setPicker({...picker,text:e.target.value})}/></label>
            <button disabled={!!picker.max && ids.length>picker.max} onClick={()=>{picker.done(ids.map(id=>({id})));setPicker(undefined)}}>使用所填变量</button>
            <button onClick={()=>{picker.done(null);setPicker(undefined)}}>取消</button></div>}
        </div>
      </section>
    </div></div>
  </div></main></div>;
}
export function mountRule(target:HTMLElement,props:RuleProps) {
  root=createRoot(target);
  root.render(<RuleInspector {...props}/>);
}
