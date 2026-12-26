import React, { useState } from 'react';
import { HexBytes } from './hex-bytes.js';
import { describeEb90, type packetFields } from '../../vtsuite-core/src/telecommand/packet-fields.js';

const pageSize = 512;

// A frame starts at its absolute offset in wire_field_map. Paging affects
// rendering only; the parent always copies the complete selected packet.
export function PacketHex({ label, hex, offset = 0, fields, fallback, frames }: {
  label: string; hex: string; offset?: number; frames?: number[]; fields: ReturnType<typeof packetFields>['wireFields']; fallback: string;
}) {
  const [page, setPage] = useState(0);
  const [highlight, setHighlight] = useState<number>();
  if (!fields?.length || !hex) return <pre className="vtc-review-hex" aria-label={label} tabIndex={0}>{fallback}</pre>;
  const length = hex.length / 2;
  const start = Math.min(page, Math.ceil(length / pageSize) - 1) * pageSize;
  const end = Math.min(length, start + pageSize);
  const visible = describeEb90(fields.filter(field => field.offset < offset + end && field.offset + field.length > offset + start), hex, offset, frames);
  const bytes = (from: number, to: number) => <HexBytes bytes={hex.slice(from * 2, to * 2).match(/../g) ?? []}
    offset={offset + from} fields={visible} highlightedField={highlight}/>;
  let cursor = 0;
  return <div className="vtc-packet-map">
    {length > pageSize && <div className="vtc-packet-pages">
      偏移 {offset + start}–{offset + end - 1}
      <button type="button" disabled={!start} onClick={() => setPage(page - 1)}>上一段</button>
      <button type="button" disabled={end === length} onClick={() => setPage(page + 1)}>下一段</button>
    </div>}
    <div key={start} className="vtc-review-hex" aria-label={label} tabIndex={0}>
      {frames && frames.length > 1 ? frames.map((size, i) => {
        const first = cursor;
        cursor += size;
        return first < end && cursor > start && <div key={first}>
          <small>第 {i + 1}/{frames.length} 帧 · {size} B</small>
          {bytes(Math.max(start, first), Math.min(end, cursor))}
        </div>;
      }) : bytes(start, end)}
    </div>
    {!!visible.length && <details className="vtc-packet-fields">
      <summary>本段字段 · {visible.length}</summary>
      <div>{visible.map((field, index) => <span key={index} tabIndex={0}
        className={'vtc-byte field-' + Math.abs(field.fieldIndex + 1) % 6}
        onMouseEnter={() => setHighlight(field.fieldIndex)} onMouseLeave={() => setHighlight(undefined)}
        onFocus={() => setHighlight(field.fieldIndex)} onBlur={() => setHighlight(undefined)}>
        {field.name || '字段'} · {field.offset}–{field.offset + field.length - 1}
      </span>)}</div>
    </details>}
  </div>;
}
