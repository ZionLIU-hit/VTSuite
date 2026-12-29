import type { BinDiagnostics, BinIssue } from './bin-diagnostics.js';
import { counterChoices, counterChoice, modeForChoice } from '../../vtsuite-monitoring/src/counter.js';
import { counterAtom } from './model.js';
import type { RouteRule } from '../../vtsuite-telecommand-ui/src/route-defaults.js';
import { acceptsContent, type PendingRoute } from '../../vtsuite-telecommand-ui/src/pending.js';
import { availableBindings, endpointLabel, envelopeLabel, resolveBinding } from '../../vtsuite-telecommand-ui/src/route-pairs.js';
import { emptySpecial, specialPatch } from './special-commands.js';
import React, { useEffect, useId, useMemo, useRef, useState } from 'react';
import { EditorCard, ExpectationTimingBar, GroupOptions, InlineTimingBar, MaxAgeField, Timing, TimingPill } from './editor-card.js';
import { formatSeconds } from './duration.js';
import { useResourceFocus, telemetryDragType, readTelemetryDrop, telemetryCatalog } from './resource-focus.js';
import { telemetryLabel } from './telemetry-label.js';
import { TelemetryCombo } from './telemetry-combo.js';
import { ReportSettings } from '../../vtsuite-library-ui/src/judgement-output.js';
import { CommandPicker, commandKey, type CommandCatalog } from './command-shelf.js';
import { SecondsField } from './seconds-field.js';
import { Dialog, NumberField, SelectField, TextField } from './components.js';
import { CommandDialog, type CommandActions } from './command-dialog.js';
import type { PickerItem } from './command-choices.js';
import { commandStepName, initialCommandRoute } from './command-options.js';
import { ParameterPages } from './parameter-pages.js';
import { CommandFields, type TcRead } from './command-fields.js';
import { asJson, bindPickedTelemetry, rebindTelemetry, changeStepKind, newId, stepKinds, switchValueSource, telemetryAtom, telemetryIdentity, type Atom, type Branch, type Dispatch, type Expectation, type Json, type Payload, type Step, type StepKind } from './model.js';

export type CriterionValidator = (criterion: Atom) => Promise<{ valid: boolean; error?: string; references?: string[] }>;
export type TelemetryPicker = (complete: (definitions: Json[]) => void, limit?: number, title?: string) => void;
export type ResourceChoice = { payloadSemantics?: string; hasControl?: boolean; defaultInterfaceId?: string; targetType?: string; id: string; label: string; vtcNode?: string };
export type EditorResources = { binDiagnostics?: BinDiagnostics; commandActions?: CommandActions; routeRules?: RouteRule[]; routeError?: string; loadingRoutes?: boolean; interfaces?: Json[]; loadedProtocols?: ResourceChoice[]; catalog?: CommandCatalog; fileRevision?: unknown; protocolRevision?: string; loadingBins?: boolean; binError?: string; fileError?: string; loadingFiles?: boolean; refreshFiles?(scanBins?: boolean): void; protocols: ResourceChoice[]; bins: ResourceChoice[]; firmware: ResourceChoice[]; specifications?: ResourceChoice[]; stepTargets?: ResourceChoice[]; readCommand?: TcRead; validateCriterion?: CriterionValidator };
const blankExpectation = (): Expectation => ({ mode: 'STRUCTURED', logic: 'AND', timeout_ms: 0, stable_for_ms: 0, atoms: [] });
const ops: [string, string][] = [
  ['equal', '='], ['not_equal', '≠'], ['greater', '>'], ['greater_equal', '≥'], ['less', '<'], ['less_equal', '≤'],
  ['approximately_equal', '≈'], ['between', '∈'], ['outside', '∉'], ...counterChoices,
];
const opHints: Record<string, string> = {
  approximately_equal: '约等于', between: '在区间内（含边界）', outside: '在区间外',
  enum_equal: '等于对查码值', counter_increment: '精确增加 N，按遥测原码位宽回绕',
  'counter_increment:any': '计数增加，相对基线的计数增量大于零',
  'counter_increment:none': '计数不增加，相对基线的计数增量等于零',
};
function operationKey(atom: Atom) {
  return atom.op === 'counter_increment' ? counterChoice(atom.increment_mode) : atom.op === 'enum_equal' ? 'equal' : atom.op ?? 'equal';
}
const triggerModes: [string, string][] = [['IMMEDIATE', '立即'], ['DELAY', '延时'], ['CONDITION', '遥测条件']];
function target(value: string) {
  if (value !== '' && !/^0x/i.test(value) && Number.isFinite(Number(value))) return Number(value);
  return value;
}
function withAtoms(expectation: Expectation, atoms: Atom[]): Expectation {
  const formulas = atoms.filter(atom => atom.kind === 'FORMULA').length;
  return { ...expectation, atoms, mode: formulas ? (formulas === atoms.length ? 'FORMULA' : 'HYBRID') : 'STRUCTURED' };
}

export type Editing = { group: string; index: number };
export function useCriterionRowEditor() {
  const [editing, edit] = useState<Editing>();
  useEffect(() => {
    if (!editing) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as HTMLElement | null;
      if (target?.closest('.vt-test-criterion[data-editing], .vt-rule-add, dialog')) return;
      const active = document.activeElement;
      if (active instanceof HTMLElement && active.closest('.vt-test-criterion[data-editing]')) {
        active.blur();
      }
      edit(undefined);
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    return () => document.removeEventListener('pointerdown', onPointerDown, true);
  }, [editing]);
  const leaveRow = (event: React.SyntheticEvent) => {
    if (!(event.target as HTMLElement).closest('.vt-test-criterion, .vt-rule-add')) edit(undefined);
  };
  return { editing, edit, leaveRow };
}
export const RowEditor = React.createContext<{ editing?: Editing; edit(value?: Editing): void; definitions?: Json[] }>({ edit() {} });

export function StepEditor({ step, update, resources, definitions, browse, close, tools }: {
  step: Step; update(step: Step): void; tools?: React.ReactNode; resources: EditorResources; definitions: Json[]; browse?: TelemetryPicker; close?(): void;
}) {
  const patch = (change: Partial<Step>) => update({ ...step, ...change });
  const branches = step.payload?.conditional_branches ?? [];
  const patchBranch = (index: number, value: Branch) => patch({ payload: { ...step.payload, dispatch_mode: 'CONDITIONAL_SINGLE',
    conditional_branches: branches.map((branch, branchIndex) => branchIndex === index ? value : branch) } });
  const showCommand = step.step_kind === 'COMMAND';
  const binIssues = resources.binDiagnostics?.byStep.get(step.step_id) ?? [];
  const dispatch = step.dispatch ?? {};
  const triggerMode = dispatch.mode ?? 'IMMEDIATE';
  const { editing, edit, leaveRow } = useCriterionRowEditor();
  return <RowEditor.Provider value={{ editing, edit, definitions }}><section className="vt-test-inspector" aria-label="步骤配置"
    onFocusCapture={leaveRow} onClick={leaveRow}>
    <header><span className="vt-test-step-index">{step.sequence || '—'}</span><strong>步骤配置</strong>{tools}
      {close && <button className="vt-test-icon" aria-label="关闭步骤配置" onClick={close}>×</button>}</header>
    <div className="vt-test-inspector-body" data-step-kind={step.step_kind}>
      <div className="vt-test-step-identity">
        <TextField label="步骤名称" value={step.step_name} onChange={step_name => patch({ step_name })}/>
        <SelectField label="步型" value={step.step_kind} options={Object.entries(stepKinds)} onChange={value => update(changeStepKind(step, value as StepKind))}/>
        {step.step_kind === 'TEXT' && <div className="vt-test-full"><TextField label="步骤说明" multiline value={step.description ?? ''} onChange={description => patch({ description })}/></div>}
      </div>
      {showCommand && <PayloadEditor binIssue={binIssues.find(issue => issue.id === step.payload?.bin_resource_id)} payload={step.payload ?? {}} update={(payload, label, previous) => {
        const autoName = !step.step_name.trim() || previous?.includes(step.step_name);
        patch({ payload, ...(autoName && label !== undefined ? { step_name: label } : {}) });
      }} resources={resources}/>}
      {(step.phase_id || step.step_kind !== 'TEXT' || triggerMode !== 'IMMEDIATE') &&
        <DispatchEditor phased={!!step.phase_id} dispatch={dispatch} update={dispatch => patch({ dispatch })} definitions={definitions} browse={browse} validate={resources.validateCriterion}/>}
      {step.step_kind === 'CALL' && <fieldset className="vt-step-target"><legend className="vt-test-sr">引用细则</legend>
        <ResourceField label="目标细则" value={step.payload?.call_specification_id ?? ''} options={resources.specifications ?? []}
          onChange={call_specification_id => patch({ payload: { ...step.payload, call_specification_id } })}/>
      </fieldset>}
      {step.step_kind === 'JUMP' && <fieldset className="vt-step-target"><legend className="vt-test-sr">跳转</legend><ResourceField label="跳转目标" value={step.target_step_id ?? ''}
        options={resources.stepTargets ?? []} onChange={target_step_id => patch({ target_step_id })}/></fieldset>}
      {step.step_kind === 'CONDITIONAL_SINGLE' && <fieldset><legend>单选分支</legend>
        {branches.map((branch, index) => <details className="vt-test-atom" data-branch-index={index} key={branch.branch_id}>
          <summary>{branch.name || '分支 ' + (index + 1)}
            {binIssues.filter(item => item.branchId === branch.branch_id).map(item =>
              <span className="vt-test-inline-alert" key={item.id}> · {item.label} · {item.kind === 'missing' ? '文件缺失' : item.kind === 'changed' ? '有变动' : '引用异常'}</span>)}
          </summary>
          <div className="vt-test-step-identity">
            <TextField label="分支名称" value={branch.name ?? ''} onChange={name => patchBranch(index, { ...branch, name })}/>
            <button onClick={() => patch({ payload: { ...step.payload, conditional_branches: branches.filter((_, n) => n !== index) } })}>删除分支</button>
          </div>
          <PayloadEditor branch={index}
            binIssue={binIssues.find(issue => issue.branchId === branch.branch_id && issue.id === branch.payload?.bin_resource_id)}
            payload={branch.payload ?? {}} update={payload => patchBranch(index, { ...branch, payload })} resources={resources}/>
          <RuleCard group="branch-trigger" title="分支触发判据" value={branch.criteria_group ?? branch.dispatch?.criteria_group ?? blankExpectation()}
            update={criteria_group => patchBranch(index, { ...branch, criteria_group })} definitions={definitions} browse={browse} validate={resources.validateCriterion}/>
          <RuleCard group="branch-expectation" title="分支结果判读" value={branch.expectation ?? blankExpectation()}
            update={expectation => patchBranch(index, { ...branch, expectation })} definitions={definitions} browse={browse} validate={resources.validateCriterion}/>
        </details>)}
        <button onClick={() => patch({ payload: { ...step.payload, dispatch_mode: 'CONDITIONAL_SINGLE',
          conditional_branches: [...branches, { branch_id: newId('branch'), name: '', dispatch: { mode: 'CONDITION' } }] } })}>添加分支</button>
      </fieldset>}
      {(step.step_kind === 'VERDICT' || showCommand) &&
        <RuleCard group="expectation" title="结果判读" open={!showCommand || !!step.expectation?.atoms?.length}
          value={step.expectation ?? blankExpectation()} update={expectation => patch({ expectation })}
          definitions={definitions} browse={browse} validate={resources.validateCriterion}/>}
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
  </section></RowEditor.Provider>;
}

type RuleProps = { definitions: Json[]; browse?: TelemetryPicker; validate?: CriterionValidator };
function RuleCard({ group, title, value, update, open, ...props }: RuleProps & {
  group: string; title: string; value: Expectation; update(value: Expectation): void; open?: boolean;
}) {
  const id = useId();
  const timingId = useId();
  const trigger = group === 'branch-trigger';
  const [timingOpen, setTimingOpen] = useState(false);
  const toggleRef = useRef<HTMLButtonElement>(null);
  return <EditorCard title={title} className={trigger ? 'vt-test-trigger' : 'vt-test-verdict'} group={group}
    resourceKey={id} open={open} note={value.atoms?.length ? value.atoms.length + ' 条判据' : '未配置'}
    tools={<><GroupOptions value={value} update={update} timing={!trigger}
      timingOpen={timingOpen} onToggleTiming={() => setTimingOpen(v => !v)}
      toggleRef={toggleRef} timingControlsId={timingId}/>
    {!trigger && <ExpectationTimingBar id={timingId} value={value} update={update}
      open={timingOpen} onClose={() => setTimingOpen(false)} toggleRef={toggleRef}/>}
    </>}>
    <ExpectationEditor {...props} groupKey={id} expectation={value} update={update} criteriaOnly={trigger}/>
  </EditorCard>;
}

export function DispatchTimingBar({dispatch, update, ...props}: {
  dispatch: Dispatch; update(value: Dispatch): void;
} & Omit<React.ComponentProps<typeof InlineTimingBar>, 'children'>) {
  const patch = (change: Partial<Dispatch>) => update({ ...dispatch, ...change });
  const group = dispatch.criteria_group ?? blankExpectation();
  const changeGroup = (criteria_group: Expectation) => patch({ criteria_group });
  return <InlineTimingBar {...props}>
    <SecondsField label="开始延迟" minimumMs={0} value={dispatch.delay_ms ?? 0}
      onChange={delay_ms => patch({ delay_ms })}/>
    <SecondsField label="连续满足" minimumMs={0} value={group.stable_for_ms ?? 0}
      onChange={stable_for_ms => changeGroup({ ...group, stable_for_ms })}/>
    <SecondsField label="满足后延时" minimumMs={0} value={dispatch.after_condition_delay_ms ?? 0}
      onChange={after_condition_delay_ms => patch({ after_condition_delay_ms })}/>
    <div className="vt-timing-item" title="0 表示不限时">
      <SecondsField label="等待上限" minimumMs={0} value={dispatch.timeout_ms ?? 0}
        onChange={timeout_ms => patch({ timeout_ms })}/>
    </div>
    <MaxAgeField value={group.max_age_ms} onChange={max_age_ms => changeGroup({ ...group, max_age_ms })}/>
  </InlineTimingBar>;
}

function DispatchEditor({ phased, dispatch, update, ...props }: RuleProps & { phased:boolean; dispatch: Dispatch; update(value: Dispatch): void }) {
  const id = useId();
  const timingId = useId();
  const [timingOpen, setTimingOpen] = useState(false);
  const toggleRef = useRef<HTMLButtonElement>(null);
  const patch = (change: Partial<Dispatch>) => update({ ...dispatch, ...change });
  const group = dispatch.criteria_group ?? blankExpectation();
  const changeGroup = (criteria_group: Expectation) => patch({ criteria_group });
  const condition = dispatch.mode === 'CONDITION';
  const waitLimit = dispatch.timeout_ms ?? 0;
  const timingSummary = [
    dispatch.delay_ms ? '起始 ' + formatSeconds(dispatch.delay_ms) + 's' : '',
    group.stable_for_ms ? '连续 ' + formatSeconds(group.stable_for_ms) + 's' : '',
    '延时 ' + formatSeconds(dispatch.after_condition_delay_ms ?? 0) + 's',
    waitLimit === 0 ? '不限时' : '上限 ' + formatSeconds(waitLimit) + 's',
    group.max_age_ms ? '有效期 ' + formatSeconds(group.max_age_ms) + 's' : '',
  ].filter(Boolean).join(' · ');
  return <EditorCard title="步骤触发" group="trigger" className="vt-test-trigger" resourceKey={id}
    open={condition} note={condition && group.atoms?.length ? group.atoms.length + ' 条条件' : undefined} tools={<>
      <SelectField label="触发方式" value={dispatch.mode ?? 'IMMEDIATE'} options={triggerModes}
        onChange={mode => patch({ mode, anchor: mode === 'DELAY' || mode === 'CONDITION' ? (dispatch.anchor && mode === 'CONDITION' ? dispatch.anchor : 'PREVIOUS_STEP') : 'TEST_STARTED', delay_ms: mode === 'DELAY' ? dispatch.delay_ms ?? 0 : (mode === 'CONDITION' ? dispatch.delay_ms ?? 0 : 0),
          ...(mode === 'CONDITION' ? { timeout_ms: waitLimit } : { criteria_group: undefined, after_condition_delay_ms: undefined, timeout_ms: undefined }) })}/>
      {dispatch.mode === 'DELAY' && <>
        <SelectField label="时间锚点" value={dispatch.anchor ?? 'TEST_STARTED'} options={ [['TEST_STARTED', '试验开始'], ['PREVIOUS_STEP', '上一步完成'], ['ANCHOR_T0', 'T0'], ['ANCHOR_F0', 'F0'], ...(phased ? [['ANCHOR_PHASE','本阶段进入'] as [string,string]] : [])] } onChange={anchor => patch({ anchor })}/>
        <Timing label={'延时 ' + formatSeconds(dispatch.delay_ms ?? 0) + 's'}>
          <SecondsField label="延时" minimumMs={0} value={dispatch.delay_ms} onChange={delay_ms => patch({ delay_ms })}/>
        </Timing>
      </>}
      {condition && <>
        <SelectField label="时间锚点" value={dispatch.anchor ?? 'PREVIOUS_STEP'} options={ [['PREVIOUS_STEP', '上一步完成'], ['TEST_STARTED', '试验开始'], ['ANCHOR_T0', 'T0'], ['ANCHOR_F0', 'F0'], ...(phased ? [['ANCHOR_PHASE','本阶段进入'] as [string,string]] : [])] } onChange={anchor => patch({ anchor })}/>
        <GroupOptions value={group} update={changeGroup} timing={false}/>
        <TimingPill label={timingSummary} open={timingOpen}
          onToggle={() => setTimingOpen(v => !v)} buttonRef={toggleRef} controlsId={timingId}/>
        <DispatchTimingBar dispatch={dispatch} update={update} id={timingId} open={timingOpen}
          onClose={() => setTimingOpen(false)} toggleRef={toggleRef}/>
      </>}
    </>}>
    {condition && <ExpectationEditor {...props} groupKey={id} expectation={group} update={changeGroup} criteriaOnly/>}
  </EditorCard>;
}
function ResourceField({ label, value, options, onChange }: { label: string; value: string; options: ResourceChoice[]; onChange(value: string): void }) {
  if (options.length || label === 'BIN 指令文件') return <SelectField label={label} value={value}
    options={ [['', options.length ? '请选择' : '暂无可用资源'], ...(value && !options.some(item => item.id === value) ? [[value, '已引用的资源不在列表中'] as [string, string]] : []), ...options.map(item => [item.id, item.label] as [string, string])] } onChange={onChange}/>;
  return <TextField label={label + '标识'} value={value} onChange={onChange}/>;
}
function PayloadEditor({ payload, update, resources, branch, binIssue }: { binIssue?: BinIssue; branch?: number; payload: Payload; update(value: Payload, label?: string, previous?: string[]): void; resources: EditorResources }) {
  const patch = (change: Partial<Payload>) => update({ ...payload, ...change });
  const source = payload.command_source === 'bin_artifact' ? 'bin' : payload.command_source === 'firmware_memory' ? 'memory_write' : payload.command_source ?? 'protocol_command';
  const memory = source === 'memory_write';
  const protocol = payload.protocol_resource_id ?? '';
  const commands = resources.catalog;
  const currentKey = payload.command_id ? commandKey(protocol, payload.command_id) : '';
  const selected = payload.command_id && commands?.rows.find(row =>
    row.protocolResourceId === protocol && row.id === payload.command_id) || undefined;
  const specialKind = source === 'protocol_command' ? payload.special_command?.kind ?? selected?.specialKind : undefined;
  const filteredCommands = useMemo(() =>
    (commands?.rows ?? []).filter(row => row.specialKind === specialKind), [commands?.rows, specialKind]);
  const sourceName = resources.protocols.find(row => row.id === protocol)?.label.replace(/\.json$/i, '');
  const [description, setDescription] = useState<{ key: string; row: ResourceChoice }>();
  const described = description?.key === currentKey ? description.row : undefined;
  const name = described?.label !== payload.command_id ? described?.label : '';
  const fallback = currentKey ? [name, payload.command_id, sourceName, !commands?.loading && '已引用'].filter(Boolean).join(' · ') : '';
  const [browsing, setBrowsing] = useState(false);
  const toolbar = branch === undefined && resources.commandActions?.toolbar;
  const openBrowser = () => setBrowsing(true);
  const closeBrowser = () => {
    setBrowsing(false);
    if (toolbar) resources.commandActions?.closeToolbar();
  };
  const reference = payload.bin_resource_id ? resources.binDiagnostics?.byId.get(payload.bin_resource_id) : undefined;
  const selectedBin = useMemo(() => payload.bin_resource_id
    ? resources.bins.find(row => row.id === payload.bin_resource_id) ?? reference?.row : undefined,
    [payload.bin_resource_id, resources.bins, reference?.row]);
  // Switching the displayed protocol can remove the old row from the catalog
  // before the next assignment. Keep its label only for this exact reference.
  const lastCommand = useRef<{ key: string; row: ResourceChoice }>();
  useEffect(() => {
    if (selected) lastCommand.current = { key: currentKey, row: selected };
  }, [currentKey, selected]);
  const prior = source === 'bin' ? selectedBin : selected ??
    (lastCommand.current?.key === currentKey ? lastCommand.current.row : described);
  // Keep older, auto-generated titles in sync too. Never overwrite a custom title.
  const previous = prior && [prior.label, commandStepName(prior, source === 'bin')];
  type Replacement = { value: Payload; label?: string };
  const [next, setNext] = useState<Replacement>();
  const apply = ({ value, label }: Replacement) => {
    update(value, label, previous);
    if (value.protocol_resource_id) resources.commandActions?.retainProtocol(value.protocol_resource_id);
  };
  const replace = (value: Payload, label?: string) => {
    if (Object.keys(asJson(payload.parameters)).length || Object.keys(asJson(payload.header_parameters)).length
      || payload.memory_writes?.length || payload.physical_commands?.length) setNext({ value, label });
    else apply({ value, label });
  };
  // Display the same binding that will be submitted for review.
  const boundId = payload.interface_id ?? (typeof payload.interfaceId === 'string' ? payload.interfaceId : undefined);
  const legacy = payload.target_type ?? (typeof payload.targetType === 'string' ? payload.targetType : undefined);
  const boundName = payload.interface_name ?? (typeof payload.interfaceName === 'string' ? payload.interfaceName : undefined);
  // A replacement always inherits its own catalog assignment, including
  // an empty assignment. Never carry a previous command's destination over.
  const { interface_id, interfaceId, interfaceName, targetType, interface_name, target_type, ...unchanged } = payload;
  const chooseCommand = (item: PickerItem) => {
    const { row } = item;
    const label = commandStepName(row, item.kind === 'bin');
    if (item.kind === 'bin') {
      if (source === 'bin') {
        if (row.id === payload.bin_resource_id) return;
        apply({ value: { ...unchanged, bin_resource_id: row.id, scene_frame: undefined, ...initialCommandRoute(row, resources.interfaces, resources.routeRules) },
          label });
      } else {
        replace({ command_source: 'bin', dispatch_mode: 'FIXED', bin_resource_id: row.id,
          ...initialCommandRoute(row, resources.interfaces, resources.routeRules) }, label);
      }
      return;
    }
    if (source !== 'bin' && item.key === currentKey) return;
    const route = initialCommandRoute(row, resources.interfaces, resources.routeRules, 'protocol');
    const binding = { protocol_resource_id: item.protocolResourceId, command_id: row.id, ...route };
    if (memory && !row.specialKind) replace({ ...unchanged, ...binding, header_parameters: {} });
    else replace({ dispatch_mode: 'FIXED', command_source: 'protocol_command', ...binding, parameters: {},
      ...(row.specialKind ? { special_command: emptySpecial(row.specialKind) } : {}) }, label);
  };
  // Expose the live field handler to the drawer. A branch and the enclosing
  // command step must never receive the same assignment.
  React.useLayoutEffect(() => {
    const targets = resources.commandActions?.targets;
    if (!targets) return;
    const index = branch ?? -1;
    targets.set(index, chooseCommand);
    return () => { targets.delete(index); };
  });
  const parameters = asJson(memory ? payload.header_parameters : payload.parameters);
  const assignParameters = (values: Json) => patch(memory ? { header_parameters: values } : { parameters: values });
  const rename = (old: string, value: string) => {
    if (!value || Object.prototype.hasOwnProperty.call(parameters, value) || old === value) return;
    assignParameters(Object.fromEntries(Object.entries(parameters).map(([field, stored]) => [field === old ? value : field, stored])));
  };
  const addHeaderParam = () => {
    let index = 1;
    while (Object.prototype.hasOwnProperty.call(parameters, '字段' + index)) index++;
    assignParameters({ ...parameters, ['字段' + index]: '' });
  };
  const manualFields = Object.keys(parameters).length > 0 ? <div className="vt-test-nested">
    <ParameterPages key={currentKey} className="vt-param-grid" fields={Object.keys(parameters).map(name => ({ name }))}>
      {row => {
        const field = String(row.name), value = parameters[field];
        return <div key={field} className="vt-param-chip">
          {memory ? (
            <input className="vt-param-key" aria-label={'参数名 ' + field} defaultValue={field} onBlur={event => {
              rename(field, event.target.value.trim());
              event.currentTarget.value = field;
            }}/>
          ) : (
            <span className="vt-param-key" title={field}>{field}</span>
          )}
          <input className="vt-param-val" aria-label={'本步取值 ' + field} value={typeof value === 'string' ? value : textOfParameter(value)}
            placeholder="取值"
            onChange={e => assignParameters({ ...parameters, [field]: typeof value === 'boolean' ? e.target.value === 'true' : e.target.value })}/>
          <button type="button" className="vt-param-del" aria-label={'移除字段 ' + field} onClick={() =>
            assignParameters(Object.fromEntries(Object.entries(parameters).filter(([key]) => key !== field)))}>×</button>
        </div>;
      }}
    </ParameterPages>
  </div> : null;
  const node = prior?.vtcNode ?? (source !== 'bin' ? described?.vtcNode : undefined);
  const semantics = source === 'bin'
    ? (payload.scene_frame ? 'full_datagram' : selectedBin?.payloadSemantics ?? 'command_payload')
    : 'command_payload';
  const bindings = availableBindings((resources.interfaces ?? []) as unknown as PendingRoute[])
    .filter(r => r.interfaceId && acceptsContent(r, semantics, node, !!prior?.hasControl));
  // Legacy payloads could inherit their target from the protocol or BIN.
  // Only an omitted ID allows that lookup. New steps persist '' until assigned.
  const key = boundId ?? legacy ?? prior?.targetType;
  const activeBinding = resolveBinding(bindings, key);
  const status = resources.loadingRoutes ? '加载中…' : resources.routeError ? '读取失败' :
    key ? (boundName || boundId || '原接口') + '（不可用）' : '未配置';
  const endpoint = activeBinding ? endpointLabel(activeBinding) : status;
  const envelope = activeBinding ? envelopeLabel(activeBinding, semantics) : '—';
  const routeHint = activeBinding ? '发送接口 ' + endpoint + ' · ' + activeBinding.host + ':' + activeBinding.port + ' · 封装 ' + envelope
    : '请在遥控指令库中配置接口和封装';
  return <>
    {next && <Dialog title="切换本步指令" close={() => setNext(undefined)} actions={<>
      <button onClick={() => setNext(undefined)}>取消</button>
      <button className="vt-test-primary" onClick={() => { apply(next); setNext(undefined); }}>切换指令</button>
    </>}><p>切换后将清空本步已有的指令参数。触发条件和结果判读会保留。</p></Dialog>}
  {(browsing || toolbar) && <CommandDialog resources={resources} initialBin={source === 'bin'}
    rows={filteredCommands} fill={chooseCommand} close={closeBrowser}/>}
  <EditorCard title={branch !== undefined ? '分支指令' : '指令'} className="vt-test-action" resourceKey="command"
    note={name || payload.command_id} tools={<>
    <SelectField label="指令来源" value={specialKind ?? source} options={ [['protocol_command', '协议指令'],
      ['parameter_injection', '参数注入'], ['telemetry_replacement', '遥测替换'], ['bin', 'BIN'], ['memory_write', '固件内存写']] }
      onChange={command_source => replace(command_source === 'parameter_injection' || command_source === 'telemetry_replacement'
        ? { command_source: 'protocol_command', special_command: emptySpecial(command_source), dispatch_mode: 'FIXED' }
        : { command_source, dispatch_mode: 'FIXED' }, '')}/>
    <div className="vt-test-command-route" title={routeHint}>
      <span><small>发送接口</small>{endpoint}</span>
      <span><small>封装</small>{envelope}</span>
    </div>
    </>}>
    <div className="vt-test-step-row vt-test-payload">
    {source === 'protocol_command' && <div className="vt-test-full vt-protocol-picker-row">
      <CommandPicker label="协议指令" value={currentKey} fallback={fallback} reference={payload.command_id}
        rows={filteredCommands} resources={resources} onChange={chooseCommand} onBrowse={openBrowser}/>
      {specialKind && !filteredCommands.length && !commands?.loading && !commands?.error && !currentKey &&
        <p className="vt-test-full vt-test-inline-alert">请在遥控中加载包含{specialKind === 'parameter_injection' ? '参数注入' : '遥测替换'}指令的协议。</p>}
      {(resources.fileError || commands?.error) && <p className="vt-test-full vt-test-inline-alert">{commands?.error || resources.fileError} {resources.refreshFiles && <button onClick={() => resources.refreshFiles?.()}>重试</button>}</p>}
    </div>}
    {memory && <div className="vt-test-full vt-memory-top-bar">
      <CommandPicker label="" value={currentKey} fallback={fallback} reference={payload.command_id}
        rows={filteredCommands} resources={resources} onChange={chooseCommand} onBrowse={openBrowser}/>
      <ResourceField label="固件" value={payload.firmware_resource_id ?? ''} options={resources.firmware} onChange={firmware_resource_id => patch({ firmware_resource_id })}/>
      <button type="button" onClick={addHeaderParam}>＋ 指令头</button>
      <button type="button" onClick={() => patch({ memory_writes: [...payload.memory_writes ?? [], { qualifiedName: '', address: '', size: '', type: '', value: '' }] })}>＋ 写入项</button>
    </div>}
    {(source === 'protocol_command' || memory) && <div className="vt-test-full">
      {source === 'protocol_command' && resources.readCommand ? <CommandFields key={String(payload.protocol_resource_id) + ':' + String(payload.command_id)}
        read={resources.readCommand} protocolResourceId={payload.protocol_resource_id ?? ''} commandId={payload.command_id ?? ''}
        parameters={parameters} onChange={assignParameters}
        onDescribe={(label, metadata) => {
          // The referenced protocol need not be the file open in the drawer.
          const node = asJson(metadata.sunwise_control).node;
          const id = metadata.default_interface_id;
          setDescription({ key: currentKey, row: { id: payload.command_id!, label, targetType: legacy,
            hasControl: !!metadata.sunwise_control, vtcNode: typeof node === 'string' ? node : undefined,
            defaultInterfaceId: typeof id === 'string' ? id.trim() : undefined } });
        }}
        special={payload.special_command} onSpecial={data => patch(specialPatch(parameters, data))}
        fallback={Object.keys(parameters).length ? <details><summary>已保存的本步参数</summary>{manualFields}</details> : null}/> : manualFields}
    </div>}
    {source === 'bin' && <>
      <CommandPicker label="BIN 指令文件" bin resources={resources} value={payload.bin_resource_id ?? ''}
        fallback={selectedBin?.label} onChange={chooseCommand} onBrowse={openBrowser}/>
      {binIssue && <p className="vt-test-full vt-test-inline-alert" role="status">
        {binIssue.label} · {binIssue.message}
        <button type="button" onClick={resources.binDiagnostics?.refresh}>重新检查</button>
      </p>}
      {!payload.bin_resource_id && !resources.loadingBins && resources.binError &&
        <p className="vt-test-full vt-test-inline-alert">{resources.binError}
          {resources.refreshFiles && <button type="button" onClick={() => resources.refreshFiles?.()}>刷新</button>}</p>}
      {payload.scene_frame && <span title={payload.scene_frame.sha256}>场景帧 {payload.scene_frame.number}/{payload.scene_frame.total} · 完整报文 · <code>{payload.scene_frame.sha256.slice(0, 8)}</code></span>}
    </>}
    {['firmware_memory', 'memory_write'].includes(source) && (
      <div className="vt-test-full vt-memory-list" aria-label="内存修改列表">
        {(payload.memory_writes ?? []).length > 0 ? (payload.memory_writes ?? []).map((write, index, writes) => {
          const updateRow = (delta: Json) => patch({ memory_writes: writes.map((item, n) => n === index ? { ...item, ...delta } : item) });
          return (
            <div key={index} className="vt-memory-row">
              <input aria-label={`变量名 ${index + 1}`} placeholder="变量名（如 g_gnc.engine_enable）" value={String(write.qualifiedName ?? write.symbolId ?? '')} onChange={e => updateRow({ qualifiedName: e.target.value })}/>
              <input aria-label={`地址 ${index + 1}`} placeholder="地址 HEX" value={String(write.address ?? '')} onChange={e => updateRow({ address: e.target.value })}/>
              <input aria-label={`长度 ${index + 1}`} placeholder="长度" value={String(write.size ?? write.length ?? '')} onChange={e => updateRow({ size: e.target.value })}/>
              <input aria-label={`类型 ${index + 1}`} placeholder="类型" value={String(write.type ?? write.dataType ?? '')} onChange={e => updateRow({ type: e.target.value })}/>
              <input aria-label={`写入值 ${index + 1}`} placeholder="写入值" value={String(write.value ?? '')} onChange={e => updateRow({ value: e.target.value })}/>
              <button type="button" className="vt-test-icon" aria-label="移除此内存写" onClick={() => patch({ memory_writes: writes.filter((_, n) => n !== index) })}>×</button>
            </div>
          );
        }) : <div className="vt-special-empty">点击上方「＋ 写入项」添加固件变量修改。</div>}
      </div>
    )}
    </div>
  </EditorCard></>;
}
function textOfParameter(value: unknown) {
  return typeof value === 'object' && value !== null ? JSON.stringify(value) : String(value ?? '');
}
const displayValue = (value: unknown) => value == null || value === '' ? '待填写' : String(value);

export function RuleSummary({ atom }: { atom: Atom }) {
  const { definitions } = React.useContext(RowEditor);
  const { primary, secondary } = telemetryLabel(atom, definitions ?? []);
  if (atom.kind === 'FORMULA') {
    const expression = atom.expression?.replace(/`[^`/]+\/[^`/]*\/([^`]+)`/g, '$1');
    return <><small>公式</small><span className="vt-rule-expression">{expression || '待填写'}</span></>;
  }
  const raw = atom.value_source === 'RAW';
  const op = atom.op ?? 'equal';
  const choice = operationKey(atom);
  const tolerance = atom.tolerance_mode === 'percentage'
    ? (atom.relative_tolerance == null ? '待填写' : Number((atom.relative_tolerance * 100).toPrecision(12)) + '%')
    : displayValue(atom.absolute_tolerance);
  const value = op === 'enum_equal' && atom.enum_label ? displayValue(atom.value) + ' · ' + atom.enum_label
    : op === 'counter_increment' ? atom.increment_mode === 'any' ? 'Δ > 0' : atom.increment_mode === 'none' ? 'Δ = 0' : displayValue(atom.increment ?? atom.counter_increment ?? 1)
    : op === 'between' || op === 'outside'
      ? '[' + displayValue(raw ? atom.raw_lower ?? atom.lower : atom.lower) + ', ' + displayValue(raw ? atom.raw_upper ?? atom.upper : atom.upper) + ']'
      : displayValue(raw ? atom.raw_target ?? atom.value : atom.value);
  return <>
    <span className="vt-rule-name" title={[primary, secondary].filter(Boolean).join(' · ')}>
      <span>{primary}</span>{secondary && <small className="vt-criterion-id">{secondary}</small>}</span>
    <small>{op === 'enum_equal' ? '对查' : raw || op === 'counter_increment' ? '原码' : '工程值'}</small>
    <span className="vt-rule-op" title={opHints[choice] ?? opHints[op]}>{choice === 'counter_increment' ? 'Δ =' : ops.find(([key]) => key === choice)?.[1] || op}</span>
    <span title={op === 'approximately_equal' ? value + ' ± ' + tolerance : String(value)}>{value}{op === 'approximately_equal' && ' ± ' + tolerance}</span>
  </>;
}

export function ExpectationEditor({ expectation, update, definitions, browse, validate, criteriaOnly = false, allowFormula = true, groupKey, heading }: RuleProps & {
  expectation: Expectation; update(value: Expectation): void; criteriaOnly?: boolean; allowFormula?: boolean; groupKey: string; heading?: React.ReactNode;
}) {
  const { editing, edit } = React.useContext(RowEditor);
  const current = editing?.group === groupKey ? editing.index : -1;
  const modelId = useResourceFocus();
  const root = useRef<HTMLDivElement>(null);
  const targetField = useRef(false);
  const atoms = expectation.atoms ?? [];
  const stepVariables = useMemo(() => criteriaOnly ? [] : atoms.flatMap(atom => {
    if (atom.kind === 'FORMULA' || atom.expression != null) return [];
    const ref = telemetryIdentity(atom);
    if (!ref.telemetryId) return [];
    const route = !ref.sourceId && !ref.packetId && /^([^/]+)\/([^/]*)\/(.+)$/.exec(ref.telemetryId);
    const identity = route ? { sourceId: route[1], packetId: route[2], telemetryId: route[3] } : ref;
    return [{ ...identity, name: telemetryLabel(atom, definitions).primary }];
  }), [atoms, criteriaOnly, definitions]);
  const change = (newAtoms: Atom[]) => update(withAtoms(expectation, newAtoms));
  const rebind = (index: number, updated: Atom) => change(atoms.map((atom, n) => n === index ? updated : atom));
  const patch = (index: number, changeAtom: Partial<Atom>) => change(atoms.map((atom, n) => n === index ? { ...atom, ...changeAtom } : atom));
  const references = useMemo(() => current < 0 ? [] :
    telemetryCatalog(definitions).map(item => item.definition.identity as ReturnType<typeof telemetryIdentity>), [definitions, current >= 0]);
  const activeAtom = atoms[current];
  const enumOptions = useMemo(() => {
    if (!activeAtom || activeAtom.kind === 'FORMULA' || activeAtom.value_source === 'RAW') return [];
    const ref = telemetryIdentity(activeAtom);
    const candidates = references.flatMap((item, i) =>
      item.telemetryId === ref.telemetryId && (!ref.sourceId || item.sourceId === ref.sourceId) &&
      (!ref.packetId || item.packetId === ref.packetId) ? [i] : []);
    if (candidates.length !== 1) return [];
    const definition = telemetryCatalog(definitions)[candidates[0]].definition;
    return Object.entries(asJson(definition.enumMapping)).filter(([code]) => code.trim() && Number.isSafeInteger(Number(code)));
  }, [references, definitions, activeAtom]);
  const open = (index: number) => edit({ group: groupKey, index });
  const add = (atom: Atom) => { change([...atoms, atom]); open(atoms.length); };
  const insert = (picked: Json[], mode: 'fill' | 'replace' = 'fill') => {
    if (!picked.length) return;
    const updated = bindPickedTelemetry(atoms, picked, current, mode);
    const first = updated.findIndex((atom, i) => atom !== atoms[i]);
    if (first === -1) return;
    change(updated);
    targetField.current = true;
    open(first);
  };
  useEffect(() => {
    if (current < 0 || !root.current) return;
    const row = root.current.querySelector<HTMLElement>('[data-editing]');
    const values = row?.querySelectorAll<HTMLElement>('input:not([type=checkbox]),textarea');
    (values?.[targetField.current ? 1 : 0] ?? values?.[0])?.focus();
    targetField.current = false;
  }, [editing, current]);
  const finish = (index: number) => {
    edit(undefined);
    requestAnimationFrame(() => {
      if (document.activeElement === document.body)
        root.current?.querySelectorAll<HTMLButtonElement>('[data-edit-criterion]')[index]?.focus();
    });
  };
  const actions = <div className="vt-test-actions vt-rule-add">
      <button onClick={() => add(telemetryAtom({}))}>＋ 单参</button>
      {allowFormula && <button onClick={() => add({ kind: 'FORMULA', expression: '', partial_logic: true })}>＋ 公式</button>}
      {browse && <button className="vt-browse-criteria" onClick={() => browse(insert, 30, '选择判据遥测')}>浏览遥测…</button>}
    </div>;
  return <div className="vt-test-expectation" ref={root}
    onDragOver={event => {
      if (modelId && event.dataTransfer.types.includes(telemetryDragType)) {
        event.preventDefault(); event.dataTransfer.dropEffect = 'copy';
      }
    }}
    onDrop={event => {
      if (!modelId || !event.dataTransfer.types.includes(telemetryDragType)) return;
      event.preventDefault(); event.stopPropagation();
      const def = readTelemetryDrop(event.dataTransfer, definitions, modelId);
      if (def) insert([def]);
    }}>
    {heading && <header className="vt-criteria-heading">{heading}{actions}</header>}
    {atoms.map((atom, index) => <div className="vt-test-criterion" data-criterion-index={index} data-column={index%2?'right':'left'}
      data-kind={atom.kind} data-op={atom.op} key={index} role="group"
      data-editing={current === index || undefined} onKeyDown={event => {
        if (current !== index || event.nativeEvent.isComposing) return;
        if (event.key === 'Escape' || (event.key === 'Enter' && event.target instanceof HTMLInputElement)) {
          event.preventDefault(); event.stopPropagation();
          // Commit numeric text through its normal blur handler before unmounting the editor.
          if (event.target instanceof HTMLElement) event.target.blur();
          finish(index);
        }
      }}
      aria-label={'第 ' + (index + 1) + ' 条' + (atom.kind === 'FORMULA' ? '公式判据' : '单参数判据')}>
      {current !== index ? <button type="button" className="vt-rule-read" data-edit-criterion onClick={() => open(index)}>
        <RuleSummary atom={atom}/>
      </button> : <>
      {atom.kind === 'FORMULA' ? <div className="vt-test-formula">
        <FormulaField atom={atom} definitions={definitions} validate={validate} onChange={expression => patch(index, { expression })}/>
        <label className="vt-test-check"><input type="checkbox" checked={!!atom.partial_logic} onChange={event => patch(index, { partial_logic: event.target.checked })}/>允许部分逻辑短路</label>
      </div> : <div className="vt-test-criterion-fields" data-op={atom.op}>
        <div className="vt-criterion-source">
          <TelemetryCombo definitions={definitions} label="遥测标识" value={telemetryIdentity(atom).telemetryId}
            display={telemetryLabel(atom, definitions)} onSelect={(ref, name) => rebind(index, rebindTelemetry(atom, ref, name))}/>
          {browse && <button type="button" className="vt-criterion-browse" aria-label="浏览选取遥测" title="浏览选取遥测"
            onClick={() => browse(picks => insert(picks, 'replace'), 30, '选择单参遥测')}>
              <svg width="14" height="14" aria-hidden="true" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round"><circle cx="7.5" cy="7.5" r="4.9"/><path d="M11 11l4.5 4.5"/></svg>
            </button>}
        </div>
        {atom.op === 'counter_increment' ? <label className="vt-test-field"><span>值类型</span>
          <select disabled aria-label="值类型" title="计数增加按原码和遥测位宽计算"><option>原码</option></select>
        </label> : <SelectField label="值类型" value={atom.value_source ?? 'ENGINEERING'} options={ [['ENGINEERING', '工程值'], ['RAW', '原码']] }
          onChange={value_source => rebind(index, switchValueSource(atom, value_source as 'ENGINEERING' | 'RAW'))}/>}
        <label className="vt-test-field"><span>运算符</span><select title={opHints[operationKey(atom)] || '运算符'}
          value={operationKey(atom)} onChange={event => {
            const op = event.currentTarget.value;
            const mode = modeForChoice(op);
            if (mode) return rebind(index, counterAtom(atom, mode));
            const match = op === 'equal' && enumOptions.find(([code]) => code === String(atom.value));
            patch(index, {
            op: match ? 'enum_equal' : op, enum_label: match ? String(match[1]) : undefined,
            ...(op === 'approximately_equal' && !atom.tolerance_mode ? { tolerance_mode: 'absolute' } : {}),
            ...(atom.op === 'counter_increment' ? { increment_mode: undefined, increment: undefined, counter_increment: undefined,
              value_source: 'ENGINEERING', value: '', wrap_modulus: undefined, telemetry_width_bits: undefined } : {}),
        }); }}>
          {atom.op && atom.op !== 'enum_equal' && !ops.some(([id]) => id === atom.op) && <option value={atom.op}>{atom.op}</option>}
          {ops.map(([id, symbol]) => <option key={id} value={id} title={opHints[id]} aria-label={opHints[id]}>{symbol}</option>)}
        </select></label>
        {atom.op === 'between' || atom.op === 'outside' ? <div className="vt-test-range">
          <TextField label="下限" placeholder="下限" value={String((atom.value_source === 'RAW' ? atom.raw_lower ?? atom.lower : atom.lower) ?? '')}
            onChange={lower => patch(index, { lower, ...(atom.value_source === 'RAW' ? { raw_lower: lower } : {}) })} onBlur={value => patch(index, { lower: atom.value_source === 'RAW' ? value : target(value) })}/>
          <span aria-hidden="true">至</span>
          <TextField label="上限" placeholder="上限" value={String((atom.value_source === 'RAW' ? atom.raw_upper ?? atom.upper : atom.upper) ?? '')}
            onChange={upper => patch(index, { upper, ...(atom.value_source === 'RAW' ? { raw_upper: upper } : {}) })} onBlur={value => patch(index, { upper: atom.value_source === 'RAW' ? value : target(value) })}/>
        </div> : atom.op === 'counter_increment' ?
          atom.increment_mode === 'any' || atom.increment_mode === 'none'
          ? <small title={opHints[operationKey(atom)]}>{atom.increment_mode === 'any' ? 'Δ > 0' : 'Δ = 0'}</small>
          : <NumberField label="增加次数" minimum={1} value={Number(atom.increment ?? atom.counter_increment ?? 1)} onChange={increment => patch(index, { increment, counter_increment: undefined })}/> :
          enumOptions.length > 0 && (atom.op === 'equal' || atom.op === 'enum_equal' || !atom.op) ?
          <label className="vt-test-field"><span>目标值</span>
            <select aria-label="目标值" value={String(atom.value ?? '')} onChange={event => {
              const code = event.currentTarget.value;
              const selected = enumOptions.find(([key]) => key === code);
              if (selected) patch(index, { op: 'enum_equal', value: Number(code), enum_label: String(selected[1]) });
            }}>
              <option disabled value="">请选择对查值</option>
              {atom.value != null && atom.value !== '' && !enumOptions.some(([key]) => key === String(atom.value)) &&
                <option disabled value={String(atom.value)}>{String(atom.value)} · 未匹配</option>}
              {enumOptions.map(([key, label]) => <option key={key} value={key}>{key} · {String(label)}</option>)}
            </select>
          </label> :
          <TextField label="目标值" value={String((atom.value_source === 'RAW' ? atom.raw_target ?? atom.value : atom.value) ?? '')} placeholder={heading ? '待填写' : atom.value_source === 'RAW' ? '原码目标值' : '目标值'}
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
      <button type="button" className="vt-rule-done" title="结束编辑（Enter）" aria-label="结束编辑" onClick={() => finish(index)}>
        <svg width="14" height="14" aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M2 8l4 4 8-8"/></svg>
      </button>
      {current === index && atom.kind !== 'FORMULA' && references.filter(ref => ref.telemetryId === telemetryIdentity(atom).telemetryId).length > 1 &&
        (!telemetryIdentity(atom).sourceId || !telemetryIdentity(atom).packetId) &&
        <div className="vt-test-inline-alert">存在同名遥测，请从列表选择具体参数。
          {browse && <button onClick={() => browse(selection => {
            if (selection[0]) {
              const pick = telemetryAtom(selection[0]);
              rebind(index, rebindTelemetry(atom, telemetryIdentity(pick), pick.telemetry_name));
            }
          }, 1, '选择遥测绑定')}>选择绑定…</button>}
        </div>}
      </>}
      <button aria-label={'移除第 ' + (index + 1) + ' 条判据'} className="vt-test-icon" onClick={() => {
        edit(undefined); change(atoms.filter((_, n) => n !== index));
      }}>×</button>
    </div>)}
    {!heading && actions}
    {!criteriaOnly && atoms.length > 0 && <ReportSettings value={expectation.report} browse={browse && (apply => browse(apply, 30, '选择对比曲线'))}
      stepVariables={stepVariables} hasFormula={atoms.some(atom => atom.kind === 'FORMULA' || atom.expression != null)}
      onChange={report => update({ ...expectation, report })}/>}
  </div>;
}
function FormulaField({ atom, definitions, validate, onChange }: { atom: Atom; definitions: Json[]; validate?: CriterionValidator; onChange(expression: string): void }) {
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
    <div className="vt-test-step-row vt-test-insert">
      <TelemetryCombo label="插入遥测引用" value={picked} definitions={definitions}
        onSelect={({ sourceId, packetId, telemetryId }) => pick(sourceId && packetId
          ? [sourceId, packetId, telemetryId].join('/') : telemetryId)}/>
      <SelectField label="取值" value={suffix} onChange={setSuffix} options={[
        ['value', '当前工程值'], ['raw', '当前原码'], ['baseline', '发令前基线'],
        ...Array.from({ length: 9 }, (_, index) => ['pre' + (index + 1), '前第 ' + (index + 1) + ' 条有效样本'] as [string, string]),
      ]}/>
      <button disabled={!picked.trim()} onClick={insert}>插入引用</button>
    </div>
    <details className="vt-test-hint"><summary>公式用法</summary>
      <code>.value</code> 当前值　<code>.pre1～.pre9</code> 历史样本　<code>.baseline</code> 发令前基线　<code>INENUM()</code> 枚举
    </details>
    {expression.trim() && result?.expression === expression && !result.valid && <p role="status" className="vt-test-inline-alert">
      {result.error || '请检查公式和引用的遥测。'}
    </p>}
  </>;
}
