import { useSearchHighlight } from '../../vtsuite-library-ui/src/search-highlight.js';
import React, { useEffect, useState, useRef } from 'react';
import { openCatalogEdit } from './catalog-edit.js';
import { ProtocolRoutes } from './protocol-interface.js';
import { CatalogTable } from './catalog-view.js';
import type { TcState, TelecommandController } from './controller.js';
import type { useSendRoutes } from './pending-panel.js';
import { binRoute, type RouteGroup } from './route-defaults.js';
import { acceptsContent, controlSignature, routeKey, routeLabel, routeOptions, type PendingRoute } from './pending.js';
import { commandDragProps } from '../../vtsuite-library-ui/src/command-drag.js';
import { useTc } from './components.js';
import { Frame } from './modal-frame.js';
import { selectionFromTree } from './resource-tree.js';
import { suggestBinIdentity, displayBinName, displayCommandCode, binCodeSource } from './bin-identity.js';

type Row = { state?: string; name: string; path: string; resourceId: string; size: number; metadata: Record<string, string> };
type Page = { revision: number; folder?: string; rows: Row[]; total: number; next?: number; groups: string[]; routeGroups?: RouteGroup[] };
function displayPage(revision: number, folder: string | undefined, result?: import('./remote.js').TcResult): Page {
  return { revision, folder, rows: result?.items ?? [], total: result?.total ?? 0, next: result?.nextOffset ?? undefined,
    groups: result?.categories ?? [], routeGroups: result?.routeGroups ?? [] };
}
const semantics: Record<string, string> = { command_payload: '源包', full_datagram: '完整报文', unknown: '未确认' };

function invalidBinding(meta: Row['metadata']) {
  return ('vtcNode' in meta || 'vtcControl' in meta || 'vtcControlOverride' in meta) && !controlSignature(meta);
}
export function BinCatalog({ controller, state, interfaces }: {
  controller: TelecommandController; state: TcState; interfaces?: ReturnType<typeof useSendRoutes>;
}) {
  const firstClick = useRef<{ row: Row; route: string }>();
  const filter = state.catalogFilter;
  const folder = filter?.folder;
  const list = useRef<HTMLDivElement>(null);
  const [selection, select] = useState('');
  const [query, setQuery] = useState('');
  const highlight = useSearchHighlight(query);
  const lastQuery = useRef(query);
  const [pages, setPages] = useState([0]);
  const offset = pages.at(-1)!;
  const resetPage = () => setPages([0]);
  const [page, setPage] = useState(() => displayPage(state.catalogRevision, folder,
    controller.catalogSnapshot?.(state.modelId, '', 0, folder)?.data));
  const [pending, setPending] = useState(() => !controller.catalogSnapshot?.(state.modelId, '', 0, folder)?.fresh);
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
    setPicks([]);
    select('');
    resetPage();
  }
  const shownFolder = pending && page.rows.length ? page.folder : folder;
  useEffect(() => {
    if (!pending || !id || state.page !== 'catalog') return;
    const timer = setTimeout(() => setSlow(true), 240);
    return () => { clearTimeout(timer); setSlow(false); };
  }, [pending, id, state.page, folder]);
  useEffect(() => {
    if (list.current) list.current.scrollTop = 0;
  }, [page.folder, query, offset]);
  useEffect(() => () => {
    firstClick.current = undefined;
  }, [id, state.page, query, offset, filter, page, state.modal]);
  useEffect(() => setPicks([]), [query, state.catalogRevision]);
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
    const warm = controller.catalogSnapshot(id, query.trim(), offset, folder);
    if (warm) setPage(old => old.revision === state.catalogRevision && old.folder === folder && old.rows === warm.data.items ? old : displayPage(state.catalogRevision, folder, warm.data));
    setPending(!warm?.fresh);
    const typing = lastQuery.current !== query;
    lastQuery.current = query;
    const load = () => {
      void controller.catalogPage(id, query.trim(), offset, '*', false, folder).then(async result => {
        if (!live) return;
        if (offset && offset >= result.total) { resetPage(); return; }
        // Make commands actionable as soon as this page is known. Large
        // worksets can require additional independent folder-summary pages.
        setIssue('');
        if (controller.getSnapshot().catalogRevision !== state.catalogRevision) return;
        setPage(old => old.revision === state.catalogRevision && old.folder === folder && old.rows === result.items ? old : displayPage(state.catalogRevision, folder, result));
        setPending(false);
        await controller.ensureCatalogIndex(id, state.catalogRevision, result);
      }).catch(error => { if (live) setIssue(String(error)); }).finally(() => { if (live) setPending(false); });
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    if (typing && query.trim() && !warm?.fresh) timer = setTimeout(load, 160);
    else load();
    return () => { live = false; clearTimeout(timer); };
  }, [controller, id, state.page, state.catalogRevision, folder, query, offset]);
  const blocked = !!state.busy || !!state.modal || pending || page.revision !== state.catalogRevision || page.folder !== folder || !!issue;
  const hash = state.binVerifiedHash;
  const changed = selection === state.binId && !!hash && !!state.binSettings.catalogHash && state.binSettings.catalogHash !== hash;
  const editCommand = async (row: Row) => {
    const { resourceId, metadata } = row;
    firstClick.current = undefined;
    select(resourceId);
    // Linked frames, containers, large files and changed originals still need
    // the bounded read / SHA review path, never a truncated byte editor.
    let reason = '';
    if (!state.binSettingsDirty) {
      if (invalidBinding(metadata) || metadata.vtcUnindexed) reason = '主控索引绑定无效，请重新加载指令库。';
      else if (metadata.sceneFrame) reason = '关联场景分帧不能单独修改码字。';
      else if (row.size > 65535) reason = '超过 65535 字节，仅可核对文件和设置属性。';
      else {
        await openCatalogEdit(controller, id, resourceId, interfaces?.routes ?? [],
          () => interfaces?.choose(resourceId, ''), page.groups);
        const now = controller.getSnapshot();
        if (!current() || now.page !== 'catalog' || now.modal || now.busy || !now.error) return;
        if (!/RESOURCE_CHANGED|INVALID_BIN_CATALOG|INVALID_B_COMMAND|FILE_TOO_LARGE/.test(now.error)) return;
        reason = now.error;
      }
      await controller.selectBin(resourceId);
    }
    const now = controller.getSnapshot();
    if (current() && now.page === 'catalog' && now.binId === resourceId && now.binInfo && !now.error && !now.modal)
      controller.patch({ modal: { kind: 'bin-settings', categories: page.groups, reason } }, id);
  };
  return <CatalogTable mode="send" folder={shownFolder} query={query} onQuery={value => { setQuery(value); resetPage(); }}
    list={list} pending={pending} onResizeStart={() => { firstClick.current = undefined; }}
    selection={<input type="checkbox" aria-label="选择本页指令" checked={!!stageable.length && stageable.every(key => picks.includes(key))} disabled={blocked || !stageable.length} onChange={e => setPicks(e.target.checked ? [...new Set([...picks, ...stageable])] : picks.filter(k => !page.rows.some(r => r.resourceId === k)))}/>}
    toolbar={<>
      {interfaces && <button disabled={blocked || !interfaces.preferences || !interfaces.interfaceRevision ||
          !(page.routeGroups?.length || interfaces.preferences.rules.length)}
        onClick={() => controller.patch({error:'', modal:{ kind:'route-defaults', assignment:{
          modelId:id, groups:page.routeGroups ?? [], routes:interfaces.routes, preferences:interfaces.preferences,
          interfaceRevision:interfaces.interfaceRevision, applyPreferences:interfaces.applyPreferences,
        }}})}>分组分配</button>}
      {(!!picks.length || (!!folder && !query.trim())) && <button disabled={blocked || state.binSettingsDirty}
        title={picks.length ? '仅设置已勾选的指令' : '设置本目录及子目录中已加载的指令'}
        onClick={() => controller.patch({ error: '', modal: { kind: 'bin-batch-interface',
          ...(picks.length ? { resourceIds: picks } : { folder }) } }, id)}>
        批量设置接口{picks.length ? ' (' + picks.length + ')' : '…'}</button>}
      <button disabled={pending || !!state.busy} onClick={() => { interfaces?.refresh(); controller.catalogChanged(id); }}>刷新</button>
    </>}
    notices={<>
      {interfaces?.loadError && <p className="vtc-form-error" role="alert">读取接口失败 · {interfaces.loadError}</p>}
      {issue ? <p role="alert" className="vtc-form-error">{issue}</p> : !page.rows.length && (!pending || !id) &&
        <p>{!id ? '请先选择型号。' :
          query || filter?.folder ? '没有匹配的指令。' : '工作集为空，请加载文件或目录。'}</p>}
    </>}
    status={pending && slow ? '正在读取…' : page.total ? (offset + 1) + '–' + (offset + page.rows.length) + ' / ' + page.total + ' 条' : pending ? '' : '0 条'}
    previous={blocked || !offset ? undefined : () => setPages(previous => previous.slice(0, -1))}
    next={blocked || page.next == null ? undefined : () => setPages(previous => [...previous, page.next!])}
    actions={<>
      {!!picks.length && <button disabled={blocked} onClick={() => setPicks([])}>取消勾选</button>}
      <button disabled={blocked || !selected || (state.binSettingsDirty && selection !== state.binId)}
        onClick={() => selected && void editCommand(selected)}>编辑指令{state.binSettingsDirty ? ' *' : ''}</button>
      <button disabled={blocked || !selected || state.binSettingsDirty} onClick={() => void controller.inspectCommand({ resourceId: selection })}>反解指令</button>
      <button className="vtc-primary" disabled={blocked || state.binSettingsDirty || (!picks.length && (!selected || invalidBinding(selected.metadata) || changed))}
        onClick={() => void stage(picks.length ? picks : [selection])}>加入待发区{picks.length ? ' (' + picks.length + ')' : ''} →</button>
    </>}>
        {!issue && page.rows.map(row => {
          const meta = row.metadata, label = meta.commandName || row.name;
          const code = displayCommandCode(meta.commandCode || meta.sourceCommandId || '—', meta.vtcNode);
          const node = meta.vtcNode, invalid = invalidBinding(meta);
          const options = routeOptions(interfaces?.routes ?? [], meta.targetType || 'standard');
          const choice = interfaces?.choice(row.resourceId);
          const { route, rule } = binRoute(options, interfaces?.preferences?.rules ?? [], meta, choice);
          const destination = invalid ? '主控索引绑定无效，请重新加载指令库' : route ? routeLabel(route, meta.payloadSemantics) + ' · ' + route.host + ':' + route.port :
            choice || rule ? '接口已变化，请重选' : options.length ? '请选择发送接口' : '无可用接口';
          const disabled = blocked || invalid || state.binSettingsDirty || !route?.enabled || !acceptsContent(route, meta.payloadSemantics, node, !!meta.vtcControl) || !route.revision ||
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
                resourceId: row.resourceId, resourceIds: ids, name: row.name, opened: true, vtcNode: node,
                edit: () => void editCommand(row), stage: () => stage(ids) } });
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
            <td className="vtc-bin-code" data-zlq-code={node && code.startsWith('ZLQ_') ? '' : undefined} title={code + ' · ' + binCodeSource(meta)}>{!invalid && <span className="vtc-drag-grip" title="拖到待发区" aria-label="拖动指令"
              {...commandDragProps(!blocked && !state.binSettingsDirty
                ? { kind: 'bin', modelId: id, resourceId: row.resourceId, name: label } : undefined)}
              onClick={e => e.stopPropagation()} onDoubleClick={e => e.stopPropagation()}>⠿</span>}<span className={code.length>8?'vtc-code-long':undefined}>{highlight(code)}</span></td>
            <td><button className="vtc-bin-link" disabled={blocked} title={row.path + ' · ' + row.size + ' 字节' + (meta.category ? ' · ' + meta.category : '')}>{highlight(displayBinName(label))}</button></td>
            <td className="vtc-bin-content" title={node ? '原始节点 ' + node + '，实际路径以所选接口为准' : meta.category || undefined}>{semantics[meta.payloadSemantics] || '源包'}</td>
            <td className="vtc-route" title={destination} onClick={e => e.stopPropagation()} onDoubleClick={e => e.stopPropagation()} onKeyDown={e => e.stopPropagation()}>
              {invalid ? <small>索引无效</small> : options.length === 1 && route && !choice ? routeLabel(route, meta.payloadSemantics) :
                <select aria-label={'发送接口 ' + label} value={route ? routeKey(route) : ''} disabled={blocked || !options.length}
                  onChange={e => interfaces?.choose(row.resourceId, e.target.value === 'reset' ? '' : e.target.value)}>
                  {!route && <option disabled value="">{choice || rule ? '需重选' : options.length ? '选择接口' : '无接口'}</option>}
                  {choice && <option value="reset">恢复默认分配</option>}
                  {options.map(r => <option key={routeKey(r)} value={routeKey(r)} title={r.host} disabled={!r.enabled || !acceptsContent(r, meta.payloadSemantics, node, !!meta.vtcControl)}>
                    {routeLabel(r, meta.payloadSemantics)} · {r.port}{node && r.controlNode === node &&
                      acceptsContent(r, meta.payloadSemantics, node, !!meta.vtcControl) ? ' · 推荐' : ''}
                    {!acceptsContent(r, meta.payloadSemantics, node, !!meta.vtcControl) && (r.completeDatagramOnly ? ' · 仅完整报文' :
                      meta.payloadSemantics === 'full_datagram' ? ' · 不重复封装' :
                      node && (r.controlPrefixHex || r.controlSuffixHex) ? ' · 原指令已带数据区' : ' · 缺主控参数')}
                  </option>)}
                </select>}
            </td>
            <td className="vtc-bin-actions" onClick={e => e.stopPropagation()} onDoubleClick={e => e.stopPropagation()} onKeyDown={e => { e.stopPropagation(); if (e.repeat) e.preventDefault(); }}>
              <button className="vtc-send-one" aria-label={'立即发送 ' + label} title={destination} disabled={disabled}
                onClick={e => { if (e.detail <= 1) sendOne(); }}>发送</button>
              <button className="vtc-add-one" aria-label={'加入待发区 ' + (meta.commandName || row.name)} title={node ? destination : '加入待发区 · ' + row.size + ' 字节' + (meta.category ? ' · ' + meta.category : '')}
                disabled={blocked || invalid || state.binSettingsDirty} onClick={() => void stage([row.resourceId])}>＋</button></td>
          </tr>;
        })}
  </CatalogTable>;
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
  const interfaces = React.useContext(ProtocolRoutes);
  const { route, rule } = binRoute(routeOptions(interfaces.routes, meta.targetType ?? 'standard'),
    interfaces.preferences?.rules ?? [], meta);
  const routeName = interfaces.loadError ? '接口读取失败'
    : !interfaces.interfaceRevision && !interfaces.routes.length ? '读取接口中…'
    : route ? routeLabel(route, meta.payloadSemantics) + (meta.defaultInterfaceId ? '' : rule ? '（分组）' : '（自动）')
    : rule ? '默认接口不可用，需重选' : '按发送管理分配';
  return <Frame title={indexed ? '查看指令' : '编辑指令'} controller={controller} onClose={close} className="vtc-catalog-settings" footer={<>
    <button disabled={!!state.busy} onClick={close}>{indexed ? '关闭' : '取消'}</button>
    {!indexed && <button className="vtc-primary" disabled={!review || !!state.busy || (!state.binSettingsDirty && !changed)} onClick={save}>保存设置</button>}
  </>}>
    {state.modal?.reason && <div className="vtc-warning">{state.modal.reason}</div>}
    <div className="vtc-bin-source"><span title={state.binInfo?.file?.path}>{displayBinName(state.binInfo?.file?.name ?? '')}</span>
      {!indexed && suggestion && <button disabled={!!state.busy} onClick={() => update(suggestion)}>按文件名填写</button>}</div>
    {indexed ? <fieldset>
      <label>原始编号<input readOnly value={original.sourceCommandId ?? ''}/></label>
      <label>指令名称<input readOnly value={original.commandName ?? ''}/></label>
      <label>推荐终端<input readOnly value={original.vtcNode}/></label>
      <label>功能号<input readOnly value={(original.vtcControlOverride ?? original.vtcControl)?.function_id ?? ''}/></label>
      <label>接口号<input readOnly value={(original.vtcControlOverride ?? original.vtcControl)?.interface_id ?? ''}/></label>
      <label>部件号<input readOnly value={(original.vtcControlOverride ?? original.vtcControl)?.unit_id ?? ''}/></label>
    </fieldset> :
    <fieldset disabled={!!state.busy}>
    <label>指令编号<input value={meta.commandCode ?? ''} maxLength={48} placeholder="可选，型号内唯一" onChange={e => update({ commandCode: e.target.value })}/></label>
    <label>指令名称<input value={meta.commandName ?? ''} maxLength={160} placeholder={state.binInfo?.file?.name} onChange={e => update({ commandName: e.target.value })}/></label>
    <label>标签<input value={meta.category ?? ''} maxLength={64} list="vtc-bin-groups" placeholder="可选，用于搜索" onChange={e => update({ category: e.target.value })}/></label>
    <datalist id="vtc-bin-groups">{Array.from(new Set<string>(state.modal?.categories ?? [])).filter(Boolean).map(name => <option key={name} value={name}/>)}</datalist>
    <label>指令类别<select aria-label="BIN 指令类别" value={meta.targetType ?? 'standard'} onChange={e => update({ targetType: e.target.value })}><option value="standard">标准指令</option><option value="dynamics">动力学指令</option></select></label>
    <label>内容语义<select aria-label="BIN 内容语义" value={meta.payloadSemantics ?? 'unknown'} onChange={e => update({ payloadSemantics: e.target.value })}><option value="command_payload">指令内容（按接口封装）</option><option value="full_datagram">完整通信报文（不再封装）</option><option value="unknown">未确认</option></select></label>
    </fieldset>}
    <div className="vtc-bin-route">
      默认发送接口<span title={route ? routeName + ' · ' + route.host + ':' + route.port : routeName}>{routeName}</span>
    </div>
    {changed && <p className="vtc-form-error">原文件内容已变化，保存后将绑定当前校验结果。</p>}
    {error && <p role="alert">{error}</p>}
    <div className="vtc-bin-source"><span title={review?.hash}>{review ? 'SHA-256 ' + review.hash.slice(0, 8) + '… · ' + review.length + ' 字节' : error ? '无法校验' : '正在核对文件…'}</span>
      <button disabled={!!state.busy} onClick={() => { controller.patch({ error: '' }, id); setRevision(v => v + 1); }}>重新核对</button></div>
    {review && <pre aria-label="BIN 前 128 字节">{review.hex}{review.length > 128 ? ' …' : ''}</pre>}
  </Frame>;
}
