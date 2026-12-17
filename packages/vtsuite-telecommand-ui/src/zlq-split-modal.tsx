import { TableHead } from './catalog-head.js';
import React, { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import type { TcState, TelecommandController } from './controller.js';
import { asHex, buildSplitZip, maxZipEntries, planSplit, splitPage, splitRangeStats, type SplitPacket, type SplitPlan } from './zlq-split.js';
import { transferSplitRange } from './zlq-split-transfer.js';

const pageSize = 16;
const message = (error: unknown) => error instanceof Error ? error.message : String(error);

// The host explorer and workspace are separate React roots. Move the same controlled
// form into the main area whenever the host sidebar is collapsed or unmounted.
function createOutlet() {
  let host: HTMLDivElement | null = null;
  const listeners = new Set<() => void>();
  return {
    subscribe(fn: () => void) { listeners.add(fn); return () => { listeners.delete(fn); }; },
    get: () => host,
    set(value: HTMLDivElement | null) {
      if (host === value) return;
      host = value;
      for (const listener of listeners) listener();
    },
  };
}
const outlets = new WeakMap<TelecommandController, ReturnType<typeof createOutlet>>();
function outletFor(controller: TelecommandController) {
  let outlet = outlets.get(controller);
  if (!outlet) { outlet = createOutlet(); outlets.set(controller, outlet); }
  return outlet;
}

export function ZlqSplitSidebar({ controller }: { controller: TelecommandController }) {
  const element = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const host = element.current!, outlet = outletFor(controller);
    const update = () => outlet.set(host.clientWidth >= 148 && host.clientHeight > 0 ? host : null);
    const observer = new ResizeObserver(update);
    observer.observe(host); update();
    return () => { observer.disconnect(); if (outlet.get() === host) outlet.set(null); };
  }, [controller]);
  return <div className="vtc-split-sidebar" ref={element}/>;
}

function download(name: string, content: Uint8Array, type: string) {
  const url = URL.createObjectURL(new Blob([new Uint8Array(content)], { type }));
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = name;
  document.body.append(anchor);
  try { anchor.click(); }
  finally { anchor.remove(); setTimeout(() => URL.revokeObjectURL(url), 30000); }
}

function PacketTable({ plan, busy, onQueue }: {
  plan: SplitPlan; busy: boolean; onQueue(first: number, last: number): void;
}) {
  const [page, setPage] = useState(1), [selected, select] = useState<SplitPacket>();
  const [packets, setPackets] = useState<SplitPacket[]>([]), [error, setError] = useState('');
  const pages = Math.ceil(plan.count / pageSize);
  useEffect(() => { setPage(1); }, [plan]);
  useEffect(() => {
    let active = true;
    setError(''); setPackets([]); select(undefined);
    if (page <= pages) void splitPage(plan, (page - 1) * pageSize + 1, Math.min(page * pageSize, plan.count)).then(
      rows => { if (active) { setPackets(rows); select(rows[0]); } },
      err => { if (active) setError(message(err)); });
    return () => { active = false; };
  }, [plan, page, pages]);
  return <section className="vtc-split-results" aria-label="切包结果">
    <header className="vtc-split-bar">
      <strong>{plan.count.toLocaleString()} 包 · 每包 256 B</strong>
      {pages > 1 && <>
        <button disabled={page === 1} onClick={() => setPage(1)}>首页</button>
        <button disabled={page === 1} onClick={() => setPage(page - 1)}>上一页</button>
        <span>{page} / {pages}</span>
        <button disabled={page === pages} onClick={() => setPage(page + 1)}>下一页</button>
        <button disabled={page === pages} onClick={() => setPage(pages)}>末页</button>
      </>}
    </header>
    {error && <p role="alert" className="vtc-form-error">{error}</p>}
    <div className="vtc-split-table" key={page}>
      <table className="vtc-form-table">
        <TableHead name="zlq-split" titles={['包号','起始地址 HEX','有效数据','包长','CK1 / CK2','文件名']} bases={[62,150,105,72,118,205]} minimum={[51,112,82,58,90,125]} grow={[0,1,1,0,1,3]}/>
        <tbody>{packets.map(packet => <tr key={packet.number} aria-selected={selected === packet}
          onClick={() => select(packet)}>
          <td>{packet.number}</td><td><code>{asHex(packet.address)}</code></td>
          <td>{packet.length} B</td><td>{packet.bytes.length} B</td><td><code>{packet.checksum}</code></td>
          <td><button aria-pressed={selected === packet}>{packet.name}</button></td>
        </tr>)}</tbody>
      </table>
    </div>
    {selected && <>
      <div className="vtc-split-bar"><strong>{selected.name} · HEX</strong>
        <button onClick={() => download(selected.name, selected.bytes, 'application/octet-stream')}>导出此包</button>
        <button disabled={busy} onClick={() => onQueue(selected.number, selected.number)}>此包加入待发区</button>
      </div>
      <pre tabIndex={0} aria-label="所选包 HEX">
        {Array.from({ length: 16 }, (_, row) => asHex(row * 16, 4) + '    ' + Array.from(selected.bytes.subarray(row * 16, row * 16 + 16), b => asHex(b, 2)).join(' ')).join('\n')}
      </pre>
    </>}
  </section>;
}

export function ZlqSplitPage({ controller, state }: { controller: TelecommandController; state: TcState }) {
  const outlet = outletFor(controller);
  const sidebar = useSyncExternalStore(outlet.subscribe, outlet.get, () => null);
  const [source, setSource] = useState<File>(), [destination, setDestination] = useState('0404'), [address, setAddress] = useState('00000001');
  const [customDestination, setCustomDestination] = useState('');
  const picker = (globalThis as unknown as { __DSH_DIRECTORY_PICKER__?: { pick(): Promise<string | null> } }).__DSH_DIRECTORY_PICKER__;
  const [output, setOutput] = useState<{ parentId: string; path: string }>();
  const [saved, setSaved] = useState<{ firstId: string; directory: string; count: number }>();
  const [plan, setPlan] = useState<SplitPlan>(), [error, setError] = useState(''), [progress, setProgress] = useState('');
  const [first, setFirst] = useState('1'), [last, setLast] = useState('');
  const [stats, setStats] = useState<{ length: number; checksum: string }>(), [rangeError, setRangeError] = useState('');
  const taskRef = useRef<AbortController>(), file = useRef<HTMLInputElement>(null);
  useEffect(() => () => taskRef.current?.abort(), []);
  const reset = () => { setPlan(undefined); setError(''); setStats(undefined); setRangeError(''); setSaved(undefined); };
  useEffect(() => {
    taskRef.current?.abort(); setOutput(undefined); setSaved(undefined); setProgress('');
  }, [state.modelId]);
  const chooseOutput = async () => {
    try {
      const path = await picker?.pick();
      if (!path || controller.getSnapshot().modelId !== state.modelId) return;
      const choice = await controller.request('resolve_path', { path }, state.modelId);
      if (controller.getSnapshot().modelId !== state.modelId) return;
      if (choice.status !== 'OK' || choice.type !== 'directory' || !choice.resourceId)
        throw new Error('请选择当前型号已登记的指令目录或其中的子目录。');
      setOutput({ parentId: choice.resourceId, path }); setError(''); setSaved(undefined);
    } catch (err) { setError(message(err)); }
  };
  const preview = () => {
    if (!source) return;
    try {
      const next = planSplit(source, destination || customDestination, address);
      reset(); setPlan(next); setFirst('1'); setLast(String(next.count));
    } catch (err) { setError(message(err)); }
  };
  useEffect(() => {
    if (!plan) return;
    const task = new AbortController();
    const timer = setTimeout(() => {
      splitRangeStats(plan, Number(first), Number(last), task.signal).then(
        value => { if (!task.signal.aborted) setStats(value); },
        err => { if (!task.signal.aborted) setRangeError(message(err)); });
    }, 150);
    return () => { clearTimeout(timer); task.abort(); };
  }, [plan, first, last]);
  const save = async (action: 'zip' | 'queue' | 'directory', start = Number(first), end = Number(last)) => {
    if (!plan || !source || taskRef.current) return;
    if (action === 'queue' && state.binSettingsDirty) { setError('请先在发送管理保存当前指令设置。'); return; }
    const task = new AbortController();
    taskRef.current = task; setError(''); setSaved(undefined);
    try {
      if (action === 'zip') {
        setProgress('正在导出…');
        const bytes = await buildSplitZip(plan, start, end, task.signal);
        if (!task.signal.aborted) download(source.name.replace(/\.[^.]+$/, '') + '-拆包-' + start + '-' + end + '.zip', bytes, 'application/zip');
      } else {
        setProgress('正在保存切包…');
        const result = await transferSplitRange(controller, state.modelId, source.name, plan, start, end, task.signal,
          saved => setProgress('已保存 ' + saved + ' / ' + (end - start + 1) + ' 包'),
          action === 'directory' ? (output ? { parentId: output.parentId } : {}) : undefined);
        if (result && !task.signal.aborted) setSaved(result);
      }
    } catch (err) {
      if (!task.signal.aborted) setError(message(err));
    } finally {
      taskRef.current = undefined;
      if (!task.signal.aborted) setProgress('');
    }
  };
  const busy = !!progress || !!state.busy;
  const count = Number(last) - Number(first) + 1;
  const changeRange = (from: string, to: string) => {
    if (from === first && to === last) return;
    setFirst(from); setLast(to); setStats(undefined); setRangeError(''); setError(''); setSaved(undefined);
  };
  const config = <section className="vtc-split-config" aria-label="切包配置">
    <input type="file" hidden ref={file} aria-label="源文件" disabled={busy}
      onChange={e => {
        const chosen = e.currentTarget.files?.[0];
        if (chosen) { reset(); setSource(chosen); }
        e.currentTarget.value = '';
      }}/>
    <button disabled={busy} onClick={() => file.current?.click()}>{source ? '更换源文件…' : '选择源文件…'}</button>
    {source && <div className="vtc-split-file"><strong>{source.name}</strong><span>{source.size.toLocaleString()} B</span></div>}
    <div className="vtc-split-file">
      <div className="vtc-split-bar"><strong>BIN 输出目录</strong>
        {picker && <button disabled={busy} onClick={() => void chooseOutput()}>选择…</button>}
        {output && <button disabled={busy} onClick={() => { setOutput(undefined); setSaved(undefined); }}>默认</button>}
      </div>
      <span>{output?.path ?? '指令 / 独立指令 / 当日日期'}</span>
    </div>
    <label>目的地址<select disabled={busy} value={destination} onChange={e => { reset(); setDestination(e.target.value); }}>
      <option value="0404">飞控（0404）</option>
      <option value="0418">综2（0418）</option>
      <option value="0420">图导（0420）</option>
      <option value="">自定义 HEX</option>
    </select></label>
    {!destination && <label>自定义<input disabled={busy} spellCheck={false} value={customDestination} placeholder="HEX" onChange={e => { reset(); setCustomDestination(e.target.value); }}/></label>}
    <label>起始地址<input disabled={busy} spellCheck={false} value={address} placeholder="HEX" onChange={e => { reset(); setAddress(e.target.value); }}/></label>
    <small>地址用十六进制 · 每包有效数据 ≤ 228 B</small>
    <button className={plan ? '' : 'vtc-primary'} disabled={busy || !source || !address || !(destination || customDestination)} onClick={preview}>{plan ? '重新切包' : '开始切包'}</button>
    {plan && <>
      <div className="vtc-split-bar"><strong>切包范围</strong><button disabled={busy} onClick={() => changeRange('1', String(plan.count))}>全部</button></div>
      <label>起始包<input type="number" min={1} max={plan.count} value={first} disabled={busy}
        onChange={e => changeRange(e.target.value, last)}/></label>
      <label>结束包<input type="number" min={1} max={plan.count} value={last} disabled={busy}
        onChange={e => changeRange(first, e.target.value)}/></label>
      <output aria-live="polite">{stats ? <>{count} 包 · {stats.length.toLocaleString()} B<br/>累加和 <code>{stats.checksum}</code></> : rangeError || '计算中…'}</output>
      {count > maxZipEntries && <div role="alert" className="vtc-form-error">单个 ZIP 最多包含 65,535 个 BIN，请分段导出。</div>}
      <button disabled={!stats || busy} onClick={() => void save('directory')}>保存范围 BIN</button>
      <button disabled={!stats || count > maxZipEntries || busy} onClick={() => void save('zip')}>导出范围 ZIP</button>
      <button className="vtc-primary" disabled={!stats || busy} title="按包号保存到型号指令目录并加入待发区" onClick={() => void save('queue')}>范围加入待发区</button>
    </>}
  </section>;
  return <section className="vtc-split-page" aria-label="文件切包">
    {sidebar ? createPortal(config, sidebar) : config}
    <div className="vtc-split-content">
      {error && <p role="alert" className="vtc-form-error">{error}</p>}
      {progress && <div role="status">{progress}</div>}
      {saved && <div role="status" className="vtc-split-bar">
        <span>已保存 {saved.count} 个 BIN · {saved.directory}</span>
        <button onClick={() => void controller.request('locate', { resourceId: saved.firstId }, state.modelId).catch(err => setError(message(err)))}>打开输出目录</button>
      </div>}
      {plan ? <PacketTable plan={plan} busy={busy} onQueue={(start, end) => void save('queue', start, end)}/>
        : <div className="vtc-split-empty">{source ? '填写地址后开始切包' : '选择源文件后在这里预览切包结果'}</div>}
    </div>
  </section>;
}
