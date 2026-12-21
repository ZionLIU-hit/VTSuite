import { availableBindings, batchAssignment, endpointLabel, envelopeLabel, pairOf, pickerBindings, routeChoices, type RoutePair } from './route-pairs.js';
import React, { useContext, useState } from 'react';
import { useTc } from './components.js';
import { Frame } from './modal-frame.js';
import { ProtocolRoutes } from './protocol-interface.js';
import { endpointId } from './route-defaults.js';
import type { TelecommandController } from './controller.js';

type Preview = {
  key: string; previewToken: string; matched: number; count: number; skipped: Record<string, number>;
  routeCounts?: Record<string, number>;
  sample?: { defaultInterfaceId?: string; file: string; hex: string; frames: number; bytes: number; length: number };
};

export function BinBatchInterface({ controller, folder, resourceIds }: {
  controller: TelecommandController; folder?: string; resourceIds?: string[];
}) {
  const state = useTc(controller);
  const { routes, loadError, interfaceRevision, preferences } = useContext(ProtocolRoutes);
  const [pair, setPair] = useState<RoutePair>(pairOf());
  const [replaceExisting, setReplace] = useState(false);
  const [preview, setPreview] = useState<Preview>();
  const options = pickerBindings(availableBindings(routes).filter(r => r.revision === interfaceRevision));
  const envelopes = pair.endpoint ? options.filter(r => pairOf(r).endpoint === pair.endpoint) : options;
  const assignment = batchAssignment(options, pair);
  const args = { ...(folder ? { folder } : { resourceIds }), injection: false, splitAssignment: true,
    replaceExisting, ...assignment, interfaceRevision };
  const key = JSON.stringify([args, state.catalogRevision, preferences?.revision]);
  const checked = preview?.key === key ? preview : undefined;
  const busy = !!state.busy;
  const reset = () => { setPreview(undefined); controller.patch({ error: '' }); };
  const run = () => {
    if (busy || !assignment || state.binSettingsDirty) return;
    void controller.work(checked ? '应用设置' : '核对指令', async modelId => {
      const result = await controller.request('catalog_edit', checked
        ? { ...args, action: 'routeApply', previewToken: checked.previewToken }
        : { ...args, action: 'routePreview' }, modelId);
      if (result.status !== 'OK' || !result.previewToken) throw Error(result.message || '未能核对接口与封装设置。');
      if (!checked) {
        setPreview({ key, count: result.count, matched: result.matched, previewToken: result.previewToken,
          sample: result.sample, skipped: result.skipped, routeCounts: result.routeCounts });
        return;
      }
      controller.catalogChanged(modelId);
      controller.patch({ modal: null, binId: '', binInfo: undefined, binSettings: {}, binHex: undefined,
        binVerifiedHash: undefined, decoded: undefined, notice: '已设置 ' + result.count +
          ' 条指令。单条临时选择及待发区保持不变。' }, modelId);
    }, true, state.modelId);
  };
  return <Frame controller={controller} title="批量设置接口与封装" className="vtc-batch-bind" footer={<>
    <button disabled={busy} onClick={() => controller.patch({ modal: null, error: '' })}>取消</button>
    {checked && <button disabled={busy} onClick={reset}>重新选择</button>}
    <button className="vtc-primary" disabled={busy || !assignment || state.binSettingsDirty || checked?.count === 0}
      onClick={run}>{checked ? '应用到 ' + checked.count + ' 条' : '预览封装'}</button>
  </>}>
    <div className="vtc-batch-scope" title={folder}>
      {folder ? '含已加载子目录 · ' + folder : '已勾选 ' + resourceIds?.length + ' 条指令'}
    </div>
    <label>发送接口<select disabled={busy || !options.length} value={pair.endpoint}
      onChange={e => {
        reset();
        const endpoint = e.target.value;
        const compatible = !endpoint || options.some(r => pairOf(r).endpoint === endpoint && pairOf(r).envelope === pair.envelope);
        setPair({ endpoint, envelope: compatible ? pair.envelope : '' });
      }}>
      <option value="">保留各条指令的接口</option>
      {routeChoices(options, 'endpoint').map(([key, r]) => <option key={key} value={key}>
        {endpointLabel(r)} · {r.host}:{r.port} · {r.mode === 'real' ? '真实设备' : '仿真'}
      </option>)}
    </select></label>
    <label>封装<select disabled={busy || !options.length} value={pair.envelope}
      onChange={e => { reset(); setPair({ ...pair, envelope: e.target.value }); }}>
      <option value="">保留各条指令的封装</option>
      {routeChoices(envelopes, 'envelope').map(([key, r]) => <option key={key} value={key}>
        {envelopeLabel(r)}
      </option>)}
    </select></label>
    {loadError ? <p role="alert">{loadError}</p> : !options.length && interfaceRevision ?
      <p className="vtc-warning">暂无可用接口，请先配置并启用发送接口与封装。</p> :
      (pair.endpoint || pair.envelope) && !assignment &&
      <p className="vtc-warning">所选接口与封装不兼容或已变更，请重新选择。</p>}
    <label className="vtc-checkbox"><input type="checkbox" disabled={busy} checked={replaceExisting}
      onChange={e => { reset(); setReplace(e.target.checked); }}/>覆盖已有单条设置（仅覆盖本次选择的项）</label>
    {checked && <section aria-live="polite">
      <strong>共 {checked.matched} 条 · 可应用 {checked.count} 条 · 跳过 {checked.matched - checked.count} 条</strong>
      {Object.entries(checked.routeCounts ?? {}).map(([id, count]) => {
        const route = options.find(r => endpointId(r) === id);
        return route && <div key={id}>{endpointLabel(route)} · {route.host}:{route.port} · {envelopeLabel(route)} · {count} 条</div>;
      })}
      {Object.entries(checked.skipped).map(([reason, count]) => <div key={reason}>{reason} · {count} 条</div>)}
      {checked.count > 0 && checked.sample && <>
        <p>{checked.sample.file} · 原始 {checked.sample.bytes} B · {checked.sample.frames} 帧 · 首帧 {checked.sample.length} B</p>
        <pre>{checked.sample.hex}{checked.sample.length > 48 ? ' …' : ''}</pre>
      </>}
    </section>}
  </Frame>;
}
