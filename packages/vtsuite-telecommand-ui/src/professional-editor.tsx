import React, { useEffect, useRef, useState } from 'react';
import type { TelecommandController, TcState } from './controller.js';
import editorCss from './professional-editor.css';
import { mergeNativePacketHeaders } from './packet-format.js';
import { packetRoleLabel } from './workspace-actions.js';

const inputTypes = ['原码', '对查值', '指令组合', '按位编辑', '校验和', '自动长度', 'uint08', 'uint16', 'uint24', 'uint32', 'uint48', 'uint64', 'sint08', 'sint16', 'sint24', 'sint32', 'sint48', 'sint64', 'float32', 'float64'];
const byteTypes = new Set(['uint08', 'uint16', 'uint24', 'uint32', 'uint48', 'uint64', 'sint08', 'sint16', 'sint24', 'sint32', 'sint48', 'sint64', 'float32', 'float64']);
const displayValue = (value: any) => value === undefined || value === null ? '' : typeof value === 'string' ? value : typeof value === 'object' ? JSON.stringify(value) : String(value);
export const resolvedEditorType = (field: Record<string, any>) => {
  let type = String(field.input_type ?? field.inputType ?? '');
  if (type === '值' || !type) {
    let wire = String(field.output_type ?? field.outputType ?? field.type ?? '');
    if (/Inv$/i.test(wire)) wire = wire.slice(0, -3);
    if (wire === 'uint8') wire = 'uint08';
    if (wire === 'int8') wire = 'sint08';
    return byteTypes.has(wire) ? wire : '原码';
  }
  if (type === 'uint8') return 'uint08';
  if (type === 'int8') return 'sint08';
  return type;
};
const resolvedWireType = (field: Record<string, any>) => {
  const input = resolvedEditorType(field), byteOrder = String(field.byte_order ?? field.byteOrder ?? 'big').toLowerCase();
  if (byteTypes.has(input)) return input + (byteOrder === 'little' && input !== 'uint08' ? 'Inv' : '');
  let type = String(field.output_type ?? field.outputType ?? field.type ?? '—');
  if (/Inv$/i.test(type)) type = type.slice(0, -3);
  if (type === 'uint8') return 'uint08';
  if (type === 'int8') return 'sint08';
  if (type === 'raw') return '原码';
  return type;
};
const fixedValue = (field: Record<string, any>) => field.fixed_value ?? field.fixedValue ?? '';

export function ProfessionalEditor({ controller, state }: { controller: TelecommandController; state: TcState }) {
  const [basicOpen, setBasicOpen] = useState(() => controller.scrollPositions.get(`${state.modelId}:${state.commandId}:basic`) !== 0);
  const [formatOpen, setFormatOpen] = useState(() => controller.scrollPositions.get(`${state.modelId}:${state.commandId}:format`) !== 0);
  const [metaHeight, setMetaHeight] = useState(() => controller.scrollPositions.get(`${state.modelId}:${state.commandId}:meta-height`) ?? 300);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [rowMenu, setRowMenu] = useState<{ index: number; x: number; y: number } | null>(null);
  const table = useRef<HTMLDivElement>(null), searchInput = useRef<HTMLInputElement>(null), drag = useRef<{ y: number; height: number } | null>(null), resize = useRef<{ x: number; index: number; width: number } | null>(null);
  const widthsKey = `${state.modelId}:${state.commandId}:protocol-columns`;
  const defaultWidths = [150, 110, 145, 92, 145, 72, 54, 200];
  const [widths, setWidths] = useState(() => defaultWidths.map((width, i) => controller.scrollPositions.get(`${widthsKey}:${i}`) ?? width));
  useEffect(() => { const style = document.createElement('style'); style.dataset.vtsuiteProfessionalEditor = 'true'; style.textContent = editorCss; document.head.append(style); return () => style.remove(); }, []);
  useEffect(() => {
    const basic = controller.scrollPositions.get(`${state.modelId}:${state.commandId}:basic`);
    setBasicOpen(basic !== 0);
    setFormatOpen(controller.scrollPositions.get(`${state.modelId}:${state.commandId}:format`) !== 0);
    setMetaHeight(controller.scrollPositions.get(`${state.modelId}:${state.commandId}:meta-height`) ?? 300);
    setWidths(defaultWidths.map((width, i) => controller.scrollPositions.get(`${widthsKey}:${i}`) ?? width));
  }, [state.modelId, state.commandId]);
  useEffect(() => {
    if (!state.fieldQuery) return;
    const timer = setTimeout(() => void controller.searchFields(), 220);
    return () => clearTimeout(timer);
  }, [state.fieldQuery, state.commandId]);
  useEffect(() => {
    const find = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'f') { event.preventDefault(); setSearchOpen(true); requestAnimationFrame(() => searchInput.current?.focus()); }
      if (event.key === 'Escape' && searchOpen) { event.preventDefault(); closeSearch(); }
    };
    window.addEventListener('keydown', find);
    return () => window.removeEventListener('keydown', find);
  }, [searchOpen, state.fieldQuery]);

  const definition = state.definition ?? {}, commandPatch = state.commandPatch ?? {}, format = commandPatch.format ?? definition.format ?? {};
  const packetFormat = String(commandPatch.packet_format ?? definition.packet_format ?? format.packet_format ?? 'tw2').toLowerCase();
  const rows = [...state.fields.filter(row => !state.removed.includes(row.index)), ...state.added.map((field, i) => ({ index: state.fieldCount + i, fieldId: state.addedFieldIds[i] ?? `added-${i}`, field }))];
  const packetFormatParameters: Record<string, any>[] = commandPatch.parameters ?? state.protocolDraft?.commands.find(command => command.command_id === state.commandId)?.parameters ?? definition.parameters ?? [];
  const zlqFields = packetFormat === 'zlq' ? packetFormatParameters.map((field, index) => ({ index, fieldId: state.fieldIdsByCommand[state.commandId]?.[index] ?? `packet-${index}`, field })) : [];
  const zlqRoleRows = zlqFields.filter(row => !!row.field.packet_role && !state.removed.includes(row.index));
  const zlqCommonRows = zlqRoleRows.filter(row => ['service_type', 'service_subtype', 'destination_address'].includes(String(row.field.packet_role)));
  const zlqFixedRows = zlqRoleRows.filter(row => !['service_type', 'service_subtype', 'destination_address'].includes(String(row.field.packet_role)));
  const zlqChecksumRow = zlqFixedRows.find(row => row.field.packet_role === 'packet_checksum');
  const zlqChecksum = zlqChecksumRow ? controller.currentField(zlqChecksumRow).checksum ?? {} : {};
  const updateZlqChecksum = (patch: Record<string, unknown>) => { if (zlqChecksumRow) changeRow(zlqChecksumRow, { checksum: { ...zlqChecksum, ...patch } }); };
  const names = rows.map(row => String(controller.currentField(row).name ?? '')).filter(Boolean);
  const selected = rowMenu ? rows.find(row => row.index === rowMenu.index) : undefined;
  const hasDraft = state.dirty || state.protocolDraft?.dirty || Object.keys(state.edits).length > 0 || state.removed.length > 0 || state.added.length > 0 || Object.keys(state.commandPatch).length > 0;
  const commonPatch = (patch: Record<string, any>, stale = false) => controller.patch({ commandPatch: { ...controller.getSnapshot().commandPatch, ...patch }, dirty: true, ...(stale ? { previewStale: true } : {}) });
  const setFormat = (patch: Record<string, any>) => commonPatch({ format: { ...format, ...patch } }, true);
  const changePacketFormat = (value: 'tw2' | 'zlq') => {
    if (value === packetFormat) return;
    void controller.work('切换包格式', async id => {
      const current = controller.getSnapshot(), currentDefinition = current.definition ?? {}, currentPatch = current.commandPatch ?? {};
      const definition = controller.snapshotForExport().commands.find(command => command.command_id === current.commandId);
      let parameters = [...(currentPatch.parameters ?? definition?.parameters ?? currentDefinition.parameters ?? [])];
      const nextFormat = { ...(currentPatch.format ?? currentDefinition.format ?? {}), packet_format: value };
      if (value === 'zlq') {
        const result = await controller.api('tc.protocol.template', { generatorType: currentPatch.generator_type ?? currentDefinition.generator_type ?? 'normal', packetFormat: 'zlq' }, id);
        const defaults = result.definition?.parameters;
        if (result.definition?.packet_format !== 'zlq' || result.definition?.format?.packet_format !== 'zlq' || !Array.isArray(defaults)) throw new Error('Native Core 未返回 zlq 默认包头字段；协议定义未修改。');
        parameters = mergeNativePacketHeaders(parameters, defaults);
      }
      const commandPatch = { ...currentPatch, packet_format: value, format: nextFormat, parameters };
      const packetFieldIds = new Map<string, string>(), payloadFieldIds: string[] = [];
      for (let index = 0; index < (definition?.parameters ?? []).length; index++) {
        const original = definition?.parameters[index], role = String(original?.packet_role ?? ''), fieldId = current.fieldIdsByCommand[current.commandId]?.[index];
        if (role && fieldId) packetFieldIds.set(role, fieldId);
        else if (!role && fieldId) payloadFieldIds.push(fieldId);
      }
      let payloadIndex = 0;
      const fieldIds = parameters.map((field: Record<string, any>) => field.packet_role ? packetFieldIds.get(String(field.packet_role)) ?? crypto.randomUUID() : payloadFieldIds[payloadIndex++] ?? crypto.randomUUID());
      const fields = parameters.slice(0, 200).map((field: Record<string, any>, index: number) => ({ index, fieldId: fieldIds[index], field }));
      const changedDefinition = { ...definition, ...commandPatch };
      controller.patch({ commandPatch, definition: changedDefinition, fields, originalFields: Object.fromEntries(fields.map(row => [row.index, row.field])), fieldIdsByCommand: { ...current.fieldIdsByCommand, [current.commandId]: fieldIds }, fieldCount: parameters.length, fieldMatchedCount: parameters.length, nextFieldOffset: parameters.length > fields.length ? fields.length : undefined, edits: {}, removed: [], added: [], addedFieldIds: [], dirty: true, preview: undefined, previewStale: true }, id);
    });
  };
  const toggleDisclosure = (name: 'basic' | 'format', open: boolean) => { if (name === 'basic') setBasicOpen(open); else setFormatOpen(open); controller.scrollPositions.set(`${state.modelId}:${state.commandId}:${name}`, open ? 1 : 0); };
  const changeRow = (row: { index: number; fieldId: string; field: Record<string, any> }, patch: Record<string, any>) => controller.editField(row.index, patch);
  const addField = (source?: Record<string, any>) => {
    const name = source?.name ? `${source.name}_copy` : `parameter${state.fieldCount + state.added.length + 1}`;
    controller.patch({ added: [...state.added, { ...(source ? structuredClone(source) : {}), name, input_type: source?.input_type ?? 'uint08', output_type: source?.output_type ?? source?.input_type ?? 'uint08', byte_order: source?.byte_order ?? 'big' }], addedFieldIds: [...state.addedFieldIds, crypto.randomUUID()], dirty: true, previewStale: !!state.preview });
    setRowMenu(null);
  };
  const removeField = (row: { index: number; fieldId: string; field: Record<string, any> }) => { controller.removeField(row.index); setRowMenu(null); };
  const swapRows = (from: number, to: number) => {
    if (from < 0 || to < 0 || from >= rows.length || to >= rows.length || state.fieldQuery) return;
    const first = rows[from], second = rows[to], nextAdded = [...state.added], nextEdits = { ...state.edits }, nextAddedIds = [...state.addedFieldIds], nextFields = [...state.fields], fieldIds = { ...state.fieldIdsByCommand, [state.commandId]: [...(state.fieldIdsByCommand[state.commandId] ?? [])] };
    const place = (index: number, value: Record<string, any>) => { if (index >= state.fieldCount) nextAdded[index - state.fieldCount] = structuredClone(value); else nextEdits[index] = structuredClone(value); };
    const idAt = (index: number) => index >= state.fieldCount ? nextAddedIds[index - state.fieldCount] : nextFields.find(row => row.index === index)?.fieldId;
    const setId = (index: number, id: string | undefined) => { const nextId = id ?? crypto.randomUUID(); if (index >= state.fieldCount) nextAddedIds[index - state.fieldCount] = nextId; else { fieldIds[state.commandId][index] = nextId; const at = nextFields.findIndex(row => row.index === index); if (at >= 0) nextFields[at] = { ...nextFields[at], fieldId: nextId }; } };
    place(first.index, controller.currentField(second)); place(second.index, controller.currentField(first)); const firstId = idAt(first.index), secondId = idAt(second.index); setId(first.index, secondId); setId(second.index, firstId);
    controller.patch({ added: nextAdded, addedFieldIds: nextAddedIds, fields: nextFields, fieldIdsByCommand: fieldIds, edits: nextEdits, highlightedField: second.index, dirty: true, previewStale: !!state.preview });
  };
  const openFieldSettings = (row: { index: number; fieldId: string; field: Record<string, any> }) => controller.patch({ modal: { kind: 'field', index: row.index, field: structuredClone(controller.currentField(row)), fieldNames: names } });
  const moveSelected = (direction: -1 | 1) => { if (state.highlightedField === undefined) return; const index = rows.findIndex(row => row.index === state.highlightedField); swapRows(index, index + direction); };
  const setQuery = (value: string) => controller.patch({ fieldQuery: value });
  const closeSearch = () => { setSearchOpen(false); if (state.fieldQuery) controller.patch({ fieldQuery: '' }); };
  const searchNext = (direction: number) => {
    if (!rows.length) return;
    const current = rows.findIndex(row => row.index === state.highlightedField), selectedRow = rows[(current + direction + rows.length) % rows.length];
    controller.patch({ highlightedField: selectedRow.index }); table.current?.querySelector(`[data-field-index="${selectedRow.index}"]`)?.scrollIntoView({ block: 'nearest' });
  };
  const startResize = (event: React.PointerEvent<HTMLSpanElement>, index: number) => { event.preventDefault(); event.currentTarget.setPointerCapture(event.pointerId); resize.current = { x: event.clientX, index, width: widths[index] ?? defaultWidths[index] }; };
  const moveResize = (event: React.PointerEvent<HTMLSpanElement>) => { if (!resize.current) return; const { x, index, width } = resize.current, nextWidth = Math.max(55, Math.min(620, width + event.clientX - x)); setWidths(current => { const next = [...current]; next[index] = nextWidth; controller.scrollPositions.set(`${widthsKey}:${index}`, nextWidth); return next; }); };
  const startDrag = (event: React.PointerEvent<HTMLDivElement>) => { event.preventDefault(); event.currentTarget.setPointerCapture(event.pointerId); drag.current = { y: event.clientY, height: metaHeight }; };
  const moveDrag = (event: React.PointerEvent<HTMLDivElement>) => { if (!drag.current) return; const height = Math.max(72, Math.min(365, drag.current.height + event.clientY - drag.current.y)); setMetaHeight(height); controller.scrollPositions.set(`${state.modelId}:${state.commandId}:meta-height`, height); };
  const basicChanged = (key: string, value: any) => commonPatch({ [key]: value }, ['name', 'command_id', 'target_type', 'generator_type'].includes(key));
  const contextAction = (action: string) => {
    if (action === 'new') addField();
    else if (selected && action === 'copy') addField(controller.currentField(selected));
    else if (selected && action === 'delete') removeField(selected);
    else if (action === 'up') moveSelected(-1);
    else if (action === 'down') moveSelected(1);
    setRowMenu(null);
  };
  const validationError = state.error;
  return <div className="vtc-original-editor" data-testid="protocol-editor">
    <header className="vtc-original-editor-heading"><div><strong>{commandPatch.name ?? definition.name ?? '指令'}</strong></div><span className={hasDraft ? 'is-dirty' : ''}>{hasDraft ? '未保存修改' : '已保存'}</span></header>
    <section className="vtc-original-editor-meta" style={{ height: basicOpen || formatOpen ? metaHeight : undefined }}>
      <nav className="vtc-original-editor-disclosures"><button aria-expanded={basicOpen} onClick={() => toggleDisclosure('basic', !basicOpen)}>{basicOpen ? '▾' : '▸'} 基本信息与说明</button><button aria-expanded={formatOpen} onClick={() => toggleDisclosure('format', !formatOpen)}>{formatOpen ? '▾' : '▸'} 包格式</button></nav>
      {(basicOpen || formatOpen) && <div className="vtc-original-editor-panels" data-open-count={Number(basicOpen) + Number(formatOpen)}>
        {basicOpen && <fieldset className="vtc-original-editor-panel" aria-label="基本信息与说明"><div className="vtc-original-editor-basic">
          <label>指令 ID<input aria-label="指令 ID" value={commandPatch.command_id ?? state.commandId} onChange={event => basicChanged('command_id', event.target.value)}/></label>
          <label>指令名称<input aria-label="指令名称" value={commandPatch.name ?? definition.name ?? ''} onChange={event => basicChanged('name', event.target.value)}/></label>
          <label>目录分类<div className="vtc-original-editor-inline"><input list="vtc-editor-categories" aria-label="目录分类" value={commandPatch.category ?? definition.category ?? ''} onChange={event => basicChanged('category', event.target.value)}/><datalist id="vtc-editor-categories">{state.protocol?.categories?.map((category: string) => <option key={category}>{category}</option>)}</datalist><button type="button" onClick={() => controller.patch({ modal: { kind: 'category', category: definition.category ?? '', newCategory: '' } })}>管理</button></div></label>
          <label>发送目标<select aria-label="发送目标" value={commandPatch.target_type ?? definition.target_type ?? 'standard'} onChange={event => basicChanged('target_type', event.target.value)}><option value="standard">星上标准接口</option><option value="dynamics">动力学接口</option></select></label>
          <label>版本<input aria-label="指令版本" value={commandPatch.version ?? definition.version ?? ''} onChange={event => basicChanged('version', event.target.value)}/></label>
          <label className="vtc-original-editor-enabled"><span>启用状态</span><span><input type="checkbox" aria-label="指令启用状态" checked={commandPatch.enabled ?? definition.enabled !== false} onChange={event => basicChanged('enabled', event.target.checked)}/>允许生成和发送此指令</span></label>
          <label className="vtc-original-editor-description">说明<textarea aria-label="指令说明" rows={2} value={commandPatch.description ?? definition.description ?? ''} onChange={event => basicChanged('description', event.target.value)}/></label>
          <label>生成器类型<select aria-label="生成器类型" value={commandPatch.generator_type ?? definition.generator_type ?? 'normal'} onChange={event => basicChanged('generator_type', event.target.value)}><option value="normal">普通指令</option><option value="memory_write">内存修改</option><option value="memory_dump">内存下卸</option></select></label>
        </div></fieldset>}
        {formatOpen && <fieldset className="vtc-original-editor-panel" aria-label="包格式"><section className="vtc-original-editor-format">
          <label className="vtc-packet-format-picker">包格式<select aria-label="包格式" value={packetFormat === 'zlq' ? 'zlq' : 'tw2'} disabled={!!state.busy} onChange={event => changePacketFormat(event.target.value as 'tw2' | 'zlq')}><option value="tw2">tw2 标准格式</option><option value="zlq">zlq CCSDS/PUS</option></select></label>
          {packetFormat === 'zlq' ? (
            <div className="vtc-zlq-format-summary">
              <div className="vtc-zlq-common-inputs" aria-label="CCSDS/PUS 常用参数">
                {zlqCommonRows.map(row => {
                  const field = controller.currentField(row), options = field.input_options ?? [], value = field.initial_value;
                  return <label key={field.packet_role}><span>{packetRoleLabel(field)}</span>
                    {options.length ? <select aria-label={packetRoleLabel(field)} value={value === undefined || value === null ? '' : JSON.stringify(value)} disabled={!!state.busy} onChange={event => {
                      let next: any = event.target.value; try { next = JSON.parse(next); } catch {}
                      controller.editField(row.index, { initial_value: next });
                    }}>
                      {!options.some((option: any) => JSON.stringify(option.value) === JSON.stringify(value)) && <option value="">未设置初始值</option>}
                      {options.map((option: any, index: number) => <option key={index} value={JSON.stringify(option.value)}>{option.label ?? option.value}</option>)}
                    </select> : <input aria-label={packetRoleLabel(field)} inputMode="numeric" value={value === undefined || value === null ? '' : String(value)} placeholder={`0 – ${(2 ** Number(field.packet_bit_width ?? 8)) - 1}`} disabled={!!state.busy} onChange={event => controller.editField(row.index, { initial_value: event.target.value })}/>}
                  </label>;
                })}
              </div>
              <details className="vtc-zlq-advanced"><summary>高级设置</summary>
                {zlqFixedRows.filter(row => row.field.packet_role !== 'packet_checksum').map(row => {
                  const field = controller.currentField(row), role = String(field.packet_role), automatic = field.packet_field_automatic === true, configured = field.packet_fixed_value_configured === true;
                  return <label key={role} title={`${role} · ${Number(field.packet_bit_width ?? 0)} bit`}>
                    <span>{packetRoleLabel(field)} · {field.packet_bit_width ?? 0} bit</span>
                    {automatic ? <span>Native 自动计算</span> : <>
                      <span><input type="checkbox" aria-label={`${packetRoleLabel(field)} 固定值已配置`} checked={configured} disabled={!!state.busy} onChange={event => {
                        const raw = field.fixed_value;
                        if (event.target.checked && (raw === undefined || raw === null || String(raw).trim() === '')) {
                          controller.patch({ error: `请先填写“${packetRoleLabel(field)}”的固定值。` }); return;
                        }
                        controller.editField(row.index, { packet_fixed_value_configured: event.target.checked });
                      }}/>固定值已配置</span>
                      <input aria-label={`${packetRoleLabel(field)} 固定值`} inputMode="numeric" value={field.fixed_value === undefined || field.fixed_value === null ? '' : String(field.fixed_value)} placeholder={`0 – ${(2 ** Number(field.packet_bit_width ?? 8)) - 1}`} disabled={!!state.busy} onChange={event => controller.editField(row.index, { fixed_value: event.target.value })}/>
                    </>}
                  </label>;
                })}
                {zlqChecksumRow && <fieldset className="vtc-zlq-checksum"><legend>packet_checksum · 16 bit</legend>
                  <label>算法<select aria-label="zlq校验算法" value={zlqChecksum.algorithm ?? 'unconfigured'} disabled={!!state.busy} onChange={event => updateZlqChecksum({ algorithm: event.target.value })}><option value="unconfigured">未配置（不可发送）</option><option value="sum">16 位字节和</option></select></label>
                  <label>校验起点<select aria-label="zlq校验起点" value={zlqChecksum.start_field ?? 'packet[0]'} disabled={!!state.busy || zlqChecksum.algorithm === 'unconfigured'} onChange={event => updateZlqChecksum({ start_field: event.target.value })}><option value="packet[0]">packet[0]</option><option value="packet[6]">packet[6]</option></select></label>
                  <label>结果端序<select aria-label="zlq校验端序" value={zlqChecksum.byte_order ?? 'big'} disabled={!!state.busy || zlqChecksum.algorithm === 'unconfigured'} onChange={event => updateZlqChecksum({ byte_order: event.target.value })}><option value="big">大端</option><option value="little">小端</option></select></label>
                </fieldset>}
              </details>
            </div>
          ) : <><fieldset><label>包识别（2 字节 HEX）<input aria-label="包识别" value={format.packet_id ?? ''} onChange={event => setFormat({ packet_id: event.target.value })}/></label><label>包序列控制（2 字节 HEX）<input aria-label="包序列控制" value={format.packet_control ?? ''} onChange={event => setFormat({ packet_control: event.target.value })}/></label><label>块类型（1 字节 HEX）<input aria-label="块类型" value={format.packet_type ?? ''} onChange={event => setFormat({ packet_type: event.target.value })}/></label><label className="vtc-checkbox"><span/><span><input type="checkbox" checked={format.include_header ?? true} onChange={event => setFormat({ include_header: event.target.checked })}/>生成标准指令头</span></label></fieldset>
          <div className="vtc-original-editor-advanced"><button type="button" onClick={() => controller.patch({ modal: { kind: 'format', format: structuredClone(format), packetFormat: 'tw2', target: commandPatch.target_type ?? definition.target_type ?? 'standard', generatorType: commandPatch.generator_type ?? definition.generator_type ?? 'normal' } })}>高级设置…</button></div></>}
        </section></fieldset>}
      </div>}
    </section>
    {(basicOpen || formatOpen) && <div className="vtc-original-editor-splitter" role="separator" aria-orientation="horizontal" aria-label="调整上部信息与参数表比例" tabIndex={0} onPointerDown={startDrag} onPointerMove={moveDrag} onPointerUp={() => { drag.current = null; }} onPointerCancel={() => { drag.current = null; }} onKeyDown={event => { if (!['ArrowUp', 'ArrowDown'].includes(event.key)) return; event.preventDefault(); const height = Math.max(72, Math.min(365, metaHeight + (event.key === 'ArrowDown' ? 12 : -12))); setMetaHeight(height); controller.scrollPositions.set(`${state.modelId}:${state.commandId}:meta-height`, height); }}><span/></div>}
    <div className="vtc-original-editor-table-shell">
      <div className="vtc-original-editor-table-tools"><strong>参数（{state.fieldCount}）</strong><div>{searchOpen && <div className="vtc-original-field-search"><input ref={searchInput} aria-label="查找协议字段" placeholder="参数名称、说明或序号" value={state.fieldQuery} onChange={event => setQuery(event.target.value)} onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); searchNext(event.shiftKey ? -1 : 1); } }}/><span>{state.fieldMatchedCount}</span><button aria-label="查找上一项" onClick={() => searchNext(-1)}>↑</button><button aria-label="查找下一项" onClick={() => searchNext(1)}>↓</button><button aria-label="关闭字段查找" onClick={closeSearch}>×</button></div>}<button onClick={() => setSearchOpen(true)} title="查找字段（Ctrl+F）">查找</button></div></div>
      <div className="vtc-original-editor-table-scroll" ref={table} onCopyCapture={event => {
        const target = event.target as HTMLElement;
        if (target instanceof HTMLInputElement && target.selectionStart !== target.selectionEnd) return;
        const cell = target.closest('td'); if (!cell || !event.clipboardData) return;
        const cellInput = cell.querySelector('input:not([type=checkbox]),select');
        const value = cellInput instanceof HTMLInputElement || cellInput instanceof HTMLSelectElement ? cellInput.value : cell.innerText.trim();
        if (!value) return;
        event.preventDefault(); event.clipboardData.setData('text/plain', value);
      }} onScroll={event => { const element = event.currentTarget; controller.scrollPositions.set(`${state.modelId}:${state.commandId}:edit`, element.scrollTop); if (element.scrollHeight - element.scrollTop - element.clientHeight < 120 && state.nextFieldOffset !== undefined) void controller.loadFields(); }}>
        <table className="vtc-original-editor-table"><colgroup>{widths.map((width, index) => <col key={index} style={{ width }}/>)}</colgroup><thead><tr>{['参数名称 *', '数据类型', '输入数据', '字节序', '输出值／工程值', '单位', '必填', '备注'].map((title, index) => <th key={title}>{title}<span role="separator" aria-orientation="vertical" aria-label={`调整${title}列宽`} onPointerDown={event => startResize(event, index)} onPointerMove={moveResize} onPointerUp={() => { resize.current = null; }}/></th>)}</tr></thead>
          <tbody>{rows.map(row => { const field = controller.currentField(row), fieldType = resolvedEditorType(field), semantic = ['对查值', '指令组合', '按位编辑', '校验和', '自动长度', '原码'].includes(fieldType), fixed = String(field.input_mode ?? field.inputMode ?? 'parameter').toLowerCase() === 'fixed', memoryTemplate = String(commandPatch.generator_type ?? definition.generator_type ?? '').startsWith('memory_'), index = row.index, packetRole = String(field.packet_role ?? ''), reservedPacketField = packetFormat === 'zlq' && !!packetRole;
            const automaticPacketField = reservedPacketField && field.packet_field_automatic === true;
            return <tr key={row.fieldId} data-field-index={index} className={state.highlightedField === index ? 'is-selected' : ''} onClick={() => controller.patch({ highlightedField: index })} onContextMenu={event => { event.preventDefault(); controller.patch({ highlightedField: index }); setRowMenu({ index, x: event.clientX, y: event.clientY }); }} onKeyDown={event => { if (event.ctrlKey && event.key === 'ArrowUp') { event.preventDefault(); swapRows(rows.findIndex(item => item.index === index), rows.findIndex(item => item.index === index) - 1); } if (event.ctrlKey && event.key === 'ArrowDown') { event.preventDefault(); swapRows(rows.findIndex(item => item.index === index), rows.findIndex(item => item.index === index) + 1); } }}>
              <td>{reservedPacketField ? <span className="vtc-packet-role-label" title={`Native role: ${packetRole}`}>{packetRoleLabel(field)}</span> : <input aria-label={`参数名称 ${index + 1}`} value={field.name ?? ''} disabled={!!state.busy || memoryTemplate} onChange={event => changeRow(row, { name: event.target.value })}/>}</td>
              <td><select aria-label={`数据类型 ${index + 1}`} value={fieldType} disabled={!!state.busy || memoryTemplate || reservedPacketField} onChange={event => changeRow(row, { input_type: event.target.value })}>{!inputTypes.includes(fieldType) && <option value={fieldType}>{fieldType}</option>}{inputTypes.map(type => <option value={type} key={type}>{type}</option>)}</select></td>
              <td>{automaticPacketField ? <span className="vtc-original-editor-input-placeholder">Native 自动计算</span> : fixed ? <input aria-label={`固定值 ${index + 1}`} value={displayValue(fixedValue(field))} disabled={!!state.busy || memoryTemplate} onChange={event => event.target.value === '' ? controller.clearFieldProperty(index, 'fixed_value') : changeRow(row, { fixed_value: event.target.value })}/> : semantic ? <button type="button" disabled={!!state.busy || memoryTemplate || reservedPacketField} onClick={() => openFieldSettings(row)}>{fieldType === '对查值' || fieldType === '指令组合' ? `定义 ${field.input_options?.length ?? 0} 项` : fieldType === '按位编辑' ? `位域 ${field.bit_items?.length ?? 0} 项` : '专用规则…'}</button> : <span className="vtc-original-editor-input-placeholder" title="本次输入在指令生成页填写">—</span>}</td>
              <td><select aria-label={`字节序 ${index + 1}`} value={field.byte_order ?? 'big'} disabled={!!state.busy || memoryTemplate || reservedPacketField} onChange={event => changeRow(row, { byte_order: event.target.value })}><option value="big">大端</option><option value="little">小端</option></select></td>
              <td title={`类型：${resolvedWireType(field)}；比例：${field.scale ?? 1}；偏移：${field.offset ?? 0}`}>{automaticPacketField ? <span>Native 自动计算</span> : fixed ? displayValue(field.output_value ?? fixedValue(field)) : semantic && !reservedPacketField ? <button type="button" disabled={!!state.busy || memoryTemplate} onClick={() => openFieldSettings(row)}>输出规则…</button> : null}</td>
              <td><input aria-label={`单位 ${index + 1}`} value={field.unit ?? ''} disabled={!!state.busy || memoryTemplate || reservedPacketField} onChange={event => changeRow(row, { unit: event.target.value })}/></td>
              <td><input type="checkbox" aria-label={`必填 ${index + 1}`} checked={field.required !== false} disabled={!!state.busy || memoryTemplate || reservedPacketField} onChange={event => changeRow(row, { required: event.target.checked })}/></td>
              <td className="vtc-original-editor-remark"><input aria-label={`备注 ${index + 1}`} value={field.remark ?? field.description ?? ''} disabled={!!state.busy || memoryTemplate || reservedPacketField} onChange={event => changeRow(row, { remark: event.target.value })}/><button aria-label={`更多字段设置 ${index + 1}`} disabled={!!state.busy || memoryTemplate || reservedPacketField} onClick={() => openFieldSettings(row)}>⋯</button></td>
            </tr>;
          })}</tbody></table>
        {state.nextFieldOffset !== undefined && <button className="vtc-original-editor-more" onClick={() => void controller.loadFields()}>继续加载字段</button>}
        {!rows.length && <div className="vtc-original-editor-empty">当前指令没有参数。</div>}
        {rowMenu && <div className="vtc-original-editor-context" role="menu" style={{ left: rowMenu.x, top: rowMenu.y }} onMouseLeave={() => setRowMenu(null)}><button role="menuitem" onClick={() => contextAction('new')}>新增参数</button><button role="menuitem" disabled={!selected} onClick={() => contextAction('copy')}>复制参数</button><button role="menuitem" disabled={!selected || !!state.fieldQuery || rows.findIndex(row => row.index === rowMenu.index) <= 0} onClick={() => contextAction('up')}>上移</button><button role="menuitem" disabled={!selected || !!state.fieldQuery || rows.findIndex(row => row.index === rowMenu.index) >= rows.length - 1} onClick={() => contextAction('down')}>下移</button><button role="menuitem" disabled={!selected} className="is-danger" onClick={() => contextAction('delete')}>删除参数</button></div>}
      </div>
    </div>
    {state.error && <div className="vtc-original-editor-error" role="alert">{validationError}</div>}
    <footer className="vtc-original-editor-footer"><span>{hasDraft ? '协议库存在未保存的定义修改' : '协议定义已保存'}</span><div><button disabled={!hasDraft || !!state.busy} onClick={() => setConfirmDiscard(true)}>放弃修改</button><button className="vtc-primary" disabled={!hasDraft || !!state.busy} onClick={() => void controller.saveProtocol()}>保存协议库</button></div></footer>
    {confirmDiscard && <div className="vtc-original-editor-confirm-backdrop" role="presentation"><section className="vtc-original-editor-confirm" role="alertdialog" aria-modal="true" aria-labelledby="vtc-discard-heading"><h2 id="vtc-discard-heading">放弃协议定义修改？</h2><p>将恢复此协议库上次加载或保存的整库定义，包括指令字段、分类和包格式。生成页最近输入保留。</p><div><button onClick={() => setConfirmDiscard(false)}>继续编辑</button><button className="vtc-danger" onClick={() => { setConfirmDiscard(false); void controller.discardDefinitionChanges(); }}>放弃修改</button></div></section></div>}
  </div>;
}
