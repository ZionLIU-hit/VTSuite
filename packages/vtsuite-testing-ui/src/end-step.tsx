import React, { useId } from 'react';
import { GroupOptions } from './editor-card.js';
import { durationSeconds, endTimeoutMs } from './end-strategy.js';
import type { EndStrategy, Expectation, Json } from './model.js';
import { SecondsField } from './seconds-field.js';
import { ExpectationEditor, RowEditor, useCriterionRowEditor, type CriterionValidator, type TelemetryPicker } from './step-editor.js';

export function EndStep({value, update, pure, definitions, browse, validate}:{
  value:EndStrategy; update(next:EndStrategy):void; pure:boolean;
  definitions:Json[]; browse?:TelemetryPicker; validate?:CriterionValidator;
}) {
  const id = useId();
  const { editing, edit, leaveRow } = useCriterionRowEditor();
  const lastCondition = React.useRef<EndStrategy>();
  const lastDelay = React.useRef<EndStrategy>();
  const condition = value.mode === 'UNTIL_CONDITION';
  const group:Expectation = value.criteriaGroup ?? {mode:'STRUCTURED',logic:'AND',atoms:[]};
  const changeGroup = (criteriaGroup:Expectation) => update({...value, criteriaGroup});
  const timeout = endTimeoutMs(value);
  return <RowEditor.Provider value={{editing, edit, definitions}}>
    <section className="vt-test-inspector vt-end-editor" aria-label="结束步" onFocusCapture={leaveRow} onClick={leaveRow}>
      <header><strong>结束步</strong><span>{pure ? '监视启动后生效' : '最后一个执行步骤完成后生效'}</span></header>
      <div className="vt-test-inspector-body">
        <div className="vt-end-strategy">
          <label>触发方式<select value={value.mode} onChange={e => {
            const mode = e.target.value as EndStrategy['mode'];
            if (condition) lastCondition.current = value;
            if (value.mode === 'FIXED_DURATION') lastDelay.current = value;
            update(mode === 'UNTIL_CONDITION' ? lastCondition.current ?? {mode, criteriaGroup:group}
              : mode === 'FIXED_DURATION' ? lastDelay.current ?? {mode, durationSeconds:60} : {mode});
          }}>
            {!pure && <option value="IMMEDIATE">立即结束</option>}
            <option value="UNTIL_CONDITION">遥测条件</option>
            <option value="FIXED_DURATION">延时结束</option>
            <option value="MANUAL">手动结束</option>
          </select></label>
          {condition && <>
            <GroupOptions value={group} update={changeGroup} timing={false}/>
            <SecondsField key="timeout" label="等待上限" value={timeout} minimumMs={0} maximumMs={604800000}
              onChange={timeoutMs => update({...value, timeoutSeconds:undefined, timeoutMs})}/>
          </>}
          {value.mode === 'FIXED_DURATION' && <SecondsField key="delay" label="延时" value={Math.round(durationSeconds(value)*1000)}
            minimumMs={1} maximumMs={604800000} onChange={ms => update({mode:'FIXED_DURATION',durationSeconds:ms/1000})}/>}
        </div>
        {condition && <div className="vt-end-conditions" data-criterion-group="trigger">
          <h4>结束条件</h4>
          <ExpectationEditor criteriaOnly expectation={group} groupKey={id} definitions={definitions}
            browse={browse} validate={validate} update={changeGroup}/>
        </div>}
        <div className="vt-test-hint">{condition
          ? '条件满足时结束测试。' + (timeout ? '超时未满足则测试失败。' : '等待上限为 0 时不限时。')
          : value.mode === 'MANUAL' ? '在运行台点击「结束监视并完成」结束测试。'
          : value.mode === 'FIXED_DURATION' ? '延时期间继续执行过程判读。' : '最后一个执行步骤完成时结束测试。'}</div>
      </div>
    </section>
  </RowEditor.Provider>;
}
