import { presetLabels } from '../../vtsuite-library-ui/src/control-labels.js';
import React, { useContext, useState } from 'react';
import { useTc } from './components.js';
import { Frame } from './modal-frame.js';
import { ProtocolRoutes } from './protocol-interface.js';
import { routeLabel } from './pending.js';
import { batchRoutes, endpointId } from './route-defaults.js';
import type { TelecommandController } from './controller.js';

type Preview = {
  key: string; previewToken: string; matched: number; count: number; skipped: Record<string, number>;
  sample?: { file: string; hex: string; frames: number; bytes: number; length: number };
};

export function BinBatchInterface({ controller, folder, resourceIds }: {
  controller: TelecommandController; folder?: string; resourceIds?: string[];
}) {
  const state = useTc(controller);
  const { routes, loadError, interfaceRevision } = useContext(ProtocolRoutes);
  const [injection, setInjection] = useState(true);
  const [selection, setSelection] = useState('');
  const [replaceExisting, setReplace] = useState(false);
  const [preview, setPreview] = useState<Preview>();
  const options = batchRoutes(routes, injection);
  const route = selection ? options.find(r => endpointId(r) === selection)
    : injection && options.length === 1 ? options[0] : undefined;
  const args = { ...(folder ? { folder } : { resourceIds }), injection, replaceExisting,
    targetType: route?.targetType, defaultInterfaceId: route && endpointId(route), interfaceRevision: route?.revision };
  const key = JSON.stringify([args, state.catalogRevision]);
  const checked = preview?.key === key ? preview : undefined;
  const busy = !!state.busy;
  const reset = () => { setPreview(undefined); controller.patch({ error: '' }); };
  const run = () => {
    if (busy || !route || state.binSettingsDirty) return;
    void controller.work(checked ? '应用接口' : '核对指令', async modelId => {
      const result = await controller.request('catalog_edit', checked
        ? { ...args, action: 'routeApply', previewToken: checked.previewToken }
        : { ...args, action: 'routePreview' }, modelId);
      if (result.status !== 'OK' || !result.previewToken) throw Error(result.message || '未能核对批量接口设置。');
      if (!checked) {
        setPreview({ key, count: result.count, matched: result.matched, previewToken: result.previewToken,
          sample: result.sample, skipped: result.skipped });
        return;
      }
      controller.catalogChanged(modelId);
      controller.patch({ modal: null, binId: '', binInfo: undefined, binSettings: {}, binHex: undefined,
        binVerifiedHash: undefined, decoded: undefined, notice: '已设置 ' + result.count +
          ' 条指令的默认接口。单条临时选择及待发区保持不变。' }, modelId);
    }, true, state.modelId);
  };
  return <Frame controller={controller} title="批量设置接口" className="vtc-batch-bind" footer={<>
    <button disabled={busy} onClick={() => controller.patch({ modal: null, error: '' })}>取消</button>
    {checked && <button disabled={busy} onClick={reset}>重新选择</button>}
    <button className="vtc-primary" disabled={busy || !route || state.binSettingsDirty || checked?.count === 0}
      onClick={run}>{checked ? '应用到 ' + checked.count + ' 条' : '预览封装'}</button>
  </>}>
    <div className="vtc-batch-scope" title={folder}>
      {folder ? '含已加载子目录 · ' + folder : '已勾选 ' + resourceIds?.length + ' 条指令'}
    </div>
    <label>封装方式<select disabled={busy} value={injection ? 'inject' : 'route'}
      onChange={e => { reset(); setSelection(''); setInjection(e.target.value === 'inject'); }}>
      <option value="inject">{presetLabels.closedLoop}</option><option value="route">按接口配置（含 B 令裸码）</option>
    </select></label>
    <label>默认发送接口<select disabled={busy} value={route ? endpointId(route) : ''}
      onChange={e => { reset(); setSelection(e.target.value); }}>
      <option value="" disabled>选择已启用的接口</option>
      {options.map(r => <option key={endpointId(r)} value={endpointId(r)}>
        {routeLabel(r, 'command_payload')} · {r.host}:{r.port}
      </option>)}
    </select></label>
    {loadError ? <p role="alert">{loadError}</p> : !options.length && interfaceRevision &&
      <p className="vtc-warning">{injection ? '未找到启用的闭环文件注入接口（补 00 11 04）。'
        : '没有可用的源包接口。使用通用主控时，请先配置接口默认参数。'}</p>}
    <label className="vtc-checkbox"><input type="checkbox" disabled={busy} checked={replaceExisting}
      onChange={e => { reset(); setReplace(e.target.checked); }}/>替换已有的单条默认接口</label>
    {checked && <section aria-live="polite">
      <strong>共 {checked.matched} 条 · 可应用 {checked.count} 条 · 跳过 {checked.matched - checked.count} 条</strong>
      {Object.entries(checked.skipped).map(([reason, count]) => <div key={reason}>{reason} · {count} 条</div>)}
      {checked.count > 0 && checked.sample && <>
        <p>{checked.sample.file} · 原始 {checked.sample.bytes} B · {checked.sample.frames} 帧 · 首帧 {checked.sample.length} B</p>
        <pre>{checked.sample.hex}{checked.sample.length > 48 ? ' …' : ''}</pre>
      </>}
    </section>}
  </Frame>;
}
