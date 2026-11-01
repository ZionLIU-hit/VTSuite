import React from 'react';
import { Frame, Cancel, type ModalProps } from './modal-frame.js';
import { useTc } from './components.js';
import { commandChanges } from './protocol-draft.js';

export function ExportCopyModal({ controller, library, pickDirectory }: ModalProps) {
  const state = useTc(controller), modal = state.modal!;
  const protocol = modal.exportType === 'protocol';
  const directories = library.getSnapshot().sources.filter(source => source.modelId === state.modelId && source.type === 'directory' && source.exists && (!protocol || !source.resourceKind || source.resourceKind === 'unspecified' || source.resourceKind === 'tc_protocol'));
  const directory = modal.directory || directories.find(source => source.category === '协议与配置')?.absolutePath || directories[0]?.absolutePath || '';
  const submit = () => void controller.work(protocol ? '导出协议库' : '导出 BIN 副本', async modelId => {
    const destination = await controller.request('resolve_path', { path: directory }, modelId);
    if (destination.status === 'REGISTRATION_REQUIRED') throw new Error('RESOURCE_NOT_REGISTERED：请先在型号库登记目标目录。');
    if (destination.type !== 'directory') throw new Error('导出目标必须是已登记文件夹。');
    const filename = String(modal.filename ?? '').trim();
    if (!filename || /[\\/]/.test(filename) || filename === '.' || filename === '..') throw new Error('请填写当前目录中的文件名。');
    const relativePath = [destination.relativePath, filename].filter(Boolean).join('/');
    const args = { ...(protocol ? { protocolResourceId: state.protocol?.resourceId, ...(modal.commandIds ? { commandIds: modal.commandIds } : {}) } : { resourceId: state.binId }), sourceId: destination.sourceId, relativePath, format: /\.xml$/i.test(filename) ? 'xml' : /\.docx$/i.test(filename) ? 'docx' : 'json' };
    const draft = protocol ? controller.snapshotForExport() : undefined;
    const result = draft?.dirty ? await controller.apiWithCommandChanges('tc.protocol.export', { ...args, expectedVersion: draft.baseVersion, categories: draft.categories }, commandChanges(draft), modelId) : await controller.api(protocol ? 'tc.protocol.export' : 'tc.bin.export', args, modelId);
    if (protocol) await library.refresh();
    controller.patch({ modal: null, notice: `已导出：${result.file?.path ?? result.resourceId}` }, modelId);
  });
  return <Frame title={protocol ? modal.commandIds ? `导出所选指令（${modal.commandIds.length}）` : '导出协议库副本' : '导出 BIN 副本'} controller={controller} footer={<><Cancel controller={controller}/><button className="vtc-primary" disabled={!directory || !modal.filename || !!state.busy} onClick={submit}>导出副本</button></>}>
    <label>目标目录<div className="vtc-path-input"><input aria-label="导出目标文件夹" value={directory} onChange={event => controller.modal({ directory: event.target.value })}/><button onClick={() => void pickDirectory().then(value => { if (value) controller.modal({ directory: value }); }).catch(error => controller.patch({ error: String(error) }))}>选择目录…</button></div></label>
    <label>副本文件名<input aria-label="导出副本文件名" value={modal.filename ?? ''} onChange={event => controller.modal({ filename: event.target.value })}/></label>
  </Frame>;
}
