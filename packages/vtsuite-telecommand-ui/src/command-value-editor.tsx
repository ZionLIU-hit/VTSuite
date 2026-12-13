import React, { useEffect, useId, useState } from 'react';
import { resolvedEditorType } from './field-rules.js';

export function valueText(value: any): string { return value === undefined || value === null ? '' : typeof value === 'string' ? value : JSON.stringify(value); }
export function ValueEditor({ field, value, onChange, onBits, onBlur, onLookupValidity }: { field: Record<string, any>; value: any; onChange(value: any): void; onBits(): void; onBlur?(): void; onLookupValidity?(valid: boolean): void }) {
  const lookupId = useId();
  const lookupOptions = field.input_options ?? [];
  const selectedOption = lookupOptions.find((option: any) => JSON.stringify(option.value) === JSON.stringify(value));
  const [lookupQuery, setLookupQuery] = useState(() => selectedOption?.label ?? '');
  useEffect(() => { setLookupQuery(selectedOption?.label ?? ''); }, [field.name, value, selectedOption?.label]);
  const fixed = field.input_mode === 'fixed', automatic = ['校验和', '自动长度'].includes(field.input_type);
  if (automatic) return <span className="vtc-muted">由核心计算</span>;
  if (fixed) return <span className="vtc-fixed-value">{valueText(field.fixed_value)}</span>;
  if (field.bit_items?.length) return <button className="vtc-bit-value" onBlur={onBlur} onClick={onBits}>{value ? valueText(value) : '编辑位域…'}</button>;
  if (lookupOptions.length) return <><input aria-label={`参数 ${field.name}`} list={`vtc-lookup-${lookupId}`} value={lookupQuery} aria-invalid={lookupQuery !== String(selectedOption?.label ?? '')} placeholder="搜索或选择含义" onBlur={onBlur} onChange={event => { const text = event.target.value; setLookupQuery(text); const match = lookupOptions.find((option: any) => String(option.label ?? valueText(option.value)) === text); const valid = !!match; onLookupValidity?.(valid); if (match) onChange(match.value); }}/><datalist id={`vtc-lookup-${lookupId}`}>{lookupOptions.map((option: any, i: number) => <option key={i} value={String(option.label ?? valueText(option.value))}>{valueText(option.value)}</option>)}</datalist></>;
  const numeric = /^(u|s|float)/i.test(resolvedEditorType(field));
  return <input type="text" inputMode={numeric ? 'decimal' : undefined} required={field.required !== false} aria-label={`参数 ${field.name}`} value={valueText(value)} onBlur={onBlur} onChange={event => onChange(event.target.value)}/>;
}
