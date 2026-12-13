import React, { useEffect, useMemo, useRef, useState } from 'react';
import { ValueEditor, valueText } from '../../vtsuite-telecommand-ui/src/command-value-editor.js';
import { generationValuesWithExplicitPacketInitials, packetRoleLabel, validateGenerationValues } from '../../vtsuite-telecommand-ui/src/workspace-actions.js';
import { Dialog, SelectField, TextField } from './components.js';
import type { CommandRead } from './command-options.js';
import { asJson, textOf, type Json } from './model.js';

export type TcRead = (method: 'tc.command.describe' | 'tc.command.preview' | 'tc.bin.describe' | Parameters<CommandRead>[0], args: Json, signal?: AbortSignal) => Promise<Json>;
type Definition = { fields: Json[]; initialValues: Json; name?: string; targetType?: string };
type Preview = { key: string; hex: string; length?: number };
function failure(error: unknown) { return error instanceof Error ? error.message : String(error); }

export function CommandFields({ read, protocolResourceId, commandId, parameters, targetType, onChange, fallback }: {
  read: TcRead; protocolResourceId: string; commandId: string; parameters: Json; targetType: string; onChange(values: Json): void;
  fallback?: React.ReactNode;
}) {
  const identity = JSON.stringify([protocolResourceId, commandId]);
  const [definition, setDefinition] = useState<Definition>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [previewError, setPreviewError] = useState('');
  const [invalid, setInvalid] = useState<string[]>([]);
  const [preview, setPreview] = useState<Preview>();
  const [bits, setBits] = useState<{ field: Json; values: Json }>();
  const describeRequest = useRef<AbortController>();
  const values = useMemo(() => definition
    ? generationValuesWithExplicitPacketInitials(definition.fields, { ...definition.initialValues, ...parameters })
    : parameters, [definition, parameters]);
  const valueKey = JSON.stringify([values, targetType]);
  const issue = definition ? validateGenerationValues(definition.fields, values, invalid) : '';
  useEffect(() => {
    if (!definition || issue || invalid.length) return;
    const abort = new AbortController();
    const timer = setTimeout(() => {
      setPreviewError('');
      void read('tc.command.preview', { protocolResourceId, commandId, parameters: values, targetType, byteOffset: 0, byteLength: 4096 }, abort.signal)
        .then(result => { if (!abort.signal.aborted) setPreview({ key: valueKey, hex: String(result.hex ?? ''), length: Number(result.totalBytes ?? result.length ?? 0) }); })
        .catch(reason => { if (!abort.signal.aborted) setPreviewError(failure(reason)); });
    }, 350);
    return () => { clearTimeout(timer); abort.abort(); };
  }, [identity, definition, issue, valueKey, read]);
  const describe = async () => {
    describeRequest.current?.abort();
    const request = new AbortController();
    describeRequest.current = request;
    setLoading(true); setError('');
    try {
      const fields: Json[] = [];
      let initialValues: Json = {};
      let fieldOffset = 0;
      let name: string | undefined;
      let target: string | undefined;
      for (;;) {
        const response = await read('tc.command.describe', { protocolResourceId, commandId, fieldOffset, fieldLimit: 160 }, request.signal);
        if (request.signal.aborted) return;
        const description = asJson(response.definition);
        fields.push(...(Array.isArray(description.parameters) ? description.parameters as Json[] : []));
        initialValues = { ...initialValues, ...asJson(response.initialValues) };
        if (typeof description.name === 'string') name = description.name;
        if (typeof description.target_type === 'string') target = description.target_type;
        const next = response.nextFieldOffset;
        if (typeof next !== 'number' || next <= fieldOffset) break;
        fieldOffset = next;
      }
      setDefinition({ fields, initialValues, name, targetType: target });

    } catch (reason) { if (!request.signal.aborted) setError(failure(reason)); }
    finally { if (!request.signal.aborted) setLoading(false); }
  };
  useEffect(() => {
    if (!protocolResourceId || !commandId) return;
    void describe();
    return () => describeRequest.current?.abort();
  }, [identity, read]);
  if (!protocolResourceId || !commandId) return fallback ?? null;
  const unmatched = definition && Object.keys(parameters).filter(key => !definition.fields.some(field => field.name === key));
  return <section className="vt-test-command-fields">
    <div className="vt-test-actions">
      <strong>本步指令参数</strong>
      {loading ? <small>正在读取…</small> : error && <button onClick={() => void describe()}>重新读取</button>}
      {definition && definition.fields.length > 0 && <small>仅用于本步，原协议保持不变</small>}
    </div>
    {error && <p role="alert" className="vt-test-inline-alert">{error}</p>}
    {definition ? <>
      {definition.fields.length ? <div className="vt-test-command-value-list">
        {definition.fields.map((field, index) => {
          const key = String(field.name ?? '');
          return <div key={index}><span>{packetRoleLabel(field)}</span>
            <ValueEditor field={field} value={values[key]} onChange={value => onChange({ ...parameters, [key]: value })}
              onLookupValidity={valid => setInvalid(current => valid ? current.filter(item => item !== key) : Array.from(new Set([...current, key])))}
              onBits={() => setBits({ field, values: { ...asJson(values[key]) } })}/></div>;
        })}
      </div> : <p className="vt-test-muted">此指令无参数。</p>}
      {!!unmatched?.length && <div className="vt-test-inline-alert">协议中不存在的已存参数
        {unmatched.map(key => <button key={key} onClick={() => onChange(Object.fromEntries(Object.entries(parameters).filter(([field]) => field !== key)))}>移除 {key}</button>)}
      </div>}
      {issue || previewError ? <p className="vt-test-inline-alert" role="status">{issue || previewError}</p> :
      <details className="vt-test-command-preview"><summary>查看编码预览</summary>
        <span className="vt-test-muted">接口封装在审核发布时固化。</span>
        {preview?.key === valueKey ? <><small>{preview.length || '—'} 字节</small><code>{preview.hex || '—'}</code></> : <p className="vt-test-muted">正在编码…</p>}
      </details>}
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
