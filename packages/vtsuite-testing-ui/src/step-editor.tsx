import React, { useEffect, useRef, useState } from 'react';
import { ReportSettings } from '../../vtsuite-library-ui/src/judgement-output.js';
import { commandKey, type CommandCatalog } from './command-shelf.js';
import { SecondsField } from './seconds-field.js';
import { Dialog, NumberField, SelectField, TextField } from './components.js';
import { CommandFields, type TcRead } from './command-fields.js';
import { asJson, summarizeDispatch, bindPickedTelemetry, rebindTelemetry, changeStepKind, newId, stepKinds, switchValueSource, telemetryAtom, telemetryIdentity, type Atom, type Branch, type Dispatch, type Expectation, type Json, type Payload, type Step, type StepKind } from './model.js';

export type CriterionValidator = (criterion: Atom) => Promise<{ valid: boolean; error?: string; references?: string[] }>;
export type TelemetryPicker = (complete: (definitions: Json[]) => void) => void;
export type ResourceChoice = { id: string; label: string };
export type EditorResources = { loadedProtocols?: ResourceChoice[]; catalog?: CommandCatalog; fileRevision?: unknown; fileError?: string; loadingFiles?: boolean; refreshFiles?(): void; protocols: ResourceChoice[]; bins: ResourceChoice[]; firmware: ResourceChoice[]; specifications?: ResourceChoice[]; stepTargets?: ResourceChoice[]; readCommand?: TcRead; validateCriterion?: CriterionValidator };
const blankExpectation = (): Expectation => ({ mode: 'STRUCTURED', logic: 'AND', timeout_ms: 10000, stable_for_ms: 0, atoms: [] });
const ops: [string, string][] = [
  ['equal', '='], ['not_equal', '≠'], ['greater', '>'], ['greater_equal', '≥'], ['less', '<'], ['less_equal', '≤'],
  ['approximately_equal', '≈'], ['between', '∈'], ['outside', '∉'], ['enum_equal', '= 枚举'], ['counter_increment', 'Δ ='],
];
const opHints: Record<string, string> = {
  approximately_equal: '约等于', between: '在区间内（含边界）', outside: '在区间外',
  enum_equal: '枚举等于', counter_increment: '计数增加，按遥测原码位宽回绕',
};
const triggerModes: [string, string][] = [['IMMEDIATE', '立即'], ['DELAY', '延时'], ['CONDITION', '遥测条件']];
function target(value: string) {
  if (value !== '' && !/^0x/i.test(value) && Number.isFinite(Number(value))) return Number(value);
  return value;
}
function withAtoms(expectation: Expectation, atoms: Atom[]): Expectation {
  const formulas = atoms.filter(atom => atom.kind === 'FORMULA').length;
  return { ...expectation, atoms, mode: formulas ? (formulas === atoms.length ? 'FORMULA' : 'HYBRID') : 'STRUCTURED' };
}

export function StepEditor({ step, update, resources, definitions, browse, close }: {
  step: Step; update(step: Step): void; resources: EditorResources; definitions: Json[]; browse?: TelemetryPicker; close?(): void;
}) {
  const patch = (change: Partial<Step>) => update({ ...step, ...change });
  const branches = step.payload?.conditional_branches ?? [];
  const patchBranch = (index: number, value: Branch) => patch({ payload: { ...step.payload, dispatch_mode: 'CONDITIONAL_SINGLE',
    conditional_branches: branches.map((branch, branchIndex) => branchIndex === index ? value : branch) } });
  const showCommand = step.step_kind === 'COMMAND';
  const dispatch = step.dispatch ?? {};
  const triggerMode = dispatch.mode ?? 'IMMEDIATE';
  return <section className="vt-test-inspector" aria-label="步骤配置">
    <header><span className="vt-test-step-index">{step.sequence || '—'}</span><strong>步骤配置</strong>
      {close && <button className="vt-test-icon" aria-label="关闭步骤配置" onClick={close}>×</button>}</header>
    <div className="vt-test-inspector-body">
      <div className="vt-test-step-identity">
        <TextField label="步骤名称" value={step.step_name} onChange={step_name => patch({ step_name })}/>
        <SelectField label="步型" value={step.step_kind} options={Object.entries(stepKinds)} onChange={value => update(changeStepKind(step, value as StepKind))}/>
        {step.step_kind === 'TEXT' && <div className="vt-test-full"><TextField label="步骤说明" multiline value={step.description ?? ''} onChange={description => patch({ description })}/></div>}
      </div>
      {(step.step_kind !== 'TEXT' || triggerMode !== 'IMMEDIATE') && <details data-criterion-group="trigger" className="vt-test-block vt-test-trigger" open={triggerMode !== 'IMMEDIATE'}>
        <summary>步骤触发<small>{summarizeDispatch(dispatch)}</small></summary>
        <DispatchEditor dispatch={dispatch} update={dispatch => patch({ dispatch })} definitions={definitions} browse={browse} validate={resources.validateCriterion}/>
      </details>}
      {showCommand && <details className="vt-test-block vt-test-action" open>
        <summary>指令<small>{step.payload?.command_id || (step.payload?.bin_resource_id ? 'BIN 指令文件' : '选择本步指令')}</small></summary>
        <PayloadEditor payload={step.payload ?? {}} update={payload => patch({ payload })} resources={resources}/>
      </details>}
      {step.step_kind === 'CALL' && <fieldset><legend>引用细则</legend>
        <ResourceField label="目标细则" value={step.payload?.call_specification_id ?? ''} options={resources.specifications ?? []}
          onChange={call_specification_id => patch({ payload: { ...step.payload, call_specification_id } })}/>
      </fieldset>}
      {step.step_kind === 'JUMP' && <fieldset><legend>跳转</legend><ResourceField label="跳转目标" value={step.target_step_id ?? ''}
        options={resources.stepTargets ?? []} onChange={target_step_id => patch({ target_step_id })}/></fieldset>}
      {step.step_kind === 'CONDITIONAL_SINGLE' && <fieldset><legend>单选分支</legend>
        {branches.map((branch, index) => <details className="vt-test-atom" data-branch-index={index} key={branch.branch_id}>
          <summary>{branch.name || '分支 ' + (index + 1)}</summary>
          <div className="vt-test-step-identity">
            <TextField label="分支名称" value={branch.name ?? ''} onChange={name => patchBranch(index, { ...branch, name })}/>
            <button onClick={() => patch({ payload: { ...step.payload, conditional_branches: branches.filter((_, n) => n !== index) } })}>删除分支</button>
          </div>
          <fieldset data-criterion-group="branch-trigger"><legend>分支触发判据</legend>
            <ExpectationEditor expectation={branch.criteria_group ?? branch.dispatch?.criteria_group ?? blankExpectation()} update={criteria_group => patchBranch(index, { ...branch, criteria_group })} definitions={definitions} browse={browse} validate={resources.validateCriterion} criteriaOnly/>
          </fieldset>
          <fieldset><legend>分支指令</legend>
            <PayloadEditor payload={branch.payload ?? {}} update={payload => patchBranch(index, { ...branch, payload })} resources={resources}/>
          </fieldset>
          <fieldset data-criterion-group="branch-expectation"><legend>分支结果判读</legend>
            <ExpectationEditor expectation={branch.expectation ?? blankExpectation()} update={expectation => patchBranch(index, { ...branch, expectation })} definitions={definitions} browse={browse} validate={resources.validateCriterion}/>
          </fieldset>
        </details>)}
        <button onClick={() => patch({ payload: { ...step.payload, dispatch_mode: 'CONDITIONAL_SINGLE',
          conditional_branches: [...branches, { branch_id: newId('branch'), name: '', dispatch: { mode: 'CONDITION' } }] } })}>添加分支</button>
      </fieldset>}
      {(step.step_kind === 'VERDICT' || showCommand) && <details data-criterion-group="expectation" className="vt-test-block vt-test-verdict"
        open={step.step_kind === 'VERDICT' || !!step.expectation?.atoms?.length}>
        <summary>结果判读<small>{step.expectation?.atoms?.length ? step.expectation.atoms.length + ' 条判据' : showCommand ? '未配置 · 可选' : '添加判据'}</small></summary>
        <ExpectationEditor expectation={step.expectation ?? blankExpectation()} update={expectation => patch({ expectation })} definitions={definitions} browse={browse} validate={resources.validateCriterion}/>
      </details>}
      <details className="vt-test-step-options">
        <summary>高级设置</summary>
        {step.step_kind !== 'TEXT' && <TextField label="步骤说明" multiline value={step.description ?? ''} onChange={description => patch({ description })}/>}
        <div className="vt-test-step-row">
          <label className="vt-test-check"><input type="checkbox" checked={step.establishes_anchor === 'T0'} onChange={event => patch({ establishes_anchor: event.target.checked ? 'T0' : '' })}/>建立 T0</label>
          <label className="vt-test-check"><input type="checkbox" checked={!!step.require_manual_confirm} onChange={event => patch({ require_manual_confirm: event.target.checked })}/>执行前人工确认</label>
          {step.step_kind === 'CALL' && <NumberField label="发布版本号（可选）" optional minimum={1} value={step.payload?.publication_revision}
            onChange={publication_revision => patch({ payload: { ...step.payload, publication_revision } })}/>}
        </div>
      </details>
    </div>
  </section>;
}
function DispatchEditor({ dispatch, update, definitions, browse, validate }: {
  dispatch: Dispatch; update(value: Dispatch): void; definitions: Json[]; browse?: TelemetryPicker; validate?: CriterionValidator;
}) {
  const patch = (change: Partial<Dispatch>) => update({ ...dispatch, ...change });
  return <>
    <div className="vt-test-step-row vt-test-timing">
      <SelectField label="触发方式" value={dispatch.mode ?? 'IMMEDIATE'} options={triggerModes}
        onChange={mode => patch({ mode, anchor: mode === 'DELAY' ? dispatch.anchor || 'TEST_STARTED' : 'TEST_STARTED', delay_ms: mode === 'DELAY' ? dispatch.delay_ms ?? 0 : 0,
          ...(mode === 'CONDITION' ? {} : { criteria_group: undefined, after_condition_delay_ms: undefined, timeout_ms: undefined }) })}/>
      {dispatch.mode === 'DELAY' && <>
        <SelectField label="时间锚点" value={dispatch.anchor ?? 'TEST_STARTED'} options={ [['TEST_STARTED', '试验开始'], ['PREVIOUS_STEP', '上一步完成'], ['ANCHOR_T0', 'T0'], ['ANCHOR_F0', 'F0']] } onChange={anchor => patch({ anchor })}/>
        <SecondsField label="延时" minimumMs={0} value={dispatch.delay_ms} onChange={delay_ms => patch({ delay_ms })}/>
      </>}
      {dispatch.mode === 'CONDITION' && <>
        <SecondsField label="条件满足后延时" minimumMs={0} value={dispatch.after_condition_delay_ms} onChange={after_condition_delay_ms => patch({ after_condition_delay_ms })}/>
        <SecondsField label="触发条件等待上限" minimumMs={1} value={dispatch.timeout_ms ?? 15000} onChange={timeout_ms => patch({ timeout_ms })}/>
      </>}
      {dispatch.mode === 'CONDITION' && (dispatch.criteria_group?.atoms?.length ?? 0) > 1 &&
        <SelectField label="组合方式" value={dispatch.criteria_group?.logic ?? 'AND'} options={ [['AND', '全部满足'], ['OR', '任一满足']] }
          onChange={logic => patch({ criteria_group: { ...dispatch.criteria_group!, logic: logic as 'AND' | 'OR' } })}/>}
    </div>
    {dispatch.mode === 'CONDITION' && <ExpectationEditor expectation={dispatch.criteria_group ?? blankExpectation()}
      update={criteria_group => patch({ criteria_group })} definitions={definitions} browse={browse} validate={validate} criteriaOnly inlineLogic/>}
  </>;
}
function ResourceField({ label, value, options, onChange }: { label: string; value: string; options: ResourceChoice[]; onChange(value: string): void }) {
  if (options.length || label === 'BIN 指令文件') return <SelectField label={label} value={value}
    options={ [['', options.length ? '请选择' : '暂无可用资源'], ...(value && !options.some(item => item.id === value) ? [[value, '已引用的资源不在列表中'] as [string, string]] : []), ...options.map(item => [item.id, item.label] as [string, string])] } onChange={onChange}/>;
  return <TextField label={label + '标识'} value={value} onChange={onChange}/>;
}
function PayloadEditor({ payload, update, resources }: { payload: Payload; update(value: Payload): void; resources: EditorResources }) {
  const patch = (change: Partial<Payload>) => update({ ...payload, ...change });
  const source = payload.command_source === 'bin_artifact' ? 'bin' : payload.command_source === 'firmware_memory' ? 'memory_write' : payload.command_source ?? 'protocol_command';
  const memory = source === 'memory_write';
  const protocol = payload.protocol_resource_id ?? '';
  const commands = resources.catalog;
  const currentKey = payload.command_id ? commandKey(protocol, payload.command_id) : '';
  const options = (commands?.rows ?? []).map(row => [commandKey(row.protocolResourceId, row.id), row.label] as [string, string]);
  if (currentKey && !options.some(([key]) => key === currentKey)) {
    const sourceName = resources.protocols.find(row => row.id === protocol)?.label.replace(/\.json$/i, '');
    options.unshift([currentKey, [payload.command_id, sourceName, !commands?.loading && '已引用'].filter(Boolean).join(' · ')]);
  }
  const [next, setNext] = useState<Payload>();
  const replace = (value: Payload) => {
    if (Object.keys(asJson(payload.parameters)).length || Object.keys(asJson(payload.header_parameters)).length
      || payload.memory_writes?.length || payload.physical_commands?.length) setNext(value);
    else update(value);
  };
  const chooseCommand = (key: string) => {
    const row = commands?.rows.find(entry => commandKey(entry.protocolResourceId, entry.id) === key);
    if (!row || key === currentKey) return;
    const binding = { protocol_resource_id: row.protocolResourceId, command_id: row.id, target_type: row.targetType || 'standard' };
    replace(memory ? { ...payload, ...binding, header_parameters: {} }
      : { dispatch_mode: 'FIXED', command_source: 'protocol_command', ...binding, parameters: {} });
  };
  const parameters = asJson(memory ? payload.header_parameters : payload.parameters);
  const assignParameters = (values: Json) => patch(memory ? { header_parameters: values } : { parameters: values });
  const rename = (old: string, value: string) => {
    if (!value || Object.prototype.hasOwnProperty.call(parameters, value) || old === value) return;
    assignParameters(Object.fromEntries(Object.entries(parameters).map(([field, stored]) => [field === old ? value : field, stored])));
  };
  const manualFields = <div className="vt-test-nested">
    {memory && <strong>指令头字段</strong>}
    {Object.entries(parameters).map(([field, value]) => <div key={field} className="vt-test-parameter-row">
      <label className="vt-test-field"><span>参数名</span><input readOnly={!memory} defaultValue={field} onBlur={event => {
        rename(field, event.target.value.trim());
        event.currentTarget.value = field;
      }}/></label>
      <TextField label="本步取值" value={typeof value === 'string' ? value : textOfParameter(value)}
        onChange={newValue => assignParameters({ ...parameters, [field]: typeof value === 'boolean' ? newValue === 'true' : newValue })}/>
      <button className="vt-test-icon" aria-label={'移除字段 ' + field} onClick={() =>
        assignParameters(Object.fromEntries(Object.entries(parameters).filter(([key]) => key !== field)))}>×</button>
    </div>)}
    {memory && <button onClick={() => {
      let index = 1;
      while (Object.prototype.hasOwnProperty.call(parameters, '字段' + index)) index++;
      assignParameters({ ...parameters, ['字段' + index]: '' });
    }}>添加指令头参数</button>}
  </div>;
  return <div className="vt-test-step-row vt-test-payload">
    {next && <Dialog title="切换本步指令" close={() => setNext(undefined)} actions={<>
      <button onClick={() => setNext(undefined)}>取消</button>
      <button className="vt-test-primary" onClick={() => { update(next); setNext(undefined); }}>切换指令</button>
    </>}><p>切换后将清空本步已有的指令参数。触发条件和结果判读会保留。</p></Dialog>}
    <SelectField label="指令来源" value={source} options={ [['protocol_command', '协议指令'], ['bin', 'BIN 指令文件'], ['memory_write', '固件内存写']] }
      onChange={command_source => replace({ command_source, dispatch_mode: 'FIXED' })}/>
    <SelectField label="目标通道" value={payload.target_type ?? 'standard'} options={ [['standard', '标准通道'], ['dynamics', '动力学通道']] } onChange={target_type => patch({ target_type })}/>
    {(source === 'protocol_command' || memory) && <>
      <SelectField label={memory ? '封装指令' : '协议指令'} value={currentKey} disabled={!commands?.rows.length}
        options={ [['', commands?.loading ? '正在读取…' : commands?.error ? '指令读取失败' : commands?.rows.length ? '选择已加载指令' : '请在遥控中加载协议'], ...options] }
        onChange={chooseCommand}/>
      {(resources.fileError || commands?.error) && <p className="vt-test-full vt-test-inline-alert">{commands?.error || resources.fileError} {resources.refreshFiles && <button onClick={resources.refreshFiles}>重试</button>}</p>}
    </>}
    {(source === 'protocol_command' || memory) && <div className="vt-test-full">
      {source === 'protocol_command' && resources.readCommand ? <CommandFields key={String(payload.protocol_resource_id) + ':' + String(payload.command_id)}
        read={resources.readCommand} protocolResourceId={payload.protocol_resource_id ?? ''} commandId={payload.command_id ?? ''}
        parameters={parameters} onChange={assignParameters}
        fallback={Object.keys(parameters).length ? <details><summary>已保存的本步参数</summary>{manualFields}</details> : null}/> : manualFields}
    </div>}
    {source === 'bin' && <ResourceField label="BIN 指令文件" value={payload.bin_resource_id ?? ''} options={resources.bins} onChange={bin_resource_id => patch({ bin_resource_id })}/>}
    {['firmware_memory', 'memory_write'].includes(source) && <>
      <ResourceField label="固件" value={payload.firmware_resource_id ?? ''} options={resources.firmware} onChange={firmware_resource_id => patch({ firmware_resource_id })}/>
      <div className="vt-test-full vt-test-nested">
        {(payload.memory_writes ?? []).map((write, index, writes) => <div key={index} className="vt-test-parameter-row">
          <TextField label="符号名" value={String(write.qualifiedName ?? write.symbolId ?? '')} onChange={qualifiedName => patch({ memory_writes: writes.map((item, n) => n === index ? { ...item, qualifiedName } : item) })}/>
          <TextField label="写入值" value={String(write.value ?? '')} onChange={value => patch({ memory_writes: writes.map((item, n) => n === index ? { ...item, value } : item) })}/>
          <button className="vt-test-icon" aria-label="移除此内存写" onClick={() => patch({ memory_writes: writes.filter((_, n) => n !== index) })}>×</button>
        </div>)}
        <button onClick={() => patch({ memory_writes: [...payload.memory_writes ?? [], { qualifiedName: '', value: '' }] })}>添加符号写入</button>
      </div>
    </>}
  </div>;
}
function textOfParameter(value: unknown) {
  return typeof value === 'object' && value !== null ? JSON.stringify(value) : String(value ?? '');
}
function ExpectationEditor({ expectation, update, definitions, browse, validate, criteriaOnly = false, inlineLogic = false }: {
  expectation: Expectation; update(value: Expectation): void; definitions: Json[]; browse?: TelemetryPicker; validate?: CriterionValidator; criteriaOnly?: boolean; inlineLogic?: boolean;
}) {
  const atoms = expectation.atoms ?? [];
  const change = (newAtoms: Atom[]) => update(withAtoms(expectation, newAtoms));
  const rebind = (index: number, updated: Atom) => change(atoms.map((atom, n) => n === index ? updated : atom));
  const patch = (index: number, changeAtom: Partial<Atom>) => change(atoms.map((atom, n) => n === index ? { ...atom, ...changeAtom } : atom));
  const references = definitions.map(definition => telemetryIdentity(telemetryAtom(definition)));
  const suggestions = references.map(definition => definition.telemetryId).filter(Boolean);
  const formulaSuggestions = references.map(definition => definition.sourceId && definition.packetId
    ? [definition.sourceId, definition.packetId, definition.telemetryId].join('/') : definition.telemetryId).filter(Boolean);
  return <div className="vt-test-expectation">
    {(!criteriaOnly || (atoms.length > 1 && !inlineLogic)) && <div className="vt-test-step-row vt-test-timing">
      {!criteriaOnly && <>
        <SecondsField label="结果判读时限" minimumMs={0} value={expectation.timeout_ms ?? 15000} onChange={timeout_ms => update({ ...expectation, timeout_ms })}/>
        <SecondsField label="连续满足时长" minimumMs={0} value={expectation.stable_for_ms} onChange={stable_for_ms => update({ ...expectation, stable_for_ms })}/>
      </>}
      {atoms.length > 1 && <SelectField label="组合方式" value={expectation.logic ?? 'AND'} options={ [['AND', '全部满足'], ['OR', '任一满足']] }
        onChange={logic => update({ ...expectation, logic: logic as 'AND' | 'OR' })}/>}
    </div>}
    {atoms.map((atom, index) => <div className="vt-test-criterion" data-criterion-index={index} key={index} role="group"
      aria-label={'第 ' + (index + 1) + ' 条' + (atom.kind === 'FORMULA' ? '公式判据' : '单参数判据')}>
      {atom.kind === 'FORMULA' ? <div className="vt-test-formula">
        <FormulaField atom={atom} suggestions={formulaSuggestions} validate={validate} onChange={expression => patch(index, { expression })}/>
        <label className="vt-test-check"><input type="checkbox" checked={!!atom.partial_logic} onChange={event => patch(index, { partial_logic: event.target.checked })}/>允许部分逻辑短路</label>
      </div> : <div className="vt-test-criterion-fields" data-op={atom.op}>
        <TextField label="遥测标识" placeholder="遥测标识" value={telemetryIdentity(atom).telemetryId} suggestions={suggestions} onChange={telemetryId => {
          const matches = references.filter(reference => reference.telemetryId === telemetryId);
          rebind(index, rebindTelemetry(atom, matches.length === 1 ? matches[0] : { telemetryId, sourceId: '', packetId: '' }));
        }}/>
        <SelectField label="值类型" value={atom.value_source ?? 'ENGINEERING'} options={ [['ENGINEERING', '工程值'], ['RAW', '原码']] }
          onChange={value_source => patch(index, switchValueSource(atom, value_source as 'ENGINEERING' | 'RAW'))}/>
        <label className="vt-test-field"><span>运算符</span><select title={opHints[atom.op ?? ''] || '运算符'}
          value={atom.op ?? 'equal'} onChange={event => { const op = event.currentTarget.value; patch(index, {
            op, ...(op === 'approximately_equal' && !atom.tolerance_mode ? { tolerance_mode: 'absolute' } : {}),
            ...(op === 'counter_increment' && atom.increment == null && atom.counter_increment == null
              ? { increment: 1, counter_increment: 1 } : {}),
        }); }}>
          {atom.op && !ops.some(([id]) => id === atom.op) && <option value={atom.op}>{atom.op}</option>}
          {ops.map(([id, symbol]) => <option key={id} value={id} title={opHints[id]} aria-label={opHints[id]}>{symbol}</option>)}
        </select></label>
        {atom.op === 'between' || atom.op === 'outside' ? <div className="vt-test-range">
          <TextField label="下限" placeholder="下限" value={String(atom.lower ?? '')} onChange={lower => patch(index, { lower })} onBlur={value => patch(index, { lower: atom.value_source === 'RAW' ? value : target(value) })}/>
          <span aria-hidden="true">至</span>
          <TextField label="上限" placeholder="上限" value={String(atom.upper ?? '')} onChange={upper => patch(index, { upper })} onBlur={value => patch(index, { upper: atom.value_source === 'RAW' ? value : target(value) })}/>
        </div> : atom.op === 'counter_increment' ?
          <NumberField label="增加次数" minimum={1} value={Number(atom.increment ?? atom.counter_increment ?? 1)} onChange={increment => patch(index, { increment, counter_increment: increment })}/> :
          <TextField label="目标值" value={String(atom.value ?? '')} placeholder={atom.value_source === 'RAW' ? '原码目标值' : '目标值'}
            onChange={value => patch(index, { value, ...(atom.value_source === 'RAW' ? { raw_target: value } : {}) })}
            onBlur={value => { if (atom.value_source !== 'RAW') patch(index, { value: target(value) }); }}/>}
        {atom.op === 'approximately_equal' && <div className="vt-test-tolerance">
          <SelectField label="容差类型" value={atom.tolerance_mode ?? 'absolute'} options={ [['absolute', '绝对容差'], ['percentage', '相对容差 %']] } onChange={tolerance_mode => patch(index, { tolerance_mode })}/>
          {atom.tolerance_mode === 'percentage' ?
            <NumberField label="相对容差（%）" optional minimum={0} step={0.01}
              value={atom.relative_tolerance == null ? undefined : atom.relative_tolerance * 100}
              onChange={value => patch(index, { relative_tolerance: value == null ? undefined : value / 100 })}/> :
            <NumberField label="绝对容差" optional minimum={0} step={0.0001} value={atom.absolute_tolerance}
              onChange={absolute_tolerance => patch(index, { absolute_tolerance, tolerance_mode: atom.tolerance_mode || 'absolute' })}/>}
        </div>}
      </div>}
      <button aria-label={'移除第 ' + (index + 1) + ' 条判据'} className="vt-test-icon" onClick={() => change(atoms.filter((_, n) => n !== index))}>×</button>
      {atom.kind !== 'FORMULA' && references.filter(ref => ref.telemetryId === telemetryIdentity(atom).telemetryId).length > 1 &&
        (!telemetryIdentity(atom).sourceId || !telemetryIdentity(atom).packetId) &&
        <div className="vt-test-inline-alert">存在同名遥测，请从列表选择具体参数。
          {browse && <button onClick={() => browse(selection => {
            if (selection[0]) rebind(index, rebindTelemetry(atom, telemetryIdentity(telemetryAtom(selection[0]))));
          })}>选择绑定…</button>}
        </div>}
    </div>)}
    <div className="vt-test-actions">
      <button onClick={() => change([...atoms, telemetryAtom({})])}>添加单参</button>
      <button onClick={() => change([...atoms, { kind: 'FORMULA', expression: '', partial_logic: true }])}>添加公式</button>
      {browse && <button onClick={() => browse(selection => change(bindPickedTelemetry(atoms, selection)))}>选取遥测…</button>}
    </div>
    {!criteriaOnly && atoms.length > 0 && <ReportSettings value={expectation.report} browse={browse}
      onChange={report => update({ ...expectation, report })}/>}
  </div>;
}
function FormulaField({ atom, suggestions, validate, onChange }: { atom: Atom; suggestions: string[]; validate?: CriterionValidator; onChange(expression: string): void }) {
  const expression = atom.expression ?? '';
  const input = useRef<HTMLTextAreaElement>(null);
  const [picked, pick] = useState('');
  const [suffix, setSuffix] = useState('value');
  const [result, setResult] = useState<{ expression: string; valid: boolean; error?: string }>();
  useEffect(() => {
    if (!validate || !expression.trim()) return;
    let live = true;
    const timer = setTimeout(() => {
      void validate({ kind: 'FORMULA', expression, partial_logic: !!atom.partial_logic }).then(response => {
        if (live) setResult({ expression, ...response });
      }).catch(error => {
        if (live) setResult({ expression, valid: false, error: error instanceof Error ? error.message : String(error) });
      });
    }, 420);
    return () => { live = false; clearTimeout(timer); };
  }, [expression, validate, atom.partial_logic]);
  const insert = () => {
    const reference = picked.trim();
    const quote = String.fromCharCode(96);
    if (!reference || reference.includes(quote)) return;
    const token = quote + reference + quote + '.' + suffix;
    const start = input.current?.selectionStart ?? expression.length;
    const end = input.current?.selectionEnd ?? start;
    onChange(expression.slice(0, start) + token + expression.slice(end));
    requestAnimationFrame(() => { input.current?.focus(); input.current?.setSelectionRange(start + token.length, start + token.length); });
  };
  return <>
    <label className="vt-test-field"><span>表达式</span><textarea ref={input} value={expression} onChange={event => onChange(event.target.value)}
      placeholder="abs(参数.value - 参数.pre1) < 0.2"/></label>
    {!!suggestions.length && <div className="vt-test-step-row vt-test-insert">
      <TextField label="插入遥测引用" value={picked} suggestions={suggestions} onChange={pick}/>
      <SelectField label="取值" value={suffix} onChange={setSuffix} options={[
        ['value', '当前工程值'], ['raw', '当前原码'], ['baseline', '发令前基线'],
        ...Array.from({ length: 9 }, (_, index) => ['pre' + (index + 1), '前第 ' + (index + 1) + ' 条有效样本'] as [string, string]),
      ]}/>
      <button disabled={!picked.trim()} onClick={insert}>插入引用</button>
    </div>}
    <details className="vt-test-hint"><summary>公式用法</summary>
      <code>.value</code> 当前值　<code>.pre1～.pre9</code> 历史样本　<code>.baseline</code> 发令前基线　<code>INENUM()</code> 枚举
    </details>
    {expression.trim() && result?.expression === expression && !result.valid && <p role="status" className="vt-test-inline-alert">
      {result.error || '请检查公式和引用的遥测。'}
    </p>}
  </>;
}
