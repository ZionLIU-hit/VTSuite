import React, { useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { TcResult } from './remote.js';
import { TelecommandController, type TcState } from './controller.js';
import { MemoryWorkspace } from './professional-memory.js';
import { ResourceButton } from './shared-controls.js';
import { fieldHexFromPreview, validateGenerationValues } from './workspace-actions.js';
export { ResourceButton } from './shared-controls.js';
export function TcMark({ size = 22 }: { size?: number }) { return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m5 19 6-6M7 7a7 7 0 0 0 10 10L7 7Z"/><path d="M13 4a7 7 0 0 1 7 7M13 8a3 3 0 0 1 3 3M3 21h7"/><circle cx="12" cy="12" r="1"/></svg>; }
export const useTc = (controller: TelecommandController) => useSyncExternalStore(controller.subscribe, controller.getSnapshot);
export function valueText(value: any): string { return value === undefined || value === null ? '' : typeof value === 'string' ? value : JSON.stringify(value); }
export function HexView({ result, stale = false, highlightedField, onNext, onFirst }: { result?: TcResult; stale?: boolean; highlightedField?: number; onNext?(): void; onFirst?(): void }) {
  if (!result) return <section className="vtc-hex-empty">校验预览后显示实际 HEX 字节与字段位置。</section>;
  const bytes = String(result.hex ?? '').split(/\s+/).filter(Boolean), offset = result.byteOffset ?? result.offset ?? 0, map = result.fieldMap ?? [];
  const segmentAt = new Map<number, Record<string, any>>();
  for (const segment of map) {
    const start = Math.max(offset, Number(segment.offset ?? 0));
    const end = Math.min(offset + bytes.length, Number(segment.offset ?? 0) + Number(segment.length ?? 0));
    for (let index = start; index < end; index++) segmentAt.set(index, segment);
  }
  return <section className={'vtc-hex ' + (stale ? 'is-stale' : '')} aria-label="实际编码 HEX"><header><strong>报文 HEX</strong><span>{result.totalBytes ?? result.length} 字节</span>{stale ? <span className="vtc-warning">预览已失效，请重新校验</span> : result.checksumKnown ? <span>{result.checksumValid ? '校验通过' : '校验未通过'}</span> : null}<div>{offset > 0 && onFirst && <button disabled={stale} onClick={onFirst}>回到开头</button>}{result.nextOffset != null && onNext && <button disabled={stale} onClick={onNext}>下一段</button>}</div></header><div className="vtc-hex-scroll"><table><tbody>{Array.from({ length: Math.ceil(bytes.length / 16) }, (_, row) => <tr key={row}><th>{(offset + row * 16).toString(16).toUpperCase().padStart(8, '0')}</th><td>{bytes.slice(row * 16, row * 16 + 16).map((byte, column) => { const index = offset + row * 16 + column, segment = segmentAt.get(index), fieldIndex = segment?.fieldIndex ?? segment?.field_index; return <span key={column} className={'vtc-byte ' + (segment ? `field-${Math.abs(fieldIndex + 1) % 6}` : '') + (highlightedField !== undefined && fieldIndex === highlightedField ? ' is-highlighted' : '')} title={segment ? `${segment.name} · 偏移 ${segment.offset} · ${segment.length} 字节` : `偏移 ${index}`}>{byte}</span>; })}</td></tr>)}</tbody></table></div></section>;
}
function ValueEditor({ field, value, onChange, onBits, onLookupValidity }: { field: Record<string, any>; value: any; onChange(value: any): void; onBits(): void; onLookupValidity?(valid: boolean): void }) {
  const lookupId = useId();
  const lookupOptions = field.input_options ?? [];
  const selectedOption = lookupOptions.find((option: any) => JSON.stringify(option.value) === JSON.stringify(value));
  const [lookupQuery, setLookupQuery] = useState(() => selectedOption?.label ?? '');
  useEffect(() => { setLookupQuery(selectedOption?.label ?? ''); }, [field.name, value, selectedOption?.label]);
  const fixed = field.input_mode === 'fixed', automatic = ['校验和', '自动长度'].includes(field.input_type);
  if (automatic) return <span className="vtc-muted">由核心计算</span>;
  if (fixed) return <span className="vtc-fixed-value">{valueText(field.fixed_value)}</span>;
  if (field.bit_items?.length) return <button className="vtc-bit-value" onClick={onBits}>{value ? valueText(value) : '编辑位域…'}</button>;
  if (lookupOptions.length) return <><input aria-label={`参数 ${field.name}`} list={`vtc-lookup-${lookupId}`} value={lookupQuery} aria-invalid={lookupQuery !== String(selectedOption?.label ?? '')} placeholder="搜索或选择含义" onChange={event => { const text = event.target.value; setLookupQuery(text); const match = lookupOptions.find((option: any) => String(option.label ?? valueText(option.value)) === text); const valid = !!match; onLookupValidity?.(valid); if (match) onChange(match.value); }}/><datalist id={`vtc-lookup-${lookupId}`}>{lookupOptions.map((option: any, i: number) => <option key={i} value={String(option.label ?? valueText(option.value))}>{valueText(option.value)}</option>)}</datalist></>;
  const numericType = String(field.input_type ?? '');
  const numeric = /^(u|s|float)/i.test(numericType), floating = /^float/i.test(numericType);
  return <input type={numeric ? 'number' : 'text'} step={numeric ? floating ? 'any' : '1' : undefined} min={field.min} max={field.max} required={field.required !== false} aria-label={`参数 ${field.name}`} value={valueText(value)} placeholder={field.definition_default !== undefined ? valueText(field.definition_default) : '填写业务值'} onChange={e => onChange(e.target.value)}/>;
}
export function CommandView({ controller, state }: { controller: TelecommandController; state: TcState }) {
  const scroll = useRef<HTMLDivElement>(null), key = `${state.modelId}:${state.commandId}:${state.page}`;
  const columnKey = `${state.modelId}:${state.commandId}:${state.page}:field-columns`;
  const columnBase = state.page === 'edit' ? [180, 140, 150, 95, 175, 85, 70, 180] : [150, 105, 160, 130, 160];
  const [columnWidths, setColumnWidths] = useState<number[]>(() => columnBase.map((width, index) => controller.scrollPositions.get(`${columnKey}:${index}`) ?? width));
  const columnResize = useRef<{ index: number; x: number; width: number } | null>(null);
  const [context, setContext] = useState<{ index: number; x: number; y: number } | null>(null);
  const [invalidLookupFields, setInvalidLookupFields] = useState<string[]>([]);
  const metaKey = `${state.modelId}:${state.commandId}:editor-meta-height`;
  const sectionKey = `${state.modelId}:${state.commandId}:editor-sections`;
  const [sectionOpen, setSectionOpen] = useState({ basic: controller.scrollPositions.get(`${sectionKey}:basic`) === 1, format: controller.scrollPositions.get(`${sectionKey}:format`) === 1 });
  const [metaHeight, setMetaHeight] = useState(() => controller.scrollPositions.get(metaKey) || 154);
  const resizeStart = useRef<{ y: number; height: number } | null>(null);
  useLayoutEffect(() => { if (scroll.current) scroll.current.scrollTop = controller.scrollPositions.get(key) ?? 0; }, [key]);
  useLayoutEffect(() => { setMetaHeight(controller.scrollPositions.get(metaKey) || 154); }, [metaKey]);
  useLayoutEffect(() => { setSectionOpen({ basic: controller.scrollPositions.get(`${sectionKey}:basic`) === 1, format: controller.scrollPositions.get(`${sectionKey}:format`) === 1 }); }, [sectionKey]);
  useLayoutEffect(() => { setColumnWidths(columnBase.map((width, index) => controller.scrollPositions.get(`${columnKey}:${index}`) ?? width)); }, [columnKey]);
  useEffect(() => { setInvalidLookupFields([]); }, [state.modelId, state.commandId, state.page]);
  useEffect(() => { if (!state.commandId) return; const timer = setTimeout(() => void controller.searchFields(), 250); return () => clearTimeout(timer); }, [state.fieldQuery, state.commandId]);
  if (state.page === 'decode') return <BinView controller={controller} state={state}/>;
  if (!state.definition) return <div className="vtc-central-empty"><TcMark size={42}/><h2>{state.protocol ? '选择一条指令' : '打开遥控协议'}</h2><p>{state.protocol ? '从左侧分类或搜索结果中选择指令，按需构建参数编辑器。' : '使用当前型号已登记的 XML/JSON，或导入现有协议。'}</p>{!state.protocol && <div><ResourceButton controller={controller} resourceType="protocol" action="open">打开协议</ResourceButton><ResourceButton controller={controller} resourceType="protocol" action="import">导入协议</ResourceButton></div>}</div>;
  const editing = state.page === 'edit';
  const rows = [...state.fields.filter(row => !state.removed.includes(row.index)), ...state.added.map((field, i) => ({ index: state.fieldCount + i, fieldId: state.addedFieldIds[i] ?? `added-${i}`, field }))];
  const fieldNames = state.fields.map(row => controller.currentField(row).name);
  const generator = String(state.commandPatch.generator_type ?? state.definition.generator_type ?? 'command').toLowerCase();
  const memoryKind = generator.includes('memory_write') ? 'write' : generator.includes('memory_dump') ? 'dump' : '';
  const field = context ? rows.find(row => row.index === context.index) : undefined;
  const addField = (source?: Record<string, any>) => {
    const name = source?.name ? `${source.name}_副本` : `新参数${state.fieldCount + state.added.length + 1}`;
    controller.patch({ added: [...state.added, { ...(source ? structuredClone(source) : {}), name, input_type: source?.input_type ?? 'uint08', output_type: source?.output_type ?? source?.input_type ?? 'uint08', byte_order: source?.byte_order ?? 'big', definition_default: source?.definition_default ?? '0' }], addedFieldIds: [...state.addedFieldIds, crypto.randomUUID()], dirty: true });
    setContext(null);
  };
  const swapRows = (from: number, to: number) => {
    if (from < 0 || to < 0 || from >= rows.length || to >= rows.length || state.fieldQuery) return;
    const first = rows[from], second = rows[to];
    if (first.index >= state.fieldCount || second.index >= state.fieldCount) {
      const nextAdded = [...state.added];
      const nextEdits = { ...state.edits };
      const nextAddedFieldIds = [...state.addedFieldIds];
      const nextFields = [...state.fields];
      const nextFieldIdsByCommand = { ...state.fieldIdsByCommand, [state.commandId]: [...(state.fieldIdsByCommand[state.commandId] ?? [])] };
      const firstValue = controller.currentField(first), secondValue = controller.currentField(second);
      const place = (index: number, value: Record<string, any>) => {
        if (index >= state.fieldCount) nextAdded[index - state.fieldCount] = structuredClone(value);
        else nextEdits[index] = structuredClone(value);
      };
      place(first.index, secondValue); place(second.index, firstValue);
      const idAt = (index: number) => index >= state.fieldCount ? nextAddedFieldIds[index - state.fieldCount] : nextFields.find(row => row.index === index)?.fieldId;
      const setId = (index: number, id: string | undefined) => { if (index >= state.fieldCount) nextAddedFieldIds[index - state.fieldCount] = id ?? crypto.randomUUID(); else { const nextId = id ?? crypto.randomUUID(), at = nextFields.findIndex(row => row.index === index); nextFieldIdsByCommand[state.commandId][index] = nextId; if (at >= 0) nextFields[at] = { ...nextFields[at], fieldId: nextId }; } };
      const firstId = idAt(first.index), secondId = idAt(second.index);
      setId(first.index, secondId); setId(second.index, firstId);
      controller.patch({ added: nextAdded, addedFieldIds: nextAddedFieldIds, fields: nextFields, fieldIdsByCommand: nextFieldIdsByCommand, edits: nextEdits, highlightedField: second.index, dirty: true });
    } else if (Math.abs(first.index - second.index) === 1) {
      const nextFields = state.fields.map(row => row.index === first.index ? { ...row, fieldId: second.fieldId } : row.index === second.index ? { ...row, fieldId: first.fieldId } : row);
      const nextFieldIds = [...(state.fieldIdsByCommand[state.commandId] ?? [])]; nextFieldIds[first.index] = second.fieldId; nextFieldIds[second.index] = first.fieldId;
      controller.patch({ fields: nextFields, fieldIdsByCommand: { ...state.fieldIdsByCommand, [state.commandId]: nextFieldIds }, edits: { ...state.edits, [first.index]: structuredClone(controller.currentField(second)), [second.index]: structuredClone(controller.currentField(first)) }, highlightedField: second.index, dirty: true });
    }
    setContext(null);
  };
  const removeSelected = () => { if (state.highlightedField !== undefined) controller.removeField(state.highlightedField); setContext(null); };
  const generationValidation = () => validateGenerationValues(rows.map(row => controller.currentField(row)), state.values, invalidLookupFields);
  const validateBeforeGeneration = () => { const error = generationValidation(); if (!error) return true; controller.patch({ error }); return false; };
  const startMetaResize = (event: React.PointerEvent<HTMLDivElement>) => { event.preventDefault(); event.currentTarget.setPointerCapture(event.pointerId); resizeStart.current = { y: event.clientY, height: metaHeight }; };
  const moveMetaResize = (event: React.PointerEvent<HTMLDivElement>) => { if (!resizeStart.current) return; const height = Math.max(90, Math.min(340, resizeStart.current.height + event.clientY - resizeStart.current.y)); setMetaHeight(height); controller.scrollPositions.set(metaKey, height); };
  const stopMetaResize = () => { resizeStart.current = null; };
  const keyMetaResize = (event: React.KeyboardEvent<HTMLDivElement>) => { if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return; event.preventDefault(); const height = Math.max(90, Math.min(340, metaHeight + (event.key === 'ArrowDown' ? 12 : -12))); setMetaHeight(height); controller.scrollPositions.set(metaKey, height); };
  const toggleSection = (name: 'basic' | 'format', open: boolean) => { setSectionOpen(current => ({ ...current, [name]: open })); controller.scrollPositions.set(`${sectionKey}:${name}`, open ? 1 : 0); };
  const startColumnResize = (event: React.PointerEvent<HTMLSpanElement>, index: number) => { event.preventDefault(); event.stopPropagation(); event.currentTarget.setPointerCapture(event.pointerId); columnResize.current = { index, x: event.clientX, width: columnWidths[index] ?? columnBase[index] }; };
  const moveColumnResize = (event: React.PointerEvent<HTMLSpanElement>) => { const start = columnResize.current; if (!start) return; const width = Math.max(56, Math.min(500, start.width + event.clientX - start.x)); setColumnWidths(current => { const next = [...current]; next[start.index] = width; controller.scrollPositions.set(`${columnKey}:${start.index}`, width); return next; }); };
  const stopColumnResize = () => { columnResize.current = null; };
  const format = state.commandPatch.format ?? state.definition.format ?? {};
  if (!editing && memoryKind) return <MemoryWorkspace key={`${state.modelId}:${state.commandId}:${memoryKind}`} controller={controller} state={state} operation={memoryKind}/>;
  return <div className="vtc-command-view">
    <div className="vtc-command-heading"><div><strong>{state.commandPatch.name ?? state.definition.name}</strong><small>{state.commandId} · {state.protocol?.file?.name}</small></div>
      {editing ? <div className="vtc-professional-actions"><button disabled={!!state.busy} onClick={() => controller.patch({ modal: { kind: 'command-new', name: '新指令', commandId: '', category: state.definition?.category ?? '未分类' } })}>新建指令</button><button disabled={!!state.busy} onClick={() => controller.patch({ modal: { kind: 'command-clone', name: state.definition!.name + ' 副本', commandId: state.commandId + '_COPY' } })}>复制指令</button><button className="vtc-danger" disabled={!!state.busy} onClick={() => controller.patch({ modal: { kind: 'command-remove' } })}>删除指令</button></div> : <label>发送目标<select aria-label="指令发送目标" value={state.definition.target_type} onChange={e => controller.patch({ definition: { ...state.definition, target_type: e.target.value }, previewStale: !!state.preview })}><option value="standard">标准接口</option><option value="dynamics">动态接口</option></select></label>}
    </div>
    {editing && <div className={'vtc-professional-meta ' + (sectionOpen.basic || sectionOpen.format ? 'is-resizable' : '')} style={sectionOpen.basic || sectionOpen.format ? { height: metaHeight } : undefined}>
      <details open={sectionOpen.basic} onToggle={event => toggleSection('basic', event.currentTarget.open)}><summary>基本信息与说明</summary><div className="vtc-definition-meta"><label>指令名称<input aria-label="编辑指令名称" disabled={!!state.busy} value={state.commandPatch.name ?? state.definition.name} onChange={e => controller.patch({ commandPatch: { ...state.commandPatch, name: e.target.value }, dirty: true, previewStale: !!state.preview })}/></label><label>分类<input aria-label="编辑指令分类" disabled={!!state.busy} list="vtc-category-options" value={state.commandPatch.category ?? state.definition.category ?? ''} onChange={e => controller.patch({ commandPatch: { ...state.commandPatch, category: e.target.value }, dirty: true })}/><datalist id="vtc-category-options">{state.protocol?.categories?.map((c: string) => <option key={c}>{c}</option>)}</datalist></label><button disabled={!!state.busy} onClick={() => controller.patch({ modal: { kind: 'category', category: state.definition?.category ?? '', newCategory: '' } })}>管理分类</button><label className="vtc-wide-label">说明<textarea aria-label="指令说明" disabled={!!state.busy} rows={2} value={state.commandPatch.description ?? state.definition.description ?? ''} onChange={e => controller.patch({ commandPatch: { ...state.commandPatch, description: e.target.value }, dirty: true })}/></label></div></details>
      <details open={sectionOpen.format} onToggle={event => toggleSection('format', event.currentTarget.open)}><summary>包格式与生成规则</summary><div className="vtc-format-summary"><span>目标：{state.commandPatch.target_type ?? state.definition.target_type ?? 'standard'}</span><span>生成方式：{state.commandPatch.generator_type ?? state.definition.generator_type ?? 'command'}</span><code>{JSON.stringify(format)}</code><button disabled={!!state.busy} onClick={() => controller.patch({ modal: { kind: 'format', format: structuredClone(format), target: state.commandPatch.target_type ?? state.definition!.target_type, generatorType: state.commandPatch.generator_type ?? state.definition!.generator_type } })}>编辑包格式…</button></div></details>
    </div>}
    {editing && (sectionOpen.basic || sectionOpen.format) && <div className="vtc-professional-resizer" role="separator" aria-orientation="horizontal" aria-label="调整协议说明区域高度" aria-valuenow={metaHeight} tabIndex={0} onPointerDown={startMetaResize} onPointerMove={moveMetaResize} onPointerUp={stopMetaResize} onPointerCancel={stopMetaResize} onKeyDown={keyMetaResize}><span/></div>}
    <div className="vtc-field-search"><input aria-label={editing ? '协议字段搜索' : '指令参数搜索'} placeholder="搜索全部字段名称、说明或序号" value={state.fieldQuery} onChange={e => controller.patch({ fieldQuery: e.target.value })}/><span>{state.fieldQuery ? `${state.fieldMatchedCount} 项匹配` : `${state.fieldCount} 个字段`}</span>{editing && <div className="vtc-professional-actions"><button disabled={!!state.busy} onClick={() => addField()}>新增字段</button><button disabled={!!state.busy || state.highlightedField === undefined} onClick={() => { const row = rows.find(r => r.index === state.highlightedField); if (row) addField(controller.currentField(row)); }}>复制字段</button><button disabled={!!state.busy || state.highlightedField === undefined || !!state.fieldQuery} onClick={() => { const at = rows.findIndex(r => r.index === state.highlightedField); swapRows(at, at - 1); }}>上移</button><button disabled={!!state.busy || state.highlightedField === undefined || !!state.fieldQuery} onClick={() => { const at = rows.findIndex(r => r.index === state.highlightedField); swapRows(at, at + 1); }}>下移</button><button className="vtc-danger" disabled={!!state.busy || state.highlightedField === undefined} onClick={removeSelected}>删除字段</button></div>}</div>
    <div className="vtc-field-scroll vtc-professional-field-scroll" ref={scroll} onScroll={e => controller.scrollPositions.set(key, e.currentTarget.scrollTop)} onClick={() => context && setContext(null)}>
      <table style={{ width: `${Math.max(editing ? 1130 : 650, columnWidths.reduce((sum, width) => sum + width, 0))}px` }} className={'vtc-field-table ' + (editing ? 'vtc-eight-column-table' : 'vtc-generation-table')}><colgroup>{columnWidths.map((width, index) => <col key={index} style={{ width }}/>)}</colgroup><thead><tr>{(editing ? ['参数名称', '数据类型', '输入数据', '字节序', '输出值／工程值', '单位', '必填', '备注'] : ['参数', '数据类型', '输入值', '编码 HEX', '说明']).map((name, index) => <th key={name}>{name}<span className="vtc-column-resizer" role="separator" aria-orientation="vertical" aria-label={`调整${name}列宽`} onPointerDown={event => startColumnResize(event, index)} onPointerMove={moveColumnResize} onPointerUp={stopColumnResize} onPointerCancel={stopColumnResize}/></th>)}</tr></thead>
        <tbody>{rows.map(row => { const f = controller.currentField(row), invalid = !!state.error && (state.error.includes(f.name) || state.error.includes(String(row.index))); return <tr key={row.fieldId} className={(state.highlightedField === row.index ? 'is-highlighted ' : '') + (invalid ? 'is-invalid' : '')} onClick={() => controller.patch({ highlightedField: row.index })} onContextMenu={editing ? e => { e.preventDefault(); setContext({ index: row.index, x: e.clientX, y: e.clientY }); controller.patch({ highlightedField: row.index }); } : undefined}>
          {editing ? <>
            <td><input aria-label={`参数名称 ${row.index + 1}`} disabled={!!state.busy} value={f.name ?? ''} onChange={e => controller.editField(row.index, { name: e.target.value })}/></td>
            <td><select aria-label={`数据类型 ${row.index + 1}`} disabled={!!state.busy} value={f.input_type ?? 'uint08'} onChange={e => controller.editField(row.index, { input_type: e.target.value })}>{!DATA_TYPES.includes(f.input_type) && <option>{f.input_type}</option>}{DATA_TYPES.map(type => <option key={type}>{type}</option>)}</select></td>
            <td><input aria-label={`输入数据 ${row.index + 1}`} disabled={!!state.busy || ['校验和', '自动长度'].includes(f.input_type)} value={valueText(f.input_mode === 'fixed' ? f.fixed_value : f.definition_default)} placeholder={f.input_mode === 'fixed' ? '填写固定值' : '未设置'} onChange={e => { const property = f.input_mode === 'fixed' ? 'fixed_value' : 'definition_default'; if (e.target.value === '') controller.clearFieldProperty(row.index, property); else controller.editField(row.index, { [property]: e.target.value }); }}/></td>
            <td><select aria-label={`字节序 ${row.index + 1}`} disabled={!!state.busy} value={f.byte_order ?? 'big'} onChange={e => controller.editField(row.index, { byte_order: e.target.value })}><option value="big">大端</option><option value="little">小端</option></select></td>
            <td><span className="vtc-field-output" title={`输出类型：${f.output_type ?? f.outputType ?? '—'}；比例：${f.scale ?? 1}；偏移：${f.offset ?? 0}`}>{f.output_value !== undefined ? valueText(f.output_value) : `${f.output_type ?? f.outputType ?? '—'}${f.scale !== undefined || f.offset !== undefined ? ` · ×${f.scale ?? 1} ${Number(f.offset ?? 0) >= 0 ? '+' : '−'} ${Math.abs(Number(f.offset ?? 0))}` : ''}`}</span></td>
            <td><input aria-label={`单位 ${row.index + 1}`} disabled={!!state.busy} value={f.unit ?? ''} onChange={e => controller.editField(row.index, { unit: e.target.value })}/></td>
            <td><input type="checkbox" aria-label={`必填 ${row.index + 1}`} disabled={!!state.busy} checked={!!f.required} onChange={e => controller.editField(row.index, { required: e.target.checked })}/></td>
            <td><input aria-label={`备注 ${row.index + 1}`} disabled={!!state.busy} value={f.remark ?? ''} onChange={e => controller.editField(row.index, { remark: e.target.value })}/><button aria-label={`设置字段 ${row.index + 1}`} title="枚举、位域、范围、校验和等设置" onClick={() => controller.patch({ modal: { kind: 'field', index: row.index, field: structuredClone(f), fieldNames } })}>⋯</button></td>
          </> : <>
            <td><strong>{f.name}</strong></td><td>{f.input_type}</td>
            <td><ValueEditor field={f} value={state.values[f.name]} onChange={value => controller.setValue(f.name, value)} onLookupValidity={valid => setInvalidLookupFields(current => valid ? current.filter(name => name !== f.name) : current.includes(f.name) ? current : [...current, f.name])} onBits={() => controller.patch({ modal: { kind: 'bits', field: f, values: typeof state.values[f.name] === 'object' ? { ...state.values[f.name] } : {} } })}/></td>
            <td><code className="vtc-parameter-hex">{fieldHexFromPreview(state.previewStale ? undefined : state.preview, row.index)}</code></td>
            <td><span className="vtc-field-output" title={[f.remark, f.description, f.unit && `单位：${f.unit}`, f.min !== undefined || f.max !== undefined ? `范围：${f.min ?? '不限'} ～ ${f.max ?? '不限'}` : '', f.scale !== undefined || f.offset !== undefined ? `工程值 = 编码值 × ${f.scale ?? 1} + ${f.offset ?? 0}` : ''].filter(Boolean).join('；')}>{[f.remark || f.description, f.unit && `单位 ${f.unit}`, f.min !== undefined || f.max !== undefined ? `${f.min ?? '不限'} ～ ${f.max ?? '不限'}` : ''].filter(Boolean).join(' · ') || '—'}</span></td>
          </>}
        </tr>; })}</tbody>
      </table>
      {!rows.length && <p className="vtc-empty-note">没有匹配字段。</p>}
      {state.nextFieldOffset !== undefined && <button className="vtc-load-more" onClick={() => void controller.loadFields()}>继续加载字段（{state.fields.length}/{state.fieldMatchedCount}）</button>}
      {context && field && <div className="vtc-field-context" role="menu" style={{ left: context.x, top: context.y }} onMouseLeave={() => setContext(null)}><button role="menuitem" onClick={() => addField()}>新增字段</button><button role="menuitem" onClick={() => addField(controller.currentField(field))}>复制字段</button><button role="menuitem" disabled={!!state.fieldQuery || field.index <= 0} onClick={() => swapRows(rows.findIndex(r => r.index === field.index), rows.findIndex(r => r.index === field.index) - 1)}>上移</button><button role="menuitem" disabled={!!state.fieldQuery || rows.findIndex(r => r.index === field.index) === rows.length - 1} onClick={() => swapRows(rows.findIndex(r => r.index === field.index), rows.findIndex(r => r.index === field.index) + 1)}>下移</button><button role="menuitem" className="vtc-danger" onClick={removeSelected}>删除字段</button></div>}
    </div>
    {!editing && <HexView result={state.preview} stale={state.previewStale || invalidLookupFields.length > 0} highlightedField={state.highlightedField} onFirst={() => { if (validateBeforeGeneration()) void controller.encode(0); }} onNext={() => { if (validateBeforeGeneration()) void controller.encode(state.preview?.nextOffset); }}/>}
    <footer className="vtc-operation-bar"><span>{editing ? state.dirty ? '协议库修改尚未保存' : '协议定义已保存' : generationValidation() ?? (state.previewStale ? '参数或定义已变化，需重新预览' : state.preview?.checksumKnown ? state.preview.checksumValid ? '校验通过' : '校验失败' : '填写参数后可校验实际报文')}</span>{editing ? <button className="vtc-primary" disabled={!state.dirty || !!state.busy} onClick={() => void controller.saveProtocol()}>保存协议库</button> : <><button disabled={!!state.busy || !!generationValidation()} onClick={() => { if (validateBeforeGeneration()) void controller.encode(); }}>校验预览</button><button disabled={!!state.busy || !!generationValidation()} onClick={() => { if (validateBeforeGeneration()) void controller.generate(); }}>生成 BIN</button><button className="vtc-primary" disabled={!!state.busy || !!generationValidation()} onClick={() => { if (validateBeforeGeneration()) void controller.prepareSend(); }}>申请发送审核</button></>}</footer>
  </div>;
}
export const DATA_TYPES = ['uint08', 'uint16', 'uint24', 'uint32', 'uint48', 'uint64', 'sint08', 'sint16', 'sint24', 'sint32', 'sint48', 'sint64', 'float32', 'float64', '值', '原码', '指令组合', '对查值', '按位编辑', '校验和', '自动长度'];
export function BinView({ controller, state }: { controller: TelecommandController; state: TcState }) {
  if (!state.binInfo) return <div className="vtc-central-empty"><TcMark size={42}/><h2>打开 BIN 资源</h2><p>文件与目录按需建立工作集，选择文件后再读取、验证和解析实际字节。</p><div><ResourceButton controller={controller} resourceType="bin" action="open">打开文件</ResourceButton><ResourceButton controller={controller} resourceType="bin" action="open-directory">打开目录</ResourceButton></div></div>;
  const decoded = state.decoded?.decoded;
  const copy = (text: string) => { void navigator.clipboard?.writeText(text).then(() => controller.patch({ notice: '已复制到剪贴板。' })).catch(() => controller.patch({ error: '无法访问剪贴板，请手动选择并复制。' })); };
  return <div className="vtc-bin-view vtc-bin-decode-view"><div className="vtc-command-heading"><div><strong>{state.binInfo.file?.name}</strong><small title={state.binInfo.file?.path}>{state.binInfo.file?.path}</small></div><button onClick={() => void controller.work('定位文件', async id => { await controller.request('locate', { resourceId: state.binId }, id); })}>定位文件</button></div>
    <section className="vtc-bin-decode-summary"><span>大小：{state.binInfo.file?.size?.toLocaleString()} 字节</span><span>完整性：{state.binVerifiedHash ? '已验证' : '尚未验证'}</span><span>当前协议：{state.protocol?.file?.name ?? '未选择'}</span><ResourceButton controller={controller} resourceType="protocol" action="open">选择协议…</ResourceButton><button disabled={!!state.busy} onClick={() => void controller.verifyBin()}>验证 BIN</button><button disabled={!!state.busy || !state.protocol} onClick={() => void controller.decodeBin()}>解析指令</button></section>
    <section className="vtc-bin-settings"><label>发送目标<select aria-label="BIN 发送目标" value={state.binSettings.targetType ?? 'standard'} onChange={e => controller.patch({ binSettings: { ...state.binSettings, targetType: e.target.value }, binSettingsDirty: true })}><option value="standard">标准接口</option><option value="dynamics">动态接口</option></select></label><label>内容语义<select aria-label="BIN 内容语义" value={state.binSettings.payloadSemantics ?? 'unknown'} onChange={e => controller.patch({ binSettings: { ...state.binSettings, payloadSemantics: e.target.value }, binSettingsDirty: true })}><option value="command_payload">指令报文（按接口封装）</option><option value="full_datagram">完整 UDP 数据报（不再封装）</option><option value="unknown">尚未确认</option></select></label><button disabled={!state.binSettingsDirty || !!state.busy} onClick={() => void controller.saveBinSettings()}>保存 BIN 设置</button></section>
    <div className="vtc-decode-scroll"><DecodeView value={state.decoded} rawHex={decoded?.hex ?? state.decoded?.hex} onCopy={copy}/></div>
    <footer className="vtc-operation-bar"><span>{state.binSettingsDirty ? 'BIN 设置尚未保存' : state.binVerifiedHash ? '已读取并校验实际文件' : '发送前将重新读取并校验文件'}</span><button disabled={!!state.busy} onClick={() => void controller.readBin()}>读取原始 HEX</button><button disabled={!state.binHex?.hex} onClick={() => copy(state.binHex?.hex ?? '')}>复制 HEX</button><button disabled={!!state.busy} onClick={() => controller.patch({ modal: { kind: 'export', exportType: 'bin', directory: '', filename: state.binInfo?.file?.name ?? 'command.bin' } })}>导出副本</button><button className="vtc-primary" disabled={!!state.busy || state.binSettingsDirty} onClick={() => void controller.prepareSend('bin')}>申请发送审核</button></footer>
  </div>;
}
export function DecodeView({ value, rawHex, onCopy }: { value?: TcResult; rawHex?: string; onCopy?(value: string): void }) {
  if (!value) return <div className="vtc-empty-note">选择协议后解析，结果会显示匹配状态、字段值及校验诊断。</div>;
  if (value.records?.length) return <div className="vtc-decoded">{value.records.map((record: any, i: number) => <section className="vtc-decode-record" key={i}><header><strong>{record.name}</strong><span>{record.decoded?.status}</span></header><DecodeView value={{ status: 'OK', decoded: record.decoded }} rawHex={record.decoded?.hex} onCopy={onCopy}/></section>)}</div>;
  const decoded = value.decoded;
  if (!decoded) return <div className="vtc-empty-note">{value.message ?? '尚未解析此 BIN。'}</div>;
  const matches = decoded.matches ?? [], unique = matches.length === 1 && decoded.status === 'UNIQUE_MATCH';
  const statusLabel = unique ? '唯一匹配' : matches.length > 1 ? '存在多个候选' : decoded.status === 'NO_MATCH' || !matches.length ? '没有匹配指令' : decoded.status ?? '解析完成';
  const copyResult = matches.map((match: any) => [
    `${match.command_name ?? match.name ?? match.command_id}${match.command_id ? ` · ${match.command_id}` : ''}`,
    ...(match.fields ?? []).map((field: any) => {
      const displayValue = field.display_value ?? valueText(field.business_value ?? field.raw_value);
      const meaning = [field.lookup_labels?.join(' / '), field.engineering_value !== undefined ? valueText(field.engineering_value) : '', field.unit].filter(Boolean).join(' · ');
      return `  ${field.variable_name ?? field.name} = ${displayValue}${meaning ? ` · 含义：${meaning}` : ''}${field.remark ? ` · 备注：${field.remark}` : ''}`;
    }),
  ].join('\n')).join('\n\n');
  const technicalDetails = {
    status: decoded.status,
    error_code: decoded.error_code,
    sha256: decoded.sha256,
    fields: matches.map((match: any) => ({ command_id: match.command_id, command_name: match.command_name, fields: (match.fields ?? []).map((field: any) => ({ name: field.name, interpretation_basis: field.interpretation_basis, interpretation_status: field.interpretation_status })) })),
  };
  return <section className="vtc-decoded" aria-label="指令解析结果"><header><strong>{statusLabel}</strong><span>{matches.length} 个候选 · {decoded.size ?? '—'} 字节</span></header>
    {decoded.error_message && <p role="alert">{decoded.error_message}</p>}
    {matches.map((match: any, i: number) => <section className="vtc-decode-match" key={i}><h3>{match.name ?? match.command_name ?? match.command_id ?? `候选 ${i + 1}`}{match.command_id && <small>{match.command_id}</small>}</h3><table><thead><tr><th>参数</th><th>值</th><th>工程值／含义</th><th>备注</th><th>位置</th></tr></thead><tbody>{match.fields?.map((f: any, index: number) => { const meaning = [f.lookup_labels?.join(' / '), f.engineering_value !== undefined ? valueText(f.engineering_value) : '', f.unit].filter(Boolean).join(' · '); return <tr key={index}><td>{f.variable_name ?? f.name}</td><td>{f.display_value ?? valueText(f.business_value ?? f.raw_value)}</td><td>{meaning || '—'}</td><td>{f.remark ?? '—'}</td><td>{f.offset} + {f.length}</td></tr>; })}</tbody></table></section>)}
    {!matches.length && !decoded.error_message && <p className="vtc-empty-note">协议中没有找到能够解释此报文的候选指令。</p>}
    {decoded.diagnostics?.length > 0 && <section className="vtc-decode-diagnostics"><h3>校验与长度诊断</h3>{decoded.diagnostics.map((item: any, i: number) => <p key={i}><strong>{item.code ?? item.severity ?? '诊断'}</strong> {item.message ?? item.text ?? valueText(item)}</p>)}</section>}
    {matches.length > 0 && <button className="vtc-copy-decode" onClick={() => onCopy?.(copyResult)}>复制解析结果</button>}
    <details className="vtc-raw-hex"><summary>原始 HEX {rawHex ? `（${String(rawHex).trim().split(/\s+/).filter(Boolean).length} 字节）` : ''}</summary><div><pre>{rawHex ?? decoded.hex ?? '尚无原始字节'}</pre><button disabled={!rawHex && !decoded.hex} onClick={() => onCopy?.(rawHex ?? decoded.hex ?? '')}>复制 HEX</button></div></details>
    <details className="vtc-decode-technical"><summary>技术诊断</summary><pre>{JSON.stringify(technicalDetails, null, 2)}</pre></details>
  </section>;
}
