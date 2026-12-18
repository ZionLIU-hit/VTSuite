import React, { useState } from 'react';
import { Cancel, Frame } from './modal-frame.js';
import type { TelecommandController } from './controller.js';
import { bitDefinitionsIssue, bitHex, bitInteger, bitLabel, bitRangeWidth, resolvedWireType, type BitDefinition } from './field-rules.js';
import { packBits, unpackBits } from './bit-values.js';

export function BitValueModal({ controller, field, initial }: {
  controller: TelecommandController;
  field: Record<string, any>;
  initial: unknown;
}) {
  const bits: BitDefinition[] = field.bit_items ?? [];
  const width = Number(resolvedWireType(field).slice(4));
  const issue = bitDefinitionsIssue(bits, width);
  const [rows, setRows] = useState(() => unpackBits(bits, initial));
  const [error, setError] = useState('');
  const update = (i: number, text: string) => {
    setError('');
    setRows(rows.map((row, at) => at === i ? text : row));
  };
  const apply = () => {
    try {
      const packed = packBits(bits, width, rows, initial);
      controller.setValue(field.name, packed);
      controller.patch({ modal: null });
      void controller.flushValues();
    } catch (e) { setError((e as Error).message); }
  };
  return <Frame title={'位域编辑 · ' + field.name} className="vtc-field-dialog vtc-bit-values" controller={controller}
    footer={<><Cancel controller={controller}/><button className="vtc-primary" disabled={!!issue} onClick={apply}>应用取值</button></>}>
    {!issue && bits.map((bit, i) => {
      const label = bitLabel(bit);
      const max = (1n << BigInt(bitRangeWidth(bit, width))) - 1n;
      const options = bit.candidate_values ?? [];
      return <label key={i}><span>{label}</span>
        {options.length > 0 ? <select aria-label={label} value={rows[i]} onChange={e => update(i, e.target.value)}>
          <option value="">请选择</option>
          {rows[i] && !options.some(option => bitInteger(option.value)?.toString() === rows[i]) &&
            <option value={rows[i]}>当前值（{rows[i]}）</option>}
          {options.map((option, j) => {
            const value = bitInteger(option.value)!;
            return <option value={value.toString()} key={j}>{option.label ? option.label + '（' + bitHex(value) + '）' : bitHex(value)}</option>;
          })}
        </select> : <input aria-label={label} value={rows[i]} placeholder={'0..' + max}
          onChange={e => update(i, e.target.value)}/>}
      </label>;
    })}
    {(issue || error) && <p className="vtc-form-error" role="alert">{issue || error}</p>}
  </Frame>;
}
