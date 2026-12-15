import React, { useEffect, useState, useRef } from 'react';
import type { TcState, TelecommandController } from './controller.js';
import type { useSendRoutes } from './pending-panel.js';
import { binRoute, type RouteGroup } from './route-defaults.js';
import { acceptsContent, controlSignature, routeKey, routeLabel, routeOptions, type PendingRoute } from './pending.js';
import { commandDragProps } from '../../vtsuite-library-ui/src/command-drag.js';
import { useTc } from './components.js';
import { Frame } from './modal-frame.js';
import { selectionFromTree } from './resource-tree.js';
import { suggestBinIdentity, displayBinName, displayCommandCode, binCodeSource } from './bin-identity.js';

type Row = { state?: string; name: string; path: string; resourceId: string; size: number; sameContentCount: number; metadata: Record<string, string> };
const semantics: Record<string, string> = { command_payload: '源包', full_datagram: '完整报文', unknown: '未确认' };

function invalidBinding(meta: Row['metadata']) {
  return ('vtcNode' in meta || 'vtcControl' in meta) && !controlSignature(meta);
}
export function BinCatalog({ controller, state, onImport, onVtc, interfaces }: {
  controller: TelecommandController; state: TcState; onImport(): void; onVtc?(): void; interfaces?: ReturnType<typeof useSendRoutes>;
}) {
  const firstClick = useRef<{ row: Row; route: string }>();
  const filter = state.catalogFilter;
  const folder = filter?.folder;
  const list = useRef<HTMLDivElement>(null);
  const indexed = useRef<{ revision: number; opened: number }>();
  const [selection, select] = useState('');
  const [query, setQuery] = useState('');
  const [duplicates, setDuplicates] = useState(false);
  const lastQuery = useRef(query);
  const [pages, setPages] = useState([0]);
  const offset = pages.at(-1)!;
  const resetPage = () => setPages([0]);
  const [page, setPage] = useState<{ folder?: string; rows: Row[]; total: number; next?: number; groups: string[]; routeGroups?: RouteGroup[] }>({ rows: [], total: 0, groups: [] });
  const [pending, setPending] = useState(true);
  const [issue, setIssue] = useState('');
  const id = state.modelId;
  const [picks, setPicks] = useState<string[]>([]);
  const [requestedFolder, setRequestedFolder] = useState(folder);
  const [slow, setSlow] = useState(false);
  // Reset the folder-local interaction state without unmounting the table.
  // The previous rows stay visible, under their own heading, but are inert.
  if (requestedFolder !== folder) {
    setRequestedFolder(folder);
    setPending(true);
    setIssue('');
    setQuery('');
    setDuplicates(false);
    setPicks([]);
    select('');
    resetPage();
  }
  const shownFolder = pending && page.rows.length ? page.folder : folder;
  const scope = shownFolder?.split('/').at(-1);
  useEffect(() => {
    if (!pending || !id || state.page !== 'catalog') return;
    const timer = setTimeout(() => setSlow(true), 240);
    return () => { clearTimeout(timer); setSlow(false); };
  }, [pending, id, state.page, folder]);
  useEffect(() => {
    if (list.current) list.current.scrollTop = 0;
  }, [page.folder]);
  useEffect(() => () => {
    firstClick.current = undefined;
  }, [id, state.page, query, duplicates, offset, filter, page, state.modal]);
  useEffect(() => setPicks([]), [query, duplicates, state.catalogRevision]);
  const stage = async (ids: string[]) => {
    const selectedRoutes = new Map<string, PendingRoute>();
    for (const key of ids) {
      const choice = interfaces?.choice(key);
      const meta = page.rows.find(r => r.resourceId === key)?.metadata;
      if (!choice && !meta) continue;
      const routes = interfaces?.routes ?? [];
      const {route, rule} = binRoute(meta ? routeOptions(routes, meta.targetType || 'standard') : routes,
        interfaces?.preferences?.rules ?? [], meta ?? {}, choice);
      if (!choice && !rule && !meta?.vtcNode) continue;
      if ((choice || rule) && !route?.enabled) { controller.patch({ error: '接口已变化，请重新选择后加入待发区。' }); return; }
      if (route && (choice || route.enabled)) selectedRoutes.set(key, route);
    }
    if (await controller.enqueueBins(ids, id, undefined, selectedRoutes)) setPicks(old => old.filter(key => !ids.includes(key)));
  };
  const current = () => controller.getSnapshot().modelId === id;
  const selected = page.rows.find(row => row.resourceId === selection);
  const stageable = page.rows.filter(row => !invalidBinding(row.metadata)).map(row => row.resourceId);
  useEffect(() => {
    if (!id || state.page !== 'catalog') return;
    let live = true;
    setPending(true);
    const typing = lastQuery.current !== query;
    lastQuery.current = query;
    const load = () => {
      void controller.catalogPage(id, query.trim(), offset, '*', duplicates, folder).then(async result => {
        if (!live) return;
        if (offset && offset >= result.total) { resetPage(); return; }
        // Make commands actionable as soon as this page is known. Large
        // worksets can require additional independent folder-summary pages.
        setIssue('');
        setPage({ folder, rows: result.items ?? [], total: result.total, next: result.nextOffset ?? undefined, groups: result.categories ?? [], routeGroups: result.routeGroups ?? [] });
        setPending(false);
        // The folder summary spans the whole workset, independent of the
        // selected folder. Avoid re-reading its extra pages and rebuilding the tree.
        const opened = result.openedTotal ?? 0;
        if (indexed.current?.revision === state.catalogRevision && indexed.current.opened === opened) return;
        const folders = [...(result.folders ?? [])];
        let slot = result.folderNextOffset;
        while (slot != null && live) {
          const extra = await controller.api('tc.bin.list', { folderOffset: slot, limit: 1, openedOnly: true }, id);
          if (!live) return;
          folders.push(...(extra.folders ?? []));
          if (extra.folderNextOffset != null && extra.folderNextOffset <= slot) throw Error('指令目录分页没有前进。');
          slot = extra.folderNextOffset;
        }
        if (!live) return;
        indexed.current = { revision: state.catalogRevision, opened };
        controller.patch({ catalogIndex: { folders, total: result.openedTotal ?? result.total, opened } }, id);
      }).catch(error => { if (live) setIssue(String(error)); }).finally(() => { if (live) setPending(false); });
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    if (typing && query.trim()) timer = setTimeout(load, 160);
    else load();
    return () => { live = false; clearTimeout(timer); };
  }, [controller, id, state.page, state.catalogRevision, folder, query, offset, duplicates]);
  const blocked = !!state.busy || !!state.modal || pending || page.folder !== folder || !!issue;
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
    if (current()) controller.catalogChanged(id);
  };
  const hash = state.binVerifiedHash;
  const changed = selection === state.binId && !!hash && !!state.binSettings.catalogHash && state.binSettings.catalogHash !== hash;
  const edit = async () => {
    if (!selected) return;
    if (!state.binSettingsDirty) await controller.selectBin(selected.resourceId);
    const now = controller.getSnapshot();
    if (current() && now.binId === selected.resourceId && now.binInfo && !now.error && !now.modal)
      controller.patch({ modal: { kind: 'bin-settings', categories: page.groups } }, id);
  };
  return <section className="vtc-catalog" aria-label="指令工作集">
    <header>
      <strong title={shownFolder}>{scope || '指令列表'}</strong>
      {interfaces?.routes.some(r => r.externalBlocked && r.enabled) &&
        <small title="可分配接口、加入待发区和编制细则">当前环境未启用外发</small>}
      {interfaces && <button disabled={blocked || !interfaces.preferences || !interfaces.interfaceRevision ||
          !(page.routeGroups?.length || interfaces.preferences.rules.length)}
        onClick={() => controller.patch({error:'', modal:{ kind:'route-defaults', assignment:{
          modelId:id, groups:page.routeGroups ?? [], routes:interfaces.routes, preferences:interfaces.preferences,
          interfaceRevision:interfaces.interfaceRevision, applyPreferences:interfaces.applyPreferences,
        }}})}>分配接口</button>}
      {onVtc ? <button disabled={!!state.busy} onClick={onVtc} title="导入 VTC 协议、主控指令库，或导入导出 B 令 Excel">VTC 指令库</button> : <small>双击发送本行</small>}
      <button disabled={!!state.busy} onClick={onImport}>导入 BIN</button>
    </header>
    <header>
      <input type="search" value={query} placeholder="搜索编号、名称或标签" aria-label="搜索成品指令" title="搜索编号、名称、标签或源指令，多个关键词用空格分隔" onChange={e => { setQuery(e.target.value); resetPage(); }}/>
      <label title="按已加载工作集中 BIN 的最近校验值或导入摘要（SHA-256）判断，名称和目标接口不参与比较"><input type="checkbox" checked={duplicates} onChange={e => { setDuplicates(e.target.checked); resetPage(); }}/>仅重复</label>
      <button disabled={blocked || !page.rows.length} onClick={() => void scanPage()} title="逐一读取本页不超过 1 MiB 的 BIN，按 SHA-256 与库内已校验文件比对">本页查重</button>
      <button disabled={pending || !!state.busy} onClick={() => { interfaces?.refresh(); controller.catalogChanged(id); }}>刷新</button>
    </header>
    <div className="vtc-catalog-list" ref={list} aria-busy={pending}>
      <table><thead><tr><th><input type="checkbox" aria-label="选择本页指令" checked={!!stageable.length && stageable.every(key => picks.includes(key))} disabled={blocked || !stageable.length} onChange={e => setPicks(e.target.checked ? [...new Set([...picks, ...stageable])] : picks.filter(k => !page.rows.some(r => r.resourceId === k)))}/></th><th>编号</th><th>指令名称 / 文件</th><th>内容</th><th>发送接口</th><th>操作</th></tr></thead>
        <tbody>{!issue && page.rows.map(row => {
          const meta = row.metadata, label = meta.commandName || row.name;
          const code = displayCommandCode(meta.commandCode || meta.sourceCommandId || '—', meta.vtcNode);
          const node = meta.vtcNode, invalid = invalidBinding(meta);
          const options = routeOptions(interfaces?.routes ?? [], meta.targetType || 'standard');
          const choice = interfaces?.choice(row.resourceId);
          const { route, rule } = binRoute(options, interfaces?.preferences?.rules ?? [], meta, choice);
          const destination = invalid ? '主控索引绑定无效，请重新加载指令库' : route ? routeLabel(route, meta.payloadSemantics) + ' · ' + route.host + ':' + route.port :
            choice || rule ? '接口已变化，请重选' : options.length ? '请选择发送接口' : '无可用接口';
          const disabled = blocked || invalid || state.binSettingsDirty || !route?.enabled || route.externalBlocked || !acceptsContent(route, meta.payloadSemantics, node) || !route.revision ||
            meta.payloadSemantics === 'unknown' || (row === selected && changed);
          const sendOne = () => {
            if (!disabled && route) void controller.sendCatalogBin(id, row, route, !!choice || !!rule);
          };
          return <tr key={row.resourceId} data-resource-id={row.resourceId}
            onContextMenu={event => {
              event.preventDefault();
              if (blocked || state.binSettingsDirty) return;
              const ids = picks.length > 1 && picks.includes(row.resourceId) ? picks : [row.resourceId];
              controller.patch({ modal: { kind: 'resource-menu', context: ids.length > 1 ? 'bin-files' : 'bin-file',
                x: Math.max(4, Math.min(event.clientX, window.innerWidth - 226)), y: Math.max(4, Math.min(event.clientY, window.innerHeight - 320)),
                resourceId: row.resourceId, resourceIds: ids, name: row.name, opened: true, vtcNode: node, stage: () => stage(ids) } });
            }} aria-selected={row.resourceId === selection}
            onClick={event => {
              if (blocked || state.binSettingsDirty || event.detail > 1 || event.button !== 0 || event.altKey) return;
              firstClick.current = undefined;
              if (event.ctrlKey || event.metaKey || event.shiftKey) {
                if (!invalid) setPicks(selectionFromTree(stageable, picks, row.resourceId, event));
              } else {
                if (route && !disabled) firstClick.current = { row, route: routeKey(route) };
                select(row.resourceId);
              }
            }}
            onDoubleClick={e => {
              const first = firstClick.current;
              firstClick.current = undefined;
              if (e.detail === 2 && e.button === 0 && !e.shiftKey && !e.metaKey && !e.ctrlKey && !e.altKey &&
                  first?.row === row && route && first.route === routeKey(route)) sendOne();
            }}
            onKeyDown={e => {
              if (blocked || (e.target as HTMLElement).closest('input')) return;
              if (e.key === 'Enter') {
                e.preventDefault();
                if (!invalid && !e.repeat) void stage(picks.includes(row.resourceId) ? picks : [row.resourceId]);
              } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                e.preventDefault();
                const sibling = e.key === 'ArrowDown' ? e.currentTarget.nextElementSibling : e.currentTarget.previousElementSibling;
                const nextId = sibling?.getAttribute('data-resource-id');
                if (nextId && !state.binSettingsDirty) select(nextId);
                sibling?.querySelector<HTMLButtonElement>('.vtc-bin-link')?.focus();
              } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'a') {
                e.preventDefault();
                setPicks(stageable);
              }
            }}>
            <td onClick={e => e.stopPropagation()} onDoubleClick={e => e.stopPropagation()}>
              <input type="checkbox" aria-label={'选择 ' + (meta.commandName || row.name)} disabled={blocked || invalid}
                checked={picks.includes(row.resourceId)} onChange={e => setPicks(e.target.checked ? [...picks, row.resourceId] : picks.filter(k => k !== row.resourceId))}/>
            </td>
            <td className="vtc-bin-code" data-zlq-code={node && code.startsWith('ZLQ_') ? '' : undefined} title={binCodeSource(meta)}>{!invalid && <span className="vtc-drag-grip" title="拖到待发区" aria-label="拖动指令"
              {...commandDragProps(!blocked && !state.binSettingsDirty
                ? { kind: 'bin', modelId: id, resourceId: row.resourceId, name: label } : undefined)}
              onClick={e => e.stopPropagation()} onDoubleClick={e => e.stopPropagation()}>⠿</span>}<span className={code.length>8?'vtc-code-long':undefined}>{code}</span></td>
            <td><button className="vtc-bin-link" disabled={blocked} title={row.path + ' · ' + row.size + ' 字节' + (meta.category ? ' · ' + meta.category : '')}>{displayBinName(label)}</button>
              {duplicates && row.sameContentCount > 1 && <small title="工作集中 BIN 摘要相同的总数，含本条。目标接口、名称可不同。">相同 BIN ×{row.sameContentCount}</small>}</td>
            <td className="vtc-bin-content" title={node ? '原始节点 ' + node + '，实际路径以所选接口为准' : meta.category || undefined}>{semantics[meta.payloadSemantics] || '源包'}</td>
            <td className="vtc-route" title={destination} onClick={e => e.stopPropagation()} onDoubleClick={e => e.stopPropagation()} onKeyDown={e => e.stopPropagation()}>
              {invalid ? <small>索引无效</small> : options.length === 1 && route && !choice ? routeLabel(route, meta.payloadSemantics) :
                <select aria-label={'发送接口 ' + label} value={route ? routeKey(route) : ''} disabled={blocked || !options.length}
                  onChange={e => interfaces?.choose(row.resourceId, e.target.value === 'reset' ? '' : e.target.value)}>
                  {!route && <option disabled value="">{choice || rule ? '需重选' : options.length ? '选择接口' : '无接口'}</option>}
                  {choice && <option value="reset">恢复默认分配</option>}
                  {options.map(r => <option key={routeKey(r)} value={routeKey(r)} title={r.host} disabled={!r.enabled || !acceptsContent(r, meta.payloadSemantics, node)}>
                    {routeLabel(r, meta.payloadSemantics)} · {r.port}{node && r.controlNode === node ? ' · 推荐' : ''}
                    {!acceptsContent(r, meta.payloadSemantics, node) && (r.completeDatagramOnly ? ' · 仅完整报文' :
                      meta.payloadSemantics === 'full_datagram' ? ' · 不重复封装' : ' · 缺主控参数')}
                  </option>)}
                </select>}
            </td>
            <td className="vtc-bin-actions" onClick={e => e.stopPropagation()} onDoubleClick={e => e.stopPropagation()} onKeyDown={e => { e.stopPropagation(); if (e.repeat) e.preventDefault(); }}>
              <button className="vtc-send-one" aria-label={'立即发送 ' + label} title={route?.externalBlocked ? '当前环境未启用对外发送 · ' + destination : destination} disabled={disabled}
                onClick={e => { if (e.detail <= 1) sendOne(); }}>发送</button>
              <button className="vtc-add-one" aria-label={'加入待发区 ' + (meta.commandName || row.name)} title={node ? destination : '加入待发区 · ' + row.size + ' 字节' + (meta.category ? ' · ' + meta.category : '')}
                disabled={blocked || invalid || state.binSettingsDirty} onClick={() => void stage([row.resourceId])}>＋</button></td>
          </tr>;
        })}</tbody>
      </table>
      {interfaces?.loadError && <p className="vtc-form-error" role="alert">读取接口失败 · {interfaces.loadError}</p>}
      {issue ? <p role="alert" className="vtc-form-error">{issue}</p> : !page.rows.length && (!pending || !id) &&
        <p>{!id ? '请先选择型号。' : duplicates ? '没有相同的已校验内容。可先取消筛选，点击“本页查重”。' :
          query || filter?.folder ? '没有匹配的指令。' : '工作集为空，请加载文件或目录。'}</p>}
    </div>
    <footer>
      <span role="status">{pending && slow ? '正在读取…' : page.total ? (offset + 1) + '–' + (offset + page.rows.length) + ' / ' + page.total + ' 条' : pending ? '' : '0 条'}</span>
      <button disabled={blocked || !offset} onClick={() => setPages(previous => previous.slice(0, -1))}>上一页</button>
      <button disabled={blocked || page.next == null} onClick={() => setPages(previous => [...previous, page.next!])}>下一页</button>
      <span className="vtc-catalog-gap"/>
      {!!picks.length && <button disabled={blocked} onClick={() => setPicks([])}>取消勾选</button>}
      <button disabled={blocked || !selected}
        title={selected?.metadata.vtcNode ? '查看原始编号、推荐节点和源包参数' : '设置编号、名称、标签和发送方式'}
        onClick={() => void edit()}>指令属性{state.binSettingsDirty ? ' *' : ''}</button>
      <button disabled={blocked || !selected || state.binSettingsDirty} onClick={() => void controller.inspectCommand({ resourceId: selection })}>反解指令</button>
      <button className="vtc-primary" disabled={blocked || state.binSettingsDirty || (!picks.length && (!selected || invalidBinding(selected.metadata) || changed))}
        onClick={() => void stage(picks.length ? picks : [selection])}>加入待发区{picks.length ? ' (' + picks.length + ')' : ''} →</button>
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
  const indexed = !!original.vtcNode;
  const changed = review && original.catalogHash && original.catalogHash !== review.hash;
  return <Frame title="指令属性" controller={controller} onClose={close} className="vtc-catalog-settings" footer={<>
    <button disabled={!!state.busy} onClick={close}>{indexed ? '关闭' : '取消'}</button>
    {!indexed && <button className="vtc-primary" disabled={!review || !!state.busy || (!state.binSettingsDirty && !changed)} onClick={save}>保存设置</button>}
  </>}>
    <div className="vtc-bin-source"><span title={state.binInfo?.file?.path}>{displayBinName(state.binInfo?.file?.name ?? '')}</span>
      {!indexed && suggestion && <button disabled={!!state.busy} onClick={() => update(suggestion)}>按文件名填写</button>}</div>
    {indexed ? <fieldset>
      <label>原始编号<input readOnly value={original.sourceCommandId ?? ''}/></label>
      <label>指令名称<input readOnly value={original.commandName ?? ''}/></label>
      <label>推荐终端<input readOnly value={original.vtcNode}/></label>
      <label>功能号<input readOnly value={original.vtcControl?.function_id ?? ''}/></label>
      <label>接口号<input readOnly value={original.vtcControl?.interface_id ?? ''}/></label>
      <label>部件号<input readOnly value={original.vtcControl?.unit_id ?? ''}/></label>
    </fieldset> :
    <fieldset disabled={!!state.busy}>
    <label>指令编号<input value={meta.commandCode ?? ''} maxLength={48} placeholder="可选，型号内唯一" onChange={e => update({ commandCode: e.target.value })}/></label>
    <label>指令名称<input value={meta.commandName ?? ''} maxLength={160} placeholder={state.binInfo?.file?.name} onChange={e => update({ commandName: e.target.value })}/></label>
    <label>标签<input value={meta.category ?? ''} maxLength={64} list="vtc-bin-groups" placeholder="可选，用于搜索" onChange={e => update({ category: e.target.value })}/></label>
    <datalist id="vtc-bin-groups">{Array.from(new Set<string>(state.modal?.categories ?? [])).filter(Boolean).map(name => <option key={name} value={name}/>)}</datalist>
    <label>发送目标<select aria-label="BIN 发送目标" value={meta.targetType ?? 'standard'} onChange={e => update({ targetType: e.target.value })}><option value="standard">标准接口</option><option value="dynamics">动力学接口</option></select></label>
    <label>内容语义<select aria-label="BIN 内容语义" value={meta.payloadSemantics ?? 'unknown'} onChange={e => update({ payloadSemantics: e.target.value })}><option value="command_payload">指令内容（按接口封装）</option><option value="full_datagram">完整通信报文（不再封装）</option><option value="unknown">未确认</option></select></label>
    </fieldset>}
    {changed && <p className="vtc-form-error">原文件内容已变化，保存后将绑定当前校验结果。</p>}
    {error && <p role="alert">{error}</p>}
    <div className="vtc-bin-source"><span title={review?.hash}>{review ? 'SHA-256 ' + review.hash.slice(0, 8) + '… · ' + review.length + ' 字节' : error ? '无法校验' : '正在核对文件…'}</span>
      <button disabled={!!state.busy} onClick={() => { controller.patch({ error: '' }, id); setRevision(v => v + 1); }}>重新核对</button></div>
    {review && <pre aria-label="BIN 前 128 字节">{review.hex}{review.length > 128 ? ' …' : ''}</pre>}
  </Frame>;
}
