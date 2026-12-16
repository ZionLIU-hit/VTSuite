import { ProtocolInterface } from './protocol-interface.js';
import React from 'react';
import { Frame, Cancel, type ModalProps } from './modal-frame.js';
import { useTc } from './components.js';

export function SaveBinModal({ controller, library, pickDirectory }: ModalProps) {
  const state = useTc(controller), modal = state.modal!;
  const directories = library.getSnapshot().sources.filter(source => source.modelId === state.modelId && source.type === 'directory' && source.exists);
  const submit = () => void controller.work('保存 BIN', async modelId => {
    const name = String(modal.filename ?? '').trim();
    if (!name || /[\\/<>:"|?*]/.test(name) || name === '.' || name === '..') throw new Error('请填写有效的 BIN 文件名。');
    const filename = /\.bin$/i.test(name) ? name : name + '.bin';
    const destination = await controller.request('resolve_path', { path: modal.directory, prepareBinDirectory: modal.directory === modal.managedDirectory }, modelId);
    if (destination.status === 'REGISTRATION_REQUIRED') throw new Error('请先在型号库登记保存目录。');
    if (destination.type !== 'directory') throw new Error('保存位置必须是当前型号已登记的目录。');
    const result = await controller.api(modal.method, { ...modal.args, saveTo: { sourceId: destination.sourceId, relativePath: [destination.relativePath, filename].filter(Boolean).join('/'), protocolVersion: modal.protocolVersion } }, modelId);
    await library.refresh(); controller.catalogChanged(modelId); if (controller.getSnapshot().modelId === modelId) await controller.refreshBins();
    modal.onSaved?.(result);
    controller.patch({ modal: null, error: result.snapshotWarning ?? '', notice: result.artifacts?.length === 1 ? `已保存：${result.artifacts[0].name}` : `已保存 ${result.artifacts?.length ?? 0} 个 BIN` }, modelId);
  });
  return <Frame title="保存 BIN" controller={controller} footer={<><Cancel controller={controller}/><button className="vtc-primary" disabled={!!state.busy || !modal.directory || !String(modal.filename ?? '').trim()} onClick={submit}>保存</button></>}>
    {state.definition?.metadata?.default_interface_id &&
      <label>默认接口<ProtocolInterface metadata={state.definition.metadata} target={state.definition.target_type}/></label>}
    <label>保存目录<div className="vtc-path-input"><input aria-label="BIN 保存目录" list="vtc-bin-save-directories" value={modal.directory ?? ''} onChange={event => controller.modal({ directory: event.target.value })}/><button disabled={!!state.busy} onClick={() => void pickDirectory().then(directory => { if (directory) controller.modal({ directory }); }).catch(error => controller.patch({ error: String(error) }))}>选择目录…</button></div><datalist id="vtc-bin-save-directories">{directories.map(directory => <option key={directory.id} value={directory.absolutePath}>{directory.displayName}</option>)}</datalist></label>
    <label>{modal.method.startsWith('tc.memory.') ? '文件名（多条按序编号）' : '文件名'}<input autoFocus aria-label="BIN 文件名" value={modal.filename ?? ''} onChange={event => controller.modal({ filename: event.target.value })}/></label>
  </Frame>;
}
