import React from 'react';
import { LookupInput, valueText } from './lookup-input.js';
import { ZlqHeaderInput } from './zlq-header-input.js';
import { isHeaderRole } from './zlq-header.js';
export { valueText, matchingLookupOptions } from './lookup-input.js';
import { packedBitText } from './bit-values.js';
import { bitLabel, resolvedEditorType, resolvedWireType } from './field-rules.js';

export function automaticFieldText(field: Record<string, any>, preview: Record<string, any> | undefined, index: number) {
  // Use the complete preview's numeric results, independent of the displayed HEX page.
  if (resolvedEditorType(field) === '校验和' || field.packet_role === 'packet_checksum') {
    const item = preview?.fieldChecksums?.find((entry: { fieldIndex: number }) => entry.fieldIndex === index);
    if (field.checksum?.algorithm === 'unconfigured' || item?.valid === false) return '未配置算法';
    if (!Number.isInteger(item?.value)) return '自动计算';
    const digits = resolvedWireType(field) === 'uint08' ? 2 : 4;
    return '0x' + item.value.toString(16).toUpperCase().padStart(digits, '0');
  }
  const length = preview?.fieldLengths?.[index];
  return Number.isInteger(length) ? String(length) : '自动计算';
}

export function ValueEditor({ field, value, preview, index = -1, disabled, onChange, onBits, onBlur, onLookupValidity }: { field: Record<string, any>; preview?: Record<string, any>; index?: number; disabled?: boolean; value: any; onChange(value: any): void; onBits(): void; onBlur?(): void; onLookupValidity?(valid: boolean): void }) {
  const fixed = field.input_mode === 'fixed', automatic = field.packet_field_automatic || ['校验和', '自动长度'].includes(resolvedEditorType(field));
  if (automatic) return <output className="vtc-muted" title="自动计算">{automaticFieldText(field, preview, index)}</output>;
  if (fixed) return <span className="vtc-fixed-value">{valueText(field.fixed_value)}</span>;
  if (isHeaderRole(field.packet_role)) return <ZlqHeaderInput field={field} value={value} disabled={disabled}
    onLookupValidity={onLookupValidity} onChange={onChange} onBlur={onBlur}/>;
  if (field.bit_items?.length || resolvedEditorType(field) === '按位编辑') return <button type="button" className="vtc-bit-value"
    title={field.bit_items?.map(bitLabel).join('，')} onBlur={onBlur} onClick={onBits}>
    {packedBitText(field.bit_items ?? [], Number(resolvedWireType(field).slice(4)), value)}
  </button>;
  const options = field.input_options;
  if (options?.length) {
    const stored = JSON.stringify(value);
    const selected = options.find((option: any) => JSON.stringify(option.value) === stored);
    return <LookupInput label={`参数 ${field.name}`} options={options} selected={selected} fallback={valueText(value)}
      disabled={disabled || field.read_only || field.readOnly} onBlur={onBlur} onChange={onChange} onLookupValidity={onLookupValidity}/>;
  }
  const numeric = /^(u|s|float)/i.test(resolvedEditorType(field));
  return <input type="text" inputMode={numeric ? 'decimal' : undefined} required={field.required !== false} aria-label={`参数 ${field.name}`} value={valueText(value)} onBlur={onBlur} onChange={event => onChange(event.target.value)}/>;
}
