import React, { useState } from 'react';
import type { Definition } from './controller.js';
export function ConditionEditor({ value, onChange, definitions }: { value?: Definition; onChange(value: Definition): void; definitions: Definition[] }) {
  const condition = value ?? {}, group = condition.kind === 'all' || condition.kind === 'any';
  return <div className="vtm-condition"><div className="vtm-toolbar"><select aria-label="条件组合方式" value={condition.kind ?? 'none'} onChange={e => onChange(e.target.value === 'none' ? {} : e.target.value === 'criterion' ? { kind: 'criterion', telemetryId: definitions[0]?.id ?? '', operator: '=', value: '0' } : { kind: e.target.value, children: [] })}><option value="none">无条件</option><option value="criterion">遥测条件</option><option value="all">全部满足（AND）</option><option value="any">任一满足（OR）</option></select>{group && <button onClick={() => onChange({ ...condition, children: [...(condition.children ?? []), { kind: 'criterion', telemetryId: definitions[0]?.id ?? '', operator: '=', value: '0' }] })}>＋ 条件</button>}</div>
    {condition.kind === 'criterion' && <div className="vtm-toolbar"><select aria-label="条件遥测" value={condition.telemetryId} onChange={e => onChange({ ...condition, telemetryId: e.target.value })}>{definitions.map((d, i) => <option key={d.id + ':' + i} value={d.id}>{d.id} · {d.name}</option>)}</select><select aria-label="比较运算" value={condition.operator ?? '='} onChange={e => onChange({ ...condition, operator: e.target.value })}>{['=', '!=', '>', '>=', '<', '<='].map(op => <option key={op}>{op}</option>)}</select><input aria-label="条件比较值" value={condition.value ?? ''} onChange={e => onChange({ ...condition, value: e.target.value })}/></div>}
    {group && (condition.children ?? []).map((child: Definition, index: number) => <div className="vtm-condition-child" key={index}><ConditionEditor value={child} definitions={definitions} onChange={next => onChange({ ...condition, children: condition.children.map((c: Definition, i: number) => i === index ? next : c) })}/><button onClick={() => onChange({ ...condition, children: condition.children.filter((_: unknown, i: number) => i !== index) })}>删除条件</button></div>)}
  </div>;
}
export function MappingEditor({ title, value, onChange }: { title: string; value?: Definition; onChange(value: Definition): void }) {
  const entries = Object.entries(value ?? {}), [newKey, setNewKey] = useState(''), [newValue, setNewValue] = useState('');
  const addMapping = () => {
    onChange({ ...value, [newKey]: newValue });
    setNewKey('');
    setNewValue('');
  };
  return <fieldset className="vtm-mapping">
    <legend>{title}</legend>
    <div className="vtm-mapping-table">
      <table className="vtm-settings-table">
        <colgroup><col className="vtm-mapping-key"/><col/><col className="vtm-mapping-action"/></colgroup>
        <thead><tr><th>数值</th><th>含义</th><th/></tr></thead>
        <tbody>
          {entries.map(([key, text]) => <tr key={key}>
            <td>{key}</td>
            <td><input aria-label={title + key} value={String(text)} onChange={event => onChange({ ...value, [key]: event.target.value })}/></td>
            <td><button onClick={() => { const next = { ...value }; delete next[key]; onChange(next); }}>删除</button></td>
          </tr>)}
          <tr>
            <td><input type="number" aria-label={title + '新键'} value={newKey} onChange={event => setNewKey(event.target.value)}/></td>
            <td><input aria-label={title + '新文字'} value={newValue} onChange={event => setNewValue(event.target.value)}/></td>
            <td/>
          </tr>
        </tbody>
      </table>
    </div>
    <div className="vtm-mapping-footer"><button disabled={newKey === ''} onClick={addMapping}>添加</button></div>
  </fieldset>;
}
const rawTypes = ['UInt8', 'Int8', 'UInt16', 'Int16', 'UInt32', 'Int32', 'UInt64', 'Int64', 'Float32', 'Float64', 'Boolean', 'Enum', 'FixedPoint', 'BitField', 'UInt8Array', 'Int8Array', 'UInt16Array', 'Int16Array', 'UInt32Array', 'Int32Array', 'Float32Array', 'Float64Array'];

function normalizeFloat32Padding(field: Definition): Definition {
  const next = { ...field };
  const declaredBytes = Number(next.declaredLength ?? 0);
  const bitWidth = Number(next.bitWidth ?? 0);
  const streamBit = Number(next.streamBit ?? 7);
  const scalarFloat32 = next.dataType === 'Float32'
    && Number(next.elementCount ?? 1) === 1
    && !next.isDerived
    && !next.isDerivedBitField
    && !(Number(next.elementLength ?? 0) > 0 && Number(next.elementLength) !== declaredBytes);
  if (!scalarFloat32) {
    delete next.rawFloatPaddingMode;
    return next;
  }

  const width = bitWidth > 0 ? bitWidth : declaredBytes * 8;
  if (width === 32 || width < 1 || width > 32 || streamBit < 0 || streamBit > 7) {
    delete next.rawFloatPaddingMode;
    return next;
  }
  const requiredBytes = Math.max(1, Math.floor((width + 14 - streamBit) / 8));
  if (streamBit === 7 && declaredBytes === 2 && (bitWidth === 0 || width === 16))
    next.rawFloatPaddingMode = 'zero_extend_high_16';
  else if (streamBit === 7 && declaredBytes === 3 && (bitWidth === 0 || width === 24))
    next.rawFloatPaddingMode = 'zero_extend_high_8';
  else if (width < 32 && declaredBytes >= requiredBytes)
    next.rawFloatPaddingMode = 'zero_extend_high_bits';
  else delete next.rawFloatPaddingMode;
  return next;
}

export function FieldSettings({ value, onChange, definitions, packets, focusField }: { value: Definition; onChange(value: Definition): void; definitions: Definition[]; packets: Definition[]; focusField?: string }) {
  const [advanced, setAdvanced] = useState(false);
  const update = (patch: Definition) => onChange(normalizeFloat32Padding({ ...value, ...patch }));
  const textField = (key: string, label: string) => <label>{label}<input autoFocus={focusField === key} value={value[key] ?? ''} onChange={event => update({ [key]: event.target.value })}/></label>;
  const numberField = (key: string, label: string, min: number) => <label>{label}<input autoFocus={focusField === key} type="number" min={min} value={value[key] ?? ''} onChange={event => update({ [key]: event.target.value === '' ? undefined : Number(event.target.value) })}/></label>;
  const startByte = Number(value.streamPosition ?? 0), startBit = Number(value.streamBit ?? 7);
  const wholeByte = !value.bitWidth && startBit === 7;
  const width = Number(value.bitWidth || Number(value.declaredLength ?? 1) * 8);
  const last = startByte * 8 + 7 - startBit + width - 1;
  const endByte = Math.floor(last / 8), endBit = 7 - last % 8;
  const boundPacket = value.packetBindings?.[0]?.packetId ?? value.identity?.packetId;
  const currentPacket = packets.find(packet => packet.id === boundPacket)?.id ?? packets.find(packet => packet.name === value.subsystem)?.id ?? '';
  const array = String(value.dataType ?? '').endsWith('Array');
  return <div className="vtm-detail-grid">
    <fieldset><legend>基本信息</legend><div className="vtm-detail-fields">
      {textField('id','遥测 ID')}{textField('name','名称')}{textField('sourceSymbol','变量名')}
      {packets.length ? <label>分包<select value={currentPacket} onChange={event => {
        const packetId = event.target.value, packet = packets.find(item => item.id === packetId);
        const [first,...rest] = value.packetBindings ?? [];
        update({ subsystem: packet?.name ?? '', packetBindings: packetId ? [{ ...first, packetId }, ...rest] : rest });
      }}><option value="">未绑定</option>{packets.map(packet => <option key={packet.id} value={packet.id}>{packet.name ?? packet.id}</option>)}</select></label> : textField('subsystem','分包')}
      <label>原始数据类型<select value={value.dataType ?? 'UInt8'} onChange={event => update({ dataType: event.target.value })}>{rawTypes.map(type => <option key={type}>{type}</option>)}</select></label>
      {array && <>{numberField('elementCount','元素数',1)}{numberField('elementLength','元素长度',1)}</>}
      {textField('unit','单位')}
      <label>数据说明<textarea rows={3} value={value.description ?? ''} onChange={event => update({ description: event.target.value })}/></label>
    </div></fieldset>
    <fieldset><legend>报文位置与位长度</legend><div className="vtm-detail-fields">
      <label>字节序<select value={value.endianness ?? 'BigEndian'} onChange={event => update({ endianness: event.target.value })}><option value="BigEndian">BigEndian</option><option value="LittleEndian">LittleEndian</option></select></label>
      <label>位编号规则<select value={value.bitNumbering ?? ''} onChange={event => update({ bitNumbering: event.target.value || undefined })}><option value="">自动识别</option><option value="LSB0">最低位为 D0</option><option value="MSB0">最高位为 D0</option></select></label>
      {numberField('streamPosition','起始字节',0)}
      <div className="vtm-detail-field"><span>起止位</span><div className="vtm-bit-range">
        <select aria-label="起始位" value={startBit} disabled={wholeByte} onChange={event => update({ streamBit: Number(event.target.value) })}>{Array.from({ length:8 },(_,i)=><option key={i} value={7-i}>D{7-i}</option>)}</select><span>至</span>
        <select aria-label="结束位" value={endByte === startByte ? endBit : 'cross'} disabled={wholeByte} onChange={event => update({ bitWidth: startBit - Number(event.target.value) + 1 })}>{endByte !== startByte && <option value="cross" disabled>跨字节</option>}{Array.from({ length:startBit+1 },(_,i)=><option key={i} value={startBit-i}>D{startBit-i}</option>)}</select>
      </div></div>
      {!wholeByte && numberField('bitWidth','位长度',1)}
      <label>整字节模式<span className="vtm-inline-check"><input type="checkbox" checked={wholeByte} onChange={event => update(event.target.checked ? { streamBit: 7, bitWidth: undefined, declaredLength: Math.max(1, endByte-startByte+1) } : { bitWidth: width })}/>启用</span></label>
      {numberField('declaredLength','占用字节数',1)}
      <div className="vtm-detail-field"><span>结束位置与占用</span><output>第 {endByte} 字节 D{endBit}，占用 {endByte-startByte+1} 字节</output></div>
      <label>参与解码<span className="vtm-inline-check"><input type="checkbox" checked={value.enabled !== false} onChange={event => update({ enabled:event.target.checked })}/>启用</span></label>
    </div><details><summary>解码条件</summary><ConditionEditor value={value.decodeCondition} definitions={definitions} onChange={decodeCondition => update({ decodeCondition })}/></details></fieldset>
    <MappingEditor title="对查值" value={value.enumMapping} onChange={enumMapping => update({ enumMapping })}/>
    <FormulaSettings title="公式与符号位" value={value} onChange={onChange} definitions={definitions}/>
    <details className="vtm-detail-advanced" onToggle={event=>setAdvanced(event.currentTarget.open)}><summary>位域与来源配置</summary>{advanced && <>
      <label>所属来源<input value={(value.sourceIds ?? []).join(',')} onChange={event => update({ sourceIds:event.target.value.split(',').map(item=>item.trim()).filter(Boolean) })}/></label>
      <label>工程值类型<select value={value.conversion?.outputType ?? ''} onChange={event => update({ conversion:{...value.conversion,outputType:event.target.value||undefined} })}><option value="">继承原始类型</option>{rawTypes.map(type=><option key={type}>{type}</option>)}</select></label>
      <fieldset><legend>位域</legend><div className="vtm-form-grid"><label>语义<select value={value.semanticType ?? 'Numeric'} onChange={e => { const next = { ...value }; if (e.target.value === 'Numeric') delete next.semanticType; else next.semanticType = e.target.value; onChange(next); }}><option value="Numeric">数值</option><option value="BitField">位域</option></select></label><label>位域最低位<input type="number" min={0} value={value.bitLsb ?? 0} onChange={e => onChange({ ...value, bitLsb: Number(e.target.value) })}/></label><label>源字段<select value={value.sourceFieldId ?? ''} onChange={e => { const next = { ...value }; if (e.target.value) { next.sourceFieldId = e.target.value; next.isDerivedBitField = true; } else { delete next.sourceFieldId; delete next.isDerivedBitField; } onChange(next); }}><option value="">独立位域（无源字段）</option>{definitions.filter(d => d.id !== value.id).map((d,i) => <option key={String(d.id) + i} value={d.id}>{d.id} · {d.name}</option>)}</select></label></div><p className="vtm-muted">独立位域不要求逐位语义映射；位置和位宽仍按正式模型校验。</p><MappingEditor title="逐位语义映射" value={value.bitMapping} onChange={bitMapping => onChange({ ...value, bitMapping })}/></fieldset>

    </>} </details>
  </div>;
}
function FormulaSettings({ value, onChange, title, definitions }: { title: string; value: Definition; onChange(value: Definition): void; definitions: Definition[] }) {
  const [search, setSearch] = useState('');
  const term = search.trim().toLocaleLowerCase();
  const choices = definitions.filter(item=>item.id!==value.id && (
    item.id === value.signTelemetryId || !term || [item.id,item.name].some(text=>String(text??'').toLocaleLowerCase().includes(term))
  ));
  const visible = choices.slice(0,60);
  const current = choices.find(item=>item.id===value.signTelemetryId);
  if (current && !visible.includes(current)) visible.push(current);
  const conversion = value.conversion ?? {}, formula = conversion.formula ?? value.formula;
  const update = (patch: Definition) => { const next: Definition = { ...value, conversion: { ...conversion, formula: { ...formula, ...patch } } }; delete next.formula; onChange(next); };
  const append = (token: string, dependency?: string) => {
    if (!token) return;
    const dependencies = [...new Set([...(formula?.dependencies ?? ['raw']), ...(dependency ? [dependency] : [])])];
    update({ type: 'ArithmeticExpression', expression: (formula?.expression ?? '') + token, dependencies });
  };

  return <fieldset><legend>{title}</legend><div className="vtm-detail-fields"><label>公式（可留空）<textarea rows={3} value={formula?.expression ?? ''} onChange={event=>{
    const expression=event.target.value;
    if (expression.trim()) update({type:'ArithmeticExpression',expression,dependencies:formula?.dependencies??['raw']});
    else if (formula?.type==='ArithmeticExpression') { const next: Definition={...value,conversion:{...conversion}};delete next.formula;delete next.conversion.formula;onChange(next); }
  }}/></label></div><details><summary>换算参数与公式类型</summary><div className="vtm-form-grid"><label>比例系数<input type="number" value={conversion.scale ?? 1} onChange={e => onChange({ ...value, conversion: { ...conversion, scale: Number(e.target.value) } })}/></label><label>偏移量<input type="number" value={conversion.bias ?? 0} onChange={e => onChange({ ...value, conversion: { ...conversion, bias: Number(e.target.value) } })}/></label><label>公式类型<select value={formula?.type ?? 'none'} onChange={e => { if (e.target.value === 'none') { const next: Definition = { ...value, conversion: { ...conversion } }; delete next.formula; delete next.conversion.formula; onChange(next); } else update({ type: e.target.value, dependencies: formula?.dependencies ?? ['raw'] }); }}><option value="none">不使用公式</option>{[['Direct','直接值'],['Linear','线性'],['Polynomial','多项式'],['LookupTable','查找表'],['PiecewiseLinear','分段线性'],['ArithmeticExpression','算术表达式']].map(([type,label])=><option key={type} value={type}>{label}</option>)}</select></label>{formula && <><label>依赖遥测 / raw<input value={(formula.dependencies ?? []).join(',')} onChange={e => update({ dependencies: e.target.value.split(',').map(v => v.trim()).filter(Boolean) })}/></label><label>依赖最长有效期（ms）<input type="number" min={0} value={formula.maxAgeMs ?? 0} onChange={e => update({ maxAgeMs: Number(e.target.value) })}/></label><label>缺失值策略<select value={formula.missingPolicy ?? 'Invalid'} onChange={e => update({ missingPolicy: e.target.value })}><option value="Invalid">标记无效</option><option value="KeepLast">保持上次值</option><option value="UseDefault">使用默认值</option></select></label>{formula.type === 'Linear' && ['k','b'].map(key => <label key={key}>{key}<input type="number" value={formula.parameters?.[key] ?? (key === 'k' ? 1 : 0)} onChange={e => update({ parameters: { ...formula.parameters, [key]: Number(e.target.value) } })}/></label>)}{formula.type === 'Polynomial' && <label>系数（常数项到高次项）<input value={(formula.parameters?.coefficients ?? []).join(',')} onChange={e => update({ parameters: { ...formula.parameters, coefficients: e.target.value.split(',').map(Number) } })}/></label>}{formula.missingPolicy === 'UseDefault' && <label>缺失默认值<input type="number" value={formula.parameters?.default ?? 0} onChange={e => update({ parameters: { ...formula.parameters, default: Number(e.target.value) } })}/></label>}</>}</div>{formula && ['LookupTable','PiecewiseLinear'].includes(formula.type) && <><table className="vtm-settings-table"><thead><tr><th>原始值 X</th><th>工程值 Y</th><th/></tr></thead><tbody>{(formula.parameters?.points ?? []).map((point: Definition,index: number) => <tr key={index}>{['x','y'].map(key => <td key={key}><input type="number" value={point[key]} onChange={e => update({ parameters: { ...formula.parameters, points: formula.parameters.points.map((p: Definition,i: number) => i === index ? { ...p, [key]: Number(e.target.value) } : p) } })}/></td>)}<td><button onClick={() => update({ parameters: { ...formula.parameters, points: formula.parameters.points.filter((_: unknown,i: number) => i !== index) } })}>删除点</button></td></tr>)}</tbody></table><button onClick={() => update({ parameters: { ...formula.parameters, points: [...(formula.parameters?.points ?? []),{x:0,y:0}] } })}>添加换算点</button></>}</details><div className="vtm-detail-fields vtm-formula-tools">
      <label>搜索遥测<input value={search} onChange={event=>setSearch(event.target.value)} placeholder="按 ID 或名称筛选"/></label>
      <label>变量助手<select value="" onChange={event => append(event.target.value, event.target.value === 'raw' ? undefined : event.target.value)}><option value="">插入变量…</option><option value="raw">raw</option>{visible.map((item,index)=><option key={index} value={item.id}>{item.id} · {item.name}</option>)}</select></label>
      <label>函数助手<select value="" onChange={event => append(event.target.value)}><option value="">插入函数…</option>{['abs', 'min', 'max', 'sqrt', 'pow'].map(fn=><option key={fn} value={fn+'('}>{fn}</option>)}</select></label>
      <label>符号快捷设置<span className="vtm-inline-check"><input type="checkbox" checked={!!value.bitFieldSigned} onChange={event=>onChange({...value,bitFieldSigned:event.target.checked})}/>补码解释</span></label>
      <label>符号遥测<select value={value.signTelemetryId ?? ''} onChange={event=>onChange({...value,signTelemetryId:event.target.value||undefined})}><option value="">无</option>{visible.map((item,index)=><option key={index} value={item.id}>{item.id} · {item.name}</option>)}</select></label>
    </div></fieldset>;
}
export function ProtocolSettings({ value, onChange, definitions, packetIndex, setPacketIndex }: { value: Definition; onChange(value: Definition): void; definitions: Definition[]; packetIndex: number; setPacketIndex(index: number): void }) {
  const [tab, setTab] = useState<'summary' | 'id' | 'packets' | 'templates' | 'condition' | 'advanced'>('summary'), [templateIndex, setTemplateIndex] = useState(0), model = value.telemetryModel ?? { schemaVersion: '1.0', offsetBase: 'packet_start', templates: [], packets: [] }, packets: Definition[] = model.packets ?? [], templates: Definition[] = model.templates ?? [], packet = packets[packetIndex], template = templates[templateIndex];
  const changeModel = (patch: Definition) => onChange({ ...value, telemetryModel: { ...model, ...patch } });
  const changePacket = (patch: Definition) => changeModel({ packets: packets.map((p, i) => i === packetIndex ? { ...p, ...patch } : p) });
  const changeTemplate = (patch: Definition) => changeModel({ templates: templates.map((p, i) => i === templateIndex ? { ...p, ...patch } : p) });
  const move = (type: 'packets' | 'templates', index: number, delta: number) => { const rows = [...(model[type] ?? [])]; if (index + delta < 0 || index + delta >= rows.length) return; [rows[index], rows[index + delta]] = [rows[index + delta], rows[index]]; changeModel({ [type]: rows }); if (type === 'packets') setPacketIndex(index + delta); else setTemplateIndex(index + delta); };
  return <div className="vtm-protocol-settings">
    {tab === 'summary' ? <div className="vtm-detail-fields">
      <div className="vtm-detail-field"><span>遥测 ID 格式</span><div className="vtm-setting-row"><span>{value.telemetryIdFixedPrefix ?? 'TM'} + 编号{value.telemetryIdIncludesPacketNumber ? '（含分包序号）' : ''}</span><button onClick={()=>setTab('id')}>设置…</button></div></div>
      <label>分包<select aria-label="选择分包" value={packetIndex} onChange={event=>setPacketIndex(Number(event.target.value))}><option value={-1}>全部分包</option>{packets.map((item,index)=><option key={item.id} value={index}>{item.name ?? item.id}</option>)}</select></label>
      <div className="vtm-detail-field"><span>包设置</span><div className="vtm-setting-row"><span>{packet ? templates.find(item=>item.id===packet.templateId)?.name ?? packet.templateId ?? '无报文模板' : '请选择具体分包'}</span><button onClick={()=>{if(packetIndex<0&&packets.length)setPacketIndex(0);setTab('packets');}}>管理分包…</button><button onClick={()=>setTab('templates')}>报文模板…</button></div></div>
      <div className="vtm-detail-field"><span>分包条件</span><div className="vtm-setting-row"><span>{!packet ? '请选择具体分包' : packet.condition?.kind && packet.condition.kind!=='none' ? '已设置' : '不限制'}</span><button disabled={!packet} onClick={()=>setTab('condition')}>设置…</button></div></div>
      <div className="vtm-detail-field"><span>高级设置</span><div><button onClick={()=>setTab('advanced')}>设置…</button></div></div>
    </div> : <div className="vtm-toolbar"><button onClick={()=>setTab('summary')}>返回协议与分包设置</button></div>}
    {tab === 'id' && <PacketIdSettings value={value} onChange={onChange} packetName={packet?.name ?? packet?.id ?? ''}/>}
    {tab === 'condition' && packet && <ConditionEditor value={packet.condition} definitions={definitions} onChange={condition=>changePacket({condition})}/>}
    {tab === 'packets' && <><div className="vtm-toolbar"><label>分包<select aria-label="选择分包" value={packetIndex} onChange={e => setPacketIndex(Number(e.target.value))}>{packets.map((p, i) => <option key={p.id} value={i}>{p.name || p.id}</option>)}</select></label><button onClick={() => { changeModel({ packets: [...packets, { id: 'packet_' + crypto.randomUUID(), name: '新分包', templateId: templates[0]?.id ?? '', byte_order: 'inherit', match: [] }] }); setPacketIndex(packets.length); }}>新建分包</button><button disabled={!packet} onClick={() => { changeModel({ packets: packets.filter((_, i) => i !== packetIndex) }); setPacketIndex(0); }}>删除分包</button><button disabled={!packet} onClick={() => move('packets', packetIndex, -1)}>上移</button><button disabled={!packet} onClick={() => move('packets', packetIndex, 1)}>下移</button></div>{packet && <><details><summary>遥测 ID 格式</summary><PacketIdSettings value={value} onChange={onChange} packetName={packet.name||packet.id}/></details><div className="vtm-form-grid vtm-packet-fields"><label>分包名称<input value={packet.name ?? ''} onChange={e => changePacket({ name: e.target.value })}/></label><label>分包 ID<input value={packet.id ?? ''} onChange={e => changePacket({ id: e.target.value })}/></label><label>报文模板<select value={packet.templateId ?? ''} onChange={e => changePacket({ templateId: e.target.value })}><option value="">无模板</option>{templates.map(t => <option key={t.id} value={t.id}>{t.name ?? t.id}</option>)}</select></label><label>包级字节序<select value={packet.byte_order ?? 'inherit'} onChange={e => changePacket({ byte_order: e.target.value })}><option value="inherit">继承字段设置</option><option value="big">大端</option><option value="little">小端</option></select></label><label>最小报文长度<input type="number" min={1} value={packet.minimumFrameBytes ?? ''} onChange={e => { const next = { ...packet }; if (e.target.value) next.minimumFrameBytes = Number(e.target.value); else delete next.minimumFrameBytes; changeModel({ packets: packets.map((p, i) => i === packetIndex ? next : p) }); }}/></label></div><details><summary>包头字段匹配</summary><table className="vtm-settings-table"><thead><tr><th>模板字段</th><th>期望值（支持精确整数文本）</th><th/></tr></thead><tbody>{(packet.match ?? []).map((match: Definition, index: number) => <tr key={index}><td><select value={match.fieldId} onChange={e => changePacket({ match: packet.match.map((m: Definition, i: number) => i === index ? { ...m, fieldId: e.target.value } : m) })}>{(templates.find(t => t.id === packet.templateId)?.fields ?? []).map((f: Definition) => <option key={f.id} value={f.id}>{f.name ?? f.id}</option>)}</select></td><td><input value={match.value ?? ''} onChange={e => changePacket({ match: packet.match.map((m: Definition, i: number) => i === index ? { ...m, value: e.target.value } : m) })}/></td><td><button onClick={() => changePacket({ match: packet.match.filter((_: unknown, i: number) => i !== index) })}>删除</button></td></tr>)}</tbody></table><button disabled={!packet.templateId} onClick={() => changePacket({ match: [...(packet.match ?? []), { fieldId: templates.find(t => t.id === packet.templateId)?.fields?.[0]?.id ?? '', value: '0' }] })}>添加匹配</button></details><details><summary>分包条件</summary><ConditionEditor value={packet.condition} definitions={definitions} onChange={condition => changePacket({ condition })}/></details></>}</>}
    {tab === 'templates' && <><div className="vtm-toolbar"><select aria-label="选择报文模板" value={templateIndex} onChange={e => setTemplateIndex(Number(e.target.value))}>{templates.map((t, i) => <option key={t.id} value={i}>{t.name ?? t.id}</option>)}</select><button onClick={() => { changeModel({ templates: [...templates, { id: 'template_' + crypto.randomUUID(), name: '新模板', fields: [], payload: { offsetBit: 0 } }] }); setTemplateIndex(templates.length); }}>新建模板</button><button disabled={!template} onClick={() => { changeModel({ templates: templates.filter((_, i) => i !== templateIndex) }); setTemplateIndex(0); }}>删除模板</button></div>{template && <><div className="vtm-form-grid"><label>模板名称<input value={template.name ?? ''} onChange={e => changeTemplate({ name: e.target.value })}/></label><label>模板 ID<input value={template.id} onChange={e => changeTemplate({ id: e.target.value })}/></label><label>有效载荷起始位<input type="number" min={0} value={template.payload?.offsetBit ?? 0} onChange={e => changeTemplate({ payload: { ...template.payload, offsetBit: Number(e.target.value) } })}/></label></div><table className="vtm-settings-table"><thead><tr>{['字段 ID', '名称', '起始位', '位宽', '字节序', '位序', '角色', ''].map((s, i) => <th key={i}>{s}</th>)}</tr></thead><tbody>{(template.fields ?? []).map((f: Definition, index: number) => <tr key={index}>{['id', 'name', 'startBit', 'width', 'byteOrder', 'bitNumbering', 'role'].map(key => <td key={key}>{['byteOrder', 'bitNumbering', 'role'].includes(key) ? <select value={f[key] ?? ''} onChange={e => changeTemplate({ fields: template.fields.map((v: Definition, i: number) => i === index ? { ...v, [key]: e.target.value } : v) })}>{(key === 'byteOrder' ? ['BigEndian', 'LittleEndian'] : key === 'bitNumbering' ? ['MSB0', 'LSB0'] : ['normal', 'magic', 'packet_identifier', 'sequence_counter', 'packet_length', 'timestamp', 'checksum', 'reserved']).map(v => <option key={v}>{v}</option>)}</select> : <input type={['startBit', 'width'].includes(key) ? 'number' : 'text'} value={f[key] ?? ''} onChange={e => changeTemplate({ fields: template.fields.map((v: Definition, i: number) => i === index ? { ...v, [key]: ['startBit', 'width'].includes(key) ? Number(e.target.value) : e.target.value } : v) })}/>}</td>)}<td><button onClick={() => changeTemplate({ fields: template.fields.filter((_: unknown, i: number) => i !== index) })}>删除</button></td></tr>)}</tbody></table><button onClick={() => changeTemplate({ fields: [...(template.fields ?? []), { id: 'field_' + crypto.randomUUID(), name: '新字段', startBit: 0, width: 8, byteOrder: 'BigEndian', bitNumbering: 'MSB0', role: 'normal' }] })}>添加模板字段</button></>}</>}
    {tab === 'advanced' && <div className="vtm-form-grid"><label>位置参考<select value={model.offsetBase ?? 'packet_start'} onChange={e => changeModel({ offsetBase: e.target.value })}><option value="packet_start">报文起始</option><option value="payload_start">有效载荷起始</option></select></label><label>默认字节序<select value={value.defaultEndianness ?? 'BigEndian'} onChange={e => onChange({ ...value, defaultEndianness: e.target.value })}><option value="BigEndian">大端</option><option value="LittleEndian">小端</option></select></label><label>遥测 ID 前缀<input value={value.telemetryIdFixedPrefix ?? 'TMK'} onChange={e => onChange({ ...value, telemetryIdFixedPrefix: e.target.value })}/></label><label>新遥测起点策略<select value={value.defaultNewTelemetryStart ?? 'NextByte'} onChange={e => onChange({ ...value, defaultNewTelemetryStart: e.target.value })}><option value="NextByte">下一字节 D7</option><option value="NextBit">紧接上一遥测下一位</option></select></label><label>默认位序<select value={value.defaultBitNumbering ?? 'LSB0'} onChange={e => onChange({ ...value, defaultBitNumbering: e.target.value })}><option value="LSB0">LSB0</option><option value="MSB0">MSB0</option></select></label><label>ID 数字位数<input type="number" min={1} max={9} value={value.telemetryIdNumberWidth ?? 3} onChange={e => onChange({ ...value, telemetryIdNumberWidth: Number(e.target.value) })}/></label><label>ID 起始编号<input type="number" min={0} value={value.telemetryIdNumberStart ?? 1} onChange={e => onChange({ ...value, telemetryIdNumberStart: Number(e.target.value) })}/></label><label>ID 结束编号<input type="number" min={Number(value.telemetryIdNumberStart??1)} max={10**Number(value.telemetryIdNumberWidth??3)-1} value={value.telemetryIdNumberEnd??10**Number(value.telemetryIdNumberWidth??3)-1} onChange={e=>onChange({...value,telemetryIdIncludesPacketNumber:true,telemetryIdNumberEnd:Number(e.target.value)})}/></label><label>ID 固定后缀<input value={value.telemetryIdFixedSuffix ?? ''} onChange={e => onChange({ ...value, telemetryIdFixedSuffix: e.target.value })}/></label></div>}
  </div>;
}

function PacketIdSettings({value,onChange,packetName}:{value:Definition;onChange(value:Definition):void;packetName:string}) {
  const sequences=value.telemetryIdPacketSequences??{},suffixes=value.telemetryIdPacketSuffixes??{},automatic=sequences[packetName]==null;
  return <fieldset><legend>此分包的遥测 ID 格式</legend><div className="vtm-form-grid vtm-packet-id-fields"><label><input type="checkbox" checked={automatic} onChange={e=>{const next={...sequences};if(e.target.checked)delete next[packetName];else next[packetName]=1;onChange({...value,telemetryIdIncludesPacketNumber:true,telemetryIdPacketSequences:next});}}/>按分包顺序自动设置序号</label><label>分包序号<input type="number" min={1} max={999999999} disabled={automatic} value={sequences[packetName]??''} placeholder="自动" onChange={e=>onChange({...value,telemetryIdIncludesPacketNumber:true,telemetryIdPacketSequences:{...sequences,[packetName]:Number(e.target.value)}})}/></label><label>此包固定后段<input value={suffixes[packetName]??value.telemetryIdFixedSuffix??''} onChange={e=>onChange({...value,telemetryIdIncludesPacketNumber:true,telemetryIdPacketSuffixes:{...suffixes,[packetName]:e.target.value}})}/></label><button disabled={suffixes[packetName]==null} onClick={()=>{const next={...suffixes};delete next[packetName];onChange({...value,telemetryIdPacketSuffixes:next});}}>恢复全局后缀</button></div></fieldset>;
}
