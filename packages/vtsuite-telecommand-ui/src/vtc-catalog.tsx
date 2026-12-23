import { useSearchHighlight, ClearSearch } from '../../vtsuite-library-ui/src/search-highlight.js';
import { TableHead } from './catalog-head.js';
import { displayCommandCode } from './bin-identity.js';
import React, {useEffect, useRef, useState} from 'react';
import type { TelecommandController } from './controller.js';
import { Frame } from './modal-frame.js';
import { createSearchMatcher } from '../../vtsuite-library/src/search/matcher.js';

type Info = { id: string; targetId?: string; fileName?: string; root?: string; folder?: string; replacing?: boolean; bCount:number; bWorkbook:boolean; count: number; bins: number; fields: number; special: boolean };
type Row = { code: string; serial?: string; resourceId?: string; originalName?: string; control?: boolean; name: string; group: string; node: string; count: number };
type Parameter = { name: string; type: string; order?: string; value: string; unit: string; note: string };
export type DirectoryPreview = { path: string; info: Info };

export async function pickCommandDirectory(controller: TelecommandController, pickDirectory: () => Promise<string | null>,
    show: (preview: DirectoryPreview) => void) {
  await controller.work('选择指令库', async model => {
    const path = await pickDirectory();
    if (!path || controller.getSnapshot().modelId !== model) return;
    const result = await controller.request('vtc_catalog', {action: 'pick_commands', path}, model);
    if (!result.cancelled && controller.getSnapshot().modelId === model) {
      if (!result.preview?.bins || result.preview.count) throw Error('请选择有效的指令库文件夹。');
      show({ path, info: result.preview });
    }
  });
}

function summary(info: Info) {
  if (info.bWorkbook) return info.bCount + ' 条 B 令';
  return [info.count ? info.count + ' 条协议' : '', info.fields ? info.fields + ' 个参数' : '',
    info.bins ? info.bins + ' 个 BIN' : ''].filter(Boolean).join(' · ');
}

export function VtcCatalog({controller, model, directory, pickDirectory, close}: {
  controller: TelecommandController; model: string; directory?: DirectoryPreview; pickDirectory(): Promise<string | null>; close(): void;
}) {
  const [ids, setIds] = useState<string[]>([]);
  const [directories, setDirectories] = useState<string[]>([]);
  const [locations, setLocations] = useState<Record<string, string>>({});
  const [workbooks,setWorkbooks]=useState<string[]>([]);
  const [exported,setExported]=useState('');
  const [imported,setImported]=useState<Record<string,number>>({});
  function batchLabel(id: string) {
    if (id === '主控导出') return id;
    const type = directories.includes(id) ? '指令库' : workbooks.includes(id) ? 'B 令'
      : id.startsWith('VTC-SW-') ? '协议及指令库' : '遥控协议';
    const stamp = imported[id];
    const date = stamp ? new Date(stamp).toLocaleString('sv-SE', {dateStyle:'short', timeStyle:'short'}) : '';
    return [type, date, locations[id] || id.slice(-8)].filter(Boolean).join(' · ');
  }
  const [browseBins, setBrowseBins] = useState(false);
  const [info, setInfo] = useState<Info>();
  const [preview, setPreview] = useState<Info | undefined>(directory?.info);
  const [items, setItems] = useState<Row[]>([]);
  const [current, select] = useState<Row>();
  const [fields, setFields] = useState<Parameter[]>([]);
  const [query, setQuery] = useState('');
  const [limit, setLimit] = useState(120);
  const table = useRef<HTMLDivElement>(null);
  const search = (value: string) => {
    setQuery(value);
    setLimit(120);
    if (table.current) table.current.scrollTop = 0;
  };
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
  async function browse(id: string, view: 'bins' | 'protocol' = 'bins') {
    ++ticket.current;
    setExported('');
    const result = await controller.request('vtc_catalog', {action:'browse', id, view}, model);
    while(result.next!=null){
      const more=await controller.request('vtc_catalog',{action:'browse',id,start:result.next},model);
      if (more.next != null && more.next <= result.next) throw Error('指令列表分页没有前进。');
      result.items.push(...more.items);
      result.next=more.next;
    }
    setInfo(result.info); setItems(result.items); select(undefined); setFields([]);
    search(''); filter('');
    const bins = !result.info.count || (id === '主控导出' && view === 'bins');
    setBrowseBins(bins);
    if (!bins && result.items.length) await detail(result.items[0], id);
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
    if (directory) return;
    void run('读取目录…', async () => {
      const list = await request('list');
      setLocations(list.locations ?? {});
      setIds(list.ids); setDirectories(list.directories ?? []); setWorkbooks(list.workbooks ?? []); setImported(list.imported ?? {});
      if (list.ids.length) await browse(list.ids[0]);
    });
    return () => { ++ticket.current; };
  }, [model, directory]);
  function load(b: Info, install: boolean, part: 'load_protocol' | 'load_bins' = 'load_bins') {
    void run(install ? '校验并导入…' : part === 'load_protocol' ? '加载协议库…' : '加载工作集…', async () => {
      const result = install && b.bWorkbook
        ? await controller.request('vtc_catalog', {action:'install', id:b.id, targetId:b.targetId}, model)
        : await request(install ? 'install' : part, b.id);
      if (controller.getSnapshot().modelId !== model) return;
      if (b.bins && (install || part === 'load_bins')) {
        controller.catalogChanged(model);
        const folder = String(result.folder).replaceAll('\\', '/') + (b.bWorkbook && !result.workbookOnly ? '/B令' : '');
        controller.patch({page:'catalog', mode:'bin', presetFolder:undefined, catalogFilter:{folder, openedOnly:true}}, model);
      }
      if (result.protocolId) {
        close();
        await controller.library.refresh();
        if (controller.getSnapshot().modelId === model) await controller.openProtocol(result.protocolId, false, 'protocol', 'open', 'generate');
      } else {
        controller.patch({ notice: b.bWorkbook ? '工作集已更新 ' + b.bCount + ' 条 B 令。' :
          '已加载 ' + (b.bins - (result.skippedB ?? 0)) + ' 个 BIN。' + (result.skippedB ? '已保留单独导入的 B 令。' : '') }, model);
        if (directory || !install) return close();
        const installedId = result.loaded?.id ?? b.id;
        setIds(old => [installedId, ...old.filter(i => i !== installedId)]);
        setPreview(undefined);
        if (b.bWorkbook) {
          if (b.folder) setLocations(old => ({...old, [installedId]: b.folder!}));
          setWorkbooks(old => old.includes(installedId) ? old : [...old,installedId]);
          setImported(old => ({...old, [installedId]: Date.now()}));
        }
        await browse(installedId);
      }
    });
  }
  const highlight = useSearchHighlight(query);
  const visible = React.useMemo(() => {
    if (!query.trim() && !group) return items;
    const matcher = createSearchMatcher(query);
    return items.filter(r => (!group || r.group === group) && matcher([
      r.code, r.serial, r.resourceId, r.originalName, r.name, r.node, r.group,
      displayCommandCode(r.resourceId || r.code, r.control), displayCommandCode(r.resourceId || r.code, r.control, false),
    ]));
  }, [items, query, group]);
  const hasNotes = info?.bWorkbook && items.some(r => r.node && r.node.toUpperCase() !== r.code);
  const selected = preview ?? info;
  const pickWorkbook = () => void run('选择文件…', async () => {
    const result = await controller.request('vtc_catalog', {action:'pick_b', chooseLocation:true}, model);
    if (!result.cancelled) { setPreview(result.preview); setExported(''); }
  });
  const chooseFolder = (path?: string) => void run('核对导入目录…', async () => {
    if (!preview) return;
    const selected = path || await pickDirectory();
    if (!selected || controller.getSnapshot().modelId !== model) return;
    setPreview({...preview, targetId:undefined, folder:undefined, replacing:false});
    const result = await controller.request('vtc_catalog', {action:'b_destination', id:preview.id, path:selected}, model);
    setPreview({...preview, targetId:result.targetId, folder:result.folder, replacing:result.replacing});
  });
  return <Frame title={directory ? '导入指令库' : preview ? '导入 B 令 XLSX' : '导入记录与 B 令'} wide={!directory} controller={controller} className="vtc-vtc-dialog"
    onClose={() => { if (!busy) close(); }} footer={<>
      <span role="status" style={{marginRight:'auto'}}>{busy || (selected && summary(selected))}</span>
      <button disabled={!!busy} onClick={() => preview && !directory ? setPreview(undefined) : close()}>{directory ? '取消' : preview ? '返回' : '关闭'}</button>
      {preview ? <button className="vtc-primary" disabled={!!busy || (!directory && !preview.targetId)}
        onClick={() => load(preview, true)}>{directory ? '导入并加载' : preview.replacing ? '替换并加载' : '确认导入'}</button>
        : info && <>
          {info.bins > 0 && <button className={info.count ? '' : 'vtc-primary'} disabled={!!busy}
            onClick={() => load(info, false, 'load_bins')}>加载 BIN 到工作集</button>}
          {info.count > 0 && <button className="vtc-primary" disabled={!!busy}
            onClick={() => load(info, false, 'load_protocol')}>打开协议库</button>}
        </>}
    </>}>
    {!preview && <div className="vtc-bundle-bar">
      {ids.length > 0 && <select aria-label="已导入的批次" value={info?.id || ''} disabled={!!busy}
        onChange={e => {const id=e.currentTarget.value; void run('读取批次…', () => browse(id));}}>
        {ids.map(id => <option key={id} value={id}>{batchLabel(id)}</option>)}</select>}
      {info?.id === '主控导出' && <button disabled={!!busy}
        onClick={() => void run('读取主控导出…', () => browse(info.id, browseBins ? 'protocol' : 'bins'))}>
        {browseBins ? '查看协议' : '查看指令'}</button>}
      <button disabled={!!busy} onClick={pickWorkbook}>导入 B 令 XLSX…</button>
      {!!info?.bCount && <button disabled={!!busy} onClick={()=>void run('导出 B 令…',async()=>{
        const result=await request('export_b',info.id);
        setExported(result.path);
      })}>导出 B 令 XLSX</button>}
    </div>}
    {error && <p className="vtc-form-error" role="alert">{error}</p>}
    {exported&&<p role="status" style={{overflowWrap:'anywhere'}}>已导出至 {exported}</p>}
    {directory ? <strong style={{overflowWrap:'anywhere'}}>{directory.path}</strong>
      : preview ? <section className="vtc-b-destination">
          <div>工作簿<strong>{preview.fileName}</strong></div>
          <div>导入目录<div className="vtc-path-input">
            <select aria-label="B 令导入目录" disabled={!!busy} value={preview.folder ?? ''}
              onChange={e => chooseFolder(e.target.value)}>
              <option value="" disabled>选择当前型号的指令目录或浏览子目录</option>
              {[...new Set([preview.root, ...Object.values(locations), preview.folder])].map(folder =>
                folder && <option key={folder} value={folder}>{folder}</option>)}
            </select>
            <button type="button" disabled={!!busy} onClick={() => chooseFolder()}>浏览…</button>
          </div></div>
          {preview.folder && <div>写入位置<strong>{preview.folder}</strong></div>}
          <p className="vtc-bundle-note">{preview.replacing
            ? '将整表替换所选目录的 B 令及其本地编辑。需要保留修改时，请先导出。'
            : '按序号将 BIN 直接写入所选目录，不新建子目录，不覆盖其他文件。'}</p>
          <p className="vtc-bundle-note">加载后，工作集中的 B 令将切换到本次导入的工作簿。</p>
        </section>
      : info && browseBins ? <>
        <div className="vtc-bundle-bar"><input type="search" placeholder={info.bWorkbook ? '搜编号、名称或备注' : '搜编号、名称或文件夹'} value={query} onChange={e=>search(e.target.value)}/>
          <ClearSearch value={query} onClear={() => search('')}/><span>{visible.length} 条</span></div>
        <div className="vtc-b-table" ref={table} onScroll={event => {
          const pane = event.currentTarget;
          if (limit < visible.length && pane.scrollTop + pane.clientHeight >= pane.scrollHeight - 180) setLimit(limit + 120);
        }}>
          <table><TableHead name={info.bWorkbook ? 'b-workbook' : 'vtc-files'} titles={['编号','名称',info.bWorkbook ? '序号' : '文件夹',...(hasNotes ? ['备注'] : [])]} bases={[128,225,114,158]} grow={[1,3,0,2]}/>
            <tbody>{visible.slice(0, limit).map(r => <tr key={r.resourceId ?? r.code}>
              <td><code>{highlight(displayCommandCode(r.code, r.control))}</code></td><td>{highlight(r.name)}</td>
              <td>{highlight(info.bWorkbook ? r.serial : r.group)}</td>
              {hasNotes && <td>{highlight(r.node.toUpperCase() === r.code ? '' : r.node)}</td>}
            </tr>)}</tbody>
          </table>
          {limit < visible.length && <button type="button" onClick={() => setLimit(limit + 120)}>加载更多（{limit} / {visible.length}）</button>}
        </div>
      </> : info ? <>
      <div className="vtc-bundle-bar"><input type="search" placeholder="搜名称、代号、分类、节点" value={query} onChange={e => search(e.target.value)}/>
        <ClearSearch value={query} onClear={() => search('')}/>
        <select aria-label="协议分类" value={group} onChange={e => filter(e.target.value)}><option value="">全部分类</option>
          {[...new Set(items.map(i=>i.group).filter(Boolean))].sort().map(s => <option key={s}>{s}</option>)}</select>
        <span>{visible.length} 条</span></div>
      <div className="vtc-bundle-body">
        <div>{visible.map(r => <button key={r.code} title={r.group + ' · ' + r.code} aria-pressed={r.code===current?.code}
          onClick={() => void detail(r)}><span>{highlight(r.name)}</span><small>{highlight(r.node)}</small></button>)}</div>
        <div>{current && visible.includes(current) ? <><strong>{highlight(current.name)}</strong>
          <p>{highlight(current.group)} · {current.count} 个参数</p><code title={current.code}>{highlight(displayCommandCode(current.code, current.control))}</code>
          <div className="vtc-local-table-scroll"><table><TableHead name="vtc-parameters" titles={['参数','类型','初值 / 固定值','单位','备注']} bases={[165,106,144,78,185]}/>
          <tbody>{fields.map((f,i)=><tr key={i}><td>{f.name}</td><td title={f.order === 'little' ? '小端' : f.order === 'big' ? '大端' : f.order}>{f.type}</td><td>{f.value}</td><td>{f.unit}</td><td>{f.note}</td></tr>)}</tbody></table></div>
        </> : visible.length ? null : <p>没有匹配的协议</p>}</div>
      </div>
    </> : !busy && !error && <p>暂无导入记录</p>}
  </Frame>;
}
