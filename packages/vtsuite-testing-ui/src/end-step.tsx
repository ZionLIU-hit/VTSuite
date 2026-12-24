import React, { useId } from 'react';
import { GroupOptions } from './editor-card.js';
import { durationSeconds, endTimeoutMs, endTimingError } from './end-strategy.js';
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
  const error = condition && endTimingError(value);
  const modes = [
    ...(!pure ? [['IMMEDIATE','立即结束']] : []),
    ['UNTIL_CONDITION','遥测条件'], ['FIXED_DURATION','延时结束'], ['MANUAL','手动结束'],
  ];
  const timing = [
    ['startDelayMs','开始延迟','延迟到期后才判断条件'],
    ['stableForMs','连续满足','中途不满足则重新计时'],
    ['afterConditionDelayMs','触发后延时','触发后锁定，继续监视'],
    ['timeoutMs','等待上限','0 表示不限时'],
  ] as const;
  return <RowEditor.Provider value={{editing, edit, definitions}}>
    <section className="vt-test-inspector vt-end-editor" aria-label="结束步" onFocusCapture={leaveRow} onClick={leaveRow}>
      <header><strong>结束步</strong><span>{pure ? '监视启动后生效' : '最后一个执行步骤完成后生效'}</span></header>
      <div className="vt-test-inspector-body">
        <div className="vt-end-mode">
          <span id={id + '-mode'}>触发方式</span>
          <div role="group" aria-labelledby={id + '-mode'}>
            {modes.map(([key, name]) => <button type="button" key={key} aria-pressed={value.mode === key} onClick={() => {
              if (value.mode === key) return;
              const mode = key as EndStrategy['mode'];
              if (condition) lastCondition.current = value;
              if (value.mode === 'FIXED_DURATION') lastDelay.current = value;
              update(mode === 'UNTIL_CONDITION' ? lastCondition.current ?? {mode, criteriaGroup:group}
                : mode === 'FIXED_DURATION' ? lastDelay.current ?? {mode, durationSeconds:60} : {mode});
            }}>{name}</button>)}
          </div>
        </div>
        {condition ? <div className="vt-end-timing">
          {timing.map(([key,label,hint]) => <div key={key}>
            <SecondsField label={label} unitAfter value={key === 'timeoutMs' ? endTimeoutMs(value) : value[key]}
              minimumMs={0} maximumMs={604800000} onChange={ms => update(key === 'timeoutMs'
                ? {...value, timeoutSeconds:undefined, timeoutMs:ms} : {...value, [key]:ms})}/>
            <small title={key === 'timeoutMs' ? '从进入结束步算至触发，不含触发后延时' : undefined}>{hint}</small>
          </div>)}
          {error && <div role="alert">{error}</div>}
        </div> : <div className="vt-end-note">
          {value.mode === 'FIXED_DURATION' ? <SecondsField key="delay" label="延时" unitAfter value={Math.round(durationSeconds(value)*1000)}
            minimumMs={1} maximumMs={604800000} onChange={ms => update({mode:'FIXED_DURATION',durationSeconds:ms/1000})}/>
            : value.mode === 'MANUAL' ? '持续监视，直到在运行台手动结束。' : '最后一个步骤完成时，结束试验并停止过程监视。'}
        </div>}
        {condition && <div className="vt-end-conditions" data-criterion-group="trigger">
          <ExpectationEditor criteriaOnly expectation={group} groupKey={id} definitions={definitions}
            heading={<><h4>结束条件</h4><GroupOptions value={group} update={changeGroup} timing={false}/></>}
            browse={browse} validate={validate} update={changeGroup}/>
        </div>}
      </div>
    </section>
  </RowEditor.Provider>;
}
