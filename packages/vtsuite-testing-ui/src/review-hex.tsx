import React, { useMemo, useState } from 'react';
import { HexBytes } from '../../vtsuite-telecommand-ui/src/hex-bytes.js';
import { asJson, type FrozenCommand } from './model.js';

// Rendering metadata belongs to the selected review, never to the signed command.
export const ReviewLayouts = React.createContext<unknown>(undefined);

const pageBytes = 512;
const compact = (hex?: string) => hex?.replace(/\s/g, '') ?? '';
const hasMap = (fields: unknown) => Array.isArray(fields) && fields.length > 0;

// Never infer framing from matching bytes. A legacy snapshot may only have
// the original hex strings; keep those readable without invented boundaries.
function framesFor(sizes: unknown, length: number) {
  if (!Array.isArray(sizes) || sizes.length < 2 || !sizes.every(n => Number.isSafeInteger(n) && n > 0)) return;
  let offset = 0;
  const frames = sizes.map(size => {
    const start = offset;
    offset += size;
    return { start, end: offset };
  });
  if (offset === length) return frames;
}

function HexLayer({ label, hex, fields, sizes }: { label?: string; hex: string; fields: unknown; sizes?: unknown }) {
  const [page, setPage] = useState(0);
  const length = hex.length / 2;
  const frames = useMemo(() => framesFor(sizes, length), [sizes, length]);
  const pages = Math.ceil(length / pageBytes);
  const current = Math.min(page, pages - 1);
  const offset = current * pageBytes, limit = Math.min(offset + pageBytes, length);
  const slice = (from: number, to: number) => {
    const bytes = hex.slice(from * 2, to * 2);
    return hasMap(fields)
      ? <HexBytes bytes={bytes.match(/../g) ?? []} offset={from} fields={fields}/>
      : <code>{bytes.replace(/(..)(?=.)/g, '$1 ')}</code>;
  };
  if (!Number.isInteger(length) || /[^a-f\d]/i.test(hex)) return <code>{hex}</code>;
  return <div className="vt-review-hex">
    {(label || pages > 1) && <div className="vt-review-hex-tools">
      {label && <strong>{label}</strong>}
      {pages > 1 && <>
        <span>偏移 {offset}–{limit - 1} · 共 {length} 字节</span>
        <button type="button" disabled={!current} onClick={() => setPage(current - 1)}>上一段</button>
        <button type="button" disabled={current + 1 === pages} onClick={() => setPage(current + 1)}>下一段</button>
      </>}
    </div>}
    {frames ? frames.map(({ start, end }, i) => start < limit && end > offset && <div key={i}>
      <small>第 {i + 1} 帧 · {end - start} 字节</small>
      {slice(Math.max(start, offset), Math.min(end, limit))}
    </div>) : slice(offset, limit)}
  </div>;
}

export function ReviewHex({ command }: { command: FrozenCommand }) {
  const layouts = asJson(React.useContext(ReviewLayouts));
  const id = command.physical_step_id && asJson(layouts.byCommand)[command.physical_step_id];
  const layout = typeof id === 'string' ? asJson(asJson(layouts.maps)[id]) : {};
  const wire = compact(command.wire_hex), payload = compact(command.command_payload_hex);
  if (!wire && !payload) return <>暂无字节</>;
  const distinct = !!(wire && payload && wire.toUpperCase() !== payload.toUpperCase());
  const fields = wire && hasMap(layout.wire_field_map) ? layout.wire_field_map
    : distinct || !payload ? undefined : layout.field_map;
  return <>
    <HexLayer label={distinct ? '发送报文' : undefined} hex={wire || payload} fields={fields}
      sizes={wire ? layout.datagram_sizes : undefined}/>
    {distinct && <HexLayer label="指令载荷" hex={payload} fields={layout.field_map}/>}
  </>;
}
