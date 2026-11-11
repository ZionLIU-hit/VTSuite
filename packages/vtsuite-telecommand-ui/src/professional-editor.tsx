import React, { useEffect, useRef, useState } from 'react';
import type { TelecommandController, TcState } from './controller.js';
import editorCss from './professional-editor.css';
import { mergeNativePacketHeaders } from './packet-format.js';
import { packetRoleLabel } from './workspace-actions.js';

import type { FieldDialogState } from './field-dialogs.js';
import { bitDefinitionsIssue, changeFieldType, fieldEndian, fixedValue, inputTypes, numericTypes, resolvedEditorType, resolvedWireType, specialKind } from './field-rules.js';
export { resolvedEditorType } from './field-rules.js';

const displayValue = (value: any) => value === undefined || value === null ? '' : typeof value === 'string' ? value : typeof value === 'object' ? JSON.stringify(value) : String(value);

export function ProfessionalEditor({ controller, state }: { controller: TelecommandController; state: TcState }) {
  const [metaHeight, setMetaHeight] = useState<number | undefined>(() => controller.scrollPositions.get(`${state.modelId}:${state.commandId}:meta-height`));
  const meta = useRef<HTMLElement>(null);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [rowMenu, setRowMenu] = useState<{ index: number; x: number; y: number } | null>(null);
  const table = useRef<HTMLDivElement>(null), drag = useRef<{ y: number; height: number } | null>(null), resize = useRef<{ x: number; index: number; width: number } | null>(null), resetStaleFieldQuery = useRef(false), staleFieldQuery = useRef('');
  const widthsKey = `${state.modelId}:${state.commandId}:protocol-columns`;
  const defaultWidths = [150, 110, 145, 92, 145, 72, 54, 200];
  const [widths, setWidths] = useState(() => defaultWidths.map((width, i) => controller.scrollPositions.get(`${widthsKey}:${i}`) ?? width));
  useEffect(() => { const style = document.createElement('style'); style.dataset.vtsuiteProfessionalEditor = 'true'; style.textContent = editorCss; document.head.append(style); return () => style.remove(); }, []);
  useEffect(() => {
    setMetaHeight(controller.scrollPositions.get(`${state.modelId}:${state.commandId}:meta-height`));
    setWidths(defaultWidths.map((width, i) => controller.scrollPositions.get(`${widthsKey}:${i}`) ?? width));
  }, [state.modelId, state.commandId]);
  useEffect(() => {
    if (resetStaleFieldQuery.current) return;
    resetStaleFieldQuery.current = true;
    const query = controller.getSnapshot().fieldQuery;
    if (!query) return;
    staleFieldQuery.current = query;
    controller.patch({ fieldQuery: '' });
    void controller.searchFields();
  }, [controller]);
  useEffect(() => {
    if (!state.fieldQuery) { staleFieldQuery.current = ''; return; }
    if (state.fieldQuery === staleFieldQuery.current) return;
    const timer = setTimeout(() => void controller.searchFields(), 220);
    return () => clearTimeout(timer);
  }, [state.fieldQuery, state.commandId]);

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
  const selected = rows.find(row => row.index === (rowMenu?.index ?? state.highlightedField));
  const templateFields = String(commandPatch.generator_type ?? definition.generator_type ?? '').startsWith('memory_');
  const selectedProtected = templateFields || !!selected && packetFormat === 'zlq' && !!controller.currentField(selected).packet_role;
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
  const changeRow = (row: { index: number; fieldId: string; field: Record<string, any> }, patch: Record<string, any>) => controller.editField(row.index, patch);
  const addField = (source?: Record<string, any>) => {
    const base = source?.name ? `${source.name}_copy` : `parameter${state.fieldCount + state.added.length + 1}`, used = new Set([...(definition.parameters ?? []).map((field: any, index: number) => String(state.edits[index]?.name ?? field.name)), ...rows.map(row => String(controller.currentField(row).name))]);
    let name = base, suffix = 2; while (used.has(name)) name = `${base}_${suffix++}`;
    controller.patch({ added: [...state.added, { ...(source ? structuredClone(source) : {}), name, input_type: source?.input_type ?? 'uint08', output_type: source?.output_type ?? source?.input_type ?? 'uint08', byte_order: source?.byte_order ?? 'big' }], addedFieldIds: [...state.addedFieldIds, crypto.randomUUID()], dirty: true, highlightedField: state.fieldCount + state.added.length, previewStale: !!state.preview });
    setRowMenu(null);
  };
  const removeField = (row: { index: number; fieldId: string; field: Record<string, any> }) => { controller.removeField(row.index); setRowMenu(null); };
  const swapRows = (from: number, to: number) => {
    if (from < 0 || to < 0 || from >= rows.length || to >= rows.length || state.fieldQuery || templateFields) return;
    const first = rows[from], second = rows[to], nextAdded = [...state.added], nextEdits = { ...state.edits }, nextAddedIds = [...state.addedFieldIds], nextFields = [...state.fields], fieldIds = { ...state.fieldIdsByCommand, [state.commandId]: [...(state.fieldIdsByCommand[state.commandId] ?? [])] };
    if (packetFormat === 'zlq' && (controller.currentField(first).packet_role || controller.currentField(second).packet_role)) return;
    const place = (index: number, value: Record<string, any>) => { if (index >= state.fieldCount) nextAdded[index - state.fieldCount] = structuredClone(value); else nextEdits[index] = structuredClone(value); };
    const idAt = (index: number) => index >= state.fieldCount ? nextAddedIds[index - state.fieldCount] : nextFields.find(row => row.index === index)?.fieldId;
    const setId = (index: number, id: string | undefined) => { const nextId = id ?? crypto.randomUUID(); if (index >= state.fieldCount) nextAddedIds[index - state.fieldCount] = nextId; else { fieldIds[state.commandId][index] = nextId; const at = nextFields.findIndex(row => row.index === index); if (at >= 0) nextFields[at] = { ...nextFields[at], fieldId: nextId }; } };
    place(first.index, controller.currentField(second)); place(second.index, controller.currentField(first)); const firstId = idAt(first.index), secondId = idAt(second.index); setId(first.index, secondId); setId(second.index, firstId);
    controller.patch({ added: nextAdded, addedFieldIds: nextAddedIds, fields: nextFields, fieldIdsByCommand: fieldIds, edits: nextEdits, highlightedField: second.index, dirty: true, previewStale: !!state.preview });
  };
  const openFieldEditor = (row: typeof rows[number], editor: FieldDialogState['editor']) => {
    const fields = [...packetFormatParameters.map((field, index) => ({ field, index })), ...state.added.map((field, offset) => ({ field, index: state.fieldCount + offset }))];
    const names = fields.filter(item => !state.removed.includes(item.index) && (editor !== 'checksum' || item.index < row.index)).map(item => String((state.edits[item.index] ?? item.field).name ?? '').trim()).filter(Boolean);
    controller.patch({ modal: { kind: 'field-editor', editor, index: row.index, field: controller.currentField(row), fieldNames: [...new Set(names)] } });
  };
  const selectFieldType = (row: typeof rows[number], type: string) => {
    const field = controller.currentField(row);
    const change = changeFieldType(field, type);
    if (change.needsConfirmation) controller.patch({ modal: { kind: 'field-editor', editor: 'change-type', index: row.index, field, transition: change } });
    else controller.editField(row.index, change.patch, change.remove);
  };
  const changeWireType = (row: typeof rows[number], type: string) => {
    const field = controller.currentField(row);
    if (specialKind(resolvedEditorType(field)) === 'bits' && field.bit_items?.length) {
      const issue = bitDefinitionsIssue(field.bit_items, Number(type.slice(4)));
      if (issue) { controller.patch({ error: issue }); return; }
    }
    controller.patch({ error: '' });
    changeRow(row, { output_type: type });
  };
  const moveSelected = (direction: -1 | 1) => { if (state.highlightedField === undefined) return; const index = rows.findIndex(row => row.index === state.highlightedField); swapRows(index, index + direction); };
  const startResize = (event: React.PointerEvent<HTMLSpanElement>, index: number) => { event.preventDefault(); event.currentTarget.setPointerCapture(event.pointerId); resize.current = { x: event.clientX, index, width: widths[index] ?? defaultWidths[index] }; };
  const moveResize = (event: React.PointerEvent<HTMLSpanElement>) => { if (!resize.current) return; const { x, index, width } = resize.current, nextWidth = Math.max(55, Math.min(620, width + event.clientX - x)); setWidths(current => { const next = [...current]; next[index] = nextWidth; controller.scrollPositions.set(`${widthsKey}:${index}`, nextWidth); return next; }); };
  const startDrag = (event: React.PointerEvent<HTMLDivElement>) => { event.preventDefault(); event.currentTarget.setPointerCapture(event.pointerId); drag.current = { y: event.clientY, height: meta.current?.getBoundingClientRect().height ?? metaHeight ?? 272 }; };
  const moveDrag = (event: React.PointerEvent<HTMLDivElement>) => { if (!drag.current) return; const height = Math.max(90, Math.min(465, drag.current.height + event.clientY - drag.current.y)); setMetaHeight(height); controller.scrollPositions.set(`${state.modelId}:${state.commandId}:meta-height`, height); };
  const basicChanged = (key: string, value: any) => commonPatch({ [key]: value }, ['name', 'command_id', 'target_type', 'generator_type'].includes(key));
  const contextAction = (action: string) => {
    if (action === 'new' && !templateFields) addField();
    else if (selected && !selectedProtected && action === 'copy') addField(controller.currentField(selected));
    else if (selected && !selectedProtected && action === 'delete') removeField(selected);
    else if (action === 'up') moveSelected(-1);
    else if (action === 'down') moveSelected(1);
    setRowMenu(null);
  };
  const validationError = state.error;
  return <div className="vtc-original-editor" data-testid="protocol-editor">
    <header className="vtc-original-editor-heading"><div><strong>{commandPatch.name ?? definition.name ?? '指令'}</strong></div><span className={hasDraft ? 'is-dirty' : ''}>{hasDraft ? '未保存修改' : '已保存'}</span></header>
    <section ref={meta} className="vtc-original-editor-meta" style={{ height: metaHeight }}>
      <div className="vtc-original-editor-panels">
        <fieldset className="vtc-original-editor-panel vtc-editor-identity"><legend>基本信息</legend><div className="vtc-original-editor-basic">
          <label>指令 ID<input aria-label="指令 ID" value={commandPatch.command_id ?? state.commandId} onChange={event => basicChanged('command_id', event.target.value)}/></label>
          <label>指令名称<input aria-label="指令名称" value={commandPatch.name ?? definition.name ?? ''} onChange={event => basicChanged('name', event.target.value)}/></label>
          <label>目录分类<div className="vtc-original-editor-inline"><input list="vtc-editor-categories" aria-label="目录分类" value={commandPatch.category ?? definition.category ?? ''} onChange={event => basicChanged('category', event.target.value)}/><datalist id="vtc-editor-categories">{state.protocol?.categories?.map((category: string) => <option key={category}>{category}</option>)}</datalist><button type="button" onClick={() => controller.patch({ modal: { kind: 'category', category: definition.category ?? '', newCategory: '' } })}>管理</button></div></label>
          <label>发送目标<select aria-label="发送目标" value={commandPatch.target_type ?? definition.target_type ?? 'standard'} onChange={event => basicChanged('target_type', event.target.value)}><option value="standard">星上标准接口</option><option value="dynamics">动力学接口</option></select></label>
          <label>版本<input aria-label="指令版本" value={commandPatch.version ?? definition.version ?? ''} onChange={event => basicChanged('version', event.target.value)}/></label>
        </div></fieldset>
        <fieldset className="vtc-original-editor-panel vtc-editor-settings"><legend>生成设置</legend><div className="vtc-original-editor-basic">
          <label>生成器类型<select aria-label="生成器类型" value={commandPatch.generator_type ?? definition.generator_type ?? 'normal'} onChange={event => basicChanged('generator_type', event.target.value)}><option value="normal">普通指令</option><option value="memory_write">内存修改</option><option value="memory_dump">内存下卸</option></select></label>
          <label className="vtc-original-editor-enabled"><span>启用状态</span><span><input type="checkbox" aria-label="指令启用状态" checked={commandPatch.enabled ?? definition.enabled !== false} onChange={event => basicChanged('enabled', event.target.checked)}/>允许生成和发送此指令</span></label>
          <label className="vtc-original-editor-description">说明<textarea aria-label="指令说明" rows={2} value={commandPatch.description ?? definition.description ?? ''} onChange={event => basicChanged('description', event.target.value)}/></label>
        </div></fieldset>
        <fieldset className="vtc-original-editor-panel vtc-editor-packet"><legend>报文设置</legend><section className="vtc-original-editor-format">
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
          ) : <><fieldset><label title="2 字节 HEX">包识别<input aria-label="包识别" value={format.packet_id ?? ''} onChange={event => setFormat({ packet_id: event.target.value })}/></label><label title="2 字节 HEX">包序列控制<input aria-label="包序列控制" value={format.packet_control ?? ''} onChange={event => setFormat({ packet_control: event.target.value })}/></label><label title="1 字节 HEX">块类型<input aria-label="块类型" value={format.packet_type ?? ''} onChange={event => setFormat({ packet_type: event.target.value })}/></label><label className="vtc-checkbox"><span/><span><input type="checkbox" checked={format.include_header ?? true} onChange={event => setFormat({ include_header: event.target.checked })}/>生成标准指令头</span></label></fieldset>
          <div className="vtc-original-editor-advanced"><button type="button" onClick={() => controller.patch({ modal: { kind: 'format', format: structuredClone(format), packetFormat: 'tw2', target: commandPatch.target_type ?? definition.target_type ?? 'standard', generatorType: commandPatch.generator_type ?? definition.generator_type ?? 'normal' } })}>高级设置…</button></div></>}
        </section></fieldset>
      </div>
    </section>
    <div className="vtc-original-editor-splitter" role="separator" aria-orientation="horizontal" aria-label="调整上部信息与参数表比例" tabIndex={0} onPointerDown={startDrag} onPointerMove={moveDrag} onPointerUp={() => { drag.current = null; }} onPointerCancel={() => { drag.current = null; }} onKeyDown={event => { if (!['ArrowUp', 'ArrowDown'].includes(event.key)) return; event.preventDefault(); const height = Math.max(90, Math.min(465, (meta.current?.getBoundingClientRect().height ?? metaHeight ?? 272) + (event.key === 'ArrowDown' ? 12 : -12))); setMetaHeight(height); controller.scrollPositions.set(`${state.modelId}:${state.commandId}:meta-height`, height); }}><span/></div>
    <div className="vtc-original-editor-table-shell">
      <div className="vtc-original-editor-table-tools"><strong>参数（{state.fieldCount - state.removed.length + state.added.length}）</strong><div role="toolbar" aria-label="参数操作"><button disabled={!!state.busy || templateFields} onClick={() => addField()}>添加参数</button><button disabled={!!state.busy || !selected || selectedProtected} onClick={() => selected && addField(controller.currentField(selected))}>复制参数</button><button disabled={!!state.busy || !selected || selectedProtected} onClick={() => selected && removeField(selected)}>删除参数</button></div></div>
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
          <tbody>{rows.map(row => { const field = controller.currentField(row), fieldType = resolvedEditorType(field), editor = specialKind(fieldType), fixed = String(field.input_mode ?? field.inputMode ?? 'parameter').toLowerCase() === 'fixed', memoryTemplate = String(commandPatch.generator_type ?? definition.generator_type ?? '').startsWith('memory_'), index = row.index, packetRole = String(field.packet_role ?? ''), reservedPacketField = packetFormat === 'zlq' && !!packetRole;
            const automaticPacketField = reservedPacketField && field.packet_field_automatic === true;
            return <tr key={row.fieldId} data-field-index={index} className={state.highlightedField === index ? 'is-selected' : ''} onClick={() => controller.patch({ highlightedField: index })} onContextMenu={event => { event.preventDefault(); controller.patch({ highlightedField: index }); setRowMenu({ index, x: event.clientX, y: event.clientY }); }} onKeyDown={event => { if (event.ctrlKey && event.key === 'ArrowUp') { event.preventDefault(); swapRows(rows.findIndex(item => item.index === index), rows.findIndex(item => item.index === index) - 1); } if (event.ctrlKey && event.key === 'ArrowDown') { event.preventDefault(); swapRows(rows.findIndex(item => item.index === index), rows.findIndex(item => item.index === index) + 1); } }}>
              <td>{reservedPacketField ? <span className="vtc-packet-role-label" title={`Native role: ${packetRole}`}>{packetRoleLabel(field)}</span> : <input aria-label={`参数名称 ${index + 1}`} value={field.name ?? ''} disabled={!!state.busy || memoryTemplate} onChange={event => changeRow(row, { name: event.target.value })}/>}</td>
              <td><select aria-label={`数据类型 ${index + 1}`} value={fieldType} disabled={!!state.busy || memoryTemplate || reservedPacketField} onChange={event => selectFieldType(row, event.target.value)}>{!inputTypes.includes(fieldType) && <option value={fieldType}>{fieldType}</option>}{inputTypes.map(type => <option value={type} key={type}>{type}</option>)}</select></td>
              <td>{automaticPacketField ? <span className="vtc-original-editor-input-placeholder">自动计算</span> : editor ? <button type="button" disabled={!!state.busy || memoryTemplate || reservedPacketField} onClick={() => openFieldEditor(row, editor)}>{{ lookup: '编辑对查值…', combination: '编辑指令组合…', bits: '编辑位定义…', checksum: '配置校验和…', length: '配置自动长度…' }[editor]}</button> : fixed ? <input aria-label={`固定值 ${index + 1}`} value={displayValue(fixedValue(field))} disabled={!!state.busy || memoryTemplate} onChange={event => event.target.value === '' ? controller.editField(index, {}, ['fixed_value', 'fixedValue']) : changeRow(row, { fixed_value: event.target.value })}/> : <span className="vtc-original-editor-input-placeholder" title="本次输入在指令生成页填写">—</span>}</td>
              <td>{editor === 'checksum' || editor === 'length' || reservedPacketField ? <span>{fieldEndian(field) === 'little' ? '小端' : '大端'}</span> : <select aria-label={`字节序 ${index + 1}`} value={fieldEndian(field)} disabled={!!state.busy || memoryTemplate} onChange={event => changeRow(row, { byte_order: event.target.value })}><option value="big">大端</option><option value="little">小端</option></select>}</td>
              <td title={`比例：${field.scale ?? 1}；偏移：${field.offset ?? 0}`}>{automaticPacketField ? <span>自动计算</span> : (editor === 'lookup' || editor === 'bits') && !reservedPacketField ? <select aria-label={`输出类型 ${index + 1}`} value={resolvedWireType(field)} disabled={!!state.busy || memoryTemplate} onChange={event => changeWireType(row, event.target.value)}>{numericTypes.filter(type => editor !== 'bits' || type.startsWith('uint') || type === resolvedWireType(field)).map(type => <option key={type}>{type}</option>)}</select> : fixed ? displayValue(field.output_value ?? fixedValue(field)) : resolvedWireType(field)}</td>
              <td><input aria-label={`单位 ${index + 1}`} value={field.unit ?? ''} disabled={!!state.busy || memoryTemplate || reservedPacketField} onChange={event => changeRow(row, { unit: event.target.value })}/></td>
              <td><input type="checkbox" aria-label={`必填 ${index + 1}`} checked={field.required !== false} disabled={!!state.busy || memoryTemplate || reservedPacketField} onChange={event => changeRow(row, { required: event.target.checked })}/></td>
              <td><div className="vtc-original-editor-remark"><input aria-label={`备注 ${index + 1}`} value={field.remark ?? field.description ?? ''} disabled={!!state.busy || memoryTemplate || reservedPacketField} onChange={event => changeRow(row, { remark: event.target.value })}/><button aria-label={`更多字段设置 ${index + 1}`} disabled={!!state.busy || memoryTemplate || reservedPacketField} onClick={() => openFieldEditor(row, 'advanced')}>⋯</button></div></td>
            </tr>;
          })}</tbody></table>
        {state.nextFieldOffset !== undefined && <button className="vtc-original-editor-more" onClick={() => void controller.loadFields()}>继续加载字段</button>}
        {!rows.length && <div className="vtc-original-editor-empty">当前指令没有参数。</div>}
        {rowMenu && <div className="vtc-original-editor-context" role="menu" style={{ left: rowMenu.x, top: rowMenu.y }} onMouseLeave={() => setRowMenu(null)}><button role="menuitem" disabled={templateFields} onClick={() => contextAction('new')}>新增参数</button><button role="menuitem" disabled={!selected || selectedProtected} onClick={() => contextAction('copy')}>复制参数</button><button role="menuitem" disabled={!selected || selectedProtected || !!state.fieldQuery || rows.findIndex(row => row.index === rowMenu.index) <= 0} onClick={() => contextAction('up')}>上移</button><button role="menuitem" disabled={!selected || selectedProtected || !!state.fieldQuery || rows.findIndex(row => row.index === rowMenu.index) >= rows.length - 1} onClick={() => contextAction('down')}>下移</button><button role="menuitem" disabled={!selected || selectedProtected} className="is-danger" onClick={() => contextAction('delete')}>删除参数</button></div>}
      </div>
    </div>
    {state.error && <div className="vtc-original-editor-error" role="alert">{validationError}</div>}
    <footer className="vtc-original-editor-footer"><span>{hasDraft ? '协议库存在未保存的定义修改' : '协议定义已保存'}</span><div><button disabled={!hasDraft || !!state.busy} onClick={() => setConfirmDiscard(true)}>放弃修改</button><button className="vtc-primary" disabled={!hasDraft || !!state.busy} onClick={() => void controller.saveProtocol()}>保存协议库</button></div></footer>
    {confirmDiscard && <div className="vtc-original-editor-confirm-backdrop" role="presentation"><section className="vtc-original-editor-confirm" role="alertdialog" aria-modal="true" aria-labelledby="vtc-discard-heading"><h2 id="vtc-discard-heading">放弃协议定义修改？</h2><p>将恢复此协议库上次加载或保存的整库定义，包括指令字段、分类和包格式。生成页最近输入保留。</p><div><button onClick={() => setConfirmDiscard(false)}>继续编辑</button><button className="vtc-danger" onClick={() => { setConfirmDiscard(false); void controller.discardDefinitionChanges(); }}>放弃修改</button></div></section></div>}
  </div>;
}
