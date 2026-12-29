import { isHeaderRole } from '../../vtsuite-telecommand-ui/src/zlq-header.js';
import { FixedValue, ParameterPages } from './parameter-pages.js';
import { isControlProtocol } from '../../vtsuite-telecommand-ui/src/control-parameters.js';
import { SpecialEditor } from './special-command-editor.js';
import { specialKey, type SpecialCommand, type SpecialKind } from './special-commands.js';
import { isParameterInjection } from '../../vtsuite-telecommand-ui/src/parameter-table.js';
import { isTelemetryReplacement } from '../../vtsuite-telecommand-ui/src/telemetry-replacement.js';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { ValueEditor, valueText } from '../../vtsuite-telecommand-ui/src/command-value-editor.js';
import { generationValuesWithExplicitPacketInitials, packetRoleLabel, validateGenerationValues } from '../../vtsuite-telecommand-ui/src/workspace-actions.js';
import { Dialog, SelectField, TextField } from './components.js';
import type { ResourceChoice } from './step-editor.js';
import type { CommandRead } from './command-options.js';
import { asJson, textOf, type Json } from './model.js';

export type TcRead = (method: 'tc.symbol.search' | 'parameter_table' | 'tc.interface.list' | 'tc.command.describe' | 'tc.bin.describe' | 'tc.bin.read' | Parameters<CommandRead>[0], args: Json, signal?: AbortSignal) => Promise<Json>;
type Definition = { control: boolean; kind?: SpecialKind; fields: Json[]; initialValues: Json; name?: string };
function failure(error: unknown) { return error instanceof Error ? error.message : String(error); }

export function CommandFields({ read, protocolResourceId, commandId, parameters, onChange, fallback, onDescribe, special, onSpecial, firmware, memoryHeader, binding }: {
  read: TcRead; protocolResourceId: string; commandId: string; parameters: Json; onChange(values: Json): void;
  binding?:React.ReactNode; memoryHeader?:boolean; firmware?: ResourceChoice[]; fallback?: React.ReactNode; onDescribe?(name: string, metadata: Json): void; special?: SpecialCommand; onSpecial?(value: SpecialCommand): void;
}) {
  const identity = JSON.stringify([protocolResourceId, commandId]);
  const [definition, setDefinition] = useState<Definition>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [invalid, setInvalid] = useState<string[]>([]);
  const [bits, setBits] = useState<{ field: Json; values: Json }>();
  const describeRequest = useRef<AbortController>();
  const values = useMemo(() => definition
    ? generationValuesWithExplicitPacketInitials(definition.fields, { ...definition.initialValues, ...parameters })
    : parameters, [definition, parameters]);
  const key = definition?.kind && onSpecial ? specialKey(definition.kind) : undefined;
  const visibleFields = useMemo(() => definition?.fields.filter(field =>
    memoryHeader ? isHeaderRole(String(field.packet_role)) && field.input_mode!=='fixed' : !key || field.name !== key) ?? [], [definition, key, memoryHeader]);
  const issue = definition ? validateGenerationValues(visibleFields, values, invalid) : '';
  const describe = async () => {
    describeRequest.current?.abort();
    const request = new AbortController();
    describeRequest.current = request;
    setLoading(true); setError('');
    try {
      const fields: Json[] = [];
      let initialValues: Json = {};
      let fieldOffset = 0;
      let control = false;
      let metadata: Json = {};
      let version: unknown;
      let kind: SpecialKind | undefined;
      let name: string | undefined;
      for (;;) {
        const response = await read('tc.command.describe', { protocolResourceId, commandId, fieldOffset, fieldLimit: 1000 }, request.signal);
        if (request.signal.aborted) return;
        if (fieldOffset && response.protocolVersion !== version) throw Error('读取期间协议已变化，请重新读取。');
        version = response.protocolVersion;
        const description = asJson(response.definition);
        if (!fieldOffset) metadata = asJson(description.metadata);
        control ||= isControlProtocol(description) || description.packet_format === 'sunwise_control';
        kind = isParameterInjection(description) ? 'parameter_injection' : isTelemetryReplacement(description) ? 'telemetry_replacement' : undefined;
        fields.push(...(Array.isArray(description.parameters) ? description.parameters as Json[] : []));
        initialValues = { ...initialValues, ...asJson(response.initialValues) };
        if (typeof description.name === 'string') name = description.name;
        const next = response.nextFieldOffset;
        if (typeof next !== 'number' || next <= fieldOffset) break;
        fieldOffset = next;
      }
      setDefinition({ fields, kind, control, initialValues, name });
      onDescribe?.(name ?? '', metadata);

    } catch (reason) { if (!request.signal.aborted) setError(failure(reason)); }
    finally { if (!request.signal.aborted) setLoading(false); }
  };
  useEffect(() => {
    if (!protocolResourceId || !commandId) return;
    void describe();
    return () => describeRequest.current?.abort();
  }, [identity, read]);
  if (!protocolResourceId || !commandId) return fallback ?? null;
  const names = new Set(definition?.fields.map(field => field.name));
  const unmatched = definition && Object.keys(parameters).filter(key => !names.has(key));
  const parameterFields=definition && (visibleFields.length ? <ParameterPages className="vt-test-command-value-list vt-draft-grid"
        fields={visibleFields} control={definition.control} onNavigate={() => setInvalid([])}>
        {(field, index, highlight) => {
          const key = String(field.name ?? '');
          const automatic = field.input_type === '校验和' ? '校验自动计算' : field.input_type === '自动长度' ? '长度自动计算' : '';
          const label = packetRoleLabel(field) || '字段 ' + (index + 1);
          return <div className="vt-draft-pair" key={index}><span title={label}>{highlight(label)}</span>
            {automatic ? <output>{automatic}</output> : field.input_mode === 'fixed' && !field.packet_field_automatic
              ? <FixedValue field={field} label={label}/> : <ValueEditor field={field} value={values[key]} onChange={value => onChange({ ...parameters, [key]: value })}
              onLookupValidity={valid => setInvalid(current => valid ? current.filter(item => item !== key) : Array.from(new Set([...current, key])))}
              onBits={() => setBits({ field, values: { ...asJson(values[key]) } })}/>}</div>;
        }}
      </ParameterPages> : key ? null : <p className="vt-test-muted">{memoryHeader?'此协议无需填写指令头参数。':'此指令无参数。'}</p>);
  return <section className="vt-test-command-fields" aria-label="本步指令参数">
    {binding && (definition ? !definition.kind : loading) && <div className="vt-draft-binding">{binding}</div>}
    {loading ? <small>正在读取指令参数…</small> : error && <div><button onClick={() => void describe()}>重新读取</button></div>}
    {error && <p role="alert" className="vt-test-inline-alert">{error}</p>}
    {definition ? <>
      {definition.kind && onSpecial && <SpecialEditor binding={binding} read={read} firmware={firmware} kind={definition.kind} data={special}
        parameters={parameters} change={onSpecial} header={visibleFields.length ? parameterFields : undefined}/>}
      {(!definition.kind || !onSpecial) && parameterFields}
      {!!unmatched?.length && <div className="vt-test-inline-alert">协议中不存在的已存参数
        {unmatched.map(key => <button key={key} onClick={() => onChange(Object.fromEntries(Object.entries(parameters).filter(([field]) => field !== key)))}>移除 {key}</button>)}
      </div>}
      {issue && <p className="vt-test-inline-alert" role="status">{issue}</p>}
    </> : !loading && fallback}
    {bits && <Dialog title={'位域取值 / ' + String(bits.field.name ?? '')} close={() => setBits(undefined)} actions={<>
      <button onClick={() => setBits(undefined)}>取消</button>
      <button className="vt-test-primary" onClick={() => { onChange({ ...parameters, [String(bits.field.name)]: bits.values }); setBits(undefined); }}>应用取值</button>
    </>}>
      <div className="vt-test-form-grid">{(Array.isArray(bits.field.bit_items) ? bits.field.bit_items as Json[] : []).map((bit, index) => {
        const name = String(bit.name ?? '');
        const label = name + '（' + textOf(bit.high_bit) + '…' + textOf(bit.low_bit) + '）';
        const options = Array.isArray(bit.candidate_values) ? bit.candidate_values as Json[] : [];
        const set = (value: unknown) => setBits({ ...bits, values: { ...bits.values, [name]: value } });
        return options.length ? <SelectField key={index} label={label} value={JSON.stringify(bits.values[name]) ?? ''}
          options={ [['', '请选择'], ...options.map(option => [JSON.stringify(option.value), String(option.label ?? option.value)] as [string, string])] }
          onChange={value => set(options.find(option => JSON.stringify(option.value) === value)?.value ?? '')}/>
          : <TextField key={index} label={label} value={valueText(bits.values[name])} onChange={set}/>;
      })}</div>
    </Dialog>}
  </section>;
}
