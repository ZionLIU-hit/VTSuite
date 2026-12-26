import React from 'react';

// Both encoding preview and approval use byte offsets from the encoder.
// Offsets remain absolute when a frame or a page starts mid-field.
export function HexBytes({ bytes, offset = 0, fields, highlightedField }: {
  bytes: string[]; offset?: number; fields: unknown; highlightedField?: number;
}) {
  const segments = new Map<number, { title: string; fieldIndex: number }>();
  if (Array.isArray(fields)) for (const field of fields) {
    const { offset: start, length, name } = field ?? {};
    if (!Number.isSafeInteger(start) || start < 0 || !Number.isSafeInteger(length) || length <= 0) continue;
    const end = Math.min(offset + bytes.length, start + length);
    if (start >= end || end <= offset) continue;
    const segment = {
      fieldIndex: Number(field.fieldIndex ?? field.field_index),
      title: (name ? name + ' · ' : '') + '偏移 ' + start + ' · ' + length + ' 字节',
    };
    // Packed and overlapping fields share bytes. Render the byte once and
    // expose every field covering it, retaining the focused colour if selected.
    for (let index = Math.max(offset, start); index < end; index++) {
      const existing = segments.get(index);
      segments.set(index, existing ? {
        fieldIndex: existing.fieldIndex === highlightedField ? existing.fieldIndex : segment.fieldIndex,
        title: existing.title + '\n' + segment.title,
      } : segment);
    }
  }
  return <div className="vtc-hex-bytes">{bytes.map((byte, column) => {
    const index = offset + column, segment = segments.get(index);
    const fieldIndex = segment?.fieldIndex;
    const color = fieldIndex !== undefined && Number.isSafeInteger(fieldIndex) ? ' field-' + Math.abs(fieldIndex + 1) % 6 : '';
    const active = highlightedField !== undefined && fieldIndex === highlightedField;
    return <span key={index} className={'vtc-byte' + color + (active ? ' is-highlighted' : '')}
      title={segment?.title ?? '偏移 ' + index}>{byte}</span>;
  })}</div>;
}
