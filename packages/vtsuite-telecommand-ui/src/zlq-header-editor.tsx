import { TableHead } from './catalog-head.js';
import React, { useLayoutEffect, useRef, useState } from 'react';
import type { FieldRow, TcState, TelecommandController } from './controller.js';
import { headerOptions, formatHeaderHex, parseHeaderHex } from './zlq-header.js';
import { ZlqHeaderInput } from './zlq-header-input.js';
import { fixedHeaderGroups, lookupPatch, splitFixedHeader, validateHeaderLookup, type LookupLine } from './zlq-header-editor-model.js';
import { packetRoleLabel } from './workspace-actions.js';

type Props = { controller: TelecommandController; state: TcState; rows: FieldRow[] };

function LookupDialog({ field, state, save, close }: {
  field: FieldRow['field']; state: TcState; close(): void;
  save(options: { value: number; label: string }[]): void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const destination = field.packet_role === 'destination_address';
  const bits = Number(field.packet_bit_width);
  const [rows, setRows] = useState<LookupLine[]>(() =>
    headerOptions(field, state.protocolDraft?.commands).map(({ label, value }) => ({ label, hex: formatHeaderHex(value, bits) })));
  const [selected, select] = useState(0);
  const [submitted, setSubmitted] = useState(false);
  const check = validateHeaderLookup(rows, bits);
  const issue = submitted && check.message;
  const focusRow = useRef<number>();
  useLayoutEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  useLayoutEffect(() => {
    if (focusRow.current === undefined) return;
    const input = ref.current?.querySelectorAll<HTMLInputElement>('tbody tr td:first-child input')[focusRow.current];
    input?.focus();
    input?.select();
    focusRow.current = undefined;
  }, [rows.length]);
  const change = (index: number, patch: Partial<LookupLine>) =>
    setRows(rows.map((row, i) => index === i ? { ...row, ...patch } : row));
  const title = packetRoleLabel(field) + '对查值';
  const name = destination ? '单机名称' : '候选名称';
  return <dialog ref={ref} className="vtc-header-options" aria-label={title} onCancel={close}
      onKeyDown={e => { e.stopPropagation(); if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') e.preventDefault(); }}>
    <form onSubmit={event => {
      event.preventDefault();
      if (check.options) { save(check.options); close(); }
      else { setSubmitted(true); select(check.index); ref.current?.querySelectorAll('tbody tr')[check.index]?.scrollIntoView({ block: 'nearest' }); }
    }}>
      <header><strong>{title}</strong><span>{destination ? '仅当前指令' : '当前协议库共享'}</span>
        <button type="button" aria-label="关闭对查值" onClick={close}>×</button>
      </header>
      <div className="vtc-header-options-table">
        <table>
          <TableHead name="zlq-header" titles={[destination ? '目的地址 HEX' : '原码 HEX', name]} bases={[145,215]}/>
          <tbody>{rows.map((row, i) =>
            <tr key={i} aria-selected={selected === i} data-invalid={issue && check.index === i ? true : undefined}
              onFocus={() => select(i)} onClick={() => select(i)}>
              <td><input aria-label={'第 ' + (i + 1) + ' 行 HEX'} value={row.hex} placeholder={destination ? '0404' : '84'}
                spellCheck={false} onChange={event => change(i, { hex: event.target.value })}/></td>
              <td><input aria-label={'第 ' + (i + 1) + ' 行' + name} value={row.label} placeholder={name}
                onChange={event => change(i, { label: event.target.value })}/></td>
            </tr>)}</tbody>
        </table>
        {!rows.length && <p>暂无候选值</p>}
      </div>
      {issue && <div className="vtc-form-error" role="alert">{issue}</div>}
      <footer>
        <button type="button" onClick={() => {
          focusRow.current = rows.length;
          select(rows.length);
          setRows([...rows, { hex: '', label: '' }]);
        }}>＋ 添加候选值</button>
        <button type="button" disabled={!rows.length} onClick={() => {
          setRows(rows.filter((_, i) => i !== selected));
          select(Math.max(0, Math.min(selected, rows.length - 2)));
        }}>删除候选值</button>
        <span/>
        <button type="button" onClick={close}>取消</button>
        <button type="submit" disabled={!!state.busy} className="vtc-primary">确定</button>
      </footer>
    </form>
  </dialog>;
}

export function ZlqCommonInputs({ rows, state, controller }: Props) {
  const [editing, setEditing] = useState<number>();
  return <div className="vtc-zlq-common-inputs" aria-label="CCSDS/PUS 常用参数">
    {rows.map(row => {
      const field = controller.currentField(row);
      const fixed = field.input_mode === 'fixed';
      const assign = (next: number | '') => {
        if (fixed) controller.editField(row.index,
          next === '' ? { packet_fixed_value_configured: false } : { fixed_value: next, packet_fixed_value_configured: true },
          next === '' ? ['fixed_value'] : []);
        else if (next === '') controller.editField(row.index, {}, ['initial_value', 'input_value', 'inputValue']);
        else controller.editField(row.index, { initial_value: next });
      };
      const label = packetRoleLabel(field);
      return <div className="vtc-header-choice" key={field.packet_role}>
        <span>{label}</span>
        <ZlqHeaderInput editDefinition field={field} commands={state.protocolDraft?.commands} label={label} disabled={!!state.busy}
          value={fixed ? field.fixed_value : field.initial_value} onChange={assign}/>
        <button type="button" disabled={!!state.busy} aria-label={label + '对查值'} onClick={() => setEditing(row.index)}>对查值</button>
        {editing === row.index && <LookupDialog field={field} state={state} close={() => setEditing(undefined)}
          save={options => controller.editField(row.index, lookupPatch(field, options))}/>}
      </div>;
    })}
  </div>;
}

function FixedInput({ group, controller }: {
  group: ReturnType<typeof fixedHeaderGroups>[number]; controller: TelecommandController;
}) {
  const [typing, setTyping] = useState<string>();
  const { label, fields, hex, bits, automatic } = group;
  return <label title={automatic ? '自动计算' : label + ' · ' + bits / 8 + ' 字节 HEX'}>
    {label}
    {automatic ? <output>自动计算</output> :
      <input aria-label={label + ' HEX'} value={typing ?? hex} placeholder="HEX" spellCheck={false}
        onBlur={() => setTyping(undefined)} onChange={event => {
          const text = event.target.value;
          const value = parseHeaderHex(text, bits);
          if (/^0x$/i.test(text.trim())) { setTyping(text); return; }
          if (text.trim() && value === undefined) return;
          setTyping(text);
          for (const { index, fixed } of splitFixedHeader(fields, value)) {
            if (fixed === undefined) controller.editField(index, { packet_fixed_value_configured: false }, ['fixed_value']);
            else controller.editField(index, { fixed_value: fixed, packet_fixed_value_configured: true });
          }
        }}/>}
  </label>;
}

export function ZlqFixedInputs({ rows, state, controller }: Props) {
  const groups = fixedHeaderGroups(rows.map(row => ({ ...row, field: controller.currentField(row) })));
  return <fieldset className="vtc-header-fixed" disabled={!!state.busy} aria-label="固定包头 HEX">
    {groups.map(group => <FixedInput key={group.label} group={group} controller={controller}/>)}
  </fieldset>;
}
