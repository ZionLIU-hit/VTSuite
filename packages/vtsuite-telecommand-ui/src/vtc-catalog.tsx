import { displayCommandCode } from './bin-identity.js';
import React, {useEffect, useRef, useState} from 'react';
import type { TelecommandController } from './controller.js';
import { Frame } from './modal-frame.js';
import { createSearchMatcher } from '../../vtsuite-library/src/search/matcher.js';

type Info = { id: string; bCount:number; bWorkbook:boolean; count: number; bins: number; fields: number; special: boolean };
type Row = { code: string; control?: boolean; name: string; group: string; node: string; count: number };
type Parameter = { name: string; type: string; order?: string; value: string; unit: string; note: string };
export function VtcCatalog({controller, model, close}: { controller: TelecommandController; model: string; close(): void }) {
  const [ids, setIds] = useState<string[]>([]);
  const [workbooks,setWorkbooks]=useState<string[]>([]);
  const [exported,setExported]=useState('');
  const [imported,setImported]=useState<Record<string,number>>({});
  function batchLabel(id: string) {
    if (!workbooks.includes(id)) return id;
    const stamp = imported[id];
    const date = stamp ? new Date(stamp).toLocaleString('sv-SE', {dateStyle:'short', timeStyle:'short'}) : '';
    return ['B 令', date, id.slice(-8)].filter(Boolean).join(' · ');
  }
  const [info, setInfo] = useState<Info>();
  const [preview, setPreview] = useState<Info>();
  const [items, setItems] = useState<Row[]>([]);
  const [current, select] = useState<Row>();
  const [fields, setFields] = useState<Parameter[]>([]);
  const [query, search] = useState('');
  const [group, filter] = useState('');
  const [error, message] = useState('');
  const [busy, pending] = useState('');
  const ticket = useRef(0);
  const request = (action: string, id?: string, code?: string) =>
    controller.request('vtc_catalog', {action, ...(id && {id}), ...(code && {code})}, model);
  async function run(label: string, fn: () => Promise<void>) {
    pending(label); message('');
    try { await fn(); } catch (e) { message((e as Error).message); }
    finally { pending(''); }
  }
  async function browse(id: string) {
    ++ticket.current;
    setExported('');
    const result = await request('browse', id);
    while(result.next!=null){
      const more=await controller.request('vtc_catalog',{action:'browse',id,start:result.next},model);
      if (more.next != null && more.next <= result.next) throw Error('B 令列表分页没有前进。');
      result.items.push(...more.items);
      result.next=more.next;
    }
    setInfo(result.info); setItems(result.items); select(undefined); setFields([]);
    search(''); filter('');
    if (!result.info.bWorkbook && result.items.length) await detail(result.items[0], id);
  }
  async function detail(row: Row, id = info?.id) {
    const n = ++ticket.current;
    message(''); select(row); setFields([]);
    try {
      const result = await request('browse', id, row.code);
      if (ticket.current === n) setFields(result.fields);
    } catch (e) { if (ticket.current === n) message((e as Error).message); }
  }
  useEffect(() => {
    void run('读取目录…', async () => {
      const list = await request('list');
      setIds(list.ids); setWorkbooks(list.workbooks ?? []); setImported(list.imported ?? {});
      if (list.ids.length) await browse(list.ids[0]);
    });
    return () => { ++ticket.current; };
  }, [model]);
  function load(b: Info, install: boolean, part: 'load_protocol' | 'load_bins' = 'load_bins') {
    void run(install ? '校验并导入…' : part === 'load_protocol' ? '加载协议库…' : '加载工作集…', async () => {
      const result = await request(install ? 'install' : part, b.id);
      if (controller.getSnapshot().modelId !== model) return;
      if (b.bins && (install || part === 'load_bins')) {
        controller.catalogChanged(model);
        controller.patch({page:'catalog', mode:'bin', catalogFilter:{folder: result.folder, openedOnly:true}}, model);
      }
      if (result.protocolId) {
        close();
        await controller.library.refresh();
        if (controller.getSnapshot().modelId === model) await controller.openProtocol(result.protocolId, false, 'protocol', 'open', 'generate');
      } else {
        setIds(old => [b.id, ...old.filter(i => i !== b.id)]);
        setPreview(undefined);
        if (b.bWorkbook) {
          setWorkbooks(old => old.includes(b.id) ? old : [...old,b.id]);
          if (install) setImported(old => ({...old, [b.id]:old[b.id] ?? Date.now()}));
        }
        await browse(b.id);
        controller.patch({notice: b.bWorkbook?'工作集已更新 '+b.bCount+' 条 B 令。':
          '已加载 '+(b.bins-(result.skippedB??0))+' 条主控源包。'+(result.skippedB?'已保留单独导入的 B 令。':'')}, model);
        if (!install) close();
      }
    });
  }
  const matcher = createSearchMatcher(query);
  const visible = items.filter(r => (!group || r.group === group) && matcher([r.code, r.name, r.node, r.group, displayCommandCode(r.code, r.control), displayCommandCode(r.code, r.control, false)]));
  const selected = preview ?? info;
  const pick=(action:'pick'|'pick_b'|'pick_protocol')=>void run('选择文件…',async()=>{
    const result=await request(action);
    if(!result.cancelled){setPreview(result.preview);setExported('');}
  });
  return <Frame title="VTC 指令库" wide controller={controller} className="vtc-vtc-dialog"
    onClose={() => { if (!busy) close(); }} footer={<>
      <span role="status" style={{marginRight:'auto'}}>{busy || (selected && (selected.bWorkbook?selected.bCount+' 条 B 令':selected.count+' 条协议 · '+selected.fields+' 个参数 · '+selected.bins+' 个 BIN'))}</span>
      <button disabled={!!busy} onClick={() => preview ? setPreview(undefined) : close()}>{preview ? '返回' : '关闭'}</button>
      {preview ? <button className="primary" disabled={!!busy} onClick={() => load(preview, true)}>确认导入</button>
        : info && <>
          {info.bins > 0 && <button className={info.count ? '' : 'primary'} disabled={!!busy}
            onClick={() => load(info, false, 'load_bins')}>加载 BIN 到工作集</button>}
          {info.count > 0 && <button className="primary" disabled={!!busy}
            onClick={() => load(info, false, 'load_protocol')}>打开协议库</button>}
        </>}
    </>}>
    <div className="vtc-bundle-bar">
      {ids.length > 0 && !preview && <select aria-label="已导入的 VTC 库" value={info?.id || ''} disabled={!!busy}
        onChange={e => {const id=e.currentTarget.value; void run('读取协议…', () => browse(id));}}>
        {ids.map(id => <option key={id} value={id}>{batchLabel(id)}</option>)}</select>}
      <button disabled={!!busy} onClick={()=>pick('pick')} title="选择 command_catalog.json，同时导入相邻的 commands">导入 VTC 整库…</button>
      <button disabled={!!busy} onClick={()=>pick('pick_protocol')} title="选择 command_catalog.json">仅导入协议…</button>
      <button disabled={!!busy} onClick={()=>pick('pick_b')}>导入 B 令 XLSX…</button>
      {!!info?.bCount&&!preview&&<button disabled={!!busy} onClick={()=>void run('导出 B 令…',async()=>{
        const result=await request('export_b',info.id);
        setExported(result.path);
      })}>导出 B 令 XLSX</button>}
    </div>
    {error && <p className="vtc-form-error" role="alert">{error}</p>}
    {exported&&<p role="status" style={{overflowWrap:'anywhere'}}>已导出至 {exported}</p>}
    {preview ? <p>{preview.bWorkbook?'确认后，整表替换工作集里的 B 令，保留其他指令和历史文件。':'导入至 指令 / '+preview.id}</p> :
      info?.bWorkbook ? <>
        <div className="vtc-bundle-bar"><input type="search" placeholder="搜编号、名称或备注" value={query} onChange={e=>search(e.target.value)}/><span>{visible.length} 条</span></div>
        <div className="vtc-b-table">
          <table><thead>
            <tr><th>编号</th><th>名称</th><th>备注</th></tr></thead>
            <tbody>{visible.map(r=><tr key={r.code}><td><code>{r.code}</code></td><td>{r.name}</td><td>{r.node}</td></tr>)}</tbody>
          </table>
        </div>
      </> : info && <>
      <div className="vtc-bundle-bar"><input type="search" placeholder="搜名称、代号、分类、节点" value={query} onChange={e => search(e.target.value)}/>
        <select aria-label="协议分类" value={group} onChange={e => filter(e.target.value)}><option value="">全部分类</option>
          {[...new Set(items.map(i=>i.group).filter(Boolean))].sort().map(s => <option key={s}>{s}</option>)}</select>
        <span>{visible.length} 条</span></div>
      <div className="vtc-bundle-body">
        <div>{visible.map(r => <button key={r.code} title={r.group + ' · ' + r.code} aria-pressed={r.code===current?.code}
          onClick={() => void detail(r)}><span>{r.name}</span><small>{r.node}</small></button>)}</div>
        <div>{current && visible.includes(current) ? <><strong>{current.name}</strong>
          <p>{current.group} · {current.count} 个参数</p><code title={current.code}>{displayCommandCode(current.code, current.control)}</code>
          <table><thead><tr><th>参数</th><th>类型</th><th>初值 / 固定值</th><th>单位</th><th>备注</th></tr></thead>
          <tbody>{fields.map((f,i)=><tr key={i}><td>{f.name}</td><td title={f.order === 'little' ? '小端' : f.order === 'big' ? '大端' : f.order}>{f.type}</td><td>{f.value}</td><td>{f.unit}</td><td>{f.note}</td></tr>)}</tbody></table>
        </> : visible.length ? null : <p>没有匹配的协议</p>}</div>
      </div>
    </>}
  </Frame>;
}
