import { changeLookup, lookupRows } from './lookup-wire.js';
import { TableHead } from './catalog-head.js';
import React, { useState } from 'react';
import type { TelecommandController } from './controller.js';
import { Frame } from './modal-frame.js';
import {
  bitHex, bitInteger, firstFreeBit, bitDefinitionsIssue, bitRangeWidth, candidateIssue, candidateRangeIssue, fieldEndian, fieldSumLabels, rangeIssue, resolvedEditorType, splitFieldSum,
  resolvedWireType, type BitDefinition, type Candidate, type SpecialFieldKind,
} from './field-rules.js';

type Field = Record<string, any>;
type FieldEditor = SpecialFieldKind | 'advanced' | 'change-type';
export interface FieldDialogState {
  kind: 'field-editor';
  editor: FieldEditor;
  index: number;
  field: Field;
  fieldNames?: string[];
  fieldLabels?: Record<string, string>;
  transition?: { patch: Field; remove: string[] };
}

function CandidateTable({ items, onChange, mode }: { items: Candidate[]; onChange(items: Candidate[]): void; mode: 'lookup' | 'combination' | 'bit' }) {
  const [selected, select] = useState(-1);
  const valueLabel = mode === 'combination' ? '组合编码 HEX' : mode === 'bit' ? '位值（HEX）' : '原码';
  const nameLabel = mode === 'combination' ? '操作名称' : mode === 'bit' ? '名称' : '候选名称';
  const update = (index: number, patch: Partial<Candidate>) => onChange(items.map((row, at) => at === index ? { ...row, ...patch } : row));
  const add = () => { onChange([...items, { value: mode === 'combination' ? '00' : mode === 'bit' ? '0x0' : '0', label: mode === 'bit' ? '新选项' : '' }]); select(items.length); };
  const remove = () => { onChange(items.filter((_, i) => i !== selected)); select(Math.min(selected, items.length - 2)); };
  const valueCell = (row: Candidate, i: number) => <td key="value"><input aria-label={`${valueLabel} ${i + 1}`} value={row.value} onChange={e => update(i, { value: e.target.value })}/></td>;
  const nameCell = (row: Candidate, i: number) => <td key="name"><input aria-label={`${nameLabel} ${i + 1}`} value={row.label ?? ''} onChange={e => update(i, { label: e.target.value })}/></td>;
  return <>
    <div className="vtc-field-table-scroll">
      <table className="vtc-form-table"><TableHead name={'field-options-' + mode} titles={mode === 'bit' ? [nameLabel, valueLabel] : [valueLabel, nameLabel]}/>
        <tbody>{items.map((row, i) => <tr key={i} className={i === selected ? 'is-selected' : undefined} onClick={() => select(i)} onFocus={() => select(i)}>
          {mode === 'bit' ? [nameCell(row, i), valueCell(row, i)] : [valueCell(row, i), nameCell(row, i)]}
        </tr>)}</tbody>
      </table>
    </div>
    <div className="vtc-field-table-actions"><button type="button" onClick={add}>{mode === 'bit' ? '添加选项' : '添加候选项'}</button><button type="button" disabled={selected < 0} onClick={remove}>{mode === 'bit' ? '删除选项' : '删除候选项'}</button></div>
  </>;
}

export function FieldDialog({ controller, modal }: { controller: TelecommandController; modal: FieldDialogState }) {
  const { editor, field, index } = modal;
  const [error, setError] = useState('');
  const [options, setOptions] = useState<Candidate[]>(() => editor === 'lookup' ? lookupRows(field) : structuredClone(field.input_options ?? []));
  const [bits, setBits] = useState<BitDefinition[]>(() => structuredClone(field.bit_items ?? []));
  const [bitIndex, setBitIndex] = useState<number | null>(null);
  const [bitOptions, setBitOptions] = useState<Candidate[]>([]);
  const [selectedBit, setSelectedBit] = useState(-1);
  const ruleKey = editor === 'checksum' ? 'checksum' : 'computed_length';
  const [rule, setRule] = useState(() => ({ algorithm: 'sum', start_field: '', end_field: '', result_type: editor === 'checksum' ? 'uint8' : 'uint16', byte_order: fieldEndian(field), ...field[ruleKey] }));
  const [advanced, setAdvanced] = useState(() => ({ input_mode: String(field.input_mode ?? 'parameter'), memory_role: String(field.memory_role ?? 'none'),
    min: String(field.min ?? ''), max: String(field.max ?? ''), scale: String(field.scale ?? ''), offset: String(field.offset ?? '') }));

  const close = () => controller.patch({ modal: null });
  const apply = (patch: Field, remove?: string[]) => { controller.editField(index, patch, remove); close(); };
  const footer = (onApply: () => void, onCancel = close, label = '应用到草稿') => <>
    <button type="button" onClick={onCancel}>取消</button><button type="button" className="vtc-primary" onClick={onApply}>{label}</button>
  </>;
  const errorText = error && <p className="vtc-form-error" role="alert">{error}</p>;
  const frame = (title: string, body: React.ReactNode, onApply: () => void, className = '') => <Frame
    title={title} controller={controller} className={`vtc-field-dialog ${className}`} footer={footer(onApply)}>{body}{errorText}</Frame>;

  if (editor === 'change-type') {
    const change = modal.transition!;
    return <Frame title="更改字段类型？" controller={controller} className="vtc-field-dialog vtc-field-compact"
      footer={footer(() => apply(change.patch, change.remove), close, '清除并更改')}>
      <p>「{field.name}」改为「{change.patch.input_type}」后，将清除与原类型关联的候选项、计算规则或输入值。</p>
    </Frame>;
  }
  if (editor === 'lookup' || editor === 'combination') {
    const combination = editor === 'combination';
    return frame(combination ? '指令组合定义' : '对查值定义', <CandidateTable items={options} onChange={setOptions} mode={editor}/>, () => {
      if (!combination) {
        const result = changeLookup(field, { rows: options });
        if (!result.patch) return setError(result.issue);
        apply(result.patch);
        return;
      }
      const issue = candidateIssue(options, combination);
      if (issue) return setError(issue);
      apply({ input_options: options.map(option => ({ ...option, value: typeof option.value === 'string' ? option.value.trim() : option.value, label: option.label?.trim() })) }, ['enum', 'enum_entries']);
    });
  }
  if (editor === 'bits') {
    const width = Number(resolvedWireType(field).slice(4));
    const addBit = () => {
      const position = firstFreeBit(bits, width);
      if (position < 0) return setError('当前字段没有可用的空闲位。请先缩小或调整已有位域。');
      setError('');
      setSelectedBit(bits.length);
      setBits([...bits, { name: '新位域', high_bit: position, low_bit: position, candidate_values: [] }]);
    };
    const update = (i: number, patch: Partial<BitDefinition>) => setBits(rows => rows.map((row, at) => i === at ? { ...row, ...patch } : row));
    if (bitIndex !== null) {
      const returnToBits = () => { setBitIndex(null); setError(''); };
      const saveCandidates = () => {
        const issue = candidateRangeIssue(bitOptions, bitRangeWidth(bits[bitIndex], width));
        if (issue) return setError(issue);
        update(bitIndex, { candidate_values: bitOptions.map(option => {
          const value = bitInteger(option.value)!;
          return { ...option, label: option.label?.trim(), value: value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : bitHex(value) };
        }) });
        returnToBits();
      };
      return <Frame title={`位域选项 · ${bits[bitIndex].name || `第 ${bitIndex + 1} 项`}`} controller={controller} onClose={returnToBits}
        className="vtc-field-dialog vtc-field-compact" footer={footer(saveCandidates, returnToBits, '应用到位域')}>
        <CandidateTable items={bitOptions} onChange={setBitOptions} mode="bit"/>{errorText}
      </Frame>;
    }
    return frame('位域定义', <>
      <div className="vtc-field-table-scroll">
        <table className="vtc-form-table vtc-bit-definitions"><TableHead name="bit-fields" titles={['高位','低位','名称','选项']} bases={[84,84,190,140]} minimum={[64,64,108,105]} grow={[0,0,2,1]}/>
          <tbody>{bits.map((bit, i) => <tr key={i} className={i === selectedBit ? 'is-selected' : undefined} onClick={() => setSelectedBit(i)} onFocus={() => setSelectedBit(i)}>
            <td><input aria-label={`高位 ${i + 1}`} type="number" min={0} max={width - 1} value={bit.high_bit} onChange={e => update(i, { high_bit: e.target.value })}/></td>
            <td><input aria-label={`低位 ${i + 1}`} type="number" min={0} max={width - 1} value={bit.low_bit} onChange={e => update(i, { low_bit: e.target.value })}/></td>
            <td><input aria-label={`位域名称 ${i + 1}`} value={bit.name} onChange={e => update(i, { name: e.target.value })}/></td>
            <td><button type="button" onClick={() => {
              if (!bitRangeWidth(bit, width)) return setError(`请先填写第 ${i + 1} 个位域的有效高位和低位。`);
              setError(''); setBitOptions((bit.candidate_values ?? []).map(option => {
                const n = bitInteger(option.value);
                return { ...option, value: n === undefined ? option.value : bitHex(n) };
              })); setBitIndex(i);
            }}>编辑选项{bit.candidate_values?.length ? `（${bit.candidate_values.length}）` : '…'}</button></td>
          </tr>)}</tbody>
        </table>
      </div>
      <div className="vtc-field-table-actions">
        <button type="button" onClick={addBit}>＋ 添加位域</button>
        <button type="button" disabled={selectedBit < 0} onClick={() => { setError(''); setBits(bits.filter((_, i) => i !== selectedBit)); setSelectedBit(Math.min(selectedBit, bits.length - 2)); }}>删除位域</button>
      </div>
    </>, () => {
      const issue = bitDefinitionsIssue(bits, width);
      if (issue) return setError(issue);
      apply({ bit_items: bits.map((bit, i) => {
        // Native also reads these legacy aliases if candidate_values is empty.
        const canonical = { ...bit, name: bit.name.trim() || '位域' + (i + 1),
          high_bit: Number(bit.high_bit), low_bit: Number(bit.low_bit) };
        for (const key of ['values', 'list_values', '_ListPysContent', 'options']) delete (canonical as Field)[key];
        return canonical;
      }) }, ['bitItems']);
    }, 'vtc-bit-dialog');
  }
  if (editor === 'checksum' || editor === 'length') {
    const checksum = editor === 'checksum', names = modal.fieldNames ?? [];
    const resultTypes = checksum ? ['uint8', 'uint16'] : ['uint8', 'uint16', 'uint32'];
    const resultType = rule.result_type === 'uint08' ? 'uint8' : rule.result_type;
    const update = (key: string, value: string) => setRule({ ...rule, [key]: value });
    const { algorithm, invert, supported } = splitFieldSum(rule.algorithm);
    const choice = (label: string, key: string) => <label>{label}<select value={names.includes(rule[key]) ? rule[key] : ''} onChange={e => update(key, e.target.value)}>
      <option value="">请选择字段</option>{names.map(name => <option key={name} value={name}>{modal.fieldLabels?.[name] ?? name}</option>)}
    </select></label>;
    return frame(checksum ? '配置校验和' : '配置自动长度', <div className="vtc-field-rule-grid">
      {checksum && <label>算法<select value={algorithm} onChange={e => update('algorithm', e.target.value + (invert ? '_not' : ''))}>
        {!supported && <option value={algorithm}>不支持的算法</option>}
        {Object.entries(fieldSumLabels).map(([id, name]) => <option key={id} value={id}>{name}</option>)}
      </select></label>}
      {choice('起始字段', 'start_field')}{choice('结束字段', 'end_field')}
      {checksum && <label>按位取反<input type="checkbox" checked={invert} onChange={e => update('algorithm', algorithm + (e.target.checked ? '_not' : ''))}/></label>}
      <label>{checksum ? '保留结果' : '结果类型'}<select value={resultTypes.includes(resultType) ? resultType : ''} onChange={e => update('result_type', e.target.value)}>
        {!resultTypes.includes(resultType) && <option value="">请选择结果类型</option>}
        {resultTypes.map(type => <option key={type} value={type}>{checksum ? (type === 'uint8' ? '低 8 位（1 字节）' : '全部 16 位（2 字节）') : type.slice(4) + ' 位无符号整数'}</option>)}
      </select></label>
      {resultType !== 'uint8' && <label>输出字节序<select value={rule.byte_order} onChange={e => update('byte_order', e.target.value)}><option value="big">大端</option><option value="little">小端</option></select></label>}
    </div>, () => {
      const issue = rangeIssue(names, rule.start_field, rule.end_field);
      if (issue) return setError(issue);
      if (!resultTypes.includes(resultType)) return setError('请选择支持的结果类型。');
      const config = { start_field: rule.start_field, end_field: rule.end_field, result_type: resultType, byte_order: rule.byte_order };
      if (checksum && !supported) return setError('请选择支持的校验算法。');
      apply({ [ruleKey]: checksum ? { algorithm: rule.algorithm, ...config } : config, byte_order: rule.byte_order, output_type: resultType === 'uint8' ? 'uint08' : resultType });
    }, 'vtc-field-compact');
  }

  const type = resolvedEditorType(field);
  const fixedAllowed = !['对查值', '指令组合', '按位编辑', '校验和', '自动长度'].includes(type);
  const numericLabels = { min: '最小值', max: '最大值', scale: '比例', offset: '偏移' };
  const numericKeys = Object.keys(numericLabels) as (keyof typeof numericLabels)[];
  const memoryLabels = { none: '无', write_count: '修改单元数', write_address: '修改地址', write_data: '修改数据', dump_address: '下卸地址', dump_length: '下卸长度' };
  return frame('高级字段属性', <div className="vtc-field-rule-grid">
    {fixedAllowed && <label>输入方式<select value={advanced.input_mode === 'fixed' ? 'fixed' : type === '原码' ? 'raw' : 'parameter'} onChange={e => setAdvanced({ ...advanced, input_mode: e.target.value })}>
      <option value={type === '原码' ? 'raw' : 'parameter'}>生成时填写</option><option value="fixed">协议常量</option>
    </select></label>}
    <label>内存字段角色<select value={advanced.memory_role} onChange={e => setAdvanced({ ...advanced, memory_role: e.target.value })}>{Object.entries(memoryLabels).map(([role, label]) => <option value={role} key={role}>{label}</option>)}</select></label>
    {numericKeys.map(key => <label key={key}>{numericLabels[key]}<input inputMode="decimal" value={advanced[key]} onChange={e => setAdvanced({ ...advanced, [key]: e.target.value })}/></label>)}
  </div>, () => {
    const patch: Field = { memory_role: advanced.memory_role };
    const remove: string[] = [];
    if (fixedAllowed) patch.input_mode = advanced.input_mode === 'fixed' ? 'fixed' : type === '原码' ? 'raw' : 'parameter';
    if (patch.input_mode && patch.input_mode !== 'fixed') remove.push('fixed_value', 'fixedValue');
    for (const key of numericKeys) {
      const text = advanced[key].trim();
      if (!text) { remove.push(key); continue; }
      const value = Number(text);
      if (!Number.isFinite(value)) return setError(`${numericLabels[key]}需要有效数字。`);
      patch[key] = value;
    }
    if (patch.min > patch.max) return setError('最小值不能大于最大值。');
    apply(patch, remove);
  }, 'vtc-field-compact');
}
