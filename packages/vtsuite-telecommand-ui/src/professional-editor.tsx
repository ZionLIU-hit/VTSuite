import { TableHead } from './catalog-head.js';
import { wireFieldOptions } from './wire-range.js';
import { SceneTemplateFields } from './scene-template-fields.js';
import { parseComposition } from './composition.js';
import { PresetChoice, selectedStructure } from './preset-choice.js';
import { ProtocolInterface } from './protocol-interface.js';
import React, { useEffect, useRef, useState } from 'react';
import type { TelecommandController, TcState } from './controller.js';
import editorCss from './professional-editor.css';
import { generatorPayload, isZlqGenerator, mergeNativePacketHeaders, packetPosition, reusePacketLayout, vtcPacketDefaults, type PacketParameter } from './packet-format.js';
import { ZlqCommonInputs, ZlqFixedInputs } from './zlq-header-editor.js';
import { packetRoleLabel } from './workspace-actions.js';

import type { FieldDialogState } from './field-dialogs.js';
import { bitDefinitionsIssue, bitLabel, changeFieldType, fieldEndian, fixedValue, inputTypes, numericTypes, resolvedEditorType, resolvedWireType, specialKind } from './field-rules.js';
export { resolvedEditorType } from './field-rules.js';

const displayValue = (value: any) => value === undefined || value === null ? '' : typeof value === 'string' ? value : typeof value === 'object' ? JSON.stringify(value) : String(value);

export function ProfessionalEditor({ controller, state }: { controller: TelecommandController; state: TcState }) {
  const [metaHeight, setMetaHeight] = useState<number | undefined>(() => controller.scrollPositions.get(`${state.modelId}:${state.commandId}:meta-height`));
  const meta = useRef<HTMLElement>(null);
  const [confirmGenerator, setConfirmGenerator] = useState('');
  const [section, setSection] = useState<'header' | 'checksum' | 'fill'>('header');
  const [copySource, setCopySource] = useState('');
  const [metaOpen, setMetaOpen] = useState(true);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [rowMenu, setRowMenu] = useState<{ index: number; x: number; y: number } | null>(null);
  const table = useRef<HTMLDivElement>(null), drag = useRef<{ y: number; height: number } | null>(null), resetStaleFieldQuery = useRef(false), staleFieldQuery = useRef('');
  useEffect(() => { const style = document.createElement('style'); style.dataset.vtsuiteProfessionalEditor = 'true'; style.textContent = editorCss; document.head.append(style); return () => style.remove(); }, []);
  useEffect(() => {
    setSection('header'); setCopySource(''); setConfirmGenerator(''); setRowMenu(null); setMetaOpen(true);
    setMetaHeight(controller.scrollPositions.get(`${state.modelId}:${state.commandId}:meta-height`));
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

  const definition = state.definition ?? {}, commandPatch = state.commandPatch ?? {}, format = commandPatch.format ?? definition.command_packet_template?.compiled_format ?? definition.format ?? {};
  const packetFormat = String(commandPatch.packet_format ?? definition.packet_format ?? format.packet_format ?? 'tw2').toLowerCase();
  const metadata = commandPatch.metadata ?? definition.metadata ?? {};
  const generator = metadata.parameter_injection === true ? 'parameter_injection' : metadata.telemetry_replacement === true ? 'telemetry_replacement' : commandPatch.generator_type ?? definition.generator_type ?? 'normal';
  const dedicated = isZlqGenerator(generator);
  const templateFields = dedicated || generator.startsWith('memory_');
  const blockLayout = generator === 'memory_write' && metadata.zlq_memory_layout === true && packetFormat === 'zlq';
  const rows = [...state.fields.filter(row => !state.removed.includes(row.index) && !row.field.packet_role), ...state.added.map((field, i) => ({ index: state.fieldCount + i, fieldId: state.addedFieldIds[i] ?? `added-${i}`, field }))];
  const packetFormatParameters: Record<string, any>[] = commandPatch.parameters ?? state.protocolDraft?.commands.find(command => command.command_id === state.commandId)?.parameters ?? definition.parameters ?? [];
  const zlqFields = packetFormat === 'zlq' ? packetFormatParameters.map((field, index) => ({ index, fieldId: state.fieldIdsByCommand[state.commandId]?.[index] ?? `packet-${index}`, field })) : [];
  const zlqRoleRows = zlqFields.filter(row => !!row.field.packet_role && !state.removed.includes(row.index));
  const zlqCommonRows = zlqRoleRows.filter(row => ['service_type', 'service_subtype', 'destination_address'].includes(String(row.field.packet_role)));
  const zlqFixedRows = zlqRoleRows.filter(row => !['service_type', 'service_subtype', 'destination_address'].includes(String(row.field.packet_role)));
  const zlqChecksumRow = zlqFixedRows.find(row => row.field.packet_role === 'packet_checksum');
  const zlqChecksum = zlqChecksumRow ? controller.currentField(zlqChecksumRow).checksum ?? {} : {};
  const updateZlqChecksum = (patch: Record<string, unknown>) => { if (zlqChecksumRow) changeRow(zlqChecksumRow, { checksum: { ...zlqChecksum, ...patch } }); };
  const selected = rows.find(row => row.index === (rowMenu?.index ?? state.highlightedField));
  const payloadCount = packetFormatParameters.filter((field, index) => !field.packet_role && !state.removed.includes(index)).length + state.added.length;
  const sources = state.protocolDraft?.commands.filter(command => command.command_id !== state.commandId &&
    !command.metadata?.sunwise_control && !command.metadata?.scene_template &&
    (!dedicated || command.packet_format === 'zlq') && (!templateFields || command.packet_format !== 'custom')) ?? [];
  const selectedProtected = templateFields || !!selected && packetFormat === 'zlq' && !!controller.currentField(selected).packet_role;
  const control = metadata.sunwise_control;
  const structure = selectedStructure(state);
  const scene = !!structure?.scene || ((!!metadata.vtsuite_template_id || !!metadata.scene_template) && !!parseComposition(definition));
  const free = packetFormat === 'custom' || packetFormat === 'sunwise_control';
  const preserveLayout = scene || !!control || !!metadata.scene_template;
  const groupSize = structure?.members.length ?? 0;
  const hasDraft = state.dirty || state.protocolDraft?.dirty || Object.keys(state.edits).length > 0 || state.removed.length > 0 || state.added.length > 0 || Object.keys(state.commandPatch).length > 0;
  const commonPatch = (patch: Record<string, any>, stale = false) => controller.patch({ commandPatch: { ...controller.getSnapshot().commandPatch, ...patch }, dirty: true, ...(stale ? { previewStale: true } : {}) });
  const setFormat = (patch: Record<string, any>) => commonPatch({ format: { ...format, ...patch } }, true);
  type PacketAction = { kind: 'generator' | 'format' | 'reuse'; value: string } | { kind: 'defaults' };
  const applyPacketAction = (action: PacketAction) => {
    void controller.work('更新报文设置', async id => {
      const before = controller.getSnapshot();
      const oldGenerator = before.commandPatch.generator_type ?? before.definition?.generator_type ?? 'normal';
      const needsZlq = action.kind === 'generator' ? isZlqGenerator(action.value) : dedicated;
      const generatorType = action.kind === 'generator' ? (needsZlq ? 'normal' : action.value) : oldGenerator;
      const nextFormat = action.kind === 'format' ? action.value : needsZlq || action.kind === 'defaults' ? 'zlq'
        : action.kind === 'generator' && free && generatorType !== 'normal' ? 'tw2' : packetFormat;
      let template: PacketParameter[] = [];
      let defaults: PacketParameter = {};
      if (action.kind !== 'reuse') {
        const result = await controller.api('tc.protocol.template', { generatorType, packetFormat: nextFormat }, id);
        if (result.definition?.packet_format !== nextFormat || !Array.isArray(result.definition.parameters)) throw new Error('未获取到完整报文模板，原设置已保留。');
        template = result.definition.parameters;
        defaults = result.definition.command_packet_template?.compiled_format ?? result.definition.format ?? {};
      }
      // Read the latest fields after the RPC. A rename, add, reorder or delete
      // made before this action must survive a format change.
      const current = controller.getSnapshot();
      if (current.modelId !== id || current.commandId !== before.commandId || current.protocolDraft !== before.protocolDraft) return;
      const selectedId = String(current.commandPatch.command_id ?? current.commandId).trim();
      const original = controller.snapshotForExport().commands.find(command => command.command_id === selectedId);
      if (!original) throw new Error('找不到待修改的指令。');
      const previous: PacketParameter[] = original.parameters ?? [];
      let parameters = previous;
      let formatPatch: PacketParameter = {
        ...(nextFormat !== packetFormat ? defaults : original.format), packet_format: nextFormat,
      };
      let metadataPatch = { ...original.metadata };
      if (action.kind === 'reuse') {
        const source = current.protocolDraft?.commands.find(command => command.command_id === action.value && command.command_id !== current.commandId);
        if (!source) throw new Error('请选择同一协议库内的其他指令。');
        const copied = reusePacketLayout(original, source);
        parameters = copied.parameters; formatPatch = copied.format; metadataPatch = copied.metadata;
      } else {
        if (action.kind === 'generator') {
          const next = generatorPayload(template, action.value, metadataPatch);
          parameters = [...previous.filter(field => field.packet_role), ...next.payload];
          metadataPatch = next.metadata;
          formatPatch = { ...formatPatch, fixed_count: 0, fixed_length: false, fixed_length_bytes: 0 };
        }
        if (nextFormat === 'zlq') {
          if (action.kind === 'defaults' || (nextFormat !== packetFormat && !parameters.some(field => !!field.packet_role))) {
            parameters = [...vtcPacketDefaults(template, generatorType), ...parameters.filter(field => !field.packet_role)];
            metadataPatch.pad_payload_to_even = true;
            formatPatch = { ...formatPatch, fill_byte: 'AA', auto_reserve: false };
          } else {
            parameters = mergeNativePacketHeaders(parameters, template);
          }
        } else {
          // Header roles stay dormant in TW2, so a format round trip retains edits.
          if (action.kind === 'generator' || nextFormat === 'custom') parameters = parameters.filter(field => !field.packet_role);
          if (nextFormat === 'custom') {
            formatPatch = { ...formatPatch, include_header: false, auto_reserve: false, checksum_bytes: 0 };
            delete metadataPatch.pad_payload_to_even;
          }
        }
      }
      if (action.kind === 'generator' || formatPatch.packet_format !== 'zlq') delete metadataPatch.zlq_memory_layout;
      if (generatorType === 'memory_dump' && formatPatch.packet_format === 'zlq' &&
          (action.kind === 'generator' || (packetFormat !== 'zlq' && action.kind === 'format'))) metadataPatch.zlq_memory_layout = true;
      if (metadataPatch.zlq_memory_layout) {
        formatPatch = { ...formatPatch, fixed_count: 0, fixed_length: false, fixed_length_bytes: 0, auto_reserve: false };
      }
      const commandPatch = { ...current.commandPatch, generator_type: generatorType, packet_format: formatPatch.packet_format, format: formatPatch, metadata: metadataPatch, parameters };
      if (original.command_packet_template) Object.assign(commandPatch, {
        command_packet_template: { ...original.command_packet_template, compiled_format: structuredClone(formatPatch) },
      });
      const ids = [...(current.fieldIdsByCommand[current.commandId] ?? []).filter((_, index) => !current.removed.includes(index)), ...current.addedFieldIds];
      const identity = (field: PacketParameter) => field.packet_role ? 'role:' + field.packet_role : 'field:' + field.name;
      const byField = new Map(previous.map((field, index) => [identity(field), ids[index]]));
      const fieldIds = parameters.map(field => byField.get(identity(field)) ?? crypto.randomUUID());
      const fields = parameters.slice(0, 200).map((field, index) => ({ index, fieldId: fieldIds[index], field }));
      controller.patch({
        commandPatch, definition: { ...original, ...commandPatch }, fields, originalFields: Object.fromEntries(parameters.map((field, i) => [i, field])),
        fieldIdsByCommand: { ...current.fieldIdsByCommand, [current.commandId]: fieldIds }, fieldCount: parameters.length, fieldMatchedCount: parameters.length,
        fieldQuery: '', highlightedField: undefined, nextFieldOffset: parameters.length > fields.length ? fields.length : undefined,
        edits: {}, removed: [], added: [], addedFieldIds: [], dirty: true, preview: undefined, previewStale: true,
      }, id);
      setSection('header'); setCopySource(''); setRowMenu(null);
    });
  };
  const changeGenerator = (value: string) => {
    if (value === generator) return;
    if (payloadCount) setConfirmGenerator(value);
    else applyPacketAction({ kind: 'generator', value });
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
    const field = controller.currentField(row);
    const range = editor === 'checksum' || editor === 'length'
      ? wireFieldOptions(control || blockLayout ? '' : packetFormat, format.include_header !== false,
          fields.filter(item => !state.removed.includes(item.index)).map(item => ({
            ...item, field: { ...item.field, ...state.edits[item.index] },
          })), editor === 'checksum' ? row.index : Infinity, editor === 'checksum' ? field.checksum : field.computed_length)
      : {};
    controller.patch({ modal: { kind: 'field-editor', editor, index: row.index, field, ...range } });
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
  const shareFixed = (position?: 'prefix' | 'suffix') => {
    if (!selected || templateFields) return;
    const field = controller.currentField(selected);
    const next = { ...field.metadata };
    if (position) {
      next.shared_packet_field = true;
      next.packet_position = position;
    } else {
      delete next.shared_packet_field;
      delete next.packet_position;
    }
    changeRow(selected, { metadata: next });
    setRowMenu(null);
  };
  const validationError = state.error;
  const missingHeader = zlqFixedRows.filter(row => !row.field.packet_field_automatic && !controller.currentField(row).packet_fixed_value_configured).length;
  const padding = format.fixed_length ? 'fixed' : packetFormat === 'zlq' && metadata.pad_payload_to_even ? 'even' : format.auto_reserve ? 'reserve' : 'none';
  const minLength = packetFormat === 'zlq' ? 18 : free ? 1 : format.include_header === false ? 4 : 9;
  const setTw2Header = (enabled: boolean) => setFormat({ include_header: enabled, checksum_bytes: enabled ? 1 : 4 });
  const setPadding = (kind: string) => commonPatch({
    metadata: { ...metadata, pad_payload_to_even: kind === 'even' },
    format: { ...format, fixed_length: kind === 'fixed', auto_reserve: kind === 'reserve',
      fixed_length_bytes: kind === 'fixed' ? Math.max(minLength, format.fixed_length_bytes || 0) : 0, fixed_count: 0 }
  }, true);
  return <div className="vtc-original-editor" data-testid="protocol-editor">
    <header className="vtc-original-editor-heading"><div><PresetChoice state={state} controller={controller} name={commandPatch.name ?? definition.name ?? '指令'}/></div><button type="button" aria-expanded={metaOpen} onClick={() => setMetaOpen(open => !open)}>{metaOpen ? '收起指令设置' : '展开指令设置'}</button></header>
    <section ref={meta} className="vtc-original-editor-meta" style={{ height: metaHeight, display: metaOpen ? undefined : 'none' }}>
      <div className="vtc-original-editor-panels" data-zlq={packetFormat === 'zlq' && !control ? true : undefined}>
        <fieldset className="vtc-original-editor-panel vtc-editor-identity"><legend>{structure ? '当前实例' : '基本信息'}</legend><div className="vtc-original-editor-basic">
          <label>指令 ID<input aria-label="指令 ID" value={commandPatch.command_id ?? state.commandId} onChange={event => basicChanged('command_id', event.target.value)}/></label>
          <label>指令名称<input aria-label="指令名称" value={commandPatch.name ?? definition.name ?? ''} onChange={event => basicChanged('name', event.target.value)}/></label>
          <label>目录分类<div className="vtc-original-editor-inline"><input list="vtc-editor-categories" aria-label="目录分类" value={commandPatch.category ?? definition.category ?? ''} onChange={event => basicChanged('category', event.target.value)}/><datalist id="vtc-editor-categories">{state.protocol?.categories?.map((category: string) => <option key={category}>{category}</option>)}</datalist><button type="button" onClick={() => controller.patch({ modal: { kind: 'category', category: definition.category ?? '', newCategory: '' } })}>管理</button></div></label>
          <label>发送目标<select aria-label="发送目标" disabled={preserveLayout || !!state.busy} value={commandPatch.target_type ?? definition.target_type ?? 'standard'} onChange={event => commonPatch({ target_type: event.target.value, send_interface_profile: { ...definition.send_interface_profile, target_type: event.target.value, profile_id: event.target.value } }, true)}><option value="standard">星上标准接口</option><option value="dynamics">动力学接口</option></select></label>
          <ProtocolInterface metadata={metadata} target={commandPatch.target_type ?? definition.target_type}
            disabled={!!state.busy} onChange={id=>{
              const next = { ...metadata };
              if (id) next.default_interface_id = id;
              else delete next.default_interface_id;
              commonPatch({metadata:next},true);
            }}/>
          <label>版本<input aria-label="指令版本" value={commandPatch.version ?? definition.version ?? ''} onChange={event => basicChanged('version', event.target.value)}/></label>
        </div></fieldset>
        <fieldset className="vtc-original-editor-panel vtc-editor-settings"><legend>生成设置</legend><div className="vtc-original-editor-basic">
          {preserveLayout ? <label>生成器类型<output>{scene ? '场景组合' : '普通指令'}</output></label> : <label>生成器类型<select aria-label="生成器类型" value={generator} disabled={!!state.busy} onChange={event => changeGenerator(event.target.value)}><option value="normal">普通指令</option><option value="parameter_injection">参数注入</option><option value="telemetry_replacement">遥测替换</option><option value="memory_write">内存修改</option><option value="memory_dump">内存下卸</option></select></label>}
          {!preserveLayout && sources.length > 0 && <label>复用头尾<div className="vtc-original-editor-inline">
            <select aria-label="复用头尾来源指令" disabled={!!state.busy} value={copySource} onChange={event => setCopySource(event.target.value)}>
              <option value="">选择库内指令</option>
              {sources.map(source => <option key={source.command_id} value={source.command_id}>{source.name} · {source.command_id} · {source.packet_format === 'custom' ? '自定义' : String(source.packet_format ?? 'tw2').toUpperCase()}</option>)}
            </select>
            <button type="button" title="替换报文格式、包头、校验和共享固定前后缀，保留本指令业务字段及接口" disabled={!copySource || !!state.busy} onClick={() => applyPacketAction({ kind: 'reuse', value: copySource })}>应用</button>
          </div></label>}
          {packetFormat === 'zlq' && generator.startsWith('memory_') && <label className="vtc-original-editor-enabled">
            <span>内存布局</span><span><input type="checkbox" checked={metadata.zlq_memory_layout === true} disabled={!!state.busy}
              onChange={event => commonPatch({
                metadata: { ...metadata, zlq_memory_layout: event.target.checked },
                ...(event.target.checked ? { format: { ...format, fixed_count: 0, fixed_length: false, fixed_length_bytes: 0, auto_reserve: false } } : {}),
              }, true)}/>
              {generator === 'memory_write' ? 'ZLQ 块式写入' : 'ZLQ E1 下卸'}</span>
          </label>}
          <label className="vtc-original-editor-enabled"><span>启用状态</span><span><input type="checkbox" aria-label="指令启用状态" checked={commandPatch.enabled ?? definition.enabled !== false} onChange={event => basicChanged('enabled', event.target.checked)}/>允许生成和发送此指令</span></label>
          <label className="vtc-original-editor-description">说明<textarea aria-label="指令说明" rows={2} value={commandPatch.description ?? definition.description ?? ''} onChange={event => basicChanged('description', event.target.value)}/></label>
        </div></fieldset>
        <fieldset className="vtc-original-editor-panel vtc-editor-packet"><legend>报文设置</legend><section className="vtc-original-editor-format">
          {preserveLayout ? <label>协议模板<output>{scene ? '动力学场景模板' : '自定义协议'}</output></label> : <>
            <label className="vtc-packet-format-picker">协议模板<select aria-label="协议模板" value={packetFormat}
              disabled={!!state.busy || dedicated} onChange={event => applyPacketAction({ kind: 'format', value: event.target.value })}>
              {!templateFields && <option value="custom">自定义协议</option>}
              <option value="tw2">TW2 标准模板</option><option value="zlq">ZLQ 标准模板</option>
            </select></label>
            {!free && <div className="vtc-layout-controls" role="group" aria-label="报文编辑">
              <button type="button" aria-pressed={section === 'header'} onClick={() => setSection('header')}>帧头{missingHeader ? ' · 待填 ' + missingHeader : ''}</button>
              <button type="button" aria-pressed={section === 'checksum'} onClick={() => setSection('checksum')}>校验和</button>
              <button type="button" aria-pressed={section === 'fill'} onClick={() => setSection('fill')}>填充</button>
            </div>}
            {!free && <div className="vtc-packet-section" hidden={section !== 'header'}>
              {packetFormat === 'zlq' ? <>
                <ZlqCommonInputs rows={zlqCommonRows} state={state} controller={controller}/>
                <details className="vtc-zlq-advanced">
                  <summary>固定包头</summary>
                  <ZlqFixedInputs rows={zlqFixedRows} controller={controller} state={state}/>
                  <button type="button" title="替换 ZLQ 头、填充字节和校验设置，保留业务字段" disabled={!!state.busy}
                    onClick={() => applyPacketAction({ kind: 'defaults' })}>恢复默认头尾</button>
                </details>
              </> : <>
                <label className="vtc-original-editor-enabled"><span>标准帧头</span><span><input type="checkbox"
                  aria-label="生成标准指令头" checked={format.include_header !== false} disabled={!!state.busy}
                  onChange={event => setTw2Header(event.target.checked)}/>启用</span></label>
                {format.include_header !== false && [['packet_id','包识别',4],['packet_control','包序列控制',4],['packet_type','块类型',2]].map(([key,name,length]) =>
                  <label key={key} title={Number(length) / 2 + ' 字节 HEX'}>{name}<input aria-label={String(name)} value={format[key] ?? ''}
                    placeholder={'0'.repeat(Number(length))} disabled={!!state.busy} onChange={event => setFormat({ [key]: event.target.value.toUpperCase() })}/></label>)}
              </>}
            </div>}
            {!free && <div className="vtc-packet-section" hidden={section !== 'checksum'}>
              {packetFormat === 'zlq' ? zlqChecksumRow && <>
                <label>包尾校验<select aria-label="zlq校验算法" value={zlqChecksum.algorithm ?? 'unconfigured'} disabled={!!state.busy}
                  onChange={event => updateZlqChecksum({ algorithm: event.target.value, ...(event.target.value === 'ck1_ck2' ? { byte_order: 'big' } : {}) })}>
                  <option value="unconfigured">未配置（不可发送）</option>
                  <option value="sum">16 位字节和</option><option value="ck1_ck2">CK1/CK2</option>
                </select></label>
                <label>校验起点<select aria-label="zlq校验起点" value={zlqChecksum.start_field ?? 'packet[0]'}
                  disabled={!!state.busy || zlqChecksum.algorithm === 'unconfigured'} onChange={event => updateZlqChecksum({ start_field: event.target.value })}>
                  <option value="packet[0]">包首 · 0</option><option value="packet[6]">副导头 · 6</option>
                </select></label>
                {zlqChecksum.algorithm === 'sum' && <label>结果端序<select aria-label="zlq校验端序" disabled={!!state.busy}
                  value={zlqChecksum.byte_order ?? 'big'} onChange={event => updateZlqChecksum({ byte_order: event.target.value })}>
                  <option value="big">大端</option><option value="little">小端</option>
                </select></label>}
              </> : <>
                <label>包尾校验<select aria-label="TW2 包尾校验" value={format.include_header === false ? '4' : '1'}
                  disabled={!!state.busy} onChange={event => setTw2Header(event.target.value === '1')}>
                  <option value="1">标准帧头 · 1 字节</option><option value="4">无帧头 · 4 字节</option>
                </select></label>
                <label>校验起点<output>{format.include_header === false ? '数据区首字节' : '块类型 · 6'}</output></label>
              </>}
            </div>}
            <div className="vtc-packet-section" hidden={!free && section !== 'fill'}>
              {generator === 'memory_write' && !metadata.zlq_memory_layout ?
                <label>固定单元数<input type="number" min="0" value={format.fixed_count ?? 0} disabled={!!state.busy}
                  onChange={event => setFormat({ fixed_count: Number(event.target.value), fixed_length: Number(event.target.value) > 0 })}/></label> :
                <label>填充规则<select aria-label="填充规则" value={padding} disabled={!!state.busy} onChange={event => setPadding(event.target.value)}>
                  <option value="none">不填充</option>
                  {packetFormat === 'zlq' && <option value="even">奇数补偶</option>}
                  {!metadata.zlq_memory_layout && <option value="fixed">固定总长</option>}
                  {(packetFormat === 'tw2' || format.auto_reserve) && <option value="reserve">偶数补 AA</option>}
                </select></label>}
              {padding === 'fixed' && generator !== 'memory_write' && <label>总长（B）<input type="number" min={minLength}
                max={packetFormat === 'zlq' ? 65542 : 65535} disabled={!!state.busy} value={format.fixed_length_bytes ?? minLength}
                onChange={event => setFormat({ fixed_length_bytes: Number(event.target.value) })}/></label>}
              {(padding === 'fixed' || padding === 'even') && <label>填充 HEX<input maxLength={2} disabled={!!state.busy}
                value={format.fill_byte ?? '00'} onChange={event => setFormat({ fill_byte: event.target.value.toUpperCase() })}/></label>}
            </div>
          </>}
        </section></fieldset>
      </div>
    </section>
    <div className="vtc-original-editor-splitter" style={{display: metaOpen ? undefined : 'none'}} role="separator" aria-orientation="horizontal" aria-label="调整上部信息与参数表比例" tabIndex={0} onPointerDown={startDrag} onPointerMove={moveDrag} onPointerUp={() => { drag.current = null; }} onPointerCancel={() => { drag.current = null; }} onKeyDown={event => { if (!['ArrowUp', 'ArrowDown'].includes(event.key)) return; event.preventDefault(); const height = Math.max(90, Math.min(465, (meta.current?.getBoundingClientRect().height ?? metaHeight ?? 272) + (event.key === 'ArrowDown' ? 12 : -12))); setMetaHeight(height); controller.scrollPositions.set(`${state.modelId}:${state.commandId}:meta-height`, height); }}><span/></div>
    {scene ? <SceneTemplateFields key={JSON.stringify([state.modelId, state.protocol?.resourceId, state.commandId])}
      controller={controller} state={state}/> : blockLayout || dedicated ? <div className="vtc-original-editor-table-shell">
      <div className="vtc-original-editor-table-tools"><strong>业务数据</strong></div>
      <div className="vtc-original-editor-empty">{blockLayout
        ? '每个变量生成一个内存块。按块数、地址、长度和数据编码，每包最多 255 块。'
        : generator === 'telemetry_replacement'
        ? '在指令生成页选择固件变量或填写替换条目，按顺序编码地址、长度和偏移。'
        : '在指令生成页从参数总表选择条目，按选择顺序写入参数编码和值。'}</div>
    </div> : <div className="vtc-original-editor-table-shell">
      <div className="vtc-original-editor-table-tools"><strong>业务参数（{payloadCount}）</strong><div role="toolbar" aria-label="参数操作"><button disabled={!!state.busy || templateFields} onClick={() => addField()}>添加参数</button><button disabled={!!state.busy || !selected || selectedProtected} onClick={() => selected && addField(controller.currentField(selected))}>复制参数</button><button disabled={!!state.busy || !selected || selectedProtected} onClick={() => selected && removeField(selected)}>删除参数</button></div></div>
      <div className="vtc-original-editor-table-scroll" ref={table} onCopyCapture={event => {
        const target = event.target as HTMLElement;
        if (target instanceof HTMLInputElement && target.selectionStart !== target.selectionEnd) return;
        const cell = target.closest('td'); if (!cell || !event.clipboardData) return;
        const cellInput = cell.querySelector('input:not([type=checkbox]),select');
        const value = cellInput instanceof HTMLInputElement || cellInput instanceof HTMLSelectElement ? cellInput.value : cell.innerText.trim();
        if (!value) return;
        event.preventDefault(); event.clipboardData.setData('text/plain', value);
      }} onScroll={event => { const element = event.currentTarget; controller.scrollPositions.set(`${state.modelId}:${state.commandId}:edit`, element.scrollTop); if (element.scrollHeight - element.scrollTop - element.clientHeight < 120 && state.nextFieldOffset !== undefined) void controller.loadFields(); }}>
        <table className="vtc-original-editor-table"><TableHead name="protocol-fields" titles={['参数名称 *', '数据类型', control ? '预设初值' : '输入数据', '字节序', '输出值／工程值', '单位', '必填', '备注']}
          bases={[150,110,145,92,145,72,54,200]} minimum={[100,86,106,74,95,54,48,100]} grow={[2,0,1,0,1,0,0,3]}/>
          <tbody>{rows.map(row => { const field = controller.currentField(row), fieldType = resolvedEditorType(field), editor = specialKind(fieldType), fixed = String(field.input_mode ?? field.inputMode ?? 'parameter').toLowerCase() === 'fixed', memoryTemplate = templateFields, index = row.index, packetRole = String(field.packet_role ?? ''), reservedPacketField = packetFormat === 'zlq' && !!packetRole;
            const automaticPacketField = reservedPacketField && field.packet_field_automatic === true;
            return <tr key={row.fieldId} data-field-index={index} className={state.highlightedField === index ? 'is-selected' : ''} onClick={() => controller.patch({ highlightedField: index })} onContextMenu={event => { event.preventDefault(); controller.patch({ highlightedField: index }); setRowMenu({ index, x: event.clientX, y: event.clientY }); }} onKeyDown={event => { if (event.ctrlKey && event.key === 'ArrowUp') { event.preventDefault(); swapRows(rows.findIndex(item => item.index === index), rows.findIndex(item => item.index === index) - 1); } if (event.ctrlKey && event.key === 'ArrowDown') { event.preventDefault(); swapRows(rows.findIndex(item => item.index === index), rows.findIndex(item => item.index === index) + 1); } }}>
              <td className="vtc-payload-name">{packetPosition(field) && <span title="复用头尾时一并复制">{packetPosition(field) === 'prefix' ? '前缀' : '后缀'}</span>}{reservedPacketField ? <span className="vtc-packet-role-label" title={`Native role: ${packetRole}`}>{packetRoleLabel(field)}</span> : <input aria-label={`参数名称 ${index + 1}`} value={field.name ?? ''} disabled={!!state.busy || memoryTemplate} onChange={event => changeRow(row, { name: event.target.value })}/>}</td>
              <td><select aria-label={`数据类型 ${index + 1}`} value={fieldType} disabled={!!state.busy || memoryTemplate || reservedPacketField} onChange={event => selectFieldType(row, event.target.value)}>{!inputTypes.includes(fieldType) && <option value={fieldType}>{fieldType}</option>}{inputTypes.map(type => <option value={type} key={type}>{type}</option>)}</select></td>
              <td>{automaticPacketField ? <span className="vtc-original-editor-input-placeholder">自动计算</span> : editor ? <button type="button" title={editor === 'bits' ? field.bit_items?.map(bitLabel).join('，') || '尚未配置位域' : undefined} disabled={!!state.busy || memoryTemplate || reservedPacketField} onClick={() => openFieldEditor(row, editor)}>{{ lookup: '编辑对查值…', combination: '编辑指令组合…', bits: '编辑位定义…', checksum: '配置校验和…', length: '配置自动长度…' }[editor]}</button> : fixed ? <input aria-label={`固定值 ${index + 1}`} value={displayValue(fixedValue(field))} disabled={!!state.busy || memoryTemplate} onChange={event => event.target.value === '' ? controller.editField(index, {}, ['fixed_value', 'fixedValue']) : changeRow(row, { fixed_value: event.target.value })}/> : control && field.metadata?.xlsx_initial_value != null && field.default_value == null ?
                <input aria-label={`预设初值 ${index + 1}`} value={field.metadata.xlsx_initial_value} disabled={!!state.busy}
                  onChange={event => changeRow(row, { metadata: { ...field.metadata, xlsx_initial_value: event.target.value } })}/>
                : <span className="vtc-original-editor-input-placeholder" title="本次输入在指令生成页填写">—</span>}</td>
              <td>{editor === 'checksum' || editor === 'length' || reservedPacketField ? <span>{fieldEndian(field) === 'little' ? '小端' : '大端'}</span> : <select aria-label={`字节序 ${index + 1}`} value={fieldEndian(field)} disabled={!!state.busy || memoryTemplate} onChange={event => changeRow(row, { byte_order: event.target.value })}><option value="big">大端</option><option value="little">小端</option></select>}</td>
              <td title={`比例：${field.scale ?? 1}；偏移：${field.offset ?? 0}`}>{automaticPacketField ? <span>自动计算</span> : (editor === 'lookup' || editor === 'bits') && !reservedPacketField ? <select aria-label={`输出类型 ${index + 1}`} value={resolvedWireType(field)} disabled={!!state.busy || memoryTemplate} onChange={event => changeWireType(row, event.target.value)}>{numericTypes.filter(type => editor !== 'bits' || type.startsWith('uint') || type === resolvedWireType(field)).map(type => <option key={type}>{type}</option>)}</select> : fixed ? <span className="vtc-fixed-output" title={displayValue(field.output_value ?? fixedValue(field))}>{displayValue(field.output_value ?? fixedValue(field))}</span> : resolvedWireType(field)}</td>
              <td><input aria-label={`单位 ${index + 1}`} value={field.unit ?? ''} disabled={!!state.busy || memoryTemplate || reservedPacketField} onChange={event => changeRow(row, { unit: event.target.value })}/></td>
              <td><input type="checkbox" aria-label={`必填 ${index + 1}`} checked={field.required !== false} disabled={!!state.busy || memoryTemplate || reservedPacketField} onChange={event => changeRow(row, { required: event.target.checked })}/></td>
              <td><div className="vtc-original-editor-remark"><input aria-label={`备注 ${index + 1}`} value={field.remark ?? field.description ?? ''} disabled={!!state.busy || memoryTemplate || reservedPacketField} onChange={event => changeRow(row, { remark: event.target.value })}/><button aria-label={`更多字段设置 ${index + 1}`} disabled={!!state.busy || memoryTemplate || reservedPacketField} onClick={() => openFieldEditor(row, 'advanced')}>⋯</button></div></td>
            </tr>;
          })}</tbody></table>
        {state.nextFieldOffset !== undefined && <button className="vtc-original-editor-more" onClick={() => void controller.loadFields()}>继续加载字段</button>}
        {!rows.length && <div className="vtc-original-editor-empty">当前指令没有参数。</div>}
        {rowMenu && <div className="vtc-original-editor-context" role="menu" style={{ left: rowMenu.x, top: rowMenu.y }} onMouseLeave={() => setRowMenu(null)}><button role="menuitem" disabled={templateFields} onClick={() => contextAction('new')}>新增参数</button><button role="menuitem" disabled={!selected || selectedProtected} onClick={() => contextAction('copy')}>复制参数</button><button role="menuitem" disabled={!selected || selectedProtected || !!state.fieldQuery || rows.findIndex(row => row.index === rowMenu.index) <= 0} onClick={() => contextAction('up')}>上移</button><button role="menuitem" disabled={!selected || selectedProtected || !!state.fieldQuery || rows.findIndex(row => row.index === rowMenu.index) >= rows.length - 1} onClick={() => contextAction('down')}>下移</button>{selected && !templateFields && controller.currentField(selected).input_mode === 'fixed' && <>
          {packetPosition(controller.currentField(selected)) ? <button role="menuitem" onClick={() => shareFixed()}>取消共享</button> : <>
            <button role="menuitem" onClick={() => shareFixed('prefix')}>复用为固定前缀</button>
            <button role="menuitem" onClick={() => shareFixed('suffix')}>复用为固定后缀</button>
          </>}
        </>}<button role="menuitem" disabled={!selected || selectedProtected} className="is-danger" onClick={() => contextAction('delete')}>删除参数</button></div>}
      </div>
    </div>}
    {state.error && <div className="vtc-original-editor-error" role="alert">{validationError}</div>}
    <footer className="vtc-original-editor-footer"><span>{scene ?
      <span className="vtc-scene-template-note">{hasDraft ? '未保存修改 · ' : ''}{groupSize > 1 ? '初值仅限当前场景，单位和备注由 ' + groupSize + ' 条实例共用' : ''}</span> : state.canSyncPresetFields ?
      <label className="vtc-field-sync" title="只同步已有字段的定义，保留各预设的初值、编号和名称">
        <input type="checkbox" checked={!!state.syncPresetFields} disabled={!!state.busy}
          onChange={event => controller.patch({ syncPresetFields: event.target.checked })}/>
        {state.syncPresetFields ? '同步模板字段到其余 ' + (groupSize - 1) + ' 条实例，保留各自初值' : '仅修改当前实例，保存后另分一个模板'}
      </label> : hasDraft ? '未保存修改' : ''}</span><div><button disabled={!hasDraft || !!state.busy} onClick={() => setConfirmDiscard(true)}>放弃修改</button><button className="vtc-primary" disabled={!hasDraft || !!state.busy} onClick={() => void controller.saveProtocol()}>保存协议库</button></div></footer>
    {confirmGenerator && <div className="vtc-original-editor-confirm-backdrop" role="presentation">
      <section className="vtc-original-editor-confirm" role="alertdialog" aria-modal="true" aria-labelledby="vtc-generator-heading">
        <h2 id="vtc-generator-heading">切换生成器？</h2>
        <p>将用新生成器的字段替换当前 {payloadCount} 项业务参数，重置定长设置。{confirmGenerator === 'parameter_injection' && '参数注入使用 ZLQ 包头，参数在生成页从总表选择。'}{confirmGenerator === 'telemetry_replacement' && '遥测替换使用 ZLQ 包头，在生成页填写替换条目。'}</p>
        <div><button autoFocus onClick={() => setConfirmGenerator('')}>取消</button>
          <button disabled={!!state.busy} onClick={() => { applyPacketAction({ kind: 'generator', value: confirmGenerator }); setConfirmGenerator(''); }}>切换并替换</button>
        </div>
      </section>
    </div>}
    {confirmDiscard && <div className="vtc-original-editor-confirm-backdrop" role="presentation"><section className="vtc-original-editor-confirm" role="alertdialog" aria-modal="true" aria-labelledby="vtc-discard-heading"><h2 id="vtc-discard-heading">放弃协议定义修改？</h2><p>将恢复此协议库上次加载或保存的整库定义，包括指令字段、分类和包格式。生成页最近输入保留。</p><div><button onClick={() => setConfirmDiscard(false)}>继续编辑</button><button className="vtc-danger" onClick={() => { setConfirmDiscard(false); void controller.discardDefinitionChanges(); }}>放弃修改</button></div></section></div>}
  </div>;
}
