import React from 'react';

const terminals = {
  VXWORK: '前置站 VX', VXWORKBB: '系统管理单元', VXWORKB: '综1模拟器', VXWORKC: '高通模拟器',
};
const numbers = [
  ['function_id', '功能号', 65535], ['interface_id', '接口号', 65535], ['unit_id', '部件号', 255],
] as const;
type Binding = Record<string, any>;
type Props = { value: Binding; change(value: Binding): void; disabled?: boolean };

export const blankControl = { node: '', function_id: '', interface_id: '', unit_id: '', split_994: false };

function validNumber(value: unknown, maximum: number) {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= maximum;
}

export function validControl(value: Binding) {
  return Object.hasOwn(terminals, value.node) && numbers.every(([key, , max]) => validNumber(value[key], max)) &&
    (value.split_994 == null || typeof value.split_994 === 'boolean');
}

export function withControl(metadata: Binding, binding: Binding) {
  const next = { ...metadata, sunwise_control: binding } as Binding;
  if (metadata.sunwise_control?.node !== binding.node) delete next.default_interface_id;
  return next;
}

export function ControlNode({ value, change, disabled }: Props) {
  return <label>主控终端<select aria-label="主控终端" disabled={disabled} required value={value.node}
    onChange={event => change({ ...value, node: event.target.value })}>
    {!value.node && <option value="" disabled>选择终端</option>}
    {Object.entries(terminals).map(([key, name]) =>
      <option key={key} value={key}>{name} · {key}</option>)}
  </select></label>;
}

export function ControlFields({ value, change, disabled }: Props) {
  return <>
    {numbers.map(([key, label, maximum]) => <label key={key}>{label}
      <input aria-label={label} type="number" min="0" max={maximum} step="1" required disabled={disabled}
        placeholder={'0–' + maximum} value={value[key] ?? ''}
        aria-invalid={value[key] !== '' && !validNumber(value[key], maximum)}
        onChange={event => change({ ...value, [key]: event.target.value === '' ? '' : event.target.valueAsNumber })}/>
    </label>)}
    <label>分帧<select aria-label="主控分帧" disabled={disabled} value={value.split_994 ? 'split' : 'single'}
      onChange={event => change({ ...value, split_994: event.target.value === 'split' })}>
      <option value="single">单帧</option><option value="split">按 994 字节分帧</option>
    </select></label>
  </>;
}
