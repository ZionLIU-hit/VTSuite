import { SizingTable } from './column-sizing.js';
import { usePanelVisible } from '../../vtsuite-library-ui/src/retained-panel.js';
import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { Definition, TmState, TelemetryController } from './controller.js';

export function SourcesWorkspace({ controller, state, recordingLabel }: {
  controller: TelemetryController; state: TmState; recordingLabel(value?: Definition): string;
}) {
  const [items, setItems] = useState<Definition[]>([]);
  const [sets, setSets] = useState<Definition[]>([]);
  const [interfaces, setInterfaces] = useState<Definition[]>();
  const [revision, setRevision] = useState('');
  const [pendingRemoval, setPendingRemoval] = useState<Definition>();
  const [recording, setRecording] = useState<Definition>();
  const [capture, setCapture] = useState<Definition>(state.status?.capture);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [protocolResourceId, setProtocolResourceId] = useState('');
  const [drafts, setDrafts] = useState<Definition[]>([]);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [interfaceError, setInterfaceError] = useState('');
  const [expandedRows, setExpandedRows] = useState<string[]>([]);
  const [busy, setBusy] = useState('');
  const status = state.status;
  const visible = usePanelVisible();
  const activeProtocol = state.protocol?.setMetadata ?? state.protocol?.protocol ?? state.metadata;
  const activeResourceId = String(status?.activeResourceId ?? state.protocol?.resourceId ?? '');
  const activeIsSet = activeProtocol?.documentType === 'vtm.protocol-set';
  const setsById = new Map(sets.map(set => [String(set.resourceId), set]));
  const rows = drafts.filter(item => String(item.protocolResourceId ?? '') === protocolResourceId);
  const originalRows = items.filter(item => String(item.protocolResourceId ?? '') === protocolResourceId);
  const sources: Definition[] = setsById.get(protocolResourceId)?.sources ?? [];
  const receiverDiagnostics = new Map<string, Definition>(
    ((status?.receivers ?? []) as Definition[]).map(item =>
      [String(item.configurationId ?? item.channelId ?? item.id), item]),
  );
  const currentProtocolResourceId = activeIsSet ? activeResourceId : '';
  const currentChannels = items.filter(item => String(item.protocolResourceId ?? '') === currentProtocolResourceId
    && item.enabled !== false);
  const runningIds = new Set([...receiverDiagnostics.entries()]
    .filter(([, value]) => value.running).map(([id]) => id));
  const runningCurrent = currentChannels.some(item => runningIds.has(String(item.id)));
  const allCurrentChannelsRunning = currentChannels.length > 0 && currentChannels.every(item => runningIds.has(String(item.id)));

  const load = async () => {
    const data = await controller.request('tm.source.list', {}, state.modelId);
    setItems(data.configurations ?? data.items ?? data.receivers ?? []);
    setSets(data.protocolSets ?? []);
    setRevision(String(data.revision ?? ''));
    const nextStatus = await controller.readReception('tm.source.status', state.modelId);
    controller.patch({ status: nextStatus }, state.modelId);
    setCapture(nextStatus.capture ?? state.status?.capture);
    setRecording(await controller.request('tm.recording.status', {}, state.modelId));
  };
  useEffect(() => { void controller.run('读取接收配置', load); }, [state.modelId]);
  useEffect(() => { if (state.status?.capture) setCapture(state.status.capture); }, [state.status?.capture]);

  const openDialog = async () => {
    setBusy('读取网卡');
    controller.patch({ error: '' }, state.modelId);
    try {
      const latest = await controller.request('tm.source.list', {}, state.modelId);
      const latestItems: Definition[] = latest.configurations ?? latest.items ?? latest.receivers ?? [];
      const latestSets: Definition[] = latest.protocolSets ?? [];
      setItems(latestItems);
      setSets(latestSets);
      setRevision(String(latest.revision ?? ''));
      const result = await controller.request('tm.source.interfaces', {}, state.modelId);
      setInterfaces(result.interfaces ?? []);
      setInterfaceError('');
      const activeSet = activeIsSet ? activeResourceId : '';
      const existingSet = activeSet || String(latestItems.find(item => item.protocolResourceId)?.protocolResourceId ?? '');
      setProtocolResourceId(existingSet || String(latestSets[0]?.resourceId ?? ''));
      setDrafts(structuredClone(latestItems));
    } catch (cause) {
      setInterfaces(undefined);
      setInterfaceError(cause instanceof Error ? cause.message : String(cause));
      const activeSet = activeIsSet ? activeResourceId : '';
      const existingSet = activeSet || String(items.find(item => item.protocolResourceId)?.protocolResourceId ?? '');
      setProtocolResourceId(existingSet || String(sets[0]?.resourceId ?? ''));
      setDrafts(structuredClone(items));
    }
    setSelectedIds([]);
    setExpandedRows([]);
    setBusy('');
    setDialogOpen(true);
  };
  const updateRow = (id: string, patch: Definition) => setDrafts(current =>
    current.map(row => row.id === id ? { ...row, ...patch } : row));
  const toggleSelection = (id: string) => setSelectedIds(current =>
    current.includes(id) ? current.filter(value => value !== id) : [...current, id]);
  const addChannel = () => {
    let port = 9000 + rows.length + 1;
    const used = new Set(items.map(item => Number(item.port)));
    while (used.has(port) && port < 65535) port++;
    const id = crypto.randomUUID();
    setDrafts(current => [...current, { id, name: '通道 ' + (rows.length + 1), enabled: true,
      listenAddress: '0.0.0.0', multicastGroup: '', port, interfaceName: '', shareAddress: false,
      protocolResourceId, protocolSourceIds: [] }]);
    setSelectedIds([id]);
  };
  const connect = async () => {
    if (!activeResourceId) { controller.patch({ error: '请先加载需要连接的遥测协议。' }, state.modelId); return; }
    setBusy('connect');
    controller.patch({ error: '' }, state.modelId);
    try {
      const result = await controller.request('tm.source.startAll', {
        protocolResourceId: activeResourceId,
      }, state.modelId);
      controller.patch({ notice: '已连接 ' + (result.connected ?? []).length + ' 条数据通道。' }, state.modelId);
      await load();
    } catch (cause) {
      controller.patch({ error: cause instanceof Error ? cause.message : String(cause) }, state.modelId);
      await load().catch(() => {});
    } finally { setBusy(''); }
  };
  const disconnect = async () => {
    if (!activeResourceId) { controller.patch({ error: '当前没有活动遥测协议。' }, state.modelId); return; }
    setBusy('disconnect');
    controller.patch({ error: '' }, state.modelId);
    try {
      const result = await controller.request('tm.source.stopAll', {
        protocolResourceId: activeResourceId,
      }, state.modelId);
      controller.patch({ notice: '已断开 ' + (result.stopped ?? []).length + ' 条数据通道。' }, state.modelId);
      await load();
    } catch (cause) {
      controller.patch({ error: cause instanceof Error ? cause.message : String(cause) }, state.modelId);
      await load().catch(() => {});
    } finally { setBusy(''); }
  };
  useEffect(() => {
    if (!visible || !capture?.captureId) return;
    let cancelled = false;
    const timer = window.setInterval(async () => {
      try {
        const result = await controller.request('tm.source.captureStatus', {
          captureId: capture.captureId, configurationId: capture.configurationId,
        }, state.modelId);
        if (!cancelled) setCapture(result);
        if (['COMPLETED', 'FAILED', 'CANCELLED'].includes(String(result.state ?? result.status).toUpperCase())) window.clearInterval(timer);
      } catch (cause) {
        if (!cancelled) setCapture({ ...capture, error: cause instanceof Error ? cause.message : String(cause) });
        window.clearInterval(timer);
      }
    }, 700);
    return () => { cancelled = true; window.clearInterval(timer); };
  }, [visible, capture?.captureId, state.modelId]);

  const totalRunning = (state.status?.receivers ?? []).filter((receiver: Definition) => receiver.running).length;
  return <section className="vtm-sources">
    <header className="vtm-source-main-header"><h2>接收与记录</h2>
      <button onClick={() => void openDialog()} disabled={busy === '读取网卡'}>数据源设置…</button>
      <span>{activeIsSet ? state.protocol?.protocol?.protocolSetName ?? state.metadata?.protocolSetName ?? '已加载协议集'
        : state.protocol ? '已加载独立协议' : '尚未加载协议'}</span>
      <button className="vtm-device-connect" disabled={!activeIsSet || !!busy || allCurrentChannelsRunning} title={activeIsSet ? undefined : '请先加载遥测协议集'} onClick={() => void connect()}>{busy === 'connect' ? '正在连接…' : '连接设备'}</button>
      <button className="vtm-device-disconnect" disabled={!activeIsSet || !!busy || !runningCurrent} title={activeIsSet ? undefined : '请先加载遥测协议集'} onClick={() => void disconnect()}>{busy === 'disconnect' ? '正在断开…' : '断开设备'}</button>
      <span>运行中 {totalRunning}</span>
    </header>
    <div className="vtm-channel-overview">
      {items.map((item, index) => {
        const diagnostic = receiverDiagnostics.get(String(item.id));
        const iface = interfaces?.find(adapter => adapter.interfaceName === item.interfaceName
          || adapter.addresses?.some((address: Definition) => address.address === item.interfaceName));
        const unavailable = !!item.interfaceName && !!interfaces && (!iface || iface.available === false);
        const set = setsById.get(String(item.protocolResourceId ?? ''));
        const sourceNames = (item.protocolSourceIds ?? []).map((id: string) =>
          set?.sources?.find((source: Definition) => source.sourceId === id)?.groupName ?? id).join('、');
        return <details key={item.id ?? index}><summary>
          <span className="vtm-channel-title"><i className={'vtm-channel-status' + (diagnostic?.running ? ' running' : item.enabled === false ? ' disabled' : '')}/><strong>{item.name || '接收通道'}</strong></span>
          <span className="vtm-channel-endpoint">{item.listenAddress}:{item.port}</span>
          <span className="vtm-channel-proto">{set?.name ?? (item.protocolResourceId ? '协议集' : '独立协议')}</span>
          <span className={'vtm-channel-state' + (diagnostic?.running ? ' running' : item.enabled === false ? ' disabled' : '')}>{diagnostic?.running ? '运行中' : item.enabled === false ? '已禁用' : '已停止'}</span>
        </summary>
          <div className="vtm-channel-detail">
            <p className="vtm-channel-meta">网卡：{iface?.name ?? (unavailable ? '不可用：' + item.interfaceName : item.interfaceName || '自动选择')} · 组播：{item.multicastGroup || '无'} · 来源：{sourceNames || '未绑定'}</p>
            {unavailable && <p className="vtm-error">保存的网络接口目前不可用，请在数据源设置中选择其他网卡或自动选择。</p>}
            <div className="vtm-channel-detail-bar">
              {diagnostic ? <dl className="vtm-channel-stats">{[['接收', diagnostic.receivedDatagrams], ['解码', diagnostic.decodedFrames], ['拒绝', diagnostic.rejectedFrames]].map(([label, value]) =>
                <div key={String(label)}><dt>{String(label)}</dt><dd>{String(value ?? 0)}</dd></div>)}</dl> : <span className="vtm-muted">暂无运行数据</span>}
              <span className="vtm-flex"/>
              {activeResourceId && !activeIsSet && !item.protocolResourceId && <button className="vtm-btn-compact"
                disabled={!!busy || !!state.busy || (item.enabled === false && !diagnostic?.running)}
                onClick={() => void controller.run(diagnostic?.running ? '断开旧版通道' : '连接旧版通道', async () => {
                  await controller.request(diagnostic?.running ? 'tm.source.stop' : 'tm.source.start',
                    { configurationId: item.id, resourceId: activeResourceId }, state.modelId);
                  await load();
                })}>{diagnostic?.running ? '断开旧版通道' : '连接旧版通道'}</button>}
              <button className="vtm-btn-compact" disabled={!!busy || !!state.busy || diagnostic?.running} title={diagnostic?.running ? '断开通道后可删除' : undefined}
                onClick={() => {controller.patch({ error: '' }, state.modelId);setPendingRemoval(item);}}>删除通道…</button>
            </div>
          </div>
        </details>;
      })}
      {!items.length && <p className="vtm-muted">当前型号尚未配置接收通道。</p>}
    </div>
    {pendingRemoval && <div className="vtm-modal-backdrop"><section className="vtm-modal" role="dialog" aria-modal="true" aria-label="删除接收通道">
      <header><strong>删除接收通道</strong></header>
      <div className="vtm-modal-body">删除「{pendingRemoval.name}」的接收配置？已保存的录制文件会保留。</div>
      {state.error && <p className="vtm-error" role="alert">{state.error}</p>}
      <footer><button onClick={() => setPendingRemoval(undefined)}>取消</button>
        <button disabled={!!state.busy} onClick={() => void controller.run('删除接收通道', async () => {
          const current = await controller.request('tm.source.list', {}, state.modelId);
          await controller.request('tm.source.remove', { configurationId: pendingRemoval.id, expectedRevision: current.revision }, state.modelId);
          setPendingRemoval(undefined);
          await load();
        })}>删除</button></footer>
    </section></div>}
    <div className="vtm-channel-actions"><details><summary>通道诊断</summary><ChannelStatus status={status}/></details>
      <div><strong>数据记录</strong>
        <button onClick={() => controller.patch({ modal: { kind: 'record-location' } })}>自动记录目录…</button>
        <button disabled={!state.protocol || !!state.status?.recording?.active} onClick={() => controller.patch({ modal: { kind: 'record' } })}>开始记录…</button>
        <button onClick={() => void controller.run('停止记录', async () => { await controller.request('tm.recording.stop', {}, state.modelId); await load(); })}>停止记录</button>
        <button onClick={() => controller.patch({ modal: { kind: 'raw' } })}>查看原始数据</button>
        <span>{recordingLabel(state.status?.recording ?? recording?.recording)}</span>
        {capture && <span role="status">{capture.error ?? capture.state ?? capture.status}</span>}
      </div>
      <div>
        <button disabled={!state.protocol || !totalRunning} onClick={() => controller.patch({ modal: { kind: 'raw', captureKind: 'decoded', configurationId: '' } })}>保存下一条解码帧</button>
        <button disabled={!state.protocol || !totalRunning} onClick={() => controller.patch({ modal: { kind: 'raw', captureKind: 'rejected', configurationId: '' } })}>捕获下一条失败数据报</button>
        {capture?.captureId && String(capture.state ?? capture.status).toUpperCase() === 'WAITING'
          && <button onClick={() => void controller.run('取消报文捕获', async () => {
            await controller.request('tm.source.captureCancel', { captureId: capture.captureId, configurationId: capture.configurationId }, state.modelId);
            setCapture({ ...capture, state: 'CANCELLED' });
          })}>取消捕获</button>}
      </div>
    </div>
    {dialogOpen && <ReceiveConfigurationDialog controller={controller} state={state} items={items} sets={sets}
      interfaces={interfaces ?? []} revision={revision} initialProtocolResourceId={protocolResourceId}
      interfaceError={interfaceError} onSaved={load} onClose={() => { setDialogOpen(false); controller.patch({ error: '' }, state.modelId); }}/>}
  </section>;
}

function ReceiveConfigurationDialog({ controller, state, items, sets, interfaces, revision, initialProtocolResourceId,
  interfaceError, onSaved, onClose }: { controller: TelemetryController; state: TmState; items: Definition[]; sets: Definition[];
  interfaces: Definition[]; revision: string; initialProtocolResourceId: string; interfaceError: string;
  onSaved(): Promise<void>; onClose(): void }) {
  const [protocolResourceId, setProtocolResourceId] = useState(initialProtocolResourceId);
  const [drafts, setDrafts] = useState(() => structuredClone(items));
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [networkEditing, setNetworkEditing] = useState('');
  const [openSourceMenuId, setOpenSourceMenuId] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const rows = drafts.filter(item => String(item.protocolResourceId ?? '') === protocolResourceId);
  const originalRows = items.filter(item => String(item.protocolResourceId ?? '') === protocolResourceId);
  const sources: Definition[] = sets.find(set => set.resourceId === protocolResourceId)?.sources ?? [];
  const statusReceivers = state.status?.receivers ?? [];
  const update = (id: string, patch: Definition) => setDrafts(current =>
    current.map(row => row.id === id ? { ...row, ...patch } : row));
  const toggle = (id: string) => setSelectedIds(current =>
    current.includes(id) ? current.filter(value => value !== id) : [...current, id]);
  const addChannel = () => {
    let port = 9000 + rows.length + 1;
    const used = new Set(items.map(item => Number(item.port)));
    while (used.has(port) && port < 65535) port++;
    const id = crypto.randomUUID();
    setDrafts(current => [...current, {
      id, name: '通道 ' + (rows.length + 1), enabled: true, listenAddress: '0.0.0.0',
      multicastGroup: '', port, interfaceName: '', shareAddress: false, protocolResourceId,
      protocolSourceIds: [],
    }]);
    setSelectedIds([id]);
  };
  const removeSelected = () => {
    if (selectedIds.some(id => statusReceivers.some((receiver: Definition) =>
      receiver.configurationId === id && receiver.running))) {
      setError('请先断开正在运行的通道，再删除所选通道。');
      return;
    }
    setDrafts(current => current.filter(row => !selectedIds.includes(String(row.id))));
    setSelectedIds([]);
    setError('');
  };
  const saveAll = async () => {
    setBusy(true);
    setError('');
    try {
      const configurations = rows.map(row => {
        const { _draftId, ...value } = row;
        return value;
      });
      const remaining = new Set(rows.map(row => String(row.id)));
      const removeIds = originalRows.map(row => String(row.id)).filter(id => !remaining.has(id));
      await controller.request('tm.source.configureBatch', {
        protocolResourceId, configurations, removeIds, expectedRevision: revision,
      }, state.modelId);
      await onSaved();
      onClose();
    } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { setBusy(false); }
  };
  return <div className="vtm-modal-backdrop" data-draft
    onMouseDown={event => { if (event.target === event.currentTarget && !busy) onClose(); }}
    onKeyDown={event => {
      if (event.key !== 'Escape' || busy) return;
      event.preventDefault();
      event.stopPropagation();
      if (openSourceMenuId) setOpenSourceMenuId('');
      else if (networkEditing) setNetworkEditing('');
      else onClose();
    }}>
    <section className="vtm-modal vtm-receiver-config-modal" role="dialog" aria-modal="true" aria-label="数据源设置">
      <header><strong>配置 UDP 接收通道</strong><button aria-label="关闭对话框" disabled={busy} onClick={onClose}>×</button></header>
      <div className="vtm-modal-body">
        {error && <p role="alert" className="vtm-error">{error}</p>}
        <label className="vtm-protocol-set-picker">协议集
          <select value={protocolResourceId} onChange={event => { setProtocolResourceId(event.target.value); setSelectedIds([]); }}>
            <option value="">当前独立协议</option>{sets.map(set => <option key={set.resourceId} value={set.resourceId}>{set.name || set.resourceId}</option>)}
          </select>
        </label>
        {interfaceError && <p role="alert" className="vtm-error">无法读取本机网络接口：{interfaceError}</p>}
        {!interfaces.length && !interfaceError && <p className="vtm-muted">网卡列表为空，选择「自动选择」或刷新后重试。</p>}
        <div className="vtm-channel-table-wrap"><SizingTable id="channels" labels={['选择','启用','通道名称','端口','协议来源','网络设置']} sizes={[52,54,240,100,170,130]} className="vtm-channel-table" wrapped={false}>
          <tbody>{rows.map(row => {
            const id = String(row.id), selected = selectedIds.includes(id);
            const running = statusReceivers.some((receiver: Definition) => receiver.configurationId === id && receiver.running);
            return <React.Fragment key={id}>
              <tr className={selected ? 'selected' : ''} onClick={() => toggle(id)}>
                <td><input type="checkbox" aria-label={'选择 ' + row.name} checked={selected}
                  onClick={event => event.stopPropagation()} onChange={() => toggle(id)}/></td>
                <td><input type="checkbox" aria-label={row.name + ' 启用'} checked={row.enabled !== false}
                  onClick={event => event.stopPropagation()} onChange={event => update(id, { enabled: event.target.checked })}/></td>
                <td><div className="vtm-channel-name-cell"><input aria-label={row.name + ' 通道名称'} value={row.name ?? ''}
                  onClick={event => event.stopPropagation()} onChange={event => update(id, { name: event.target.value })}/>
                  <small className={running ? 'running' : ''}>{running ? '运行中' : row.enabled === false ? '已禁用' : '已停止'}</small></div></td>
                <td><input aria-label={row.name + ' UDP 端口'} type="number" value={String(row.port ?? 9000)}
                  onClick={event => event.stopPropagation()} onChange={event => update(id, { port: Number(event.target.value) })}/></td>
                <td><ProtocolSourcePicker channelName={String(row.name ?? '通道')} sources={sources} open={openSourceMenuId === id}
                  onOpenChange={open => setOpenSourceMenuId(open ? id : '')} selectedIds={row.protocolSourceIds ?? []}
                  onChange={protocolSourceIds => update(id, { protocolSourceIds })}/></td>
                <td><button type="button" onClick={event => { event.stopPropagation(); setNetworkEditing(id); }}>网络设置…</button></td>
              </tr>
            </React.Fragment>;
          })}</tbody>
        </SizingTable></div>
        <div className="vtm-channel-dialog-footer"><button disabled={!protocolResourceId && !state.protocol} onClick={addChannel}>添加通道</button>
          <button disabled={!selectedIds.length || busy} onClick={removeSelected}>删除选中</button><span className="vtm-flex"/>
          <button disabled={busy} onClick={onClose}>取消</button>
          <button className="vtm-confirm-action" disabled={busy || (!rows.length && !originalRows.length) || (!protocolResourceId && !state.protocol)} onClick={() => void saveAll()}>
            {busy ? '正在校验和保存…' : '保存全部'}
          </button>
        </div>
      </div>
    </section>
    {rows.find(row => String(row.id) === networkEditing) && (() => {
      const row = rows.find(item => String(item.id) === networkEditing)!;
      const id = String(row.id), adapter = interfaces.find(iface => iface.interfaceName === row.interfaceName
        || (iface.addresses ?? []).some((address: Definition) => address.address === row.interfaceName));
      const unavailable = !!row.interfaceName && (!adapter || adapter.available === false);
      const running = statusReceivers.some((receiver: Definition) => receiver.configurationId === id && receiver.running);
      return <div className="vtm-modal-backdrop vtm-network-backdrop" onMouseDown={event => { if (event.target === event.currentTarget) setNetworkEditing(''); }}>
        <section className="vtm-modal vtm-channel-network-dialog" role="dialog" aria-modal="true" aria-label={`${row.name} 网络设置`}
          onMouseDown={event => event.stopPropagation()}
          onKeyDown={event => {
            if (event.key !== 'Escape') return;
            event.preventDefault();
            event.stopPropagation();
            setNetworkEditing('');
          }}>
          <header><strong>{row.name} · 网络设置</strong><button aria-label="关闭网络设置" onClick={() => setNetworkEditing('')}>×</button></header>
          <div className="vtm-modal-body">
            <label>监听地址<input aria-label={`${row.name} 监听地址`} value={row.listenAddress ?? '0.0.0.0'} onChange={event => update(id, { listenAddress: event.target.value })}/></label>
            <label>组播地址<input aria-label={`${row.name} 组播地址`} placeholder="留空表示单播" value={row.multicastGroup ?? ''} onChange={event => update(id, { multicastGroup: event.target.value })}/></label>
            <label>网络接口<select aria-label={`${row.name} 网络接口`} value={adapter?.interfaceName ?? row.interfaceName ?? ''} onChange={event => update(id, { interfaceName: event.target.value })}>
              <option value="">自动选择</option>{unavailable && <option value={row.interfaceName} disabled>不可用：{row.interfaceName}</option>}
              {interfaces.map(iface => <option key={iface.interfaceName} value={iface.interfaceName} disabled={!iface.available}>
                {iface.name} · {(iface.addresses ?? []).map((address: Definition) => address.address).join(', ')}{iface.available ? '' : '（未连接）'}
              </option>)}
            </select></label>
            <label className="vtm-inline-check"><input type="checkbox" checked={!!row.shareAddress} onChange={event => update(id, { shareAddress: event.target.checked })}/>允许复用地址</label>
            {unavailable && <p role="alert" className="vtm-error">当前网卡不可用，请选择其他网卡或使用自动选择。</p>}
            <p className="vtm-muted">通道状态：{running ? '运行中' : row.enabled === false ? '已禁用' : '已停止'}</p>
            <details><summary>运行诊断</summary><ChannelStatus status={{ ...state.status, receivers: statusReceivers.filter((receiver: Definition) => receiver.configurationId === id) }}/></details>
          </div>
          <footer><button onClick={() => setNetworkEditing('')}>完成</button></footer>
        </section>
      </div>;
    })()}
  </div>;
}

function ProtocolSourcePicker({ channelName, sources, selectedIds, open, onOpenChange, onChange }: {
  channelName: string; sources: Definition[]; selectedIds: string[]; open: boolean;
  onOpenChange(open: boolean): void; onChange(ids: string[]): void;
}) {
  const trigger = useRef<HTMLButtonElement>(null);
  const popup = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState({ left: 8, top: 8, width: 250, maxHeight: 260 });
  const selectedNames = sources.filter(source => selectedIds.includes(String(source.sourceId)))
    .map(source => source.groupName ?? source.sourceId);

  useLayoutEffect(() => {
    if (!open) return;
    const place = () => {
      const anchor = trigger.current?.getBoundingClientRect();
      if (!anchor) return;
      const width = Math.min(300, window.innerWidth - 16);
      const maxHeight = Math.min(320, window.innerHeight - 24);
      const height = Math.min(popup.current?.offsetHeight ?? 160, maxHeight);
      const top = anchor.bottom + height <= window.innerHeight - 8 ? anchor.bottom + 4 : Math.max(8, anchor.top - height - 4);
      setPosition({ left: Math.max(8, Math.min(anchor.left, window.innerWidth - width - 8)), top, width, maxHeight });
    };
    place();
    window.addEventListener('resize', place);
    window.addEventListener('scroll', place, true);
    return () => { window.removeEventListener('resize', place); window.removeEventListener('scroll', place, true); };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const dismiss = (event: PointerEvent) => {
      if (!trigger.current?.contains(event.target as Node) && !popup.current?.contains(event.target as Node)) onOpenChange(false);
    };
    const escape = (event: KeyboardEvent) => { if (event.key === 'Escape') onOpenChange(false); };
    document.addEventListener('pointerdown', dismiss);
    document.addEventListener('keydown', escape);
    return () => { document.removeEventListener('pointerdown', dismiss); document.removeEventListener('keydown', escape); };
  }, [open, onOpenChange]);

  return <>
    <button ref={trigger} type="button" className="vtm-channel-source-trigger" aria-label={`${channelName} 协议来源`}
      aria-expanded={open} disabled={!sources.length} onClick={event => { event.stopPropagation(); onOpenChange(!open); }}
      onKeyDown={event => { if (event.key === 'Escape' && open) { event.preventDefault(); event.stopPropagation(); onOpenChange(false); } }}
      title={selectedNames.join('、')}>{selectedNames.length ? selectedNames.join('、') : sources.length ? '选择来源…' : '无来源'}</button>
    {open && createPortal(<div ref={popup} className="vtm-channel-source-popup" role="group" aria-label={`${channelName} 协议来源`}
      style={{ left: position.left, top: position.top, width: position.width, maxHeight: position.maxHeight }}
      onClick={event => event.stopPropagation()}
      onKeyDown={event => { if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); onOpenChange(false); } }}>
      {sources.map(source => {
        const sourceId = String(source.sourceId), checked = selectedIds.includes(sourceId);
        return <label key={sourceId}><input type="checkbox" checked={checked} onChange={event => onChange(event.target.checked
          ? [...new Set([...selectedIds, sourceId])] : selectedIds.filter(id => id !== sourceId))}/>{source.groupName ?? sourceId}</label>;
      })}
    </div>, document.body)}
  </>;
}

function ChannelStatus({ status }: { status?: Definition }) {
  if (!status) return <p>正在读取接收状态…</p>;
  return <dl className="vtm-receiver-status">
    {[
      ['接收状态', status.running ? '运行中' : '已停止'], ['主遥测端口', status.port ?? '—'],
      ['动力学端口', status.dynamicsPort ?? '—'], ['接收报文', status.receivedDatagrams ?? 0],
      ['解码成功', status.decodedPackets ?? 0], ['拒绝 / 解码失败', status.rejectedPackets ?? 0],
      ['当前值更新', status.valueUpdates ?? 0], ['原始报文记录', status.recording?.raw?.committed ?? 0],
      ['观测样本', status.recording?.typed?.stored_rows ?? 0], ['待归档分片', status.recording?.typed?.archive_backlog ?? 0],
    ].map(([label, value]) => <div key={String(label)}><dt>{String(label)}</dt><dd>{String(value ?? 0)}</dd></div>)}
    {status.recording?.typed?.archive_error && <div className="vtm-error"><dt>归档异常</dt><dd>{status.recording.typed.archive_error}</dd></div>}
    {status.lastError && <div className="vtm-error"><dt>最近错误</dt><dd>{status.lastError}</dd></div>}
  </dl>;
}
