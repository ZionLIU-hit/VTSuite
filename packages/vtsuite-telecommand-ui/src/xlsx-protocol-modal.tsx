import React, { useEffect, useMemo, useRef, useState } from 'react';
import type ExcelJS from 'exceljs';
import { Frame } from './modal-frame.js';
import type { TelecommandController } from './controller.js';
import { useTc } from './components.js';
import { columnNames, importProtocolDraft, inspectHeader, keys, mapProtocolSheet, openProtocolWorkbook, type ColumnMap } from './xlsx-protocol.js';

const grid: React.CSSProperties = { display: 'grid', gridTemplateColumns: 'repeat(auto-fit,minmax(145px, 1fr))', gap: '0 10px' };
const message = (err: unknown) => err instanceof Error ? err.message : String(err);

export function XlsxProtocolModal({ controller }: { controller: TelecommandController }) {
  const state = useTc(controller), draft = state.protocolDraft;
  const [file, setFile] = useState(''), [sheets, setSheets] = useState<ExcelJS.Worksheet[]>([]), [sheetIndex, setSheetIndex] = useState(0);
  const [header, setHeader] = useState<string>(), [override, setOverride] = useState<ColumnMap>();
  const [prefix, setPrefix] = useState(''), [name, setName] = useState(''), [commandId, setCommandId] = useState('');
  const [category, setCategory] = useState(String(state.definition?.category || '未分类'));
  const [reference, setReference] = useState(state.definition?.packet_format === 'zlq' ? state.commandId : '');
  const [busy, setBusy] = useState(''), [error, setError] = useState('');
  const active = useRef(true);
  useEffect(() => { active.current = true; return () => { active.current = false; }; }, []);
  const sheet = sheets[sheetIndex];
  const inspected = useMemo(() => {
    if (!sheet) return;
    try { return { ...inspectHeader(sheet, header ? Number(header) : undefined), issue: '' }; }
    catch (err) { return { issue: message(err), mapping: {}, columns: [], header: 0 }; }
  }, [header, sheet]);
  const mapping: ColumnMap | undefined = override ?? inspected?.mapping;
  const review = useMemo(() => {
    if (!sheet || !mapping || !inspected || inspected.issue) return;
    try { return mapProtocolSheet(sheet, file, inspected.header, mapping, prefix); }
    catch (err) { return { fields: [], issues: [message(err)] }; }
  }, [sheet, file, mapping, inspected, prefix]);
  const conflict = draft?.commands.some(c => c.command_id.toLowerCase() === commandId.trim().toLowerCase());
  const disabled = !draft || !!busy || !!state.busy || !review?.fields.length || !!review.issues.length ||
    !name.trim() || !commandId.trim() || !!conflict;
  const load = async (selection: File) => {
    setSheets([]); setFile(selection.name); setError(''); setBusy('正在读取工作簿…');
    setSheetIndex(0); setHeader(undefined); setOverride(undefined); setPrefix('');
    try {
      if (!/\.xlsx$/i.test(selection.name) || /^~\$/.test(selection.name)) throw new Error('请选择原始 XLSX 工作簿。');
      const book = await openProtocolWorkbook(selection);
      if (!active.current) return;
      setSheets(book); setName(selection.name.replace(/\.xlsx$/i, ''));
      setCommandId('ZLQ_' + crypto.randomUUID().replace(/-/g, '').slice(0, 12).toUpperCase());
    } catch (err) { if (active.current) setError(message(err)); }
    finally { if (active.current) setBusy(''); }
  };
  const submit = async () => {
    if (disabled || !review || !draft) return;
    setError(''); setBusy('正在准备协议草稿…');
    try {
      const result = await controller.api('tc.protocol.template', { generatorType: 'normal', packetFormat: 'zlq' }, state.modelId);
      if (!active.current) return;
      const latest = controller.getSnapshot();
      if (latest.modelId !== state.modelId || latest.protocolDraft !== draft || latest.modal?.kind !== 'xlsx-protocol') {
        throw new Error('当前型号或协议库已变化，请重新核对。');
      }
      const source = reference ? controller.snapshotForExport().commands.find(c => c.command_id === reference) : undefined;
      if (reference && !source) throw new Error('原报文配置已变化，请重新选择。');
      const definition = importProtocolDraft(result.definition, review.fields, commandId, name, category, source);
      await controller.createCommand(definition);
    } catch (err) { if (active.current) setError(message(err)); }
    finally { if (active.current) setBusy(''); }
  };
  return <Frame title="导入遥控协议（XLSX）" controller={controller} wide footer={<>
    <span style={{ marginRight: 'auto', color: 'var(--tc-muted)' }}>{busy || '新增普通 ZLQ 指令，保存协议库后生效'}</span>
    <button onClick={() => controller.patch({ modal: null })}>取消</button>
    <button className="vtc-primary" disabled={disabled} onClick={() => void submit()}>加入草稿</button>
  </>}>
    {!draft && <p role="alert" className="vtc-form-error">请先打开一个协议库。</p>}
    <label>工作簿<input type="file" accept=".xlsx" disabled={!draft || !!busy} onChange={e => {
      const selected = e.currentTarget.files?.[0]; e.currentTarget.value = '';
      if (selected) void load(selected);
    }}/></label>
    {sheet && inspected && mapping && <fieldset disabled={!!busy} style={{ border: 0, margin: 0, padding: 0, minWidth: 0 }} onChange={() => setError('')}>
      <div className="vtc-form-grid" style={grid}>
        <label>工作表<select value={sheetIndex} onChange={e => { setSheetIndex(Number(e.target.value)); setHeader(undefined); setOverride(undefined); }}>
          {sheets.map((s, index) => <option key={s.id} value={index}>{s.name}</option>)}</select></label>
        <label>表头行<input type="number" min={1} max={sheet.rowCount} placeholder="自动检测" value={header ?? (inspected.header || '')}
          onChange={e => { setHeader(e.target.value); setOverride(undefined); }}/></label>
        <label>沿用报文配置<select value={reference} onChange={e => setReference(e.target.value)}>
          <option value="">ZLQ 默认头 · CK1/CK2</option>
          {draft?.commands.filter(c => c.packet_format === 'zlq').map(c => <option key={c.command_id} value={c.command_id}>{c.name} · {c.command_id}</option>)}
        </select></label>
        <label>补充前置固定 HEX<input value={prefix} placeholder="可选" onChange={e => setPrefix(e.target.value)}/></label>
      </div>
      <div className="vtc-form-grid" style={grid}>
        <label>指令 ID<input value={commandId} onChange={e => setCommandId(e.target.value)}/></label>
        <label>名称<input value={name} onChange={e => setName(e.target.value)}/></label>
        <label>分类<input value={category} onChange={e => setCategory(e.target.value)}/></label>
      </div>
      {conflict && <p className="vtc-form-error" role="alert">该指令 ID 已存在，请换一个 ID。</p>}
      {inspected.issue ? <p className="vtc-form-error" role="alert">{inspected.issue}</p> :
      <details key={sheet.name + inspected.header} open={!inspected.mapping.name || !inspected.mapping.type || undefined}>
        <summary>字段映射 · {keys.filter(k => mapping[k]).length} 列</summary>
        <div className="vtc-form-grid" style={grid}>
          {keys.map(key => <label key={key}>{columnNames[key][0]}{key === 'name' || key === 'type' ? ' *' : ''}
            <select value={mapping[key] ?? ''} onChange={e => setOverride({ ...mapping, [key]: Number(e.target.value) || undefined })}>
              <option value="">不导入</option>
              {inspected.columns.map(column => <option key={column.index} value={column.index}>{column.index} · {column.title}</option>)}
            </select></label>)}
        </div>
      </details>}
      {review && <>
        <strong>{file} · {review.fields.length} 个业务字段</strong>
        {!!review.issues.length && <div role="alert" className="vtc-form-error" style={{ maxHeight: 112, overflow: 'auto' }}>
          {review.issues.map((issue, index) => <div key={index}>{issue}</div>)}
        </div>}
        {!!review.fields.length && <div style={{ maxHeight: 230, overflow: 'auto' }}><table className="vtc-form-table" style={{ textAlign: 'left', minWidth: 560 }}>
          <thead><tr>{['来源行', '参数名称', '数据类型', '字节序', '固定值', '初始值', '单位'].map(title =>
            <th key={title} style={{ position: 'sticky', top: 0, background: 'var(--tc-layer)' }}>{title}</th>)}</tr></thead>
          <tbody>{review.fields.map(f => <tr key={f.name}>
            <td>{f.metadata?.source_row ?? '前置'}</td><td>{f.name}</td>
            <td>{f.input_type === '对查值' ? '对查值 · ' + f.output_type : f.input_type}</td>
            <td>{f.byte_order === 'little' ? '小端' : '大端'}</td><td>{f.fixed_value}</td><td>{f.input_value}</td><td>{f.unit}</td>
          </tr>)}</tbody>
        </table></div>}
      </>}
    </fieldset>}
    {error && <p role="alert" className="vtc-form-error">{error}</p>}
  </Frame>;
}
