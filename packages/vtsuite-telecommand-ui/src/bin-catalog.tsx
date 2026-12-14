import React, { useEffect, useState, useRef } from 'react';
import type { TcState, TelecommandController } from './controller.js';
import { commandDragProps } from '../../vtsuite-library-ui/src/command-drag.js';
import { useTc } from './components.js';
import { Frame } from './modal-frame.js';
import { selectionFromTree } from './resource-tree.js';
import { suggestBinIdentity } from './bin-identity.js';

type Row = { state?: string; name: string; path: string; resourceId: string; size: number; sameContentCount: number; metadata: Record<string, string> };
const semantics: Record<string, string> = { command_payload: '源包', full_datagram: '完整报文', unknown: '未确认' };

export function BinCatalog({ controller, state, onImport }: { controller: TelecommandController; state: TcState; onImport(): void }) {
  const filter = state.catalogFilter;
  const scope = filter?.openedOnly ? '已打开' : filter?.folder?.split('/').at(-1);
  const [query, setQuery] = useState('');
  const [category, setCategory] = useState('*');
  const [duplicates, setDuplicates] = useState(false);
  const [reload, setReload] = useState(0);
  const [pages, setPages] = useState([0]);
  const offset = pages.at(-1)!;
  const resetPage = () => setPages([0]);
  const [page, setPage] = useState<{ rows: Row[]; total: number; next?: number; groups: string[] }>({ rows: [], total: 0, groups: [] });
  const [pending, setPending] = useState(true);
  const [issue, setIssue] = useState('');
  const id = state.modelId;
  const [picks, setPicks] = useState<string[]>([]);
  const tap = useRef<ReturnType<typeof setTimeout>>();
  useEffect(() => () => clearTimeout(tap.current), [id, state.page, query, category, duplicates, offset, state.inspectedPending, filter]);
  useEffect(() => setPicks([]), [query, category, duplicates]);
  const stage = async (ids: string[]) => {
    clearTimeout(tap.current);
    if (await controller.enqueueBins(ids, id)) setPicks(old => old.filter(key => !ids.includes(key)));
  };
  const current = () => controller.getSnapshot().modelId === id;
  const selectedRow = page.rows.find(row => row.resourceId === state.binId);
  const revision = JSON.stringify(['catalogHash', 'commandCode', 'commandName', 'category', 'targetType', 'payloadSemantics']
    .map(field => state.binInfo?.metadata?.[field]));
  const previous = useRef({ resource: state.binId, revision });
  useEffect(() => {
    if (previous.current.resource === state.binId && previous.current.revision !== revision) setReload(n => n + 1);
    previous.current = { resource: state.binId, revision };
  }, [state.binId, revision]);
  useEffect(() => {
    if (!id || state.page !== 'catalog') return;
    let live = true;
    setPending(true);
    const timer = setTimeout(() => {
      void controller.api('tc.bin.list', { query: query.trim(), offset, limit: 100, duplicatesOnly: duplicates,
        ...(category === '*' ? {} : { category }), ...filter }, id).then(async result => {
        if (!live) return;
        if (offset && offset >= result.total) { resetPage(); return; }
        const folders = [...(result.folders ?? [])];
        let slot = result.folderNextOffset;
        while (slot != null && live) {
          const extra = await controller.api('tc.bin.list', { folderOffset: slot, limit: 1 }, id);
          if (!live) return;
          folders.push(...(extra.folders ?? []));
          if (extra.folderNextOffset != null && extra.folderNextOffset <= slot) throw Error('指令目录分页没有前进。');
          slot = extra.folderNextOffset;
        }
        if (!live) return;
        controller.patch({ catalogIndex: { folders, total: result.catalogTotal ?? result.total, opened: result.openedTotal ?? 0 } }, id);
        setIssue('');
        setPage({ rows: result.items ?? [], total: result.total, next: result.nextOffset ?? undefined, groups: result.categories ?? [] });
      }).catch(error => { if (live) setIssue(String(error)); }).finally(() => { if (live) setPending(false); });
    }, 160);
    return () => { live = false; clearTimeout(timer); };
  }, [controller, id, state.page, state.catalogRevision, filter, query, offset, category, duplicates, reload]);
  const blocked = !!state.busy || pending || !!issue;
  const preview = (row: Row) => controller.previewBin(row.resourceId);
  const scanPage = async () => {
    await controller.work('核对本页 BIN', async modelId => {
      let count = 0;
      for (const row of page.rows) {
        if (!current()) return;
        if (row.size > 1024 * 1024) continue;
        await controller.api('tc.bin.verify', { resourceId: row.resourceId }, modelId);
        count++;
      }
      controller.patch({ notice: '已核对 ' + count + ' 个 BIN，跳过 ' + (page.rows.length - count) + ' 个超过 1 MiB 的文件。' }, modelId);
    });
    if (current()) setReload(value => value + 1);
  };
  const selected = selectedRow;
  const hash = state.binVerifiedHash;
  const changed = !!hash && !!state.binSettings.catalogHash && state.binSettings.catalogHash !== hash;
  const verifyAndRead = async () => {
    if (!selected) return;
    await preview(selected);
    if (current()) setReload(value => value + 1);
  };
  return <section className="vtc-catalog" aria-label="成品指令库">
    <header>
      <strong title={filter?.folder}>指令库{scope && ' / ' + scope}</strong>
      <button disabled={!!state.busy} onClick={onImport}>导入 BIN</button>
    </header>
    <header>
      <input type="search" value={query} placeholder="搜索编号、名称、分类或源指令" aria-label="搜索成品指令" onChange={e => { setQuery(e.target.value); resetPage(); }}/>
      <select value={category} aria-label="筛选成品分类" onChange={e => { setCategory(e.target.value); resetPage(); }}>
        <option value="*">全部分类</option>
        {Array.from(new Set(['YKE', 'YKM', ...page.groups, ...(category !== '*' ? [category] : [])])).map(group =>
          <option key={group} value={group}>{group || '未分类'}</option>)}
      </select>
      <label title="仅比较最近校验过的 BIN 的 SHA-256"><input type="checkbox" checked={duplicates} onChange={e => { setDuplicates(e.target.checked); resetPage(); }}/>仅重复</label>
      <button disabled={blocked || !page.rows.length} onClick={() => void scanPage()} title="逐一读取本页不超过 1 MiB 的 BIN，按 SHA-256 与库内已校验文件比对">本页查重</button>
      <button disabled={pending || !!state.busy} onClick={() => setReload(value => value + 1)}>刷新</button>
    </header>
    <div className="vtc-catalog-list">
      <table><thead><tr><th><input type="checkbox" aria-label="选择本页指令" checked={!!page.rows.length && page.rows.every(r => picks.includes(r.resourceId))} disabled={blocked || !page.rows.length} onChange={e => setPicks(e.target.checked ? [...new Set([...picks, ...page.rows.map(r => r.resourceId)])] : picks.filter(k => !page.rows.some(r => r.resourceId === k)))}/></th><th>编号</th><th>指令名称 / 文件</th><th>分类</th><th>内容</th><th aria-label="加入待发区"/></tr></thead>
        <tbody>{!issue && page.rows.map(row => {
          const meta = row.metadata;
          return <tr key={row.resourceId}
            onContextMenu={event => {
              event.preventDefault();
              clearTimeout(tap.current);
              if (blocked || state.binSettingsDirty) return;
              const ids = picks.length > 1 && picks.includes(row.resourceId) ? picks : [row.resourceId];
              controller.patch({ modal: { kind: 'resource-menu', context: ids.length > 1 ? 'bin-files' : 'bin-file',
                x: Math.max(4, Math.min(event.clientX, window.innerWidth - 226)), y: Math.max(4, Math.min(event.clientY, window.innerHeight - 320)),
                resourceId: row.resourceId, resourceIds: ids, name: row.name, opened: filter?.openedOnly || (ids.length === 1 && row.state === 'OPENED') } });
            }} aria-selected={row.resourceId === state.binId}
            {...commandDragProps(!blocked && !(state.binSettingsDirty && row.resourceId === state.binId)
              ? { kind: 'bin', modelId: id, resourceId: row.resourceId, name: meta.commandName || row.name } : undefined)}
            onClick={event => {
              if (blocked) return;
              clearTimeout(tap.current);
              if (event.ctrlKey || event.metaKey || event.shiftKey) {
                setPicks(selectionFromTree(page.rows.map(item => item.resourceId), picks, row.resourceId, event));
              } else tap.current = setTimeout(() => { if (current() && !controller.getSnapshot().modal) void preview(row); }, 250);
            }}
            onDoubleClick={e => { if (!blocked && !e.shiftKey && !e.metaKey && !e.ctrlKey) void stage([row.resourceId]); }}
            onKeyDown={e => {
              if (blocked || (e.target as HTMLElement).closest('input')) return;
              if (e.key === 'Enter') {
                e.preventDefault();
                if (!e.repeat) void stage(picks.includes(row.resourceId) ? picks : [row.resourceId]);
              } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                e.preventDefault();
                const sibling = e.key === 'ArrowDown' ? e.currentTarget.nextElementSibling : e.currentTarget.previousElementSibling;
                sibling?.querySelector<HTMLButtonElement>('.vtc-bin-link')?.focus();
              } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'a') {
                e.preventDefault();
                setPicks(page.rows.map(item => item.resourceId));
              }
            }}>
            <td onClick={e => e.stopPropagation()} onDoubleClick={e => e.stopPropagation()}>
              <input type="checkbox" aria-label={'选择 ' + (meta.commandName || row.name)} disabled={blocked}
                checked={picks.includes(row.resourceId)} onChange={e => setPicks(e.target.checked ? [...picks, row.resourceId] : picks.filter(k => k !== row.resourceId))}/>
            </td>
            <td>{meta.commandCode || '—'}</td>
            <td><button className="vtc-bin-link" disabled={blocked} title={row.path + ' · ' + row.size + ' 字节'}>{meta.commandName || row.name}</button>
              {row.sameContentCount > 1 && <small title={'最近校验内容相同，共 ' + row.sameContentCount + ' 条'}>同内容 ×{row.sameContentCount}</small>}</td>
            <td>{meta.category || '未分类'}</td>
            <td title={meta.payloadSemantics ? undefined : '未设置，默认按接口封装'}>{semantics[meta.payloadSemantics] || '源包（默认）'}</td>
            <td onClick={e => e.stopPropagation()} onDoubleClick={e => e.stopPropagation()} onKeyDown={e => e.stopPropagation()}>
              <button className="vtc-add-one" aria-label={'加入待发区 ' + (meta.commandName || row.name)} title={'加入待发区 · ' + row.size + ' 字节'}
                disabled={blocked || state.binSettingsDirty} onClick={() => void stage([row.resourceId])}>＋</button></td>
          </tr>;
        })}</tbody>
      </table>
      {issue ? <p role="alert" className="vtc-form-error">{issue}</p> : !page.rows.length &&
        <p>{pending ? '正在读取…' : !id ? '请先选择型号。' : duplicates ? '没有相同的已校验内容。可先取消筛选，点击“本页查重”。' :
          query || category !== '*' || filter?.folder ? '没有匹配的指令。' : filter?.openedOnly ? '尚未打开指令。' : '请在当前型号登记 BIN 文件或指令目录。'}</p>}
    </div>
    <footer>
      <span>{page.total ? (offset + 1) + '–' + (offset + page.rows.length) + ' / ' : ''}{page.total} 条</span>
      <button disabled={blocked || !offset} onClick={() => setPages(previous => previous.slice(0, -1))}>上一页</button>
      <button disabled={blocked || page.next == null} onClick={() => setPages(previous => [...previous, page.next!])}>下一页</button>
      <span className="vtc-catalog-gap"/>
      {!!picks.length && <button disabled={blocked} onClick={() => setPicks([])}>取消勾选</button>}
      <button disabled={blocked || !selected} onClick={() => controller.patch({ modal: { kind: 'bin-settings', categories: page.groups } })}>编辑指令{state.binSettingsDirty ? ' *' : ''}</button>
      <button disabled={blocked || !selected || state.binSettingsDirty} onClick={() => void verifyAndRead()}>预览</button>
      <button className="vtc-primary" disabled={blocked || state.binSettingsDirty || (!picks.length && (!selected || changed))}
        onClick={() => void stage(picks.length ? picks : [state.binId])}>加入待发区{picks.length ? ' (' + picks.length + ')' : ''} →</button>
    </footer>
  </section>;
}

export function BinSettings({ controller }: { controller: TelecommandController }) {
  const state = useTc(controller);
  const original = state.binInfo?.metadata ?? {};
  const meta = state.binSettings;
  const [review, setReview] = useState<{ hash: string; hex: string; length: number }>();
  const [error, setError] = useState('');
  const suggestion = suggestBinIdentity(state.binInfo?.file?.name ?? '');
  const [revision, setRevision] = useState(0);
  const id = state.modelId, resourceId = state.binId;
  useEffect(() => {
    let active = true;
    setReview(undefined); setError('');
    void (async () => {
      const verified = await controller.api('tc.bin.verify', { resourceId }, id);
      const data = await controller.api('tc.bin.read', { resourceId, expectedVersion: verified.payloadHash, length: 128 }, id);
      if (active) setReview({ hash: verified.payloadHash, hex: data.hex, length: data.totalBytes });
    })().catch(err => { if (active) setError(String(err)); });
    return () => { active = false; };
  }, [controller, resourceId, id, revision]);
  const close = () => controller.patch({ modal: null, binSettings: original, binSettingsDirty: false, error: '' }, id);
  const update = (patch: Record<string, string>) => controller.patch({ binSettings: { ...meta, ...patch }, binSettingsDirty: true }, id);
  const save = () => {
    if (!review) return;
    controller.patch({ binSettings: { ...meta, reviewedHash: review.hash }, binVerifiedHash: undefined, binHex: undefined }, id);
    void controller.saveBinSettings();
  };
  const changed = review && original.catalogHash && original.catalogHash !== review.hash;
  return <Frame title="成品指令设置" controller={controller} onClose={close} className="vtc-catalog-settings" footer={<>
    <button disabled={!!state.busy} onClick={close}>取消</button>
    <button className="vtc-primary" disabled={!review || !!state.busy || (!state.binSettingsDirty && !changed)} onClick={save}>保存设置</button>
  </>}>
    <div className="vtc-bin-source"><span title={state.binInfo?.file?.path}>{state.binInfo?.file?.name}</span>
      {suggestion && <button disabled={!!state.busy} onClick={() => update(suggestion)}>按文件名填写</button>}</div>
    <fieldset disabled={!!state.busy}>
    <label>指令编号<input value={meta.commandCode ?? ''} maxLength={48} placeholder="可选，型号内唯一" onChange={e => update({ commandCode: e.target.value })}/></label>
    <label>指令名称<input value={meta.commandName ?? ''} maxLength={160} placeholder={state.binInfo?.file?.name} onChange={e => update({ commandName: e.target.value })}/></label>
    <label>分类<input value={meta.category ?? ''} maxLength={64} list="vtc-bin-groups" placeholder="YKE、YKM 或自定义" onChange={e => update({ category: e.target.value })}/></label>
    <datalist id="vtc-bin-groups">{Array.from(new Set<string>(['YKE', 'YKM', ...(state.modal?.categories ?? [])])).filter(Boolean).map(name => <option key={name} value={name}/>)}</datalist>
    <label>发送目标<select aria-label="BIN 发送目标" value={meta.targetType ?? 'standard'} onChange={e => update({ targetType: e.target.value })}><option value="standard">标准接口</option><option value="dynamics">动力学接口</option></select></label>
    <label>内容语义<select aria-label="BIN 内容语义" value={meta.payloadSemantics ?? 'unknown'} onChange={e => update({ payloadSemantics: e.target.value })}><option value="command_payload">指令内容（按接口封装）</option><option value="full_datagram">完整通信报文（不再封装）</option><option value="unknown">未确认</option></select></label>
    </fieldset>
    {changed && <p className="vtc-form-error">原文件内容已变化，保存后将绑定当前校验结果。</p>}
    {error && <p role="alert">{error}</p>}
    <div className="vtc-bin-source"><span title={review?.hash}>{review ? 'SHA-256 ' + review.hash.slice(0, 16) + '… · ' + review.length + ' 字节' : error ? '无法校验' : '正在核对文件…'}</span>
      <button disabled={!!state.busy} onClick={() => { controller.patch({ error: '' }, id); setRevision(v => v + 1); }}>重新核对</button></div>
    {review && <pre aria-label="BIN 前 128 字节">{review.hex}{review.length > 128 ? ' …' : ''}</pre>}
  </Frame>;
}
