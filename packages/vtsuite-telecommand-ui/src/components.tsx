import { HexBytes } from './hex-bytes.js';
import { useSearchHighlight, ClearSearch } from '../../vtsuite-library-ui/src/search-highlight.js';
import { TableHead } from './catalog-head.js';
import { parseComposition, type CompositionProps } from './composition.js';
import { CompositionPanel } from './composition-panel.js';
import { instanceParameters, instanceScene, sameControl, checkInstanceBin, type InstanceCatalog } from './catalog-instances.js';
import { PresetChoice, PresetSearch } from './preset-choice.js';
import { displayCommandCode } from './bin-identity.js';
export { DecodeView } from './decode-view.js';
import { ProtocolInterface } from './protocol-interface.js';
import React, { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { TcResult } from './remote.js';
import { TelecommandController, type TcState } from './controller.js';
import { MemorySplitter } from './memory-grid.js';
import { MemoryWorkspace } from './professional-memory.js';
import { ProfessionalEditor, resolvedEditorType } from './professional-editor.js';
import { isHeaderRole, formatHeaderHex } from './zlq-header.js';
import { ZlqHeaderInput } from './zlq-header-input.js';
import { TelemetryReplacement } from './telemetry-replacement-editor.js';
import { isTelemetryReplacement } from './telemetry-replacement.js';
import { ParameterInjection } from './parameter-injection.js';
import { isParameterInjection } from './parameter-table.js';
import { controlParameterRows, controlSceneGroups, isControlProtocol } from './control-parameters.js';
import { ValueEditor } from './command-value-editor.js';
import { ResourceButton } from './shared-controls.js';
import { fieldHexFromPreview, generationValuesWithExplicitPacketInitials, nativePreviewSendability, packetRoleLabel, validateGenerationValues } from './workspace-actions.js';
export { ResourceButton } from './shared-controls.js';
export function TcMark({ size = 22 }: { size?: number }) { return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m5 19 6-6M7 7a7 7 0 0 0 10 10L7 7Z"/><path d="M13 4a7 7 0 0 1 7 7M13 8a3 3 0 0 1 3 3M3 21h7"/><circle cx="12" cy="12" r="1"/></svg>; }
export const useTc = (controller: TelecommandController) => useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot);
export { valueText } from './command-value-editor.js';
export function HexView({ result, stale = false, highlightedField, onNext, onFirst, onCopy }: { result?: TcResult; stale?: boolean; highlightedField?: number; onNext?(): void; onFirst?(): void; onCopy?(hex: string): void }) {
  if (!result || stale) return <section className="vtc-hex vtc-hex-placeholder" aria-label="实际编码 HEX">
    <header><strong>源包 HEX</strong></header><div className="vtc-hex-scroll">—</div>
  </section>;
  const bytes = String(result.hex ?? '').split(/\s+/).filter(Boolean), offset = result.byteOffset ?? result.offset ?? 0, map = result.fieldMap ?? [];
  return <section className="vtc-hex" aria-label="实际编码 HEX"><header><strong>源包 HEX</strong><span>{result.totalBytes ?? result.length} 字节</span>{result.checksumKnown ? <span>{result.checksumValid ? '校验通过' : '校验未通过'}</span> : null}<div>{onCopy && <button onClick={() => onCopy(bytes.join(' '))}>{offset > 0 || result.nextOffset != null ? '复制本段 HEX' : '复制 HEX'}</button>}{offset > 0 && onFirst && <button onClick={onFirst}>回到开头</button>}{result.nextOffset != null && onNext && <button onClick={onNext}>下一段</button>}</div></header><div className="vtc-hex-scroll" aria-label={`${offset} 偏移开始的 HEX 字节`}><HexBytes bytes={bytes} offset={offset} fields={map} highlightedField={highlightedField}/></div></section>;
}

export function CommandView({ controller, state }: { controller: TelecommandController; state: TcState }) {
  if (!state.definition) return <div className="vtc-central-empty"><TcMark size={42}/><h2>{state.protocol ? '选择一条指令' : '选择遥控协议库'}</h2>{!state.protocol && <ResourceButton controller={controller} resourceType="protocol" action="open">打开已登记协议</ResourceButton>}</div>;
  const generator = String(state.commandPatch.generator_type ?? state.definition.generator_type ?? 'command').toLowerCase();
  const operation = generator.includes('memory_write') ? 'write' : generator.includes('memory_dump') ? 'dump' : undefined;
  if (state.page === 'edit') return <ProfessionalEditor controller={controller} state={state}/>;
  if (operation && !state.reedit) return <MemoryWorkspace key={JSON.stringify([state.modelId, state.protocol?.resourceId, state.protocol?.version, state.commandId, operation])} controller={controller} state={state} operation={operation}/>;
  return <GenerationWorkspace key={JSON.stringify([state.modelId, state.protocol?.resourceId, state.protocol?.version, state.commandId, state.reedit?.hash])} controller={controller} state={state}/>;
}

function inputKey(s: TcState) {
  return JSON.stringify([s.modelId, s.protocol?.resourceId, s.protocol?.version, s.commandId,
    // A control payload has no transport. Discovering its initial interface
    // revision must not clear the reviewed bytes or reset the HEX page.
    s.valuesRevision, isControlProtocol(s.definition) ? undefined : s.communicationRevision]);
}

// Abort on navigation or edit. The runtime may finish an already dispatched RPC despite cancellation.
export function scheduleGenerationPreview(controller: TelecommandController, state: TcState, byteOffset: number,
  complete: (preview?: TcResult, error?: string) => void) {
  const abort = new AbortController();
  const key = inputKey(state);
  const current = () => {
    const live = controller.getSnapshot();
    return !abort.signal.aborted && live.page === 'generate' && live.modal?.kind !== 'create-category'
      && !live.dirty && !live.protocolDraft?.dirty
      && !live.externalChange && live.communicationRevision === state.communicationRevision && key === inputKey(live);
  };
  const timer = setTimeout(async () => {
    if (!current()) return;
    try {
      const result = await controller.api('tc.command.preview', {
        protocolResourceId: state.protocol?.resourceId, commandId: state.commandId, parameters: state.values,
        byteOffset, byteLength: 4096,
      }, state.modelId, abort.signal);
      if (!current()) return;
      if (result.status !== 'OK' || !result.hex) throw new Error(result.message || '未生成源包。');
      if (result.commandId !== state.commandId || result.protocolResourceId !== state.protocol?.resourceId ||
          result.protocolVersion !== state.protocol?.version)
        throw new Error('指令定义已变化，请重新加载协议库。');
      if (state.communicationRevision && result.transport?.revision && result.transport.revision !== state.communicationRevision)
        throw new Error('通信配置已变化，请刷新后重试。');
      controller.patch({ preview: result, previewStale: false }, state.modelId);
      complete(result);
    } catch (error) {
      if (current()) complete(undefined, error instanceof Error ? error.message : String(error));
    }
  }, byteOffset ? 0 : 260);
  return () => { clearTimeout(timer); abort.abort(); };
}

function GenerationWorkspace({ controller, state }: { controller: TelecommandController; state: TcState }) {
  const parsed = React.useMemo(() => !state.reedit && parseComposition(state.definition), [state.reedit, state.definition]);
  const [session, setSession] = useState<CompositionProps>();
  const [catalog, setCatalog] = useState<InstanceCatalog>();
  const [chosen, setChosen] = useState('');
  const [checking, setChecking] = useState(false);
  const templateId = !state.reedit && state.definition?.metadata?.vtsuite_template_id;
  const {modelId,commandId} = state;
  useEffect(() => {
    setCatalog(undefined);
    setChosen('');
    if (!templateId) return;
    const abort = new AbortController();
    void controller.request('vtc_catalog', {action:'template_instances', templateId, commandId}, modelId, abort.signal)
      .then(result => { if (!abort.signal.aborted && result.instances?.length) setCatalog(result as unknown as InstanceCatalog); })
      .catch(error => { if (!abort.signal.aborted) controller.patch({error:error.message},modelId); });
    return () => abort.abort();
  }, [controller, modelId, commandId, templateId, state.catalogRevision]);
  if (session) return <CompositionPanel {...session}/>;
  const choose = async (id: string) => {
    const item = catalog?.instances.find(c => c.command_id === id);
    if (!catalog || !item || !state.definition || checking) return;
    const current = () => {
      const live = controller.getSnapshot();
      return live.modelId === modelId && live.page === 'generate' && live.definition === state.definition &&
        live.commandId === commandId && live.protocol?.version === state.protocol?.version &&
        live.catalogRevision === state.catalogRevision && live.valuesRevision === state.valuesRevision &&
        !live.reedit && !live.externalChange && !live.dirty && !live.protocolDraft?.dirty;
    };
    setChecking(true);
    try {
      const bin = await controller.api('tc.bin.verify', {resourceId:item.resourceId, expectedVersion:item.hash}, modelId);
      checkInstanceBin(item, bin);
      if (!current()) return;
      if (parsed) {
        const scene = instanceScene(parsed, catalog, item);
        if (!sameControl(state.definition.metadata.sunwise_control, item.control, scene.options.unitId ?? scene.initial.length))
          throw Error('场景指令与模板接口不匹配。');
        const editor = controller.compositionSession({...parsed, fields:scene.fields}, () => setSession(undefined), item.resourceId);
        const preview = await editor.preview(scene.initial, scene.options);
        if (preview.payloadHash !== item.hash) throw Error('场景参数与指令库原码不一致。');
        if (current()) {
          controller.patch({error:''},modelId);
          setSession({...editor, ...scene, name:item.name});
        }
      } else {
        const values = instanceParameters(state.definition, item);
        const result = await controller.api('tc.command.preview', {
          protocolResourceId:state.protocol?.resourceId, commandId, parameters:values,
        },modelId);
        if (result.payloadHash !== item.hash) throw Error('实例参数与指令库原码不一致。');
        if (!current()) return;
        controller.patch({values, valuesRevision:state.valuesRevision+1, presetSession:true,
          preview:undefined, previewStale:false, error:''}, modelId);
        setChosen(id);
      }
    } catch (error) {
      if (current()) controller.patch({error:(error as Error).message}, modelId);
    } finally { setChecking(false); }
  };
  const picker = catalog && <PresetSearch members={catalog.instances} selected={chosen} editing={false}
    disabled={checking || !!state.busy || !!state.dirty || !!state.protocolDraft?.dirty || !!state.externalChange}
    choose={id => void choose(id)}/>;
  return <GenerationView controller={controller} state={state} picker={picker} compose={parsed ? () => {
    try {
      const editor = controller.compositionSession(parsed, () => setSession(undefined));
      const base = catalog?.instances.find(row => row.command_id === commandId);
      if (catalog && base) {
        const scene = instanceScene(parsed, catalog, base);
        editor.presets = scene.presets;
      }
      setSession(editor);
    } catch (error) { controller.patch({ error: error instanceof Error ? error.message : String(error) }); }
  } : undefined}/>;
}

const compactHeaderLabels: Record<string,string> = {
  destination_address: '地址', service_type: '业务', service_subtype: '子类',
};

function GenerationView({ controller, state, compose, picker }: { controller: TelecommandController; state: TcState; compose?: () => void; picker?: React.ReactNode }) {
  const table = useRef<HTMLDivElement>(null), key = `${state.modelId}:${state.commandId}:generate`;
  const [invalidLookupFields, setInvalidLookupFields] = useState<string[]>([]);
  useLayoutEffect(() => { if (table.current) table.current.scrollTop = controller.scrollPositions.get(key) ?? 0; }, [key]);
  useEffect(() => { setInvalidLookupFields([]); }, [state.modelId, state.commandId]);
  const control = isControlProtocol(state.definition);
  const [resetKey, setResetKey] = useState(0);
  const [groupIndex, setGroupIndex] = useState(0);
  const [query, setQuery] = useState('');
  const highlight = useSearchHighlight(query);
  const search = (value: string) => { setQuery(value); if (table.current) table.current.scrollTop = 0; };
  const parameters: Record<string, any>[] | undefined = state.definition?.parameters;
  // A loaded protocol holds every field even when its editor is paged. Filtering
  // affects the displayed rows only, never validation or the packet field indices.
  const complete = control && parameters?.length === state.fieldCount;
  const sourceRows = complete ? parameters.map((field, index) => ({
    field, index, fieldId: state.fieldIdsByCommand[state.commandId]?.[index] ?? String(index),
  })) : state.fields;
  const fields = sourceRows.filter(row => !state.removed.includes(row.index)).map(row => ({ ...row, field: controller.currentField(row) }));
  const injection = isParameterInjection(state.definition);
  const replacement = isTelemetryReplacement(state.definition);
  const special = injection || replacement;
  const [bodyRatio, setBodyRatio] = useState(80);
  const [details, setDetails] = useState(false);
  const formKey = JSON.stringify([state.modelId, state.protocol?.resourceId, state.commandId, state.protocol?.version]);
  const memoryKey = state.reedit && (Array.isArray(state.values.__vtc_memory_blocks) ? '__vtc_memory_blocks' :
    Array.isArray(state.values.__vtc_memory_cells) ? '__vtc_memory_cells' : undefined);
  const memory: Record<string, any>[] = memoryKey ? state.values[memoryKey] : [];
  const columnNames = Object.keys(memory[0] ?? {});
  const editable = memoryKey ? fields.filter(({ field }) => field.packet_role || (field.name in state.values && !columnNames.includes(field.name))) : fields;
  const headerInputs = special ? editable.filter(({ field }) => field.packet_role && field.input_mode !== 'fixed' && !field.packet_field_automatic) : [];
  const formRows = special
    ? editable.filter(row => details && row.field.packet_role && !headerInputs.includes(row))
    : editable.filter(({ field }) => details || !(field.packet_role || control) || field.input_mode !== 'fixed');
  const groups = control ? controlSceneGroups(formRows) : [];
  const source = control ? String(state.definition?.metadata?.sunwise_source ?? '') : '';
  const showFilter = control && (formRows.length > 12 || /\.xlsx?\b/i.test(source) || groups.length > 0);
  const visibleRows = showFilter ? controlParameterRows(formRows, groups[groupIndex], query) : formRows;
  const generationValues = generationValuesWithExplicitPacketInitials(fields.map(row => row.field), state.values);
  const validation = validateGenerationValues(editable.map(row => row.field), state.values, invalidLookupFields);
  const input = inputKey(state);
  const [segment, setSegment] = useState({ input, offset: 0 });
  const offset = segment.input === input ? segment.offset : 0;
  const [attempt, setAttempt] = useState(0);
  const [review, setReview] = useState<{ id: string; result?: TcResult; error?: string; revision?: string }>();
  const id = JSON.stringify([input, offset, attempt]);
  const blocked = state.externalChange ? '协议已更新，请重新加载。'
    : state.dirty || state.protocolDraft?.dirty ? '请先保存协议修改。'
    : !state.protocol?.resourceId ? '请选择协议库。' : validation;
  const preview = !blocked && !state.previewStale && review?.id === id && review.result === state.preview
    ? review.result : undefined;
  const error = !blocked && review?.id === id && review.revision === state.communicationRevision ? review.error : undefined;
  const creatingCategory = state.modal?.kind === 'create-category';
  useEffect(() => {
    if (blocked) { setReview(undefined); return; }
    if (creatingCategory) return;
    if (preview || error || state.busy) return;
    return scheduleGenerationPreview(controller, state, offset, (result, error) => setReview({ id, result, error, revision: state.communicationRevision }));
  }, [controller, id, blocked, preview, error, state.busy, state.communicationRevision, creatingCategory]);
  const sendability = nativePreviewSendability(state.definition?.packet_format ?? state.definition?.format?.packet_format, preview);
  const disabled = !!state.busy || !preview || sendability.blocked || !!(preview.checksumKnown && !preview.checksumValid);
  const node = preview?.vtcNode ?? state.definition?.metadata?.sunwise_control?.node;
  const editValue = ({ field, index }: typeof editable[number]) => {
    const value = generationValues[field.name];
    const lookupValidity = (valid: boolean) => setInvalidLookupFields(current => valid ? current.filter(name => name !== field.name) : current.includes(field.name) ? current : [...current, field.name]);
    if (isHeaderRole(field.packet_role)) {
      if (field.input_mode === 'fixed') return <code className="vtc-fixed-value">{formatHeaderHex(field.fixed_value, field.packet_role === 'destination_address' ? 16 : 8)}</code>;
      return <ZlqHeaderInput key={resetKey} onLookupValidity={lookupValidity} field={field} value={value} label={packetRoleLabel(field)}
        commands={state.protocolDraft?.commands} disabled={!!state.busy}
        onChange={next => controller.setValue(field.name, next)} onBlur={() => void controller.flushValues()}/>;
    }
    return <ValueEditor key={resetKey} disabled={!!state.busy} field={field} preview={preview} index={index} value={value} onChange={value => controller.setValue(field.name, value)} onBlur={() => void controller.flushValues()} onLookupValidity={lookupValidity} onBits={() => controller.patch({ modal: { kind: 'bits', field, initial: value } })}/>;
  };
  const specialHeaderExtra = special && !state.reedit ? <>
    {headerInputs.length > 0 && <fieldset className="vtc-packet-inputs" disabled={!!state.busy}>
      {headerInputs.map(row => {
        const label = packetRoleLabel(row.field);
        return <label key={row.fieldId} title={label}>
          <span className="vtc-packet-label">{label}</span>
          <span className="vtc-packet-short" aria-hidden="true">{compactHeaderLabels[row.field.packet_role] || label}</span>
          {editValue(row)}
        </label>;
      })}
    </fieldset>}
    <button type="button" aria-expanded={details} onClick={() => setDetails(value => !value)}>
      <span className="vtc-packet-prefix">{details ? '收起' : '包头'}</span>详情
    </button>
  </> : undefined;
  return <div className="vtc-command-view vtc-generation-view" data-special={special || undefined}>
    {(!special || state.reedit) && <div className="vtc-command-heading"><div title={state.definition?.name}>{picker ? <div className="vtc-preset-choice"><strong>{state.definition?.name}</strong>{picker}</div>
      : <PresetChoice controller={controller} state={state} name={state.definition?.name}/>}<small title={state.commandId}>{displayCommandCode(state.commandId, node)}{state.definition?.metadata?.default_interface_id
        ? <> · <ProtocolInterface metadata={state.definition.metadata}/></>
        : node ? ' · 主控 · ' + node : null}{details && ` · ${state.definition?.category || '未分类'} · 版本 ${state.definition?.version ?? '1.0'}`}</small></div>
      {headerInputs.length > 0 && <fieldset className="vtc-packet-inputs" disabled={!!state.busy}>
        {headerInputs.map(row => {
          const label = packetRoleLabel(row.field);
          return <label key={row.fieldId} title={label}>
            <span className="vtc-packet-label">{label}</span>
            <span className="vtc-packet-short" aria-hidden="true">{compactHeaderLabels[row.field.packet_role] || label}</span>
            {editValue(row)}
          </label>;
        })}
      </fieldset>}
      {compose && <button type="button" className="vtc-primary" disabled={!!state.busy || !!state.dirty || !!state.protocolDraft?.dirty || !!state.externalChange}
        onClick={compose}>{controller.hasCompositionDraft(state) ? '继续组合' : '组合生成'}</button>}
      {state.reedit && <small>编辑副本 · {state.reedit.name}</small>}
      <button aria-expanded={details} onClick={() => setDetails(value => !value)}>
        {special ? <><span className="vtc-packet-prefix">{details ? '收起' : '包头'}</span>详情</> : details ? '收起详情' : '显示详情'}
      </button>
    </div>}
    {showFilter && <div className="vtc-field-search vtc-control-parameters">
      {groups.length > 0 && <select aria-label="场景分组" value={groupIndex} onChange={event => {
        setGroupIndex(Number(event.target.value));
        if (table.current) table.current.scrollTop = 0;
      }}>
        <option value={-1}>全部场景</option>
        {groups.map(({ start, label }, i) => <option key={start} value={i}>{label}</option>)}
      </select>}
      <input type="search" aria-label="搜索主控参数" placeholder="搜索参数、单位或说明" value={query}
        onChange={event => search(event.target.value)}/>
      <ClearSearch value={query} onClear={() => search('')}/>
      <span>{visibleRows.length} / {formRows.length} 项</span>
      {source && <span title={source} className="vtc-control-source">{source.split(/[\\/]/).pop()}</span>}
    </div>}
    <div className="vtc-generation-body" style={special ? { gridTemplateRows: 'minmax(0,' + bodyRatio + 'fr) 10px minmax(78px,' + (100 - bodyRatio) + 'fr)' } : undefined}>
    <div className="vtc-field-scroll vtc-generation-scroll" ref={table} onScroll={event => controller.scrollPositions.set(key, event.currentTarget.scrollTop)}>
      {!!visibleRows.length && <div className="vtc-generation-parameters"><table className="vtc-field-table vtc-generation-table"><TableHead name="generation" titles={['参数','输入值','单位','说明',...(details ? ['数据类型','编码 HEX'] : [])]}
        bases={[150,180,62,240,112,156]} minimum={[88,120,52,98,76,96]} grow={[2,3,0,4,0,1]}/><tbody>{visibleRows.map(row => {
        const field = row.field, index = row.index, meanings = [field.remark || field.description, field.min !== undefined || field.max !== undefined ? `${field.min ?? '不限'} ～ ${field.max ?? '不限'}` : ''].filter(Boolean).join(' · ');
        const invalid = !!state.error && (state.error.includes(String(field.name ?? '')) || state.error.includes(String(index)));
        return <tr key={row.fieldId} className={(state.highlightedField === index ? 'is-highlighted ' : '') + (invalid ? 'is-invalid' : '')} onClick={() => controller.patch({ highlightedField: index })}>
          <td><strong>{highlight(packetRoleLabel(field))}</strong></td>
          <td>{editValue(row)}</td>
          <td>{highlight(field.unit || '—')}</td>
          <td><span className="vtc-field-output" title={meanings}>{highlight(meanings || '—')}</span></td>
          {details && <><td>{resolvedEditorType(field)}</td><td><code className="vtc-parameter-hex">{fieldHexFromPreview(preview, index)}</code></td></>}
        </tr>;
      })}</tbody></table></div>}
      {memoryKey && memory.length > 0 && <table className="vtc-field-table"><TableHead name="memory-preview" titles={['序号', ...columnNames.map(name => name === 'address' ? '地址 HEX' : name === 'data' ? '数据 HEX' : name)]} bases={[56]}/><tbody>{memory.map((cell, i) => <tr key={i}><td>{i + 1}</td>{columnNames.map(name =>
        <td key={name}><input aria-label={'第 ' + (i + 1) + ' 条 ' + name} value={String(cell[name] ?? '')}
          disabled={!!state.busy || typeof cell[name] === 'object'} spellCheck={false}
          onChange={e => controller.setValue(memoryKey, memory.map((row, j) => i === j ? { ...row, [name]: e.target.value } : row))}/></td>)}</tr>)}
      </tbody></table>}
      {replacement && <TelemetryReplacement key={formKey} controller={controller} state={state}
        title={state.reedit ? undefined : state.definition?.name} headerExtra={specialHeaderExtra}/>}
      {injection && <ParameterInjection key={formKey} controller={controller} state={state}
        title={state.reedit ? undefined : state.definition?.name} headerExtra={specialHeaderExtra}/>}
      {!fields.length && !memoryKey && !injection && !replacement && <p className="vtc-empty-note">当前指令没有参数。</p>}
      {showFilter && !visibleRows.length && <p className="vtc-empty-note">没有匹配的参数。</p>}
      {!complete && state.nextFieldOffset !== undefined && <button className="vtc-load-more" onClick={() => void controller.loadFields()}>继续加载参数</button>}
    </div>
    {special && <MemorySplitter label="调整编码预览高度" ratio={bodyRatio} reset={80} onChange={setBodyRatio}/>}
    <HexView onCopy={hex => void controller.copy(hex)} result={preview} highlightedField={state.highlightedField}
      onFirst={() => setSegment({ input, offset: 0 })} onNext={() => setSegment({ input, offset: preview?.nextOffset ?? 0 })}/>
    </div>
    <footer className="vtc-operation-bar">
      <span className={sendability.blocked || error ? 'vtc-native-sendability-error' : undefined} role="status">
        {blocked === '参数注入数据为必填参数。' ? '请选择要注入的参数。' : blocked === '遥测替换数据为必填参数。' ? '请添加并填写替换条目。' : blocked || error || sendability.message || (!preview && '正在更新预览…')}
      </span>
      {(error || special) && <button disabled={!!state.busy || !!blocked || (!error && !preview)}
        onClick={() => setAttempt(value => value + 1)}>{error ? '重试预览' : '预览'}</button>}
      <button disabled={!!state.busy} onClick={async () => {
        await controller.clearValues();
        if (!controller.getSnapshot().error) {
          setInvalidLookupFields([]);
          setResetKey(value => value + 1);
        }
      }}>{state.reedit ? '退出副本' : control ? '恢复协议初值' : '清空输入'}</button>
      <button disabled={disabled} onClick={() => void controller.generate()}>保存 BIN</button>
      <button className="vtc-primary" disabled={disabled} onClick={() => void controller.enqueueGenerated()}>加入待发区</button>
    </footer>
  </div>;
}

export const DATA_TYPES = ['uint08', 'uint16', 'uint24', 'uint32', 'uint48', 'uint64', 'sint08', 'sint16', 'sint24', 'sint32', 'sint48', 'sint64', 'float32', 'float64', '值', '原码', '指令组合', '对查值', '按位编辑', '校验和', '自动长度'];
