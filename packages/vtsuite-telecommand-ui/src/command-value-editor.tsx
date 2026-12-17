import { createSearchMatcher } from '../../vtsuite-library/src/search/matcher.js';
import React, { useEffect, useId, useState } from 'react';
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

export function valueText(value: any): string { return value === undefined || value === null ? '' : typeof value === 'string' ? value : JSON.stringify(value); }
export function matchingLookupOptions<T extends { label?: string; value: unknown }>(options: T[], query: string) {
  const matches = createSearchMatcher(query);
  return options.filter(option => matches([option.label, valueText(option.value)]));
}

export function ValueEditor({ field, value, preview, index = -1, onChange, onBits, onBlur, onLookupValidity }: { field: Record<string, any>; preview?: Record<string, any>; index?: number; value: any; onChange(value: any): void; onBits(): void; onBlur?(): void; onLookupValidity?(valid: boolean): void }) {
  const lookupId = useId();
  const lookupOptions = field.input_options ?? [];
  const selectedOption = lookupOptions.find((option: any) => JSON.stringify(option.value) === JSON.stringify(value));
  const [lookupQuery, setLookupQuery] = useState(() => selectedOption?.label ?? '');
  useEffect(() => { setLookupQuery(selectedOption?.label ?? ''); }, [field.name, value, selectedOption?.label]);
  const fixed = field.input_mode === 'fixed', automatic = field.packet_field_automatic || ['校验和', '自动长度'].includes(resolvedEditorType(field));
  if (automatic) return <output className="vtc-muted" title="自动计算">{automaticFieldText(field, preview, index)}</output>;
  if (fixed) return <span className="vtc-fixed-value">{valueText(field.fixed_value)}</span>;
  if (field.bit_items?.length || resolvedEditorType(field) === '按位编辑') return <button type="button" className="vtc-bit-value"
    title={field.bit_items?.map(bitLabel).join('，')} onBlur={onBlur} onClick={onBits}>
    {packedBitText(field.bit_items ?? [], Number(resolvedWireType(field).slice(4)), value)}
  </button>;
  if (lookupOptions.length) {
    const typed = lookupQuery !== String(selectedOption?.label ?? '');
    const words = typed && /\S\s+\S/u.test(lookupQuery);
    const choices = words ? matchingLookupOptions(lookupOptions, lookupQuery) : lookupOptions;
    return <><input aria-label={`参数 ${field.name}`} list={`vtc-lookup-${lookupId}`} value={lookupQuery}
      aria-invalid={typed} placeholder="搜索或选择含义" title="多个关键词用空格分隔" onBlur={onBlur}
      onChange={event => {
        const text = event.target.value;
        setLookupQuery(text);
        const match = lookupOptions.find((option: any) => String(option.label ?? valueText(option.value)) === text);
        onLookupValidity?.(!!match);
        if (match) onChange(match.value);
      }}/>
      <datalist id={`vtc-lookup-${lookupId}`}>{choices.map((option: any, i: number) => {
        // Chromium filters the list again against the literal input. Keep
        // its search text in the label without changing the selected value.
        const detail = valueText(option.value);
        return <option key={i} value={String(option.label ?? detail)}
          label={words ? detail + ' · ' + lookupQuery : undefined}>{detail}</option>;
      })}</datalist></>;
  }
  const numeric = /^(u|s|float)/i.test(resolvedEditorType(field));
  return <input type="text" inputMode={numeric ? 'decimal' : undefined} required={field.required !== false} aria-label={`参数 ${field.name}`} value={valueText(value)} onBlur={onBlur} onChange={event => onChange(event.target.value)}/>;
}
