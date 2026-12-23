import { OptionSearch } from './option-search.js';
import { SizingTable } from './column-sizing.js';
import { createSearchMatcher } from '../../vtsuite-library/src/search/matcher.js';
import React, { useState } from 'react';
import { replaceSourceConversion, displayFormula } from './protocol-exchange.js';
import type { Definition } from './controller.js';
import { float32PositionOrder, explicitPositionLayout, hasPrecisePositions, hasWholeBytePositions, type ExactPosition } from '../../vtsuite-telemetry/src/editor-operations.js';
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
      <SizingTable id="enumMapping" labels={['数值','含义','']} sizes={[90,180,68]} wrapped={false}>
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
      </SizingTable>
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
  if (streamBit === 7 && (declaredBytes === 2 || declaredBytes === 3) && width === declaredBytes * 8) {
    const high = next.rawFloatPaddingMode === 'zero_extend_high_16' || next.rawFloatPaddingMode === 'zero_extend_high_8';
    if (next.rawFloatPaddingMode !== 'zero_extend_high_bits')
      next.rawFloatPaddingMode = `zero_extend_${high ? 'high' : 'low'}_${32 - width}`;
  } else if (width < 32 && declaredBytes >= requiredBytes)
    next.rawFloatPaddingMode = 'zero_extend_high_bits';
  else delete next.rawFloatPaddingMode;
  return next;
}

export function FieldSettings({ value, onChange, definitions, packets, focusField }: { value: Definition; onChange(value: Definition): void; definitions: Definition[]; packets: Definition[]; focusField?: string }) {
  const [advanced, setAdvanced] = useState(false);
  const update = (patch: Definition) => {
    const next = { ...value, ...patch };
    if (patch.declaredLength && next.dataType === 'Float32' && (next.elementCount ?? 1) === 1
        && !hasPrecisePositions(value) && patch.declaredLength !== value.declaredLength) {
      if (value.elementLength === value.declaredLength) next.elementLength = patch.declaredLength;
      if (!('bitWidth' in patch) && value.bitWidth === value.declaredLength * 8)
        next.bitWidth = patch.declaredLength * 8;
    }
    onChange(normalizeFloat32Padding(next));
  };
  const textField = (key: string, label: string) => <label>{label}<input autoFocus={focusField === key} value={value[key] ?? ''} onChange={event => update({ [key]: event.target.value })}/></label>;
  const numberField = (key: string, label: string, min: number, disabled = false) => <label>{label}<input autoFocus={focusField === key} disabled={disabled} type="number" min={min} value={value[key] ?? ''} onChange={event => update({ [key]: event.target.value === '' ? undefined : Number(event.target.value) })}/></label>;
  const startByte = Number(value.streamPosition ?? 0), startBit = Number(value.streamBit ?? 7);
  const wholeByte = !value.bitWidth && startBit === 7;
  const positionOrder = float32PositionOrder(value);
  const precisePositions = hasPrecisePositions(value);
  const wholeBytePositions = hasWholeBytePositions(value);
  const positions = precisePositions ? value.positions as Definition[] : [];
  const exactLayout = explicitPositionLayout(positions as ExactPosition[]);
  const exactRange = exactLayout
    ? `精确取位：第 ${exactLayout.streamPosition} 至第 ${exactLayout.streamPosition + exactLayout.declaredLength - 1} 字节，${exactLayout.bitWidth} 位`
    : '精确取位列表含无效项';
  const width = Number(value.bitWidth || Number(value.declaredLength ?? 1) * 8);
  const padding = advanced ? normalizeFloat32Padding(value).rawFloatPaddingMode : undefined;
  const shortWord = width === 16 ? 'BC29' : 'BC2912';
  const zeros = width === 16 ? '0000' : '00';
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
      <label>原始数据类型<select autoFocus={focusField === "dataType"} value={value.dataType ?? 'UInt8'} onChange={event => update({ dataType: event.target.value })}>{rawTypes.map(type => <option key={type}>{type}</option>)}</select></label>
      {array && <>{numberField('elementCount','元素数',1)}{numberField('elementLength','元素长度',1)}</>}
      {textField('unit','单位')}{textField('normalRange','正常值范围')}{textField('displayType','缺省显示类型')}
      <label>数据说明<textarea rows={3} value={value.description ?? ''} onChange={event => update({ description: event.target.value })}/></label>
    </div></fieldset>
    <fieldset><legend>报文位置与位长度</legend><div className="vtm-detail-fields">
      <label>字节序<select value={value.endianness ?? 'BigEndian'} onChange={event => {
        const endianness = event.target.value;
        update({ endianness,
          ...(positionOrder && positionOrder !== endianness ? { positions: [...value.positions].reverse() } : {}),
          ...(value.dataType === 'Float32' && [2, 3, 4].includes(value.declaredLength) && value.payloadByteOrderOverride
            ? { payloadByteOrderOverride: endianness === 'LittleEndian' ? 'little' : 'big' } : {}) });
      }}><option value="BigEndian">BigEndian</option><option value="LittleEndian">LittleEndian</option></select></label>
      {positionOrder && value.endianness && positionOrder !== value.endianness &&
        <div className="vtm-detail-field" role="alert">字节位置按{positionOrder === 'LittleEndian' ? '小端' : '大端'}排列，与字段字节序不一致。
          <button type="button" onClick={() => update({ positions: [...value.positions].reverse() })}>按当前字节序排列</button>
        </div>}
      <label>位编号规则<select value={value.bitNumbering ?? ''} onChange={event => update({ bitNumbering: event.target.value || undefined })}><option value="">自动识别</option><option value="LSB0">最低位为 D0</option><option value="MSB0">最高位为 D0</option></select></label>
      {numberField('streamPosition','起始字节',0)}
      <div className="vtm-detail-field"><span>起止位</span><div className="vtm-bit-range">
        <select aria-label="起始位" value={startBit} disabled={wholeByte || wholeBytePositions} onChange={event => update({ streamBit: Number(event.target.value) })}>{Array.from({ length:8 },(_,i)=><option key={i} value={7-i}>D{7-i}</option>)}</select><span>至</span>
        <select aria-label="结束位" value={precisePositions ? 'exact' : endByte === startByte ? endBit : 'cross'} disabled={wholeByte || precisePositions} onChange={event => update({ bitWidth: startBit - Number(event.target.value) + 1 })}>{precisePositions && <option value="exact">精确位置列表</option>}{!precisePositions && endByte !== startByte && <option value="cross" disabled>跨字节</option>}{!precisePositions && Array.from({ length:startBit+1 },(_,i)=><option key={i} value={startBit-i}>D{startBit-i}</option>)}</select>
      </div></div>
      {!wholeByte && numberField('bitWidth','位长度',1,precisePositions)}
      <label>整字节模式<span className="vtm-inline-check"><input type="checkbox" disabled={precisePositions} checked={wholeByte} onChange={event => update(event.target.checked ? { streamBit: 7, bitWidth: undefined, declaredLength: Math.max(1, endByte-startByte+1) } : { bitWidth: width })}/>启用</span></label>
      {numberField('declaredLength','占用字节数',1,precisePositions)}
      <div className="vtm-detail-field"><span>结束位置与占用</span><output>{precisePositions ? exactRange + ' · 位宽与跨度已锁定' : `第 ${endByte} 字节 D${endBit}，占用 ${endByte-startByte+1} 字节`}</output></div>
      <label>参与解码<span className="vtm-inline-check"><input type="checkbox" disabled={value.availability === 'conversion_unresolved'} checked={value.enabled !== false && value.availability !== 'conversion_unresolved'} onChange={event => update({ enabled:event.target.checked })}/>启用</span></label>
    </div>{!array && Array.isArray(value.positions) && value.positions.length > 0 && <ExactPositionEditor
      value={value.positions} focus={focusField === 'positions'} onApply={(positions, layout) => update({ positions, ...layout })}/>}
      <details><summary>解码条件</summary><ConditionEditor value={value.decodeCondition} definitions={definitions} onChange={decodeCondition => update({ decodeCondition })}/></details></fieldset>
    <MappingEditor title="对查值" value={value.enumMapping} onChange={enumMapping => update({ enumMapping })}/>
    <FormulaSettings title="公式与符号位" value={value} onChange={next => onChange(replaceSourceConversion(value, next))} definitions={definitions} focusField={focusField}/>
    <details className="vtm-detail-advanced" onToggle={event=>setAdvanced(event.currentTarget.open)}><summary>位域与来源配置</summary>{advanced && <>
      {padding && padding !== 'zero_extend_high_bits' && (!value.positions?.length || positionOrder) &&
        <label>短浮点补零<select value={padding} onChange={event => update({ rawFloatPaddingMode: event.target.value })}>
          <option value={`zero_extend_low_${32 - width}`}>低位补零（{shortWord} → {shortWord}{zeros}）</option>
          <option value={`zero_extend_high_${32 - width}`}>高位补零（{shortWord} → {zeros}{shortWord}）</option>
        </select></label>}
      <label>所属来源<input value={(value.sourceIds ?? []).join(',')} onChange={event => update({ sourceIds:event.target.value.split(',').map(item=>item.trim()).filter(Boolean) })}/></label>
      <label>工程值类型<select value={value.conversion?.outputType ?? ''} onChange={event => update({ conversion:{...value.conversion,outputType:event.target.value||undefined} })}><option value="">继承原始类型</option>{rawTypes.map(type=><option key={type}>{type}</option>)}</select></label>
      <fieldset><legend>位域</legend><div className="vtm-form-grid"><label>语义<select value={value.semanticType ?? 'Numeric'} onChange={e => { const next = { ...value }; if (e.target.value === 'Numeric') delete next.semanticType; else next.semanticType = e.target.value; onChange(next); }}><option value="Numeric">数值</option><option value="BitField">位域</option></select></label><label>位域最低位<input type="number" min={0} value={value.bitLsb ?? 0} onChange={e => onChange({ ...value, bitLsb: Number(e.target.value) })}/></label><label>源字段<select value={value.sourceFieldId ?? ''} onChange={e => { const next = { ...value }; if (e.target.value) { next.sourceFieldId = e.target.value; next.isDerivedBitField = true; } else { delete next.sourceFieldId; delete next.isDerivedBitField; } onChange(next); }}><option value="">独立位域（无源字段）</option>{definitions.filter(d => d.id !== value.id).map((d,i) => <option key={String(d.id) + i} value={d.id}>{d.id} · {d.name}</option>)}</select></label></div><p className="vtm-muted">独立位域不要求逐位语义映射；位置和位宽仍按正式模型校验。</p><MappingEditor title="逐位语义映射" value={value.bitMapping} onChange={bitMapping => onChange({ ...value, bitMapping })}/></fieldset>

    </>} </details>
  </div>;
}
function ExactPositionEditor({ value, focus, onApply }: { value: Definition[]; focus: boolean; onApply(positions: ExactPosition[], layout: NonNullable<ReturnType<typeof explicitPositionLayout>>): void }) {
  const [rows, setRows] = useState(() => value.map(position => ({ byteOffset: String(position?.byteOffset ?? ''), bit: String(position?.bit ?? '') })));
  const positions = rows.map(row => ({ byteOffset: row.byteOffset.trim() ? Number(row.byteOffset) : NaN, bit: row.bit.trim() ? Number(row.bit) : NaN }));
  const layout = explicitPositionLayout(positions);
  const setCell = (index: number, key: 'byteOffset' | 'bit', text: string) =>
    setRows(previous => previous.map((row, rowIndex) => rowIndex === index ? { ...row, [key]: text } : row));
  return <details open={focus || undefined}><summary>精确取位</summary>
    <SizingTable id="bitPositions" labels={['字节偏移','取位','']} sizes={[128,110,68]}><tbody>
      {rows.map((row, index) => <tr key={index}><td><input aria-label={`第 ${index + 1} 项字节偏移`} autoFocus={focus && index === 0} type="number" min={0} value={row.byteOffset} onChange={e => setCell(index, 'byteOffset', e.target.value)}/></td>
        <td><select aria-label={`第 ${index + 1} 项取位`} value={row.bit} onChange={e => setCell(index, 'bit', e.target.value)}><option value="">选择位</option><option value="-1">整字节</option>{Array.from({ length: 8 }, (_, bit) => <option key={bit} value={7 - bit}>D{7 - bit}</option>)}</select></td>
        <td><button type="button" disabled={rows.length === 1} onClick={() => setRows(previous => previous.filter((_, rowIndex) => rowIndex !== index))}>移除</button></td></tr>)}
    </tbody></SizingTable>
    <div className="vtm-toolbar"><button type="button" onClick={() => setRows(previous => [...previous, { byteOffset: '', bit: '' }])}>新增取位</button>
      <button type="button" disabled={!layout} onClick={() => { if (layout) onApply(positions, layout); }}>应用取位</button></div>
  </details>;
}
function FormulaSettings({ value, onChange, title, definitions, focusField }: { title: string; value: Definition; onChange(value: Definition): void; definitions: Definition[]; focusField?: string }) {
  const [search, setSearch] = useState('');
  const { visible, first, count } = React.useMemo(() => {
    const matches = createSearchMatcher(search);
    const visible: Definition[] = [];
    let first: Definition | undefined, current: Definition | undefined, count = 0;
    for (const item of definitions) {
      if (item.id === value.id) continue;
      const matched = matches([item.id, item.name, item.variableName, item.sourceSymbol]);
      if (matched) { first ??= item; count++; }
      if (item.id === value.signTelemetryId) current = item;
      if (visible.length < 60 && (matched || item === current)) visible.push(item);
    }
    if (current && !visible.includes(current)) visible.push(current);
    return { visible, first, count };
  }, [definitions, value.id, value.signTelemetryId, search]);
  const conversion = value.conversion ?? {}, formula = conversion.formula ?? value.formula;
  const update = (patch: Definition) => { const next: Definition = { ...value, conversion: { ...conversion, formula: { ...formula, ...patch } } }; delete next.formula; onChange(next); };
  const append = (token: string, dependency?: string) => {
    if (!token) return;
    const dependencies = [...new Set([...(formula?.dependencies ?? ['raw']), ...(dependency ? [dependency] : [])])];
    update({ type: 'ArithmeticExpression', expression: (formula?.expression ?? '') + token, dependencies });
  };

  return <fieldset><legend>{title}</legend><div className="vtm-detail-fields">
    {(value.sourceFunction || conversion.scale != null || conversion.bias != null) &&
      <label>当前换算<input readOnly value={displayFormula(value)} title={displayFormula(value)}/></label>}
    {value.sourceCoefficient && <label>公式系数<input readOnly value={value.sourceCoefficient}/></label>}
    {value.availability === 'conversion_unresolved' && <span className="vtm-muted">此项未参与解码。填写有效换算后可手动启用。</span>}
    <label>自定义表达式（可留空）<textarea autoFocus={/formula|conversion|TmFunc/i.test(focusField ?? "")} rows={3} value={formula?.expression ?? ''} onChange={event=>{
    const expression=event.target.value;
    if (expression.trim()) update({type:'ArithmeticExpression',expression,dependencies:formula?.dependencies??['raw']});
    else if (formula?.type==='ArithmeticExpression') { const next: Definition={...value,conversion:{...conversion}};delete next.formula;delete next.conversion.formula;onChange(next); }
  }}/></label></div><details><summary>换算参数与公式类型</summary><div className="vtm-form-grid"><label>比例系数<input type="number" value={conversion.scale ?? 1} onChange={e => onChange({ ...value, conversion: { ...conversion, scale: Number(e.target.value) } })}/></label><label>偏移量<input type="number" value={conversion.bias ?? 0} onChange={e => onChange({ ...value, conversion: { ...conversion, bias: Number(e.target.value) } })}/></label><label>公式类型<select value={formula?.type ?? 'none'} onChange={e => { if (e.target.value === 'none') { const next: Definition = { ...value, conversion: { ...conversion } }; delete next.formula; delete next.conversion.formula; onChange(next); } else update({ type: e.target.value, dependencies: formula?.dependencies ?? ['raw'] }); }}><option value="none">不使用公式</option>{[['Direct','直接值'],['Linear','线性'],['Polynomial','多项式'],['LookupTable','查找表'],['PiecewiseLinear','分段线性'],['ArithmeticExpression','算术表达式']].map(([type,label])=><option key={type} value={type}>{label}</option>)}</select></label>{formula && <><label>依赖遥测 / raw<input value={(formula.dependencies ?? []).join(',')} onChange={e => update({ dependencies: e.target.value.split(',').map(v => v.trim()).filter(Boolean) })}/></label><label>依赖最长有效期（ms）<input type="number" min={0} value={formula.maxAgeMs ?? 0} onChange={e => update({ maxAgeMs: Number(e.target.value) })}/></label><label>缺失值策略<select value={formula.missingPolicy ?? 'Invalid'} onChange={e => update({ missingPolicy: e.target.value })}><option value="Invalid">标记无效</option><option value="KeepLast">保持上次值</option><option value="UseDefault">使用默认值</option></select></label>{formula.type === 'Linear' && ['k','b'].map(key => <label key={key}>{key}<input type="number" value={formula.parameters?.[key] ?? (key === 'k' ? 1 : 0)} onChange={e => update({ parameters: { ...formula.parameters, [key]: Number(e.target.value) } })}/></label>)}{formula.type === 'Polynomial' && <label>系数（常数项到高次项）<input value={(formula.parameters?.coefficients ?? []).join(',')} onChange={e => update({ parameters: { ...formula.parameters, coefficients: e.target.value.split(',').map(Number) } })}/></label>}{formula.missingPolicy === 'UseDefault' && <label>缺失默认值<input type="number" value={formula.parameters?.default ?? 0} onChange={e => update({ parameters: { ...formula.parameters, default: Number(e.target.value) } })}/></label>}</>}</div>{formula && ['LookupTable','PiecewiseLinear'].includes(formula.type) && <><SizingTable id="conversion" labels={['原始值 X','工程值 Y','']} sizes={[128,128,68]}><tbody>{(formula.parameters?.points ?? []).map((point: Definition,index: number) => <tr key={index}>{['x','y'].map(key => <td key={key}><input type="number" value={point[key]} onChange={e => update({ parameters: { ...formula.parameters, points: formula.parameters.points.map((p: Definition,i: number) => i === index ? { ...p, [key]: Number(e.target.value) } : p) } })}/></td>)}<td><button onClick={() => update({ parameters: { ...formula.parameters, points: formula.parameters.points.filter((_: unknown,i: number) => i !== index) } })}>删除点</button></td></tr>)}</tbody></SizingTable><button onClick={() => update({ parameters: { ...formula.parameters, points: [...(formula.parameters?.points ?? []),{x:0,y:0}] } })}>添加换算点</button></>}</details><div className="vtm-detail-fields vtm-formula-tools">
      <OptionSearch label="公式变量搜索" value={search} onChange={setSearch} placeholder="按 ID 或名称筛选" count={count} first={first}/>
      <label>变量助手<select value="" onChange={event => append(event.target.value, event.target.value === 'raw' ? undefined : event.target.value)}><option value="">插入变量…</option><option value="raw">raw</option>{visible.map((item,index)=><option key={index} value={item.id}>{item.id} · {item.name}</option>)}</select></label>
      <label>函数助手<select value="" onChange={event => append(event.target.value)}><option value="">插入函数…</option>{['abs', 'min', 'max', 'sqrt', 'pow'].map(fn=><option key={fn} value={fn+'('}>{fn}</option>)}</select></label>
      <label>符号快捷设置<span className="vtm-inline-check"><input type="checkbox" checked={!!value.bitFieldSigned} onChange={event=>onChange({...value,bitFieldSigned:event.target.checked})}/>补码解释</span></label>
      <label>符号遥测<select value={value.signTelemetryId ?? ''} onChange={event=>onChange({...value,signTelemetryId:event.target.value||undefined})}><option value="">无</option>{visible.map((item,index)=><option key={index} value={item.id}>{item.id} · {item.name}</option>)}</select></label>
    </div></fieldset>;
}
export function replacePacketIdReferences(value: unknown, oldId: string, newId: string): unknown {
  if (Array.isArray(value)) return value.map(item => replacePacketIdReferences(item, oldId, newId));
  if (!value || typeof value !== 'object') return value;
  const result: Definition = {};
  for (const [key, item] of Object.entries(value as Definition)) {
    if (key === 'packetId' && item === oldId) result[key] = newId;
    else if (key === 'packetIds' && Array.isArray(item)) result[key] = item.map(id => id === oldId ? newId : id);
    else result[key] = replacePacketIdReferences(item, oldId, newId);
  }
  return result;
}

export function remapTemplateReferences(packets: Definition[], oldTemplateId: string, newTemplateId: string, fieldIds: Map<string, string>) {
  return packets.map(packet => {
    let result = packet;
    if (packet.templateId === oldTemplateId && oldTemplateId !== newTemplateId)
      result = { ...result, templateId: newTemplateId };
    if (packet.templateId === oldTemplateId && fieldIds.size)
      result = { ...result, match: (result.match ?? []).map((match: Definition) =>
        fieldIds.has(String(match.fieldId)) ? { ...match, fieldId: fieldIds.get(String(match.fieldId)) } : match) };
    return result;
  });
}

function hasPacketReference(value: unknown, packetId: string): boolean {
  if (Array.isArray(value)) return value.some(item => hasPacketReference(item, packetId));
  if (!value || typeof value !== 'object') return false;
  const item = value as Definition;
  if (item.packetId === packetId || Array.isArray(item.packetIds) && item.packetIds.includes(packetId)) return true;
  return Object.values(item).some(child => hasPacketReference(child, packetId));
}

export function protocolPacketHasReferences(packet: Definition, definitions: Definition[], metadata: Definition, externalPacketIds: string[] = []) {
  const id = String(packet.id ?? ''), name = String(packet.name ?? '');
  return externalPacketIds.includes(id)
    || definitions.some(definition => definition.packetId === id
      || definition.identity?.packetId === id
      || definition.packetBindings?.some((binding: Definition) => binding.packetId === id)
      || !!name && definition.subsystem === name)
    || hasPacketReference(metadata.packetConditions, id)
    || hasPacketReference(metadata.displayViews, id)
    || hasPacketReference(metadata.telemetryModel?.packetConditions, id);
}

export function protocolTemplateHasReferences(templateId: string, packets: Definition[]) {
  return packets.some(packet => packet.templateId === templateId);
}

export function protocolTemplateFieldHasReferences(templateId: string, fieldId: string, packets: Definition[]) {
  return packets.some(packet => packet.templateId === templateId
    && packet.match?.some((match: Definition) => String(match.fieldId) === fieldId));
}

export function formatExample(value: Definition, packetName: string) {
  const width = Math.max(1, Math.min(9, Number(value.telemetryIdNumberWidth ?? 3)));
  const start = Math.max(0, Number(value.telemetryIdNumberStart ?? 1));
  const end = Math.max(start, Math.min(10 ** width - 1, Number(value.telemetryIdNumberEnd ?? (10 ** width - 1))));
  const prefix = String(value.telemetryIdFixedPrefix ?? 'TMK');
  const packets = value.telemetryModel?.packets ?? [];
  const index = packets.findIndex((item: Definition) => String(item.name ?? item.id) === packetName);
  const sequence = Number(value.telemetryIdPacketSequences?.[packetName] ?? Math.max(1, index + 1));
  const packet = value.telemetryIdIncludesPacketNumber === false ? '' : String(sequence);
  const suffix = String(value.telemetryIdPacketSuffixes?.[packetName] ?? value.telemetryIdFixedSuffix ?? '');
  return prefix + packet + String(start).padStart(width, '0') + suffix + '（编号 ' + String(start).padStart(width, '0') + '–' + String(end).padStart(width, '0') + '）';
}

export function ProtocolSettings({ value, onChange, definitions, packetIndex, setPacketIndex, onDefinitionsChange, onRenumber, onError, externalPacketIds = [] }: {
  value: Definition; onChange(value: Definition): void; definitions: Definition[]; packetIndex: number; setPacketIndex(index: number): void;
  onDefinitionsChange?(definitions: Definition[]): void; onRenumber?(): void; onError?(message: string): void; externalPacketIds?: string[];
}) {
  const [tab, setTab] = useState<'summary' | 'id' | 'packets' | 'templates' | 'condition' | 'advanced'>('summary'), [templateIndex, setTemplateIndex] = useState(0);
  const model: Definition = value.telemetryModel ?? { schemaVersion: '1.0', offsetBase: 'packet_start', templates: [], packets: [] };
  const packets: Definition[] = model.packets ?? [], templates: Definition[] = model.templates ?? [], packet = packets[packetIndex], template = templates[templateIndex];
  const changeModel = (patch: Definition) => onChange({ ...value, telemetryModel: { ...model, ...patch } });
  const changePacket = (patch: Definition) => {
    if (!packet) return;
    const previousId = String(packet.id ?? ''), nextId = patch.id === undefined ? previousId : String(patch.id).trim();
    if (patch.id !== undefined && (!nextId || packets.some((item, index) => index !== packetIndex && String(item.id) === nextId))) {
      showError('分包 ID 不能为空或与其他分包重复。'); return;
    }
    if (patch.id !== undefined && nextId !== previousId && externalPacketIds.includes(previousId)) {
      showError('此分包 ID 已被协议集显示页或型号页面引用。请先解除页面引用，再修改分包 ID。'); return;
    }
    const previousName = String(packet.name ?? ''), nextName = patch.name === undefined ? previousName : String(patch.name);
    if (patch.templateId !== undefined && patch.templateId !== packet.templateId) {
      const targetTemplate = templates.find(item => item.id === patch.templateId);
      const targetFields = new Set((targetTemplate?.fields ?? []).map((field: Definition) => String(field.id)));
      if ((packet.match ?? []).some((match: Definition) => !targetFields.has(String(match.fieldId)))) {
        showError('新模板缺少当前分包的包头匹配字段。请先清除匹配条件，再切换模板。'); return;
      }
    }
    const nextPackets = packets.map((item, index) => index === packetIndex ? { ...item, ...patch, ...(patch.id !== undefined ? { id: nextId } : {}) } : item);
    let nextValue: Definition = { ...value, telemetryModel: { ...model, packets: nextPackets } };
    if (patch.id !== undefined && nextId !== previousId) {
      onDefinitionsChange?.(definitions.map(definition => {
        const next = { ...definition };
        if (Array.isArray(next.packetBindings)) next.packetBindings = next.packetBindings.map((binding: Definition) => binding.packetId === previousId ? { ...binding, packetId: nextId } : binding);
        if (next.packetId === previousId) next.packetId = nextId;
        if (next.identity?.packetId === previousId) next.identity = { ...next.identity, packetId: nextId };
        return next;
      }));
      nextValue = replacePacketIdReferences(nextValue, previousId, nextId) as Definition;
    }
    if (patch.name !== undefined && nextName !== previousName) {
      const moveKey = (map: Definition | undefined) => {
        if (!map || !(previousName in map)) return map;
        const copy = { ...map, [nextName]: map[previousName] }; delete copy[previousName]; return copy;
      };
      nextValue = {
        ...nextValue,
        telemetryIdPacketSequences: moveKey(value.telemetryIdPacketSequences),
        telemetryIdPacketSuffixes: moveKey(value.telemetryIdPacketSuffixes),
      };
      onDefinitionsChange?.(definitions.map(definition => definition.subsystem === previousName
        ? { ...definition, subsystem: nextName } : definition));
    }
    onChange(nextValue);
  };
  const changeTemplate = (patch: Definition) => {
    if (!template) return;
    const oldId = String(template.id ?? ''), newId = patch.id === undefined ? oldId : String(patch.id).trim();
    if (patch.id !== undefined && (!newId || templates.some((item, index) => index !== templateIndex && String(item.id) === newId))) {
      showError('模板 ID 不能为空或与其他模板重复。'); return;
    }
    const fields = patch.fields as Definition[] | undefined, oldFields = template.fields ?? [];
    const fieldIds = new Map<string, string>();
    if (fields) oldFields.forEach((oldField: Definition, index: number) => {
      const nextField = fields[index];
      if (nextField && oldField.id !== nextField.id) fieldIds.set(String(oldField.id), String(nextField.id));
    });
    const nextTemplates = templates.map((item, index) => index === templateIndex ? { ...item, ...patch, ...(patch.id !== undefined ? { id: newId } : {}) } : item);
    const nextPackets = remapTemplateReferences(packets, oldId, newId, fieldIds);
    onChange({ ...value, telemetryModel: { ...model, templates: nextTemplates, packets: nextPackets } });
  };
  const showError = (message: string) => onError ? onError(message) : undefined;
  const deletePacket = () => {
    if (!packet) return;
    const packetId = String(packet.id ?? ''), packetName = String(packet.name ?? '');
    const referenced = protocolPacketHasReferences(packet, definitions, value, externalPacketIds)
      || packets.some((item, index) => index !== packetIndex && hasPacketReference(item.condition, packetId));
    if (referenced) { showError('该分包仍被遥测、分包条件或配置引用。请先解除引用，再删除分包。'); return; }
    changeModel({ packets: packets.filter((_, index) => index !== packetIndex) });
    setPacketIndex(-1);
  };
  const deleteTemplate = () => {
    if (!template) return;
    const templateId = String(template.id ?? '');
    if (protocolTemplateHasReferences(templateId, packets)) { showError('仍有分包使用此报文模板。请先为这些分包选择其他模板，再删除。'); return; }
    changeModel({ templates: templates.filter((_, index) => index !== templateIndex) });
    setTemplateIndex(-1);
  };
  const updateTemplateField = (fieldIndex: number, key: string, raw: string) => {
    if (!template) return;
    const current = [...(template.fields ?? [])], oldField = current[fieldIndex];
    let nextValue: unknown = ['startBit', 'width'].includes(key) ? Number(raw) : raw;
    if (key === 'id') {
      nextValue = raw.trim();
      if (!nextValue || current.some((field: Definition, index: number) => index !== fieldIndex && String(field.id) === nextValue)) {
        showError('模板字段 ID 不能为空或在同一模板中重复。'); return;
      }
      if (current.some((field: Definition, index: number) => index !== fieldIndex && String(field.id) === String(oldField.id))) {
        showError('同一模板中已有重复字段 ID，无法安全修改引用。'); return;
      }
    }
    if (key === 'role') {
      if (['packet_identifier', 'packet_length'].includes(String(oldField.role))
        && raw !== oldField.role && packets.some(item => item.templateId === template.id)) {
        showError('此模板字段仍供已配置分包作路由或包长使用。请先为分包选择其他模板，再修改字段角色。'); return;
      }
      const next = { ...oldField, role: raw };
      if (raw === 'packet_length') next.lengthInterpretation = next.lengthInterpretation ?? 'pending_real_packet_validation';
      else delete next.lengthInterpretation;
      current[fieldIndex] = next;
    } else current[fieldIndex] = { ...oldField, [key]: nextValue };
    changeTemplate({ fields: current });
  };
  const deleteTemplateField = (fieldIndex: number) => {
    if (!template) return;
    const field = template.fields?.[fieldIndex];
    if (!field) return;
    if (['packet_identifier', 'packet_length'].includes(String(field.role))) {
      showError('此字段承担报文路由或长度解释角色，不能直接删除。'); return;
    }
    if (protocolTemplateFieldHasReferences(String(template.id), String(field.id), packets)) {
      showError('有分包匹配规则引用此字段，不能直接删除。'); return;
    }
    changeTemplate({ fields: template.fields.filter((_: unknown, index: number) => index !== fieldIndex) });
  };
  const move = (type: 'packets' | 'templates', index: number, delta: number) => { const rows = [...(model[type] ?? [])]; if (index + delta < 0 || index + delta >= rows.length) return; [rows[index], rows[index + delta]] = [rows[index + delta], rows[index]]; changeModel({ [type]: rows }); if (type === 'packets') setPacketIndex(index + delta); else setTemplateIndex(index + delta); };
  return <div className="vtm-protocol-settings">
    {tab === 'summary' ? <div className="vtm-detail-fields">
      <div className="vtm-detail-field"><span>遥测 ID 格式</span><div className="vtm-setting-row"><span>{value.telemetryIdFixedPrefix ?? 'TMK'} + 编号{value.telemetryIdIncludesPacketNumber === false ? '' : '（含分包序号）'} · 示例 {formatExample(value, packet?.name ?? packet?.id ?? String(value.telemetryIdDefaultPacket ?? '1'))}</span><button onClick={()=>setTab('id')}>设置…</button></div></div>
      <label>分包<select aria-label="选择分包" value={packetIndex} onChange={event=>setPacketIndex(Number(event.target.value))}><option value={-1}>全部分包</option>{packets.map((item,index)=><option key={item.id} value={index}>{item.name ?? item.id}</option>)}</select></label>
      <div className="vtm-detail-field"><span>包设置</span><div className="vtm-setting-row"><span>{packet ? templates.find(item=>item.id===packet.templateId)?.name ?? packet.templateId ?? '无报文模板' : '请选择具体分包'}</span><button onClick={()=>{if(packetIndex<0&&packets.length)setPacketIndex(0);setTab('packets');}}>管理分包…</button><button onClick={()=>setTab('templates')}>报文模板…</button></div></div>
      <div className="vtm-detail-field"><span>分包条件</span><div className="vtm-setting-row"><span>{!packet ? '请选择具体分包' : packet.condition?.kind && packet.condition.kind!=='none' ? '已设置' : '不限制'}</span><button disabled={!packet} onClick={()=>setTab('condition')}>设置…</button></div></div>
      <div className="vtm-detail-field"><span>高级设置</span><div><button onClick={()=>setTab('advanced')}>设置…</button></div></div>
    </div> : <div className="vtm-toolbar"><button onClick={()=>setTab('summary')}>返回协议与分包设置</button></div>}
    {tab === 'id' && <section className="vtm-id-format-settings">
      <div className="vtm-form-grid">
        <label>固定前段<input aria-label="遥测 ID 固定前段" value={value.telemetryIdFixedPrefix ?? 'TMK'} onChange={event => onChange({ ...value, telemetryIdFixedPrefix: event.target.value })}/></label>
        <label><input type="checkbox" checked={value.telemetryIdIncludesPacketNumber !== false} onChange={event => onChange({ ...value, telemetryIdIncludesPacketNumber: event.target.checked })}/>包含分包序号</label>
        <label>自动编号位数<input type="number" min={1} max={9} value={value.telemetryIdNumberWidth ?? 3} onChange={event => onChange({ ...value, telemetryIdNumberWidth: Math.max(1, Math.min(9, Number(event.target.value) || 1)) })}/></label>
        <label>自动编号起始值<input type="number" min={0} value={value.telemetryIdNumberStart ?? 1} onChange={event => onChange({ ...value, telemetryIdNumberStart: Math.max(0, Number(event.target.value) || 0) })}/></label>
        <label>自动编号结束值<input type="number" min={Number(value.telemetryIdNumberStart ?? 1)} max={10 ** Number(value.telemetryIdNumberWidth ?? 3) - 1} value={value.telemetryIdNumberEnd ?? (10 ** Number(value.telemetryIdNumberWidth ?? 3) - 1)} onChange={event => onChange({ ...value, telemetryIdNumberEnd: Number(event.target.value) })}/></label>
        {!packet && <label>默认固定后段<input value={value.telemetryIdFixedSuffix ?? ''} onChange={event => onChange({ ...value, telemetryIdFixedSuffix: event.target.value })}/></label>}
      </div>
      <p className="vtm-id-format-preview">当前示例：{formatExample(value, packet?.name ?? packet?.id ?? String(value.telemetryIdDefaultPacket ?? '1'))} · 后续新增使用新格式，现有定义保持不变。</p>
      {packet && <PacketIdSettings value={value} onChange={onChange} packetName={packet.name ?? packet.id}/>}
      <button disabled={!definitions.length || !onRenumber} onClick={onRenumber}>立即按分包和表格顺序重新编号现有遥测</button>
      <p className="vtm-muted">重新编号会检查编号容量，并更新可唯一定位的公式、条件和来源引用。</p>
    </section>}
    {tab === 'condition' && packet && <ConditionEditor value={packet.condition} definitions={definitions} onChange={condition=>changePacket({condition})}/>}
    {tab === 'packets' && <><div className="vtm-toolbar"><label>分包<select aria-label="选择分包" value={packetIndex} onChange={e => setPacketIndex(Number(e.target.value))}>{packets.map((p, i) => <option key={p.id} value={i}>{p.name || p.id}</option>)}</select></label><button onClick={() => { changeModel({ packets: [...packets, { id: 'packet_' + crypto.randomUUID(), name: '新分包', templateId: templates[0]?.id ?? '', byte_order: 'inherit', match: [] }] }); setPacketIndex(packets.length); }}>新建分包</button><button disabled={!packet} onClick={deletePacket}>删除分包</button><button disabled={!packet} onClick={() => move('packets', packetIndex, -1)}>上移</button><button disabled={!packet} onClick={() => move('packets', packetIndex, 1)}>下移</button></div>{packet && <><details><summary>遥测 ID 格式</summary><PacketIdSettings value={value} onChange={onChange} packetName={packet.name||packet.id}/></details><div className="vtm-form-grid vtm-packet-fields"><label>分包名称<input value={packet.name ?? ''} onChange={e => changePacket({ name: e.target.value })}/></label><label>分包 ID<input value={packet.id ?? ''} onChange={e => changePacket({ id: e.target.value })}/></label><label>报文模板<select value={packet.templateId ?? ''} onChange={e => changePacket({ templateId: e.target.value })}><option value="">无模板</option>{templates.map(t => <option key={t.id} value={t.id}>{t.name ?? t.id}</option>)}</select></label><label>包级字节序<select value={packet.byte_order ?? 'inherit'} onChange={e => changePacket({ byte_order: e.target.value })}><option value="inherit">继承字段设置</option><option value="big">大端</option><option value="little">小端</option></select></label><label>最小报文长度<input type="number" min={1} value={packet.minimumFrameBytes ?? ''} onChange={e => { const next = { ...packet }; if (e.target.value) next.minimumFrameBytes = Number(e.target.value); else delete next.minimumFrameBytes; changePacket({ minimumFrameBytes: next.minimumFrameBytes }); }}/></label></div><details><summary>包头字段匹配</summary><SizingTable id="packetMatch" labels={['模板字段','期望值（支持精确整数文本）','']} sizes={[160,230,68]}><tbody>{(packet.match ?? []).map((match: Definition, index: number) => <tr key={index}><td><select value={match.fieldId} onChange={e => changePacket({ match: packet.match.map((m: Definition, i: number) => i === index ? { ...m, fieldId: e.target.value } : m) })}>{(templates.find(t => t.id === packet.templateId)?.fields ?? []).map((f: Definition) => <option key={f.id} value={f.id}>{f.name ?? f.id}</option>)}</select></td><td><input value={match.value ?? ''} onChange={e => changePacket({ match: packet.match.map((m: Definition, i: number) => i === index ? { ...m, value: e.target.value } : m) })}/></td><td><button onClick={() => changePacket({ match: packet.match.filter((_: unknown, i: number) => i !== index) })}>删除</button></td></tr>)}</tbody></SizingTable><button disabled={!packet.templateId} onClick={() => changePacket({ match: [...(packet.match ?? []), { fieldId: templates.find(t => t.id === packet.templateId)?.fields?.[0]?.id ?? '', value: '0' }] })}>添加匹配</button></details><details><summary>分包条件</summary><ConditionEditor value={packet.condition} definitions={definitions} onChange={condition => changePacket({ condition })}/></details></>}</>}
    {tab === 'templates' && <><div className="vtm-toolbar"><select aria-label="选择报文模板" value={templateIndex} onChange={e => setTemplateIndex(Number(e.target.value))}>{templates.map((t, i) => <option key={t.id} value={i}>{t.name ?? t.id}</option>)}</select><button onClick={() => { changeModel({ templates: [...templates, { id: 'template_' + crypto.randomUUID(), name: '新模板', fields: [], payload: { offsetBit: 0 } }] }); setTemplateIndex(templates.length); }}>新建模板</button><button disabled={!template} onClick={deleteTemplate}>删除模板</button></div>{template && <><div className="vtm-form-grid"><label>模板名称<input value={template.name ?? ''} onChange={e => changeTemplate({ name: e.target.value })}/></label><label>模板 ID<input value={template.id} onChange={e => changeTemplate({ id: e.target.value })}/></label><label>有效载荷起始位<input type="number" min={0} value={template.payload?.offsetBit ?? 0} onChange={e => changeTemplate({ payload: { ...template.payload, offsetBit: Number(e.target.value) } })}/></label></div><SizingTable id="frameFields" labels={['字段 ID', '名称', '起始位', '位宽', '字节序', '位序', '角色', '包长解释', '']} sizes={[110,120,72,68,98,98,115,110,68]}><tbody>{(template.fields ?? []).map((f: Definition, index: number) => <tr key={index}>{['id', 'name', 'startBit', 'width', 'byteOrder', 'bitNumbering', 'role'].map(key => <td key={key}>{['byteOrder', 'bitNumbering', 'role'].includes(key) ? <select value={f[key] ?? ''} onChange={e => { const fields = [...template.fields]; const next = { ...fields[index], [key]: e.target.value }; if (key === 'role') { if (e.target.value === 'packet_length') next.lengthInterpretation = next.lengthInterpretation ?? 'pending_real_packet_validation'; else delete next.lengthInterpretation; } fields[index] = next; changeTemplate({ fields }); }}>{(key === 'byteOrder' ? ['BigEndian', 'LittleEndian'] : key === 'bitNumbering' ? ['MSB0', 'LSB0'] : ['normal', 'magic', 'packet_identifier', 'sequence_counter', 'packet_length', 'timestamp', 'checksum', 'reserved']).map(v => <option key={v}>{v}</option>)}</select> : <input type={['startBit', 'width'].includes(key) ? 'number' : 'text'} value={f[key] ?? ''} onChange={e => updateTemplateField(index,key,e.target.value)}/>}</td>)}<td>{f.role === 'packet_length' ? <select aria-label={String(f.name ?? f.id) + '包长解释'} value={f.lengthInterpretation ?? 'pending_real_packet_validation'} onChange={e => { const fields = [...template.fields]; fields[index] = { ...fields[index], lengthInterpretation: e.target.value }; changeTemplate({ fields }); }}><option value="frame_bytes">字段值等于完整报文长度</option><option value="data_bytes_minus_one">字段值加 1 等于报文数据长度</option><option value="pending_real_packet_validation">待实际报文验证</option></select> : <span>—</span>}</td><td><button onClick={() => deleteTemplateField(index)}>删除</button></td></tr>)}</tbody></SizingTable><button onClick={() => changeTemplate({ fields: [...(template.fields ?? []), { id: 'field_' + crypto.randomUUID(), name: '新字段', startBit: 0, width: 8, byteOrder: 'BigEndian', bitNumbering: 'MSB0', role: 'normal' }] })}>添加模板字段</button></>}</>}
    {tab === 'advanced' && <><div className="vtm-form-grid"><label>位置参考<select value={model.offsetBase ?? 'packet_start'} onChange={e => changeModel({ offsetBase: e.target.value })}><option value="packet_start">报文起始</option><option value="payload_start">有效载荷起始</option></select></label><label>默认字节序<select value={value.defaultEndianness ?? 'BigEndian'} onChange={e => onChange({ ...value, defaultEndianness: e.target.value })}><option value="BigEndian">大端</option><option value="LittleEndian">小端</option></select></label><label>新遥测起点策略<select value={value.defaultNewTelemetryStart ?? 'NextByte'} onChange={e => onChange({ ...value, defaultNewTelemetryStart: e.target.value })}><option value="NextByte">下一字节 D7</option><option value="NextBit">紧接上一遥测下一位</option></select></label><label>默认位序<select value={value.defaultBitNumbering ?? 'LSB0'} onChange={e => onChange({ ...value, defaultBitNumbering: e.target.value })}><option value="LSB0">LSB0</option><option value="MSB0">MSB0</option></select></label></div><fieldset className="vtm-framing-settings"><legend>报文封装与拆包</legend><label><input type="checkbox" checked={model.datagramFraming?.lengthPrefix16 ?? false} onChange={e => changeModel({ datagramFraming: { ...(model.datagramFraming ?? {}), lengthPrefix16: e.target.checked } })}/>16 位长度前缀</label><label><input type="checkbox" checked={model.datagramFraming?.markerLength32 ?? false} onChange={e => changeModel({ datagramFraming: { ...(model.datagramFraming ?? {}), markerLength32: e.target.checked } })}/>FEFEFEFE 长度封装</label><label><input type="checkbox" checked={model.datagramFraming?.concatenatedPackets ?? false} onChange={e => changeModel({ datagramFraming: { ...(model.datagramFraming ?? {}), concatenatedPackets: e.target.checked } })}/>允许组合报文</label><label>尾部零填充字节数<select value={model.datagramFraming?.trailingZeroPaddingBytes ?? 0} onChange={e => changeModel({ datagramFraming: { ...(model.datagramFraming ?? {}), trailingZeroPaddingBytes: Number(e.target.value) } })}><option value={0}>0</option><option value={2}>2</option></select></label><p className="vtm-muted">修改时保留现有封装解释；包长字段的单位按对应模板的“包长解释”确定。</p></fieldset></>}
  </div>;
}

function PacketIdSettings({value,onChange,packetName}:{value:Definition;onChange(value:Definition):void;packetName:string}) {
  const sequences=value.telemetryIdPacketSequences??{},suffixes=value.telemetryIdPacketSuffixes??{},automatic=sequences[packetName]==null;
  return <fieldset><legend>此分包的遥测 ID 格式</legend><div className="vtm-form-grid vtm-packet-id-fields"><label><input type="checkbox" checked={automatic} onChange={e=>{const next={...sequences};if(e.target.checked)delete next[packetName];else next[packetName]=1;onChange({...value,telemetryIdIncludesPacketNumber:true,telemetryIdPacketSequences:next});}}/>按分包顺序自动设置序号</label><label>分包序号<input type="number" min={1} max={999999999} disabled={automatic} value={sequences[packetName]??''} placeholder="自动" onChange={e=>onChange({...value,telemetryIdIncludesPacketNumber:true,telemetryIdPacketSequences:{...sequences,[packetName]:Number(e.target.value)}})}/></label><label>此包固定后段<input value={suffixes[packetName]??value.telemetryIdFixedSuffix??''} onChange={e=>onChange({...value,telemetryIdIncludesPacketNumber:true,telemetryIdPacketSuffixes:{...suffixes,[packetName]:e.target.value}})}/></label><button disabled={suffixes[packetName]==null} onClick={()=>{const next={...suffixes};delete next[packetName];onChange({...value,telemetryIdPacketSuffixes:next});}}>恢复全局后缀</button></div></fieldset>;
}
