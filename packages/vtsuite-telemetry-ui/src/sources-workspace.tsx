import React, { useEffect, useState } from 'react';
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
    const nextStatus = await controller.request('tm.source.status', {}, state.modelId);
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
    if (!capture?.captureId) return;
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
  }, [capture?.captureId, state.modelId]);

  const totalRunning = (state.status?.receivers ?? []).filter((receiver: Definition) => receiver.running).length;
  return <section className="vtm-sources">
    <header className="vtm-source-main-header"><h2>接收与记录</h2>
      <button onClick={() => void openDialog()} disabled={busy === '读取网卡'}>数据源设置…</button>
      <span>{activeIsSet ? state.protocol?.protocol?.protocolSetName ?? state.metadata?.protocolSetName ?? '已加载协议集'
        : state.protocol ? '已加载独立协议' : '尚未加载协议'}</span>
      <button disabled={!activeIsSet || !!busy || allCurrentChannelsRunning} title={activeIsSet ? undefined : '请先加载遥测协议集'} onClick={() => void connect()}>{busy === 'connect' ? '正在连接…' : '连接设备'}</button>
      <button disabled={!activeIsSet || !!busy || !runningCurrent} title={activeIsSet ? undefined : '请先加载遥测协议集'} onClick={() => void disconnect()}>{busy === 'disconnect' ? '正在断开…' : '断开设备'}</button>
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
          <i className={'vtm-channel-status' + (diagnostic?.running ? ' running' : item.enabled === false ? ' disabled' : '')}/>
          <strong>{item.name || '接收通道'}</strong><span>{item.listenAddress}:{item.port}</span>
          <span>{set?.name ?? (item.protocolResourceId ? '协议集' : '独立协议')}</span>
          <span>{diagnostic?.running ? '运行中' : item.enabled === false ? '已禁用' : '已停止'}</span>
        </summary>
          <p>网卡：{iface?.name ?? (unavailable ? '不可用：' + item.interfaceName : item.interfaceName || '自动选择')}；组播目的地址：{item.multicastGroup || '无'}；来源：{sourceNames || '未绑定'}</p>
          {unavailable && <p className="vtm-error">保存的网络接口目前不可用，请在数据源设置中选择其他网卡或自动选择。</p>}
          {diagnostic ? <dl>{[['接收', diagnostic.receivedDatagrams], ['解码', diagnostic.decodedFrames], ['拒绝', diagnostic.rejectedFrames]].map(([label, value]) =>
            <div key={String(label)}><dt>{String(label)}</dt><dd>{String(value ?? 0)}</dd></div>)}</dl> : <p className="vtm-muted">暂无运行数据。</p>}
          <button disabled={!!busy || !!state.busy || diagnostic?.running} title={diagnostic?.running ? '断开通道后可删除' : undefined}
            onClick={() => {controller.patch({ error: '' }, state.modelId);setPendingRemoval(item);}}>删除通道…</button>
          {activeResourceId && !activeIsSet && !item.protocolResourceId && <button
            disabled={!!busy || !!state.busy || (item.enabled === false && !diagnostic?.running)}
            onClick={() => void controller.run(diagnostic?.running ? '断开旧版通道' : '连接旧版通道', async () => {
              await controller.request(diagnostic?.running ? 'tm.source.stop' : 'tm.source.start',
                { configurationId: item.id, resourceId: activeResourceId }, state.modelId);
              await load();
            })}>{diagnostic?.running ? '断开旧版通道' : '连接旧版通道'}</button>}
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
  const [advancedRows, setAdvancedRows] = useState<string[]>([]);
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
  return <div className="vtm-modal-backdrop"
    onMouseDown={event => { if (event.target === event.currentTarget && !busy) onClose(); }}
    onKeyDown={event => { if (event.key === 'Escape' && !busy) onClose(); }}>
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
        <div className="vtm-channel-table-wrap"><table className="vtm-channel-table">
          <thead><tr><th>选择</th><th>启用</th><th>通道名称</th><th>监听地址</th><th>组播目的地址</th><th>UDP 端口</th><th>协议来源</th><th>网络接口</th><th>地址复用</th><th>详细设置</th></tr></thead>
          <tbody>{rows.map(row => {
            const id = String(row.id), selected = selectedIds.includes(id);
            const running = statusReceivers.some((receiver: Definition) => receiver.configurationId === id && receiver.running);
            const sourceText = sources.filter(source => (row.protocolSourceIds ?? []).includes(source.sourceId))
              .map(source => source.groupName ?? source.sourceId).join('、');
            const adapter = interfaces.find(iface => iface.interfaceName === row.interfaceName
              || (iface.addresses ?? []).some((address: Definition) => address.address === row.interfaceName));
            const unavailable = !!row.interfaceName && (!adapter || adapter.available === false);
            const field = (label: string, value: string, change: (next: string) => void, type = 'text', placeholder = '') =>
              <input aria-label={row.name + ' ' + label} type={type} placeholder={placeholder} value={value}
                onClick={event => event.stopPropagation()} onChange={event => change(event.target.value)}/>;
            return <React.Fragment key={id}>
              <tr className={selected ? 'selected' : ''} onClick={() => toggle(id)}>
                <td><input type="checkbox" aria-label={'选择 ' + row.name} checked={selected}
                  onClick={event => event.stopPropagation()} onChange={() => toggle(id)}/></td>
                <td><input type="checkbox" aria-label={row.name + ' 启用'} checked={row.enabled !== false}
                  onClick={event => event.stopPropagation()} onChange={event => update(id, { enabled: event.target.checked })}/></td>
                <td>{field('通道名称', row.name ?? '', value => update(id, { name: value }))}</td>
                <td>{field('监听地址', row.listenAddress ?? '0.0.0.0', value => update(id, { listenAddress: value }))}</td>
                <td>{field('组播目的地址', row.multicastGroup ?? '', value => update(id, { multicastGroup: value }), 'text', '无')}</td>
                <td>{field('UDP 端口', String(row.port ?? 9000), value => update(id, { port: Number(value) }), 'number')}</td>
                <td><details className="vtm-channel-source-menu"><summary onClick={event => event.stopPropagation()}>{sourceText || '选择来源'}</summary>
                  <div className="vtm-dropdown">{sources.map(source => <label key={source.sourceId}>
                    <input type="checkbox" checked={(row.protocolSourceIds ?? []).includes(source.sourceId)}
                      onClick={event => event.stopPropagation()} onChange={event => update(id, {
                        protocolSourceIds: event.target.checked ? [...new Set([...(row.protocolSourceIds ?? []), source.sourceId])]
                          : (row.protocolSourceIds ?? []).filter((value: string) => value !== source.sourceId),
                      })}/>{source.groupName ?? source.sourceId}
                  </label>)}</div>
                </details></td>
                <td><select aria-label={row.name + ' 网络接口'} value={adapter?.interfaceName ?? row.interfaceName ?? ''}
                  onClick={event => event.stopPropagation()} onChange={event => update(id, { interfaceName: event.target.value })}>
                  <option value="">自动选择</option>{unavailable && <option value={row.interfaceName} disabled>不可用：{row.interfaceName}</option>}
                  {interfaces.map(iface => <option key={iface.interfaceName} value={iface.interfaceName} disabled={!iface.available}>
                    {iface.name} · {(iface.addresses ?? []).map((address: Definition) => address.address).join(', ')}
                    {iface.available ? '' : '（未连接）'}
                  </option>)}
                </select></td>
                <td><input type="checkbox" aria-label={row.name + ' 地址复用'} checked={!!row.shareAddress}
                  onClick={event => event.stopPropagation()} onChange={event => update(id, { shareAddress: event.target.checked })}/></td>
                <td><button type="button" onClick={event => { event.stopPropagation(); setAdvancedRows(current =>
                  current.includes(id) ? current.filter(value => value !== id) : [...current, id]); }}>
                  {advancedRows.includes(id) ? '收起' : '详情'}
                </button></td>
              </tr>
              {advancedRows.includes(id) && <tr key={id + '-details'}><td colSpan={10}>
                <p>监听地址用于绑定本地 UDP 接收口；组播地址指定目的组播组；网络接口选择本机网卡。</p>
                {unavailable && <p className="vtm-error">此网卡不可用，请更换网卡或选择自动选择。</p>}
                <p>通道状态：{running ? '运行中' : row.enabled === false ? '已禁用' : '已停止'}。</p>
                <details><summary>运行诊断</summary>
                  <ChannelStatus status={{ ...state.status, receivers: statusReceivers.filter((receiver: Definition) => receiver.configurationId === id) }}/>
                </details>
              </td></tr>}
            </React.Fragment>;
          })}</tbody>
        </table></div>
        <div className="vtm-channel-dialog-footer"><button disabled={!protocolResourceId && !state.protocol} onClick={addChannel}>添加通道</button>
          <button disabled={!selectedIds.length || busy} onClick={removeSelected}>删除选中</button><span className="vtm-flex"/>
          <button disabled={busy} onClick={onClose}>取消</button>
          <button disabled={busy || (!rows.length && !originalRows.length) || (!protocolResourceId && !state.protocol)} onClick={() => void saveAll()}>
            {busy ? '正在校验和保存…' : '保存全部'}
          </button>
        </div>
      </div>
    </section>
  </div>;
}

function ChannelStatus({ status }: { status?: Definition }) {
  if (!status) return <p>正在读取接收状态…</p>;
  return <dl className="vtm-receiver-status">
    {[
      ['接收状态', status.running ? '运行中' : '已停止'], ['主遥测端口', status.port ?? '—'],
      ['动力学端口', status.dynamicsPort ?? '—'], ['接收报文', status.receivedDatagrams ?? 0],
      ['解码成功', status.decodedPackets ?? 0], ['拒绝 / 解码失败', status.rejectedPackets ?? 0],
      ['当前值更新', status.valueUpdates ?? 0], ['原始报文记录', status.recording?.raw?.committed ?? 0],
      ['Typed 观测记录', status.recording?.typed?.stored_rows ?? 0],
    ].map(([label, value]) => <div key={String(label)}><dt>{String(label)}</dt><dd>{String(value ?? 0)}</dd></div>)}
    {status.lastError && <div className="vtm-error"><dt>最近错误</dt><dd>{status.lastError}</dd></div>}
  </dl>;
}
