import React, { useMemo } from 'react';
import { LookupInput } from './lookup-input.js';
import { formatHeaderHex, headerNumber, headerOptions } from './zlq-header.js';

interface Props {
  field: Record<string, any>;
  value: unknown;
  commands?: readonly Record<string, any>[];
  onChange(value: number | ''): void;
  onBlur?(): void;
  label?: string;
  disabled?: boolean;
  editDefinition?: boolean;
  onLookupValidity?(valid: boolean): void;
}

export function ZlqHeaderInput({ field, value, commands, onChange, onBlur, disabled, label, editDefinition, onLookupValidity }: Props) {
  const role = field.packet_role;
  const address = role === 'destination_address';
  const bits = address ? 16 : 8;
  const caption = label ?? (address ? '目的地址' : role === 'service_type' ? '业务类型' : '业务子类型');
  const options = useMemo(() => headerOptions(field, commands), [field, commands]);
  const hex = formatHeaderHex(headerNumber(field, value), bits);
  const selected = options.find(option => formatHeaderHex(option.value, bits) === hex);
  return <LookupInput label={caption} options={options} selected={selected} role={role} bits={bits}
    disabled={disabled || field.read_only || field.readOnly || (!editDefinition && field.input_mode === 'fixed')}
    fallback={hex || String(value ?? '')} onChange={onChange} onBlur={onBlur} onLookupValidity={onLookupValidity}/>;
}
