import { TableHead } from './catalog-head.js';
import { displayBinName, displayCommandCode } from './bin-identity.js';
import React, { useEffect, useRef, useState } from 'react';
import { hasCommandDrag, readCommandDrag } from '../../vtsuite-library-ui/src/command-drag.js';
import { applyInitialRoute, type RoutePreferences } from './route-defaults.js';
import { Frame } from './modal-frame.js';
import type { TcState, TelecommandController } from './controller.js';
import { acceptsContent, canSendPending, requiresRoute, routeKey, routeLabel, routeOptions, type TestBridge, type PendingItem, type PendingRoute } from './pending.js';

const dragType = 'application/x-vtsuite-pending-item';
const statuses: Record<string, string> = {
  LOCAL_UDP_WRITTEN: '本机已写入', PENDING_AUTH: '待授权', STATE_UNCERTAIN: '状态未知', LOCAL_SENDING: '写入中', CANCELLED: '已取消',
  LOCAL_SEND_FAILED: '写入失败', AUTH_REJECTED: '已拒绝', EXPIRED: '已过期'
};
export function useSendRoutes(c: TelecommandController, s: TcState) {
  const [loaded, setLoaded] = useState<{ model: string; revision?: string; interfaceRevision: string; preferences: RoutePreferences; routes: PendingRoute[] }>();
  const [loadError, setLoadError] = useState('');
  const [refreshId, setRefreshId] = useState(0);
  // Keep explicit choices when folder navigation remounts the catalog.
  const [choices, setChoices] = useState<Record<string, string>>({});
  const key = (resourceId: string) => JSON.stringify([s.modelId, resourceId]);
  useEffect(() => {
    if (!s.modelId || !['catalog', 'edit', 'generate'].includes(s.page)) return;
    let serial = 0;
    const refresh = () => {
      const request = ++serial;
      void Promise.all([c.api('tc.interface.list', {}, s.modelId),
        c.library.call('communication.routeDefaults.get', {modelId:s.modelId})]).then(([result, prefs]) => {
        if (request !== serial) return;
        setLoadError('');
        setLoaded({ model: s.modelId, revision: s.communicationRevision, interfaceRevision:result.revision,
          preferences: { revision: String(prefs.revision ?? ''), rules: prefs.rules as RoutePreferences['rules'] },
          routes: result.interfaces.map((item: { configuration: PendingRoute }) => item.configuration).filter(Boolean) });
      }).catch(error => {
        if (request !== serial) return;
        setLoaded(undefined); setLoadError(String(error));
      });
    };
    refresh();
    window.addEventListener('focus', refresh);
    return () => { ++serial; window.removeEventListener('focus', refresh); };
  }, [c, s.modelId, s.page, s.communicationRevision, refreshId]);
  const active = loaded?.model === s.modelId && loaded.revision === s.communicationRevision ? loaded : undefined;
  // Only resolve a new item once. Changing a group preference must not reroute a staged command.
  const seen = useRef(new WeakSet<PendingItem>());
  useEffect(() => {
    if (!active || s.page !== 'catalog' || s.busy || s.modal || c.getSnapshot().pending !== s.pending) return;
    let changed = false;
    const pending = s.pending.map(row => {
      if (seen.current.has(row)) return row;
      const next = applyInitialRoute(row, active.routes, active.preferences.rules,
        row.source.kind === 'bin' ? choices[key(row.source.resourceId)] : undefined);
      seen.current.add(next);
      if (next !== row) changed = true;
      return next;
    });
    if (changed) c.patch({pending}, s.modelId);
  }, [active,s.pending,s.busy,s.modal,s.page,s.modelId,c,choices]);
  return {
    routes: active?.routes ?? [], preferences: active?.preferences, interfaceRevision: active?.interfaceRevision, loadError,
    applyPreferences: (preferences: RoutePreferences) => {
      setLoaded(old => old?.model === s.modelId ? { ...old, preferences } : old);
      setRefreshId(id => id + 1);
    },
    choice: (resourceId: string) => choices[key(resourceId)],
    choose: (resourceId: string, value: string) => setChoices(old => ({ ...old, [key(resourceId)]: value })),
    refresh: () => setRefreshId(id => id + 1),
  };
}
type Props = { interfaces?: ReturnType<typeof useSendRoutes>; state: TcState; controller: TelecommandController; testing?: TestBridge };
export function PendingPanel({ state: s, controller: c, interfaces, testing }: Props) {
  const list = s.pending, key = s.currentPending;
  const index = list.findIndex(row => row.key === key), current = list[index];
  const [checked, setChecked] = useState<string[]>([]);
  const selected = list.filter(r => checked.includes(r.key));
  const [over, setOver] = useState(false);
  const focusRow = useRef<HTMLTableRowElement>(null);
  const all = useRef<HTMLInputElement>(null);
  const blocked = !!s.busy || !!s.modal;
  const routes = interfaces?.routes ?? [];
  const sendRoute = (row: PendingItem) => {
    if (blocked || !canSendPending(row) || (row.source.kind === 'bin' && s.binSettingsDirty) ||
      requiresRoute(row)) return;
    const route = routes.find(item => item.targetType === row.target && item.interfaceId === row.interfaceId);
    if (!route?.enabled || !route.revision || !acceptsContent(route, row.semantics, row.controlNode, !!row.controlSignature) ||
      (row.selectedRouteKey && row.selectedRouteKey !== routeKey(route)) ||
      (row.interfaceRevision && route.revision !== row.interfaceRevision)) return;
    return route;
  };
  const endpoint = current && sendRoute(current);
  const sendIcon = (row: PendingItem, i: number) => {
    const route = sendRoute(row);
    const label = '立即发送第 ' + (i + 1) + ' 条 · ' + row.name;
    return <button type="button" className="vtc-send-one vtc-pending-send" disabled={!route} aria-label={label}
      title={route ? label + ' · ' + route.host + ':' + route.port : '暂不可发送，请检查接口及指令设置'}
      onKeyDown={e => { if (e.repeat) e.preventDefault(); e.stopPropagation(); }}
      onClick={e => {
        e.stopPropagation();
        if (e.detail > 1 || !route) return;
        const live = c.getSnapshot();
        if (live.busy || live.modal || live.page !== 'catalog' || live.modelId !== row.model ||
          live.pending[i] !== row || live.communicationRevision !== s.communicationRevision ||
          (row.source.kind === 'bin' && live.binSettingsDirty)) return;
        if (live.currentPending !== row.key) c.patch({ currentPending: row.key });
        void c.sendPending(row.key, route.revision);
      }}>
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8"
        strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M22 2 2 10l8 4 4 8 8-20Zm0 0L10 14"/></svg>
    </button>;
  };
  const routeEditor = (row: PendingItem, index: number) => {
    const options = routeOptions(routes, row.target);
    const active = requiresRoute(row) ? undefined : options.find(item => item.interfaceId === row.interfaceId);
    const stale = !active || (!!row.selectedRouteKey && row.selectedRouteKey !== routeKey(active)) ||
      (!!row.interfaceRevision && active.revision !== row.interfaceRevision);
    const builtin = row.target === 'standard' ? '标准' : '动力学';
    if (!options.length) return row.controlNode ? row.controlNode + ' · 无接口' : '无接口';
    if (options.length === 1 && active && !row.interfaceId && !stale) return routeLabel(active, row.semantics);
    return <select aria-label={'第 ' + (index + 1) + ' 条接口'} value={stale ? 'stale' : row.interfaceId ?? ''}
      style={{ width: '100%', padding: '2px 4px', textOverflow: 'ellipsis' }}
      title={active ? routeLabel(active, row.semantics) + ' · ' + active.host + ':' + active.port : row.interfaceName}
      disabled={blocked || !canSendPending(row)}
      onChange={e => {
        const choice = options.find(item => (item.interfaceId ?? '') === e.target.value);
        if (choice) c.setPendingInterface(row.key, choice);
      }}>
      {stale && <option disabled value="stale">{row.defaultInterfaceId ? '默认接口需重选' : requiresRoute(row) ? '选择接口' : (row.interfaceName || builtin) + ' · 需重选'}</option>}
      {options.map(item => <option key={item.interfaceId ?? 'default'} value={item.interfaceId ?? ''} disabled={!item.enabled || !acceptsContent(item, row.semantics, row.controlNode, !!row.controlSignature)}>
        {routeLabel(item, row.semantics)} · {item.port}{row.controlNode && item.controlNode === row.controlNode && !item.controlPrefixHex && !item.controlSuffixHex ? ' · 推荐' : ''}
        {!acceptsContent(item, row.semantics, row.controlNode, !!row.controlSignature) &&
          (item.completeDatagramOnly ? ' · 仅完整报文' : row.semantics === 'full_datagram' ? ' · 不重复封装' : row.controlNode && (item.controlPrefixHex || item.controlSuffixHex) ? ' · 原指令已带数据区' : ' · 缺主控参数')}
      </option>)}
    </select>;
  };
  useEffect(() => { focusRow.current?.scrollIntoView?.({ block: 'nearest' }); }, [key, index, s.page]);
  useEffect(() => { if (all.current) all.current.indeterminate = !!selected.length && selected.length < list.length; });
  useEffect(() => { setChecked(old => old.filter(k => list.some(r => r.key === k))); }, [list]);
  const rows = selected.length ? selected : list;
  const openTransfer = async () => {
    if (!testing?.commandDestination || !testing.addCommands) return c.patch({ error: '未加载测试细则插件。' });
    let destination;
    try { destination = await testing.commandDestination(); }
    catch (err) { return c.patch({ error: err instanceof Error ? err.message : String(err) }, s.modelId); }
    if (c.getSnapshot().modelId !== s.modelId || c.getSnapshot().modal !== s.modal) return;
    if (destination.modelId !== s.modelId) return c.patch({ error: '请将测试细则切换至当前型号。' });
    c.patch({ error: '', modal: { kind: 'pending-transfer', keys: rows.map(r => r.key), destination } });
  };
  const drop = (event: React.DragEvent, position: number) => {
    event.preventDefault(); event.stopPropagation(); setOver(false);
    if (blocked) return;
    const data = event.dataTransfer, sourceKey = data.getData(dragType);
    if (sourceKey && list.some(r => r.key === sourceKey)) return c.editQueue(sourceKey, position);
    const ref = readCommandDrag(data, s.modelId);
    if (ref?.kind === 'bin') {
      const choice = interfaces?.choice(ref.resourceId);
      const route = choice && routes.find(r => routeKey(r) === choice);
      if (choice && !route) return c.patch({ error: '接口已变化，请重新选择后加入待发区。' });
      void c.enqueueBins([ref.resourceId], s.modelId, undefined, route ? new Map([[ref.resourceId, route]]) : undefined);
    }
    else c.patch({ error: '请拖入当前型号的成品指令。' });
  };
  const transfer = s.modal?.kind === 'pending-transfer' ? s.modal : null;
  return <section className={'vtc-pending' + (over ? ' is-over' : '')} aria-label="待发区"
    onDragOver={e => {
      if (blocked || !(hasCommandDrag(e.dataTransfer) || e.dataTransfer.types.includes(dragType))) return;
      e.preventDefault(); e.dataTransfer.dropEffect = hasCommandDrag(e.dataTransfer) ? 'copy' : 'move'; setOver(true);
    }}
    onDragLeave={e => { if (!(e.relatedTarget instanceof Node) || !e.currentTarget.contains(e.relatedTarget)) setOver(false); }}
    onDrop={e => drop(e, list.length - 1)}>
    <header><strong>待发区 <span>{list.length}</span></strong>
      <button title="上移当前行" aria-label="上移" disabled={blocked || index <= 0} onClick={() => c.editQueue(key, 'up')}>↑</button>
      <button title="下移当前行" aria-label="下移" disabled={blocked || index < 0 || index === list.length - 1} onClick={() => c.editQueue(key, 'down')}>↓</button>
      <button disabled={blocked || !current} onClick={() => c.editQueue(key, 'duplicate')}>复制</button>
      <button disabled={blocked || !current} onClick={() => c.editQueue(key, 'remove')}>移除</button>
      <button disabled={blocked || !list.length} onClick={() => c.editQueue(key, 'clear')}>清空</button>
    </header>
    <div className="vtc-catalog-list">
      <table><TableHead name="pending" titles={['', '序号', '指令', '接口', '发送 / 状态']} bases={[29,54,162,140,100]} minimum={[29,48,86,103,89]} grow={[0,0,3,1,0]}
        selection={<input ref={all} type="checkbox" title="勾选仅用于转入测试细则" aria-label="全选转入测试细则" disabled={!list.length || blocked} checked={!!list.length && selected.length === list.length}
          onChange={e => setChecked(e.target.checked ? list.map(r => r.key) : [])}/>}/>
      <tbody>{list.map((row, i) => <tr key={row.key} ref={row.key === key ? focusRow : undefined}
        aria-selected={row.key === key} onDrop={e => drop(e, i)}
        onClick={() => { if (!blocked && key !== row.key) c.patch({ currentPending: row.key }); }}>
        <td onClick={e => e.stopPropagation()}><input type="checkbox" title="勾选仅用于转入测试细则" aria-label={'选择第 ' + (i + 1) + ' 条转入测试细则'} checked={checked.includes(row.key)} disabled={blocked}
          onChange={e => setChecked(e.target.checked ? [...checked, row.key] : checked.filter(k => k !== row.key))}/></td>
        <td><span className="vtc-drag-grip" title="拖动排序" draggable={!blocked} onDragEnd={() => setOver(false)}
          onDragStart={e => { e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData(dragType, row.key); }}>⠿</span>{i + 1}</td>
        <td title={row.name + ' · ' + row.size + ' 字节'}><div className="vtc-pending-name"><button className="vtc-bin-link" disabled={blocked}>{row.source.kind === 'bin' ? displayBinName(row.name) : row.name}</button>
          {row.code && row.code !== row.name && <small title={row.code}>{displayCommandCode(row.code, row.controlNode)}</small>}</div></td>
        <td onClick={e => { if ((e.target as HTMLElement).closest('select')) e.stopPropagation(); }}>{routeEditor(row, i)}</td>
        <td>{row.result ? statuses[row.result] ?? row.result : sendIcon(row, i)}</td>
      </tr>)}</tbody></table>
      {!list.length && <div className="vtc-drop-hint">点击 ＋ 或拖入指令，也可勾选后批量加入</div>}
    </div>
    <footer>
      <button disabled={blocked || !rows.length} onClick={openTransfer}>{selected.length ? '选中 ' + selected.length + ' 条' : '全部'}转入测试细则…</button>
      <button disabled={blocked || !current || s.binSettingsDirty} onClick={() => void c.inspectCommand({ pendingKey: key })}>反解指令</button>
      <button className="vtc-primary" title={endpoint ? endpoint.host + ':' + endpoint.port : undefined} disabled={!endpoint}
        onClick={event => { if (event.detail <= 1 && endpoint) void c.sendPending(key, endpoint.revision); }}>{current ? '立即发送第 ' + (index + 1) + ' 条' : '立即发送'}</button>
    </footer>
    {transfer && testing && <Frame controller={c} title="转入测试细则" footer={<>
      <button disabled={!!s.busy} onClick={() => c.patch({ modal: null, error: '' })}>取消</button>
      <button className="vtc-primary" disabled={!!s.busy} onClick={() => void c.transferPending(transfer.keys, testing, transfer.destination)}>转入 {transfer.keys.length} 步</button>
    </>}>
      <p>{transfer.destination.newDraft ? '新建草稿' : '追加到'}「{transfer.destination.name}」 · 从第 {transfer.destination.stepCount + 1} 步开始</p>
      <ol start={transfer.destination.stepCount + 1} className="vtc-transfer-steps">{list.filter(row => transfer.keys.includes(row.key)).map(row =>
        <li key={row.key}>{row.name} · {row.interfaceName ?? (row.target === 'standard' ? '标准' : '动力学')}</li>)}</ol>
      <p>每条指令生成一个步骤，保留待发区原顺序。仅修改草稿，不会执行。</p>
    </Frame>}
  </section>;
}
