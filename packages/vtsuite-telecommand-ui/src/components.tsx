import React, { useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { TcResult } from './remote.js';
import { TelecommandController, type TcState } from './controller.js';
import { MemoryWorkspace } from './professional-memory.js';
import { ProfessionalEditor, resolvedEditorType } from './professional-editor.js';
import { ResourceButton } from './shared-controls.js';
import { fieldHexFromPreview, generationValuesWithExplicitPacketInitials, hasUniqueDecodedMatch, nativePreviewSendability, packetRoleLabel, validateGenerationValues } from './workspace-actions.js';
export { ResourceButton } from './shared-controls.js';
export function TcMark({ size = 22 }: { size?: number }) { return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m5 19 6-6M7 7a7 7 0 0 0 10 10L7 7Z"/><path d="M13 4a7 7 0 0 1 7 7M13 8a3 3 0 0 1 3 3M3 21h7"/><circle cx="12" cy="12" r="1"/></svg>; }
export const useTc = (controller: TelecommandController) => useSyncExternalStore(controller.subscribe, controller.getSnapshot);
export function valueText(value: any): string { return value === undefined || value === null ? '' : typeof value === 'string' ? value : JSON.stringify(value); }
export function HexView({ result, stale = false, highlightedField, onNext, onFirst, onCopy }: { result?: TcResult; stale?: boolean; highlightedField?: number; onNext?(): void; onFirst?(): void; onCopy?(hex: string): void }) {
  if (!result) return null;
  const bytes = String(result.hex ?? '').split(/\s+/).filter(Boolean), offset = result.byteOffset ?? result.offset ?? 0, map = result.fieldMap ?? [];
  const segmentAt = new Map<number, Record<string, any>>();
  for (const segment of map) {
    const start = Math.max(offset, Number(segment.offset ?? 0));
    const end = Math.min(offset + bytes.length, Number(segment.offset ?? 0) + Number(segment.length ?? 0));
    for (let index = start; index < end; index++) segmentAt.set(index, segment);
  }
  return <section className={'vtc-hex ' + (stale ? 'is-stale' : '')} aria-label="实际编码 HEX"><header><strong>报文 HEX</strong><span>{result.totalBytes ?? result.length} 字节</span>{stale ? <span className="vtc-warning">预览已失效，请重新校验</span> : result.checksumKnown ? <span>{result.checksumValid ? '校验通过' : '校验未通过'}</span> : null}<div>{onCopy && <button disabled={stale} onClick={() => onCopy(bytes.join(' '))}>{offset > 0 || result.nextOffset != null ? '复制本段 HEX' : '复制 HEX'}</button>}{offset > 0 && onFirst && <button disabled={stale} onClick={onFirst}>回到开头</button>}{result.nextOffset != null && onNext && <button disabled={stale} onClick={onNext}>下一段</button>}</div></header><div className="vtc-hex-scroll" aria-label={`${offset} 偏移开始的 HEX 字节`}><div className="vtc-hex-bytes">{bytes.map((byte, column) => { const index = offset + column, segment = segmentAt.get(index), rawFieldIndex = segment?.fieldIndex ?? segment?.field_index, fieldIndex = Number(rawFieldIndex); return <span key={index} className={'vtc-byte ' + (segment && Number.isFinite(fieldIndex) ? `field-${Math.abs(fieldIndex + 1) % 6}` : '') + (highlightedField !== undefined && fieldIndex === highlightedField ? ' is-highlighted' : '')} title={segment ? `${segment.name} · 偏移 ${segment.offset} · ${segment.length} 字节` : `偏移 ${index}`}>{byte}</span>; })}</div></div></section>;
}
function ValueEditor({ field, value, onChange, onBits, onBlur, onLookupValidity }: { field: Record<string, any>; value: any; onChange(value: any): void; onBits(): void; onBlur?(): void; onLookupValidity?(valid: boolean): void }) {
  const lookupId = useId();
  const lookupOptions = field.input_options ?? [];
  const selectedOption = lookupOptions.find((option: any) => JSON.stringify(option.value) === JSON.stringify(value));
  const [lookupQuery, setLookupQuery] = useState(() => selectedOption?.label ?? '');
  useEffect(() => { setLookupQuery(selectedOption?.label ?? ''); }, [field.name, value, selectedOption?.label]);
  const fixed = field.input_mode === 'fixed', automatic = ['校验和', '自动长度'].includes(field.input_type);
  if (automatic) return <span className="vtc-muted">由核心计算</span>;
  if (fixed) return <span className="vtc-fixed-value">{valueText(field.fixed_value)}</span>;
  if (field.bit_items?.length) return <button className="vtc-bit-value" onBlur={onBlur} onClick={onBits}>{value ? valueText(value) : '编辑位域…'}</button>;
  if (lookupOptions.length) return <><input aria-label={`参数 ${field.name}`} list={`vtc-lookup-${lookupId}`} value={lookupQuery} aria-invalid={lookupQuery !== String(selectedOption?.label ?? '')} placeholder="搜索或选择含义" onBlur={onBlur} onChange={event => { const text = event.target.value; setLookupQuery(text); const match = lookupOptions.find((option: any) => String(option.label ?? valueText(option.value)) === text); const valid = !!match; onLookupValidity?.(valid); if (match) onChange(match.value); }}/><datalist id={`vtc-lookup-${lookupId}`}>{lookupOptions.map((option: any, i: number) => <option key={i} value={String(option.label ?? valueText(option.value))}>{valueText(option.value)}</option>)}</datalist></>;
  const numeric = /^(u|s|float)/i.test(resolvedEditorType(field));
  return <input type="text" inputMode={numeric ? 'decimal' : undefined} required={field.required !== false} aria-label={`参数 ${field.name}`} value={valueText(value)} onBlur={onBlur} onChange={event => onChange(event.target.value)}/>;
}
export function CommandView({ controller, state }: { controller: TelecommandController; state: TcState }) {
  if (state.page === 'decode') return <BinView controller={controller} state={state}/>;
  if (!state.definition) return <div className="vtc-central-empty"><TcMark size={42}/><h2>{state.protocol ? '选择一条指令' : '选择遥控协议库'}</h2>{!state.protocol && <ResourceButton controller={controller} resourceType="protocol" action="open">打开已登记协议</ResourceButton>}</div>;
  const generator = String(state.commandPatch.generator_type ?? state.definition.generator_type ?? 'command').toLowerCase();
  const operation = generator.includes('memory_write') ? 'write' : generator.includes('memory_dump') ? 'dump' : undefined;
  if (state.page === 'edit') return <ProfessionalEditor controller={controller} state={state}/>;
  if (operation) return <MemoryWorkspace key={`${state.modelId}:${state.commandId}:${operation}`} controller={controller} state={state} operation={operation}/>;
  return <GenerationView controller={controller} state={state}/>;
}

function GenerationView({ controller, state }: { controller: TelecommandController; state: TcState }) {
  const table = useRef<HTMLDivElement>(null), key = `${state.modelId}:${state.commandId}:generate`;
  const [invalidLookupFields, setInvalidLookupFields] = useState<string[]>([]);
  useLayoutEffect(() => { if (table.current) table.current.scrollTop = controller.scrollPositions.get(key) ?? 0; }, [key]);
  useEffect(() => { setInvalidLookupFields([]); }, [state.modelId, state.commandId]);
  const fields = state.fields.filter(row => !state.removed.includes(row.index)).map(row => ({ ...row, field: controller.currentField(row) }));
  const generationValues = generationValuesWithExplicitPacketInitials(fields.map(row => row.field), state.values);
  const validation = validateGenerationValues(fields.map(row => row.field), state.values, invalidLookupFields);
  const nativeSendability = nativePreviewSendability(state.definition?.packet_format ?? state.definition?.format?.packet_format, !state.previewStale ? state.preview : undefined);
  const nativeSendabilityBlocked = nativeSendability.blocked;
  const nativeSendabilityMessage = nativeSendability.message;
  const validate = () => { if (!validation) return true; controller.patch({ error: validation }); return false; };
  const target = String(state.definition?.target_type ?? 'standard');
  return <div className="vtc-command-view vtc-generation-view">
    <div className="vtc-command-heading"><div><strong>{state.definition?.name}</strong><small>ID: {state.commandId}　分类: {state.definition?.category ?? '未分类'}　目标: {target === 'dynamics' ? '动态接口' : '标准接口'}　版本: {state.definition?.version ?? '1.0'}</small></div></div>
    <div className="vtc-field-scroll vtc-generation-scroll" ref={table} onScroll={event => controller.scrollPositions.set(key, event.currentTarget.scrollTop)}>
      <table className="vtc-field-table vtc-generation-table"><thead><tr><th>参数</th><th>数据类型</th><th>输入值</th><th>编码 HEX</th><th>说明</th></tr></thead><tbody>{fields.map(row => {
        const field = row.field, index = row.index, meanings = [field.remark || field.description, field.unit && `单位 ${field.unit}`, field.min !== undefined || field.max !== undefined ? `${field.min ?? '不限'} ～ ${field.max ?? '不限'}` : ''].filter(Boolean).join(' · ');
        const invalid = !!state.error && (state.error.includes(String(field.name ?? '')) || state.error.includes(String(index)));
        return <tr key={row.fieldId} className={(state.highlightedField === index ? 'is-highlighted ' : '') + (invalid ? 'is-invalid' : '')} onClick={() => controller.patch({ highlightedField: index })}>
          <td><strong>{packetRoleLabel(field)}</strong></td>
          <td>{resolvedEditorType(field)}</td>
          <td><ValueEditor field={field} value={generationValues[field.name]} onChange={value => controller.setValue(field.name, value)} onBlur={() => void controller.flushValues()} onLookupValidity={valid => setInvalidLookupFields(current => valid ? current.filter(name => name !== field.name) : current.includes(field.name) ? current : [...current, field.name])} onBits={() => controller.patch({ modal: { kind: 'bits', field, values: typeof generationValues[field.name] === 'object' ? { ...generationValues[field.name] } : {} } })}/></td>
          <td><code className="vtc-parameter-hex">{fieldHexFromPreview(state.previewStale ? undefined : state.preview, index)}</code></td>
          <td><span className="vtc-field-output" title={meanings}>{meanings || '—'}</span></td>
        </tr>;
      })}</tbody></table>
      {!fields.length && <p className="vtc-empty-note">当前指令没有参数。</p>}
      {state.nextFieldOffset !== undefined && <button className="vtc-load-more" onClick={() => void controller.loadFields()}>继续加载参数</button>}
    </div>
    <HexView onCopy={hex => void controller.copy(hex)} result={state.preview} stale={state.previewStale || invalidLookupFields.length > 0} highlightedField={state.highlightedField} onFirst={() => { if (validate()) void controller.encode(0); }} onNext={() => { if (validate()) void controller.encode(state.preview?.nextOffset); }}/>
    <footer className="vtc-operation-bar"><span className={nativeSendabilityBlocked ? 'vtc-native-sendability-error' : undefined} role={nativeSendabilityBlocked ? 'alert' : 'status'}>{nativeSendabilityMessage || validation || (state.previewStale ? '参数或定义已变化，需重新预览' : state.preview?.checksumKnown ? state.preview.checksumValid ? '校验通过' : '校验失败' : '')}</span><button disabled={!!state.busy} onClick={() => void controller.clearValues()}>清空本指令输入</button><button disabled={!!state.busy || !!validation} onClick={() => { if (validate()) void controller.encode(); }}>校验预览</button><button disabled={!!state.busy || !!validation || nativeSendabilityBlocked} onClick={() => { if (validate()) void controller.generate(); }}>生成 BIN</button><button className="vtc-primary" disabled={!!state.busy || !!validation || nativeSendabilityBlocked || (!!state.preview && state.previewStale)} onClick={() => { if (validate()) void controller.prepareSend(); }}>申请发送审核</button></footer>
  </div>;
}export const DATA_TYPES = ['uint08', 'uint16', 'uint24', 'uint32', 'uint48', 'uint64', 'sint08', 'sint16', 'sint24', 'sint32', 'sint48', 'sint64', 'float32', 'float64', '值', '原码', '指令组合', '对查值', '按位编辑', '校验和', '自动长度'];
export function BinView({ controller, state }: { controller: TelecommandController; state: TcState }) {
  if (!state.binInfo) return <div className="vtc-central-empty"><TcMark size={42}/><h2>选择 BIN 文件</h2></div>;
  const decoded = state.decoded?.decoded;
  const copy = (text: string) => { void navigator.clipboard?.writeText(text).then(() => controller.patch({ notice: '已复制到剪贴板。' })).catch(() => controller.patch({ error: '无法访问剪贴板，请手动选择并复制。' })); };
  return <div className="vtc-bin-view vtc-bin-decode-view"><div className="vtc-command-heading"><div><strong>{state.binInfo.file?.name}</strong><small title={state.binInfo.file?.path}>{state.binInfo.file?.path}</small></div></div>
    <section className="vtc-bin-source-state"><span title={state.binInfo.file?.path}>BIN 来源：{state.binInfo.file?.name}</span><span>解析状态：{state.decoded?.decoded?.status ?? state.decoded?.status ?? '尚未解析'}</span><span>完整性：{state.binVerifiedHash ? '已验证' : '尚未验证'}</span></section>
    <div className="vtc-decode-scroll"><DecodeView value={state.decoded} rawHex={decoded?.hex ?? state.decoded?.hex} onCopy={copy}/></div>
  </div>;
}
export function DecodeView({ value, rawHex, onCopy }: { value?: TcResult; rawHex?: string; onCopy?(value: string): void }) {
  if (!value) return <div className="vtc-empty-note">尚未解析。</div>;
  if (value.records?.length) return <div className="vtc-decoded">{value.records.map((record: any, i: number) => <section className="vtc-decode-record" key={i}><header><strong>{record.name}</strong><span>{record.decoded?.status}</span></header><DecodeView value={{ status: 'OK', decoded: record.decoded }} rawHex={record.decoded?.hex} onCopy={onCopy}/></section>)}</div>;
  const decoded = value.decoded;
  if (!decoded) return <div className="vtc-empty-note">{value.message ?? '尚未解析此 BIN。'}</div>;
  const matches = decoded.matches ?? [], unique = hasUniqueDecodedMatch(decoded);
  const statusLabel = unique ? '唯一匹配' : matches.length > 1 ? '存在多个候选' : decoded.status === 'NO_MATCH' || !matches.length ? '没有匹配指令' : decoded.status ?? '解析完成';
  const copyResult = unique ? String(matches[0].clipboardText ?? '') : '';
  const technicalDetails = {
    status: decoded.status,
    error_code: decoded.error_code,
    sha256: decoded.sha256,
    fields: matches.map((match: any) => ({ command_id: match.command_id, command_name: match.command_name, fields: (match.fields ?? []).map((field: any) => ({ name: field.name, interpretation_basis: field.interpretation_basis, interpretation_status: field.interpretation_status })) })),
  };
  return <section className="vtc-decoded" aria-label="指令解析结果"><header><strong>{statusLabel}</strong><span>{matches.length} 个候选 · {decoded.size ?? '—'} 字节</span>{unique && <button className="vtc-copy-decode" onClick={() => onCopy?.(copyResult)}>复制解析结果</button>}</header>
    {decoded.error_message && <p role="alert">{decoded.error_message}</p>}
    {matches.map((match: any, i: number) => <section className="vtc-decode-match" key={i}><h3>{match.name ?? match.command_name ?? match.command_id ?? `候选 ${i + 1}`}{match.command_id && <small>{match.command_id}</small>}</h3><table><thead><tr><th>参数</th><th>参数值（对查含义）</th><th>备注</th></tr></thead><tbody>{(match.businessRows ?? []).map((row: any, index: number) => { return <tr key={index}><td>{row.name}</td><td>{row.value}</td><td>{row.remark || '—'}</td></tr>; })}</tbody></table></section>)}
    {!matches.length && !decoded.error_message && <p className="vtc-empty-note">协议中没有找到能够解释此报文的候选指令。</p>}
    {decoded.diagnostics?.length > 0 && <section className="vtc-decode-diagnostics"><h3>校验与长度诊断</h3>{decoded.diagnostics.map((item: any, i: number) => <p key={i}><strong>{item.code ?? item.severity ?? '诊断'}</strong> {item.message ?? item.text ?? valueText(item)}</p>)}</section>}
    {unique && <button className="vtc-copy-decode" onClick={() => onCopy?.(copyResult)}>复制解析结果</button>}
    <details className="vtc-raw-hex"><summary>原始 HEX {rawHex ? `（${String(rawHex).trim().split(/\s+/).filter(Boolean).length} 字节）` : ''}</summary><div><pre>{rawHex ?? decoded.hex ?? '尚无原始字节'}</pre><button disabled={!rawHex && !decoded.hex} onClick={() => onCopy?.(rawHex ?? decoded.hex ?? '')}>复制 HEX</button></div></details>
    <details className="vtc-decode-technical"><summary>技术诊断</summary><pre>{JSON.stringify(technicalDetails, null, 2)}</pre></details>
  </section>;
}
