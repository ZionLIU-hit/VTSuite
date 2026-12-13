import { DecodeView } from './decode-view.js';
export { DecodeView } from './decode-view.js';
import React, { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { TcResult } from './remote.js';
import { TelecommandController, type TcState } from './controller.js';
import { MemoryWorkspace } from './professional-memory.js';
import { ProfessionalEditor, resolvedEditorType } from './professional-editor.js';
import { TelemetryReplacement } from './telemetry-replacement-editor.js';
import { isTelemetryReplacement } from './telemetry-replacement.js';
import { ParameterInjection } from './parameter-injection.js';
import { isParameterInjection } from './parameter-table.js';
import { ValueEditor } from './command-value-editor.js';
import { ResourceButton } from './shared-controls.js';
import { fieldHexFromPreview, generationValuesWithExplicitPacketInitials, nativePreviewSendability, packetRoleLabel, validateGenerationValues } from './workspace-actions.js';
export { ResourceButton } from './shared-controls.js';
export function TcMark({ size = 22 }: { size?: number }) { return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m5 19 6-6M7 7a7 7 0 0 0 10 10L7 7Z"/><path d="M13 4a7 7 0 0 1 7 7M13 8a3 3 0 0 1 3 3M3 21h7"/><circle cx="12" cy="12" r="1"/></svg>; }
export const useTc = (controller: TelecommandController) => useSyncExternalStore(controller.subscribe, controller.getSnapshot);
export { valueText } from './command-value-editor.js';
export function HexView({ result, stale = false, highlightedField, onNext, onFirst, onCopy }: { result?: TcResult; stale?: boolean; highlightedField?: number; onNext?(): void; onFirst?(): void; onCopy?(hex: string): void }) {
  if (!result) return null;
  const bytes = String(result.hex ?? '').split(/\s+/).filter(Boolean), offset = result.byteOffset ?? result.offset ?? 0, map = result.fieldMap ?? [];
  const segmentAt = new Map<number, Record<string, any>>();
  for (const segment of map) {
    const start = Math.max(offset, Number(segment.offset ?? 0));
    const end = Math.min(offset + bytes.length, Number(segment.offset ?? 0) + Number(segment.length ?? 0));
    for (let index = start; index < end; index++) segmentAt.set(index, segment);
  }
  return <section className={'vtc-hex ' + (stale ? 'is-stale' : '')} aria-label="实际编码 HEX"><header><strong>源包 HEX</strong><span>{result.totalBytes ?? result.length} 字节</span>{stale ? <span className="vtc-warning">预览已失效，请重新校验</span> : result.checksumKnown ? <span>{result.checksumValid ? '校验通过' : '校验未通过'}</span> : null}<div>{onCopy && <button disabled={stale} onClick={() => onCopy(bytes.join(' '))}>{offset > 0 || result.nextOffset != null ? '复制本段 HEX' : '复制 HEX'}</button>}{offset > 0 && onFirst && <button disabled={stale} onClick={onFirst}>回到开头</button>}{result.nextOffset != null && onNext && <button disabled={stale} onClick={onNext}>下一段</button>}</div></header><div className="vtc-hex-scroll" aria-label={`${offset} 偏移开始的 HEX 字节`}><div className="vtc-hex-bytes">{bytes.map((byte, column) => { const index = offset + column, segment = segmentAt.get(index), rawFieldIndex = segment?.fieldIndex ?? segment?.field_index, fieldIndex = Number(rawFieldIndex); return <span key={index} className={'vtc-byte ' + (segment && Number.isFinite(fieldIndex) ? `field-${Math.abs(fieldIndex + 1) % 6}` : '') + (highlightedField !== undefined && fieldIndex === highlightedField ? ' is-highlighted' : '')} title={segment ? `${segment.name} · 偏移 ${segment.offset} · ${segment.length} 字节` : `偏移 ${index}`}>{byte}</span>; })}</div></div></section>;
}

export function CommandView({ controller, state, addTestStep }: { controller: TelecommandController; state: TcState; addTestStep?(payload: Record<string, unknown>): void }) {
  if (state.page === 'decode') return <BinView controller={controller} state={state} addTestStep={addTestStep}/>;
  if (!state.definition) return <div className="vtc-central-empty"><TcMark size={42}/><h2>{state.protocol ? '选择一条指令' : '选择遥控协议库'}</h2>{!state.protocol && <ResourceButton controller={controller} resourceType="protocol" action="open">打开已登记协议</ResourceButton>}</div>;
  const generator = String(state.commandPatch.generator_type ?? state.definition.generator_type ?? 'command').toLowerCase();
  const operation = generator.includes('memory_write') ? 'write' : generator.includes('memory_dump') ? 'dump' : undefined;
  if (state.page === 'edit') return <ProfessionalEditor controller={controller} state={state}/>;
  if (operation) return <MemoryWorkspace key={`${state.modelId}:${state.commandId}:${operation}`} controller={controller} state={state} operation={operation}/>;
  return <GenerationView key={JSON.stringify([state.modelId, state.protocol?.resourceId, state.commandId])} controller={controller} state={state} addTestStep={addTestStep}/>;
}

function GenerationView({ controller, state, addTestStep }: { controller: TelecommandController; state: TcState; addTestStep?(payload: Record<string, unknown>): void }) {
  const table = useRef<HTMLDivElement>(null), key = `${state.modelId}:${state.commandId}:generate`;
  const [invalidLookupFields, setInvalidLookupFields] = useState<string[]>([]);
  useLayoutEffect(() => { if (table.current) table.current.scrollTop = controller.scrollPositions.get(key) ?? 0; }, [key]);
  useEffect(() => { setInvalidLookupFields([]); }, [state.modelId, state.commandId]);
  const fields = state.fields.filter(row => !state.removed.includes(row.index)).map(row => ({ ...row, field: controller.currentField(row) }));
  const injection = isParameterInjection(state.definition);
  const replacement = isTelemetryReplacement(state.definition);
  const [showHeader, setShowHeader] = useState(false);
  const formKey = JSON.stringify([state.modelId, state.protocol?.resourceId, state.commandId, state.protocol?.version]);
  const hasHeader = fields.some(({field}) => !!field.packet_role && field.input_mode === 'fixed');
  const visibleRows = fields.filter(({ field }) => field.packet_role
    ? field.input_mode !== 'fixed' || showHeader
    : !injection && !replacement);
  const generationValues = generationValuesWithExplicitPacketInitials(fields.map(row => row.field), state.values);
  const validation = validateGenerationValues(fields.map(row => row.field), state.values, invalidLookupFields);
  const nativeSendability = nativePreviewSendability(state.definition?.packet_format ?? state.definition?.format?.packet_format, !state.previewStale ? state.preview : undefined);
  const nativeSendabilityBlocked = nativeSendability.blocked;
  const nativeSendabilityMessage = nativeSendability.message;
  const validate = () => { if (!validation) return true; controller.patch({ error: validation }); return false; };
  const target = String(state.definition?.target_type ?? 'standard');
  return <div className="vtc-command-view vtc-generation-view">
    <div className="vtc-command-heading"><div><strong>{state.definition?.name}</strong><small>ID: {state.commandId}　分类: {state.definition?.category ?? '未分类'}　目标: {target === 'dynamics' ? '动态接口' : '标准接口'}　版本: {state.definition?.version ?? '1.0'}</small></div>
      {hasHeader && <button aria-expanded={showHeader} onClick={() => setShowHeader(value => !value)}>{showHeader ? '收起固定头尾' : '查看固定头尾'}</button>}
    </div>
    <div className="vtc-field-scroll vtc-generation-scroll" ref={table} onScroll={event => controller.scrollPositions.set(key, event.currentTarget.scrollTop)}>
      <table className="vtc-field-table vtc-generation-table"><thead><tr><th>参数</th><th>数据类型</th><th>输入值</th><th>编码 HEX</th><th>说明</th></tr></thead><tbody>{visibleRows.map(row => {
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
      {replacement && <TelemetryReplacement key={formKey} controller={controller} state={state}/>}
      {injection && <ParameterInjection key={formKey} controller={controller} state={state}/>}
      {!fields.length && <p className="vtc-empty-note">当前指令没有参数。</p>}
      {state.nextFieldOffset !== undefined && <button className="vtc-load-more" onClick={() => void controller.loadFields()}>继续加载参数</button>}
    </div>
    <HexView onCopy={hex => void controller.copy(hex)} result={state.preview} stale={state.previewStale || invalidLookupFields.length > 0} highlightedField={state.highlightedField} onFirst={() => { if (validate()) void controller.encode(0); }} onNext={() => { if (validate()) void controller.encode(state.preview?.nextOffset); }}/>
    <footer className="vtc-operation-bar"><span className={nativeSendabilityBlocked ? 'vtc-native-sendability-error' : undefined} role={nativeSendabilityBlocked ? 'alert' : 'status'}>{nativeSendabilityMessage || validation || (state.previewStale ? '参数或定义已变化，需重新预览' : state.preview?.checksumKnown ? state.preview.checksumValid ? '校验通过' : '校验失败' : '')}</span><button disabled={!!state.busy} onClick={() => void controller.clearValues()}>清空本指令输入</button><button disabled={!!state.busy || !!validation} onClick={() => { if (validate()) void controller.encode(); }}>校验预览</button><button disabled={!!state.busy || !!validation || nativeSendabilityBlocked} onClick={() => { if (validate()) void controller.generate(); }}>保存 BIN</button>{addTestStep && <button disabled={!!state.busy || state.dirty || !!validation || !state.protocol?.resourceId} onClick={() => {
      if (validate()) addTestStep({ command_source: 'protocol_command', command_id: state.commandId,
        protocol_resource_id: state.protocol?.resourceId, parameters: structuredClone(generationValues), target_type: target });
    }}>加入测试细则…</button>}<button className="vtc-primary" disabled={!!state.busy || !!validation || nativeSendabilityBlocked || (!!state.preview && state.previewStale)} onClick={() => { if (validate()) void controller.prepareSend(); }}>申请发送审核</button></footer>
  </div>;
}export const DATA_TYPES = ['uint08', 'uint16', 'uint24', 'uint32', 'uint48', 'uint64', 'sint08', 'sint16', 'sint24', 'sint32', 'sint48', 'sint64', 'float32', 'float64', '值', '原码', '指令组合', '对查值', '按位编辑', '校验和', '自动长度'];
export function BinView({ controller, state, addTestStep }: { controller: TelecommandController; state: TcState; addTestStep?(payload: Record<string, unknown>): void }) {
  if (!state.binInfo) return <div className="vtc-central-empty"><TcMark size={42}/><h2>选择 BIN 文件</h2></div>;
  const decoded = state.decoded?.decoded;
  const copy = (text: string) => { void navigator.clipboard?.writeText(text).then(() => controller.patch({ notice: '已复制到剪贴板。' })).catch(() => controller.patch({ error: '无法访问剪贴板，请手动选择并复制。' })); };
  return <div className="vtc-bin-view vtc-bin-decode-view"><div className="vtc-command-heading"><div><strong title={state.binInfo.file?.path}>{state.binInfo.file?.name}</strong></div>
    {addTestStep && <button disabled={!state.binId || !!state.busy || state.binSettingsDirty} onClick={() => addTestStep({
      command_source: 'bin', bin_resource_id: state.binId, ...(state.binSettings.targetType ? { target_type: state.binSettings.targetType } : {}),
    })}>将 BIN 加入测试细则…</button>}</div>

    <div className="vtc-decode-scroll"><DecodeView value={state.decoded} rawHex={decoded?.hex ?? state.decoded?.hex} onCopy={copy}/></div>
  </div>;
}
