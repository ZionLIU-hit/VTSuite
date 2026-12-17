import { bCommandContent } from './presentation.js';
import React, { useMemo, useState } from 'react';
import type { VTSuiteEvent } from './types.js';

type Layer = { label: string; hex: string; frameSizes?: number[]; note?: string };

function normalize(value: unknown) {
  const hex = typeof value === 'string' ? value.replace(/\s/g, '').toUpperCase() : '';
  return hex.length % 2 === 0 && !/[^A-F0-9]/.test(hex) ? hex : '';
}

function group(hex: string) {
  return hex.match(/../g)?.join(' ') ?? '';
}

// Older records contain a concatenated wire image. Only use the historical
// control format when the archived binding AND each frame header agree.
function legacyControlSizes(hex: string, count: number, control: unknown): number[] | undefined {
  if (!control || (control as {split_994?: boolean}).split_994 !== true || count < 2) return;
  const sizes: number[] = [];
  const uint32 = (offset: number) => parseInt(hex.slice(offset * 2, offset * 2 + 8).match(/../g)?.reverse().join('') ?? '', 16);
  let start = 0;
  for (let i = 1; i <= count; i++) {
    const length = uint32(start + 4) + 8;
    if (hex.slice(start * 2, start * 2 + 8) !== 'EB90EB90' ||
      uint32(start + 12) !== count || uint32(start + 16) !== i ||
      !(length >= 30 && length <= 1023) || (i < count && length !== 1023)) return;
    sizes.push(length);
    start += length;
  }
  return start * 2 === hex.length ? sizes : undefined;
}

export function packetLayers(event: VTSuiteEvent) {
  const d = event.details ?? {};
  const source = normalize(d.commandHex);
  const wire = normalize(d.hex);
  const layers: Layer[] = [];
  if (wire) {
    const count = typeof d.datagramCount === 'number' && Number.isSafeInteger(d.datagramCount) && d.datagramCount > 0
      ? d.datagramCount : 0;
    const sizes = d.datagramSizes;
    const frameSizes = sizes === undefined ? legacyControlSizes(wire, count, d.vtcControl)
      : Array.isArray(sizes) && (!count || count === sizes.length) &&
        sizes.every(n => Number.isSafeInteger(n) && n > 0) && sizes.reduce((sum, n) => sum + n, 0) * 2 === wire.length
        ? sizes : undefined;
    const status = event.status === 'LOCAL_UDP_WRITTEN' ? '本机已写入' : '未证实完整写入';
    const combined = !frameSizes && (count > 1 || sizes !== undefined);
    layers.push({ label: wire === source ? 'UDP 报文（直发）' : 'UDP 报文', hex: wire, frameSizes,
      note: status + (combined ? ' · ' + (count > 1 ? count + ' 帧合并' : '分帧信息不符') + '，边界未核实' : '') });
  }
  if (source && source !== wire) layers.push({ label: d.semantics === 'full_datagram' ? '完整报文 BIN' : '指令源包', hex: source });
  const raw = bCommandContent(d, source);
  if (raw) layers.push({ label: 'B 令原码', hex: raw, note: '指令集「内容」列' });
  return layers;
}

export function SendPackets({ event }: { event: VTSuiteEvent }) {
  const layers = useMemo(() => packetLayers(event), [event]);
  const [layer, setLayer] = useState(0);
  const active = layers[layer] ?? layers[0];
  if (!active) {
    const preview = normalize(event.details?.commandHexPreview);
    return preview && !event.detailsDeferred ? <div>仅有源包预览<pre>{group(preview)}{event.details?.commandHexTruncated ? ' …' : ''}</pre></div> : null;
  }
  return <section className="vte-packets" aria-label="报文详情">
    <div className="vte-packet-bar">
      {layers.length > 1 ? layers.map((item, index) => <button type="button" key={item.label}
        aria-pressed={item === active} onClick={() => setLayer(index)}>{item.label}</button>) : <strong>{active.label}</strong>}
      <span>{active.hex.length / 2} B</span>
    </div>
    <PacketContent key={active.label} layer={active}/>
  </section>;
}

function PacketContent({ layer }: { layer: Layer }) {
  const [index, setIndex] = useState(0);
  const sizes = layer.frameSizes;
  const multi = sizes && sizes.length > 1;
  const offset = multi ? sizes.slice(0, index).reduce((sum, n) => sum + n, 0) : 0;
  return <>
    <div className="vte-packet-bar">
      {layer.note && <span>{layer.note}</span>}
      {multi && <select aria-label="查看 UDP 分帧" value={index} onChange={e => setIndex(Number(e.target.value))}>
        {sizes.map((size, i) => <option key={i} value={i}>第 {i + 1}/{sizes.length} 帧 · {size} B</option>)}
      </select>}
      <HexContent key={index} label={layer.label} multi={!!multi}
        hex={multi ? layer.hex.slice(offset * 2, (offset + sizes[index]) * 2) : layer.hex}/>
    </div>
  </>;
}

function HexContent({ hex, label, multi }: { hex: string; label: string; multi: boolean }) {
  const text = useMemo(() => group(hex), [hex]);
  const [result, setResult] = useState('');
  async function copy() {
    try {
      await navigator.clipboard.writeText(text);
      setResult('已复制');
    } catch {
      setResult('请手动复制');
    }
  }
  return <>
    <button type="button" onClick={copy} aria-live="polite">{result || (multi ? '复制本帧' : '复制 HEX')}</button>
    <pre aria-label={label + ' HEX'} tabIndex={0}>{text}</pre>
  </>;
}
