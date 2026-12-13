import React, { useEffect, useRef, useState } from 'react';
import type { TelecommandController } from './controller.js';
import { Frame } from './modal-frame.js';
import { asHex, buildSplitZip, maxZipEntries, planSplit, splitPage, splitRangeStats, type SplitPacket, type SplitPlan } from './zlq-split.js';

const pageSize = 8;
const message = (error: unknown) => error instanceof Error ? error.message : String(error);
const line: React.CSSProperties = { display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: '8px 14px' };
function download(name: string, content: Uint8Array, type: string) {
  const url = URL.createObjectURL(new Blob([new Uint8Array(content)], { type }));
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = name;
  document.body.append(anchor);
  try { anchor.click(); }
  finally { anchor.remove(); setTimeout(() => URL.revokeObjectURL(url), 30000); }
}

function PacketTable({ plan }: { plan: SplitPlan }) {
  const [page, setPage] = useState(1), [selected, select] = useState<SplitPacket>();
  const [packets, setPackets] = useState<SplitPacket[]>([]), [error, setError] = useState('');
  const pages = Math.ceil(plan.count / pageSize);
  useEffect(() => {
    let active = true;
    setError(''); setPackets([]); select(undefined);
    splitPage(plan, (page - 1) * pageSize + 1, Math.min(page * pageSize, plan.count)).then(
      rows => { if (active) setPackets(rows); },
      err => { if (active) setError(message(err)); });
    return () => { active = false; };
  }, [plan, page]);
  return <>
    <div style={line}>
      <strong style={{ marginRight: 'auto' }}>{plan.count.toLocaleString()} 包 · 每包 256 B</strong>
      {pages > 1 && <>
        <button disabled={page === 1} onClick={() => setPage(1)}>首页</button>
        <button disabled={page === 1} onClick={() => setPage(page - 1)}>上一页</button>
        <span>{page} / {pages}</span>
        <button disabled={page === pages} onClick={() => setPage(page + 1)}>下一页</button>
        <button disabled={page === pages} onClick={() => setPage(pages)}>末页</button>
      </>}
    </div>
    {error && <p role="alert" className="vtc-form-error">{error}</p>}
    <div style={{ overflow: 'auto' }}>
      <table className="vtc-form-table" style={{ minWidth: 450, textAlign: 'left' }}>
        <thead><tr><th>源包</th><th>起始地址</th><th>有效数据</th><th>CK1 / CK2</th></tr></thead>
        <tbody>{packets.map(p => <tr key={p.number} style={{ background: selected === p ? 'var(--tc-layer2)' : undefined, cursor: 'pointer' }}
          onClick={() => select(selected === p ? undefined : p)}>
          <td><button aria-expanded={selected === p} style={{ border: 0, minHeight: 0, padding: 0, background: 'none', color: 'var(--tc-accent)' }}>{p.name}</button></td>
          <td><code>{asHex(p.address)}</code></td><td>{p.length} B</td><td><code>{p.checksum}</code></td>
        </tr>)}</tbody>
      </table>
    </div>
    {selected && <div style={{ marginBottom: 12 }}>
      <div style={line}><strong style={{ marginRight: 'auto' }}>{selected.name} · HEX</strong>
        <button onClick={() => download(selected.name, selected.bytes, 'application/octet-stream')}>导出此包</button></div>
      <pre tabIndex={0} style={{ maxHeight: 148, overflow: 'auto', font: '12px/1.55 Consolas,monospace', padding: 8, background: 'var(--tc-layer)' }}>
        {Array.from({ length: 16 }, (_, row) => asHex(row * 16, 4) + '    ' + Array.from(selected.bytes.subarray(row * 16, row * 16 + 16), b => asHex(b, 2)).join(' ')).join('\n')}
      </pre>
    </div>}
  </>;
}

export function ZlqSplitModal({ controller }: { controller: TelecommandController }) {
  const [source, setSource] = useState<File>(), [destination, setDestination] = useState('0404'), [address, setAddress] = useState('');
  const [plan, setPlan] = useState<SplitPlan>(), [error, setError] = useState(''), [exporting, setExporting] = useState(false);
  const [first, setFirst] = useState('1'), [last, setLast] = useState('');
  const [stats, setStats] = useState<{ length: number; checksum: string }>(), [rangeError, setRangeError] = useState('');
  const exportingTask = useRef<AbortController>();
  useEffect(() => () => exportingTask.current?.abort(), []);
  const reset = () => { setPlan(undefined); setError(''); setStats(undefined); setRangeError(''); };
  const preview = () => {
    if (!source) return;
    try {
      const next = planSplit(source, destination, address);
      setPlan(next); setFirst('1'); setLast(String(next.count)); setError('');
    } catch (err) { setError(message(err)); }
  };
  useEffect(() => {
    if (!plan) return;
    const task = new AbortController();
    setStats(undefined); setRangeError('');
    const timer = setTimeout(() => {
      splitRangeStats(plan, Number(first), Number(last), task.signal).then(
        value => { if (!task.signal.aborted) setStats(value); },
        err => { if (!task.signal.aborted) setRangeError(message(err)); });
    }, 150);
    return () => { clearTimeout(timer); task.abort(); };
  }, [plan, first, last]);
  const close = () => { exportingTask.current?.abort(); controller.patch({ modal: null }); };
  const save = async () => {
    if (!plan || !source || exportingTask.current) return;
    const task = new AbortController();
    exportingTask.current = task; setExporting(true); setError('');
    try {
      const bytes = await buildSplitZip(plan, Number(first), Number(last), task.signal);
      if (!task.signal.aborted) download(`${source.name.replace(/\.[^.]+$/, '')}-拆包-${first}-${last}.zip`, bytes, 'application/zip');
    } catch (err) {
      if (!task.signal.aborted) setError(message(err));
    } finally {
      exportingTask.current = undefined;
      if (!task.signal.aborted) setExporting(false);
    }
  };
  const tooMany = Number(last) - Number(first) + 1 > maxZipEntries;
  return <Frame title="ZLQ 文件切包" controller={controller} wide onClose={close}
    footer={<><button onClick={close}>关闭</button>
      {plan ? <button className="vtc-primary" disabled={!stats || !!rangeError || tooMany || exporting} onClick={() => void save()}>{exporting ? '正在导出…' : '导出所选范围 ZIP'}</button>
        : <button className="vtc-primary" disabled={!source || !address || !destination} onClick={preview}>开始拆分</button>}</>}>
    <div style={{ ...line, marginBottom: 12 }}>
      <input type="file" aria-label="源文件" disabled={exporting} style={{ flex: '1 1 230px' }} onChange={e => { reset(); setSource(e.currentTarget.files?.[0]); }}/>
      {source && <span>{source.size.toLocaleString()} B</span>}
    </div>
    <div style={{ ...line, marginBottom: 16 }}>
      <label>目的地址 <input style={{ width: 92 }} disabled={exporting} spellCheck={false} value={destination} placeholder="HEX" onChange={e => { reset(); setDestination(e.target.value); }}/></label>
      <label>起始地址 <input style={{ width: 120 }} disabled={exporting} spellCheck={false} value={address} placeholder="HEX" onChange={e => { reset(); setAddress(e.target.value); }}/></label>
      <span style={{ color: 'var(--tc-muted)' }}>每包最多 228 B 有效数据</span>
    </div>
    {error && <p role="alert" className="vtc-form-error">{error}</p>}
    {plan && <>
      <PacketTable plan={plan}/>
      <div style={line}>
        <label>起始包 <input style={{ width: 95 }} type="number" min={1} max={plan.count} value={first} disabled={exporting}
          onChange={e => { setStats(undefined); setError(''); setFirst(e.target.value); }}/></label>
        <label>结束包 <input style={{ width: 95 }} type="number" min={1} max={plan.count} value={last} disabled={exporting}
          onChange={e => { setStats(undefined); setError(''); setLast(e.target.value); }}/></label>
        <output aria-live="polite">{stats ? <>有效数据 {stats.length.toLocaleString()} B · 累加和 <code>{stats.checksum}</code></> : rangeError || '计算中…'}</output>
      </div>
      {tooMany && <div role="alert" className="vtc-form-error">单个 ZIP 最多包含 65,535 个 BIN，请分段导出。</div>}
    </>}
  </Frame>;
}
