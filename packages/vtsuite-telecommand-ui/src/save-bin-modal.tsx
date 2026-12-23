import { commandControl, CommandControl, controlDraft } from './command-control.js';
import { ProtocolInterface, ProtocolRoutes } from './protocol-interface.js';
import React, { useContext, useState } from 'react';
import { binRoute } from './route-defaults.js';
import { acceptsContent, routeOptions, routeLabel } from './pending.js';
import { pairOf, resolveBinding } from './route-pairs.js';
import { Frame, Cancel, type ModalProps } from './modal-frame.js';
import { useTc } from './components.js';

export function SaveBinModal({ controller, library, pickDirectory }: ModalProps) {
  const state = useTc(controller), modal = state.modal!;
  const { routes, preferences } = useContext(ProtocolRoutes);
  const single = modal.method === 'tc.command.generate';
  const definition = state.definition;
  const inherited = controlDraft(definition?.metadata?.sunwise_control);
  const [draft, setDraft] = useState<ReturnType<typeof controlDraft>>();
  const [code, setCode] = useState('');
  const [name, setName] = useState<string>(definition?.name || state.commandId || '');
  const [customFilename, setCustomFilename] = useState(false);
  const suggested = single && !customFilename && (code.trim() || name !== definition?.name)
    ? [code.trim().toUpperCase(), name.trim()].filter(Boolean).join('_').replace(/[<>:"/\\|?*]/g, '_') +
      (state.reedit ? '_副本' : '') + '.bin' : String(modal.filename ?? '');
  const [endpoint, setEndpoint] = useState<string>(definition?.metadata?.default_interface_id || '');
  const node = definition?.metadata?.sunwise_control?.node;
  const options = routeOptions(routes);
  // Let the operator select a main-control envelope even if it still needs
  // per-command numbers. Resolve implicit groups without pinning them to the BIN.
  const selected = single && endpoint ? resolveBinding(options.filter(route =>
    route.enabled && route.revision && acceptsContent(route, 'command_payload', node, true)), endpoint) : undefined;
  const route = endpoint ? selected : binRoute(options, preferences?.rules ?? [], {
    targetType: definition?.target_type, vtcNode: node, vtcControl: inherited,
    payloadSemantics: 'command_payload',
  }).route;
  const main = route?.standardEnvelope === 'sunwise_control';
  const { control, issue: invalid } = commandControl(main ? draft : undefined);
  const missing = main && !acceptsContent(route, 'command_payload', node, !!inherited || !!control);
  const issue = invalid || (missing ? '该主控封装没有默认参数。请在「接口与封装」设置，或指定本条参数。' : '');
  const directories = library.getSnapshot().sources.filter(source => source.modelId === state.modelId && source.type === 'directory' && source.exists);
  const submit = () => void controller.work('保存 BIN', async modelId => {
    const leaf = suggested.trim();
    if (!leaf || /[\\/<>:"|?*]/.test(leaf) || leaf === '.' || leaf === '..') throw new Error('请填写有效的 BIN 文件名。');
    const filename = /\.bin$/i.test(leaf) ? leaf : leaf + '.bin';
    if (single && (state.commandId !== modal.args.commandId || state.protocol?.resourceId !== modal.args.protocolResourceId ||
        state.protocol?.version !== modal.protocolVersion || state.dirty || state.externalChange))
      throw new Error('当前协议已变化，请关闭窗口重新生成。');
    if (single && issue) throw new Error(issue);
    if (single && endpoint && !selected) throw new Error('默认接口已不可用，请重选或按发送管理分配。');
    if (single && (!name.trim() || /\s/.test(code.trim()))) throw new Error('请填写指令名称，编号中不能含空白。');
    const destination = await controller.request('resolve_path', { path: modal.directory, prepareBinDirectory: modal.directory === modal.managedDirectory }, modelId);
    if (destination.status === 'REGISTRATION_REQUIRED') throw new Error('请先在型号库登记保存目录。');
    if (destination.type !== 'directory') throw new Error('保存位置必须是当前型号已登记的目录。');
    const result = await controller.api(modal.method, { ...modal.args, saveTo: {
      sourceId: destination.sourceId, relativePath: [destination.relativePath, filename].filter(Boolean).join('/'),
      protocolVersion: modal.protocolVersion,
      ...(single && { catalog: { commandCode: code.trim(), commandName: name.trim(),
        ...(control && { vtcControl: control }), defaultInterfaceId: selected?.interfaceId ?? '', interfaceRevision: selected?.revision ?? '' } }),
    } }, modelId);
    await library.refresh(); controller.catalogChanged(modelId); if (controller.getSnapshot().modelId === modelId) await controller.refreshBins();
    modal.onSaved?.(result);
    const saved = result.artifacts?.[0];
    controller.patch({ modal: null, error: result.snapshotWarning ?? '', notice: result.artifacts?.length === 1 ? `已保存：${(saved.commandCode ? saved.commandCode + ' · ' : '') + saved.name}` : `已保存 ${result.artifacts?.length ?? 0} 个 BIN` }, modelId);
  });
  return <Frame className="vtc-save-bin" title="保存 BIN" controller={controller} footer={<><Cancel controller={controller}/><button className="vtc-primary" disabled={!!state.busy || !modal.directory || !suggested.trim() || (single && (!name.trim() || !!issue))} onClick={submit}>保存</button></>}>
    {single ? <>
      <div className="vtc-form-grid">
        <label>指令编号<input aria-label="成品指令编号" maxLength={48} placeholder="留空按协议 ID 自动编号" value={code}
          onChange={event => setCode(event.target.value)}/></label>
        <label>指令名称<input aria-label="成品指令名称" maxLength={160} value={name} onChange={event => setName(event.target.value)}/></label>
        <ProtocolInterface hasControl metadata={{ ...definition?.metadata, default_interface_id: endpoint }}
          disabled={!!state.busy} onChange={id => {
            if (pairOf(resolveBinding(options, id)).envelope !== pairOf(route).envelope) setDraft(undefined);
            setEndpoint(id);
          }}/>
      </div>
      {!endpoint && route && <div className="vtc-help">当前分配 · {routeLabel(route, 'command_payload')}</div>}
      {main && <CommandControl draft={draft} change={value => {
        // A per-BIN override changes its assignment group. Retain the displayed
        // pair so choosing the override cannot also change the destination.
        if (value && !endpoint && route.interfaceId) setEndpoint(route.interfaceId);
        setDraft(value);
      }} disabled={!!state.busy}
        defaults={inherited ?? controlDraft(route.controlDefaults)} defaultsLabel={inherited ? '沿用指令原值' : undefined}/>}
      {issue && <div className="vtc-form-error" role="alert">{issue}</div>}
    </> : state.definition?.metadata?.default_interface_id &&
      <label>发送接口与封装<ProtocolInterface metadata={state.definition.metadata}/></label>}
    <label>保存目录<div className="vtc-path-input"><input aria-label="BIN 保存目录" list="vtc-bin-save-directories" value={modal.directory ?? ''} onChange={event => controller.modal({ directory: event.target.value })}/><button disabled={!!state.busy} onClick={() => void pickDirectory().then(directory => { if (directory) controller.modal({ directory }); }).catch(error => controller.patch({ error: String(error) }))}>选择目录…</button></div><datalist id="vtc-bin-save-directories">{directories.map(directory => <option key={directory.id} value={directory.absolutePath}>{directory.displayName}</option>)}</datalist></label>
    <label>{modal.method.startsWith('tc.memory.') ? '文件名（多条按序编号）' : '文件名'}<input autoFocus aria-label="BIN 文件名" value={suggested} onChange={event => {
      setCustomFilename(true);
      controller.modal({ filename: event.target.value });
    }}/></label>
  </Frame>;
}
