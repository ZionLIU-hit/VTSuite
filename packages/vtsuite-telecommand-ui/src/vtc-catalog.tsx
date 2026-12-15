import React, {useEffect, useRef, useState} from 'react';
import type { TelecommandController } from './controller.js';
import { Frame } from './modal-frame.js';
import { createSearchMatcher } from '../../vtsuite-library/src/search/matcher.js';

type Info = { id: string; count: number; bins: number; fields: number; special: boolean };
type Row = { code: string; name: string; group: string; node: string; count: number };
type Parameter = { name: string; type: string; order?: string; value: string; unit: string; note: string };
export function VtcCatalog({controller, model, close}: { controller: TelecommandController; model: string; close(): void }) {
  const [ids, setIds] = useState<string[]>([]);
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
    const result = await request('browse', id);
    setInfo(result.info); setItems(result.items); select(undefined); setFields([]);
    search(''); filter('');
  }
  async function detail(row: Row) {
    const n = ++ticket.current;
    message(''); select(row); setFields([]);
    try {
      const result = await request('browse', info?.id, row.code);
      if (ticket.current === n) setFields(result.fields);
    } catch (e) { if (ticket.current === n) message((e as Error).message); }
  }
  useEffect(() => {
    void run('读取目录…', async () => {
      const list = await request('list');
      setIds(list.ids);
      if (list.ids.length) await browse(list.ids[0]);
    });
    return () => { ++ticket.current; };
  }, [model]);
  function load(b: Info, install: boolean) {
    void run(install ? '校验并导入…' : '加载工作集…', async () => {
      const result = await request(install ? 'install' : 'load', b.id);
      if (controller.getSnapshot().modelId !== model) return;
      if (b.bins) {
        controller.catalogChanged(model);
        controller.patch({page:'catalog', mode:'bin', catalogFilter:{folder: result.folder, openedOnly:true}}, model);
      }
      if (result.protocolId) {
        close();
        await controller.library.refresh();
        if (controller.getSnapshot().modelId === model) await controller.openProtocol(result.protocolId, false, 'protocol', 'open', 'edit');
      } else {
        setIds(old => [b.id, ...old.filter(i => i !== b.id)]);
        setPreview(undefined);
        await browse(b.id);
        controller.patch({notice: '已加载 ' + b.bins + ' 条主控源包，' + b.count + ' 条协议可在 VTC 指令库查看。'}, model);
        if (!install) close();
      }
    });
  }
  const matcher = createSearchMatcher(query);
  const visible = items.filter(r => (!group || r.group === group) && matcher([r.code, r.name, r.node, r.group]));
  const selected = preview ?? info;
  return <Frame title="VTC 指令库" wide controller={controller} className="vtc-vtc-dialog"
    onClose={() => { if (!busy) close(); }} footer={<>
      <span role="status" style={{marginRight:'auto'}}>{busy || (selected && (selected.count+' 条协议 · '+selected.fields+' 个参数 · '+selected.bins+' 个 BIN'))}</span>
      <button disabled={!!busy} onClick={() => preview ? setPreview(undefined) : close()}>{preview ? '返回' : '关闭'}</button>
      {selected && <button className="primary" disabled={!!busy || (!preview && !selected.bins && selected.special)}
        onClick={() => load(selected, !!preview)}>{preview ? '确认导入' : selected.bins ? '加载到工作集' : '打开协议'}</button>}
    </>}>
    <div className="vtc-bundle-bar">
      {ids.length > 0 && !preview && <select aria-label="已导入的 VTC 库" value={info?.id || ''} disabled={!!busy}
        onChange={e => {const id=e.currentTarget.value; void run('读取协议…', () => browse(id));}}>
        {ids.map(id => <option key={id}>{id}</option>)}</select>}
      <button disabled={!!busy} onClick={() => void run('选择文件…', async () => {
        const result = await request('pick'); if (!result.cancelled) setPreview(result.preview);
      })}>导入 command_catalog.json…</button>
    </div>
    {error && <p className="vtc-form-error" role="alert">{error}</p>}
    {!selected && !busy && <p>选择 VTC 的 config/command_catalog.json，同级 commands 目录中的主控 BIN 将按原分类一并导入。</p>}
    {selected && (selected.special || selected.bins > 0) && <p className="vtc-bundle-note">
      主控专用格式 · 可查看协议与源包，暂不支持专用封装和发送。</p>}
    {preview ? <p>将按原目录保存至 指令 / {preview.id}，同版本复用已校验的文件。</p> : info && <>
      <div className="vtc-bundle-bar"><input type="search" placeholder="搜名称、代号、分类、节点" value={query} onChange={e => search(e.target.value)}/>
        <select aria-label="协议分类" value={group} onChange={e => filter(e.target.value)}><option value="">全部分类</option>
          {[...new Set(items.map(i=>i.group).filter(Boolean))].sort().map(s => <option key={s}>{s}</option>)}</select>
        <span>{visible.length} 条</span></div>
      <div className="vtc-bundle-body">
        <div>{visible.map(r => <button key={r.code} title={r.group + ' · ' + r.code} aria-pressed={r.code===current?.code}
          onClick={() => void detail(r)}><span>{r.name}</span><small>{r.node}</small></button>)}</div>
        <div>{current && visible.includes(current) ? <><strong>{current.name}</strong>
          <p>{current.group} · {current.count} 个参数</p><code>{current.code}</code>
          <table><thead><tr><th>参数</th><th>类型</th><th>初值 / 固定值</th><th>单位</th><th>备注</th></tr></thead>
          <tbody>{fields.map((f,i)=><tr key={i}><td>{f.name}</td><td title={f.order === 'little' ? '小端' : f.order === 'big' ? '大端' : f.order}>{f.type}</td><td>{f.value}</td><td>{f.unit}</td><td>{f.note}</td></tr>)}</tbody></table>
        </> : <p>{visible.length ? '选择协议查看参数' : '没有匹配的协议'}</p>}</div>
      </div>
    </>}
  </Frame>;
}
