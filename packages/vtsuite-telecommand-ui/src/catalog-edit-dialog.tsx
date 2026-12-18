import React, { useContext, useEffect, useRef, useState } from 'react';
import { CommandControl, controlDraft } from './command-control.js';
import { bDestinations, catalogDraft, saveCatalogEdit, type CatalogEdit, type CatalogValues } from './catalog-edit.js';
import { ProtocolRoutes } from './protocol-interface.js';
import { useTc } from './components.js';
import type { TelecommandController } from './controller.js';
import { Frame } from './modal-frame.js';
import { routeLabel } from './pending.js';
import { endpointId } from './route-defaults.js';

export function CatalogEditDialog({ controller, edit }: { controller: TelecommandController; edit: CatalogEdit }) {
  const state = useTc(controller);
  const { original } = edit;
  const available = useContext(ProtocolRoutes);
  // A cached page can open before the first route request finishes. Once
  // displayed, keep the reviewed revision so a concurrent reroute fails closed.
  const snapshot = useRef(edit.routes);
  if (!snapshot.current.length && available.routes.length) snapshot.current = available.routes;
  const routes = snapshot.current;
  const saveButton = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const shortcut = (e: KeyboardEvent) => {
      if (!(e.target instanceof Element) || !e.target.closest('.vtc-catalog-edit') ||
          !(e.ctrlKey || e.metaKey) || e.key.toLowerCase() !== 's') return;
      e.preventDefault();
      e.stopPropagation();
      if (!e.repeat && !e.isComposing) saveButton.current?.click();
    };
    document.addEventListener('keydown', shortcut);
    return () => document.removeEventListener('keydown', shortcut);
  }, []);
  const [values, setValues] = useState<CatalogValues>(() => ({ ...original,
    hex: original.hex.replace(/\s/g, '').match(/.{1,2}/g)?.join(' ').toUpperCase() ?? '' }));
  const update = (patch: Partial<CatalogValues>) => {
    if (state.error) controller.patch({ error: '' }, edit.model);
    setValues(old => ({ ...old, ...patch }));
  };
  const { hex, options, dirty, issue, selected } = catalogDraft(edit, values, routes);
  const mainControl = selected?.standardEnvelope === 'sunwise_control';
  const showControl = original.targetType === 'standard' && original.payloadSemantics === 'command_payload' &&
    (mainControl || !selected || !!values.control || !!original.inherited);
  const busy = !!state.busy;
  const close = () => { if (!busy) controller.patch({ modal: null, error: '' }, edit.model); };
  const label = original.isB ? 'B 令原码' : original.payloadSemantics === 'full_datagram' ? '完整报文' : '指令码字';
  const title = '编辑指令' + (original.commandCode ? ' · ' + original.commandCode : '');
  return <Frame title={title} controller={controller} className="vtc-catalog-edit" onClose={close} footer={<>
    <small>仅更新工作集，保留原文件</small>
    <button type="button" disabled={busy} onClick={close}>取消</button>
    <button ref={saveButton} type="button" disabled={busy || !dirty || !!issue} className="vtc-primary"
      onClick={() => void saveCatalogEdit(controller, edit, values, routes)}>保存</button>
  </>}>
    <label>指令名称<input autoFocus disabled={busy} maxLength={160} value={values.name}
      onChange={e => update({ name: e.target.value })}/></label>
    <label><span>{label}（HEX）{hex.length % 2 === 0 && !/[^A-F0-9]/.test(hex) &&
      <small>{hex.length / 2} B</small>}</span>
      <textarea aria-label={label + '（HEX）'} disabled={busy} spellCheck={false} rows={4}
        value={values.hex} onChange={e => update({ hex: e.target.value })}/></label>
    <div className="vtc-form-grid">
      {original.isB && <label>发送方向<select disabled={busy} value={values.node}
        onChange={e => update({ node: e.target.value })}>
        {Object.entries(bDestinations).map(([key, text]) => <option key={key} value={key}>{text} · {key}</option>)}
      </select></label>}
      <label title="设置本条指令使用的通信接口，不改变报文内的接口号。">默认发送接口
        <select aria-label="默认发送接口" disabled={busy} value={values.defaultInterfaceId}
          onChange={e => update({ defaultInterfaceId: e.target.value })}>
          <option value="">按发送管理分配</option>
          {values.defaultInterfaceId && !selected && <option disabled value={values.defaultInterfaceId}>不可用，需重选</option>}
          {options.map(r => <option key={endpointId(r)} value={endpointId(r)} title={r.host + ':' + r.port}>
            {routeLabel(r, original.payloadSemantics)} · {r.port}
          </option>)}
        </select>
      </label>
    </div>
    {!routes.length && available.loadError && <div className="vtc-warning">读取接口失败，请关闭后刷新指令库。</div>}
    {selected && <div className="vtc-help">{selected.mode === 'simulation' ? '仿真' : '真实设备'} · {selected.host}:{selected.port}</div>}
    {showControl && <div className="vtc-command-control">
      <CommandControl draft={values.control} inherited={original.inherited} disabled={busy}
        defaults={mainControl ? controlDraft(selected.controlDefaults) : undefined}
        change={control => update({ control })}/>
      {selected && !mainControl && values.control && <div className="vtc-help">所选接口不使用主控参数。</div>}
    </div>}
    {original.isB && selected?.controlNode && selected.controlNode !== values.node &&
      <div className="vtc-warning">默认接口节点与发送方向不同，发送时按所选接口封装。</div>}
    {issue && <div className="vtc-form-error" role="alert">{issue}</div>}
  </Frame>;
}
