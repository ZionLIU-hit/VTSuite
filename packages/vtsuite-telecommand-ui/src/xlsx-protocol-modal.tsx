import { TableHead } from './catalog-head.js';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import type ExcelJS from 'exceljs';
import { Frame } from './modal-frame.js';
import type { TelecommandController } from './controller.js';
import type { CommandDefinition } from './protocol-draft.js';
import { useTc } from './components.js';
import { ZlqHeaderInput } from './zlq-header-input.js';
import { packetRoleLabel } from './workspace-actions.js';
import { columnNames, headerInitial, importProtocolDraft, inspectHeader, keys, mapProtocolSheet,
  openProtocolWorkbook, xlsxPacketChoices, xlsxPacketSource, type ColumnKey, type ColumnMap, type HeaderOverrides } from './xlsx-protocol.js';
import styles from './xlsx-protocol.css';

const message = (err: unknown) => err instanceof Error ? err.message : String(err);
const mappingKeys: ColumnKey[] = ['name', 'type', 'initial', 'order', 'output', 'unit', 'required', 'remark', 'fixed', 'options'];
const roleNames = ['service_type', 'service_subtype', 'destination_address'];

export function XlsxProtocolModal({ controller }: { controller: TelecommandController }) {
  const state = useTc(controller), draft = state.protocolDraft;
  const storageKey = JSON.stringify(['vtc.xlsx.header', state.modelId, draft?.resourceId]);
  const library = useMemo(() => {
    let recent = '';
    try { recent = localStorage.getItem(storageKey) ?? ''; } catch { /* Optional in desktop WebViews. */ }
    try {
      const commands = draft ? controller.snapshotForExport().commands : [];
      const current = state.commandPatch.command_id ?? state.commandId;
      return { commands, ...xlsxPacketChoices(commands, current, recent), issue: '' };
    } catch (err) { return { commands: [], choices: [], selected: '', issue: message(err) }; }
  }, [controller, draft, storageKey, state.commandId, state.commandPatch, state.edits]);
  const [reference, setReference] = useState(library.selected);
  // Blank uses its own native template, without copying a ZLQ envelope or any scene defaults.
  const [blankReference] = useState(() => '@blank-' + crypto.randomUUID());
  const [blank, setBlank] = useState<CommandDefinition>();
  const source = reference === blankReference ? blank : library.choices.find(c => c.command_id === reference);
  const [template, setTemplate] = useState<CommandDefinition>();
  const [changes, setChanges] = useState<HeaderOverrides>({});
  const [file, setFile] = useState(''), [sheets, setSheets] = useState<ExcelJS.Worksheet[]>([]), [sheetIndex, setSheetIndex] = useState(0);
  const [header, setHeader] = useState<number>(), [override, setOverride] = useState<ColumnMap>();
  const [prefix, setPrefix] = useState(''), [name, setName] = useState(''), [commandId, setCommandId] = useState('');
  const [category, setCategory] = useState(String(state.definition?.category || '未分类'));
  const [busy, setBusy] = useState(''), [error, setError] = useState('');
  const picker = useRef<HTMLInputElement>(null), active = useRef(true);
  useEffect(() => { active.current = true; return () => { active.current = false; }; }, []);
  const sheet = sheets[sheetIndex];
  const inspected = useMemo(() => {
    if (!sheet) return;
    try { return { ...inspectHeader(sheet, header), issue: '' }; }
    catch (err) { return { issue: message(err), mapping: {}, columns: [], headers: [], moreHeaders: true, header: 0 }; }
  }, [header, sheet]);
  const selectHeader = (index: number) => {
    setHeader(index || undefined); setOverride(undefined); setError('');
  };
  const mapping: ColumnMap | undefined = override ?? inspected?.mapping;
  const review = useMemo(() => {
    if (!sheet || !mapping || !inspected || inspected.issue) return;
    try { return mapProtocolSheet(sheet, file, inspected.header, mapping, prefix); }
    catch (err) { return { fields: [], issues: [message(err)] }; }
  }, [sheet, file, mapping, inspected, prefix]);
  const packet = useMemo(() => template && xlsxPacketSource(template, source), [template, source]);
  const fields: Record<string, any>[] = packet?.parameters ?? [];
  const conflict = draft?.commands.some(c => c.command_id.toLowerCase() === commandId.trim().toLowerCase());
  const missing = reference && !source;
  const issue = library.issue || error || (missing && '当前报文配置已变化，请重新选择。')
    || (conflict && '指令 ID 已存在，请换一个 ID。') || inspected?.issue;
  const disabled = !draft || !template || !!busy || !!state.busy || !review?.fields.length || !!review.issues.length ||
    !name.trim() || !commandId.trim() || !!conflict || !!library.issue || !!missing || Object.values(changes).includes('');
  const load = async (selection: File) => {
    setSheets([]); setFile(selection.name); setError(''); setBusy('正在读取工作簿…');
    setHeader(undefined); setOverride(undefined); setPrefix('');
    try {
      if (!/\.xlsx$/i.test(selection.name) || /^~\$/.test(selection.name)) throw new Error('请选择原始 XLSX 工作簿。');
      const [book, result, custom] = await Promise.all([openProtocolWorkbook(selection),
        controller.api('tc.protocol.template', { generatorType: 'normal', packetFormat: 'zlq' }, state.modelId),
        controller.api('tc.protocol.template', { generatorType: 'normal', packetFormat: 'custom' }, state.modelId)]);
      if (!active.current) return;
      const first = book.findIndex(s => {
        try { const m = inspectHeader(s).mapping; return !!m.name && !!m.type; }
        catch { return false; }
      });
      xlsxPacketSource(result.definition); // Require a complete native header before rendering.
      setBlank(custom.definition?.packet_format === 'custom' ? { ...custom.definition, command_id: '' } : undefined);
      setTemplate(result.definition); setSheetIndex(Math.max(0, first)); setSheets(book);
      setName(selection.name.replace(/\.xlsx$/i, ''));
      setCommandId('TC_' + crypto.randomUUID().replace(/-/g, '').slice(0, 12).toUpperCase());
    } catch (err) { if (active.current) setError(message(err)); }
    finally { if (active.current) setBusy(''); }
  };
  const submit = async () => {
    if (disabled || !template || !review || !draft) return;
    setError(''); setBusy('正在准备协议草稿…');
    try {
      const latest = controller.getSnapshot();
      if (latest.modelId !== state.modelId || latest.protocolDraft !== draft || latest.modal?.kind !== 'xlsx-protocol')
        throw new Error('当前型号或协议库已变化，请重新核对。');
      const definition = importProtocolDraft(template, review.fields, commandId, name, category, source, changes, library.commands);
      await controller.createCommand(definition);
      const current = controller.getSnapshot();
      if (current.modelId === state.modelId && current.protocolDraft?.resourceId === draft.resourceId &&
          current.commandId === definition.command_id && !current.modal) {
        try { localStorage.setItem(storageKey, definition.command_id); } catch { /* Optional. */ }
      }
    } catch (err) { if (active.current) setError(message(err)); }
    finally { if (active.current) setBusy(''); }
  };
  return <Frame title="导入遥控协议（XLSX）" className="vtc-xlsx" controller={controller} wide={!!sheet} footer={<>
    <span role="status">{busy || (review ? '已映射 ' + review.fields.length + ' 个字段' + (review.issues.length ? ' · ' + review.issues.length + ' 个错误' : '') : '')}</span>
    <button onClick={() => controller.patch({ modal: null })}>取消</button>
    {sheet && <button className="vtc-primary" disabled={disabled} onClick={() => void submit()}>加入草稿</button>}
  </>}>
    <style>{styles}</style>
    {!draft && <p role="alert" className="vtc-form-error">请先打开一个协议库。</p>}
    <div className="vtc-xlsx-source">
      <input type="file" hidden aria-label="工作簿" ref={picker} accept=".xlsx" disabled={!draft || !!busy} onChange={e => {
        const selected = e.currentTarget.files?.[0]; e.currentTarget.value = '';
        if (selected) void load(selected);
      }}/>
      <button onClick={() => picker.current?.click()} disabled={!draft || !!busy}>{file ? '重新选择…' : '选择 XLSX 文件…'}</button>
      <span title={file}>{file}</span>
      {sheet && inspected && <>
        <label>工作表<select value={sheetIndex} onChange={e => {
          setSheetIndex(Number(e.target.value)); setHeader(undefined); setOverride(undefined); setError('');
        }}>{sheets.map((s, index) => <option key={s.id} value={index}>{s.name}</option>)}</select></label>
        <label>表头行{inspected.moreHeaders ? <>
          <input type="number" list="vtc-xlsx-header" min={1} max={sheet.rowCount} value={header ?? (inspected.header || '')}
            onChange={e => selectHeader(Number(e.target.value))}/>
          <datalist id="vtc-xlsx-header">{inspected.headers.map(h => <option key={h.index} value={h.index}>{h.caption}</option>)}</datalist>
        </> : <select value={header ?? inspected.header} onChange={e => selectHeader(Number(e.target.value))}>
          {inspected.headers.map(h => <option key={h.index} value={h.index}>{h.index}　{h.caption}</option>)}
        </select>}</label>
      </>}
    </div>
    {sheet && inspected && mapping && packet && <fieldset disabled={!!busy} onChange={() => setError('')}>
      <div className="vtc-xlsx-id">
        <label>指令名称<input value={name} onChange={e => setName(e.target.value)}/></label>
        <label>指令 ID<input value={commandId} onChange={e => setCommandId(e.target.value)}/></label>
        <label>分类<input value={category} onChange={e => setCategory(e.target.value)}/></label>
      </div>
      <div className="vtc-xlsx-row">
        <label>报文配置<select value={reference} onChange={e => { setReference(e.target.value); setChanges({}); }}>
          {missing && <option value={reference} disabled>原配置已失效</option>}
          {library.choices.map(c => <option key={c.command_id} value={c.command_id}>{c.packet_format === 'zlq' ? 'ZLQ' : c.packet_format === 'custom' ? '自定义' : 'TW2'} · {c.name}（{c.command_id}）</option>)}
          {blank && <option value={blankReference}>空白协议</option>}
          <option value="">ZLQ（插件默认配置）</option>
        </select></label>
        <label>补充前置固定 HEX<input value={prefix} placeholder="可选" onChange={e => setPrefix(e.target.value)}/></label>
      </div>
      {packet.packet_format === 'zlq' && <div className="vtc-xlsx-headers" key={reference}>
        {roleNames.map(role => {
          const field = fields.find(f => f.packet_role === role);
          return field && <div key={role}><span>{packetRoleLabel(field)}</span>
            <ZlqHeaderInput editDefinition field={field} value={changes[role] ?? headerInitial(field)} commands={library.commands}
              label={packetRoleLabel(field)} onChange={value => setChanges(prev => ({ ...prev, [role]: value }))}/>
          </div>;
        })}
      </div>}
      {!inspected.issue && <details key={sheet.name + inspected.header} open={!inspected.mapping.name || !inspected.mapping.type || undefined}>
        <summary>字段映射 · {keys.filter(k => mapping[k]).length} 列</summary>
        <div className="vtc-xlsx-map">
          {mappingKeys.map(key => <label key={key}>{columnNames[key][0]}{key === 'name' || key === 'type' ? ' *' : ''}
            <select value={mapping[key] ?? ''} onChange={e => setOverride({ ...mapping, [key]: Number(e.target.value) || undefined })}>
              <option value="">不导入</option>
              {inspected.columns.map(column => <option key={column.index} value={column.index}>{column.index} · {column.title}</option>)}
            </select></label>)}
        </div>
      </details>}
      {!!review?.issues.length && <div role="alert" className="vtc-form-error vtc-xlsx-issues">
        {review.issues.map((item, i) => <div key={i}>{item}</div>)}
      </div>}
      {!!review?.fields.length && <div className="vtc-xlsx-scroll"><table>
        <TableHead name="xlsx-review" titles={['名称','类型','输入/固定值','字节序','输出值/工程值','单位','必填','备注','来源行']} bases={[160,96,124,85,143,73,56,155,76]} minimum={[88,72,92,64,110,51,48,90,60]}/>
        <tbody>{review.fields.map(f => <tr key={f.name}>
          <td>{f.name}</td><td>{f.input_type === '对查值' ? '对查值 · ' + f.output_type : f.input_type}</td>
          <td>{f.fixed_value ?? f.input_value}</td><td>{f.byte_order === 'little' ? '小端' : '大端'}</td>
          <td>{f.output_value}</td><td>{f.unit}</td><td>{f.required ? '是' : '否'}</td><td>{f.remark}</td>
          <td>{f.metadata?.source_row ?? '前置'}</td>
        </tr>)}</tbody>
      </table></div>}
    </fieldset>}
    {issue && <p role="alert" className="vtc-form-error">{issue}</p>}
  </Frame>;
}
