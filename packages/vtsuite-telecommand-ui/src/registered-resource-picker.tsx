import React, { useEffect } from 'react';
import { pickDesktopFile } from '../../vtsuite-library-ui/src/pickers.js';
import { Frame, Cancel, type ModalProps } from './modal-frame.js';
import { useTc } from './components.js';
import { uiResourceId } from '../../vtsuite-library-ui/src/remote.js';

const fileResourceId = (sourceId: string) => uiResourceId(sourceId);
export function RegisteredResourcePicker({ controller, library, pickDirectory }: ModalProps) {
  const state = useTc(controller), modal = state.modal!;
  const directory = modal.action === 'open-directory';
  const firmware = modal.resourceType === 'firmware';
  const protocol = modal.resourceType === 'protocol';
  useEffect(() => {
    let current = true;
    if (directory) {
      controller.modal({ candidates: library.getSnapshot().sources.filter(source => source.modelId === state.modelId && source.type === 'directory' && source.resourceKind === 'command_library' && source.exists).map(source => ({ resourceId: fileResourceId(source.id), name: source.displayName || source.absolutePath.split(/[\\/]/).at(-1), path: source.absolutePath })), nextOffset: undefined });
      return;
    }
    if (firmware) {
      const candidates = library.getSnapshot().sources.filter(source => source.modelId === state.modelId && source.type === 'file' && /\.(elf|out|axf)$/i.test(source.absolutePath)).map(source => ({ resourceId: fileResourceId(source.id), name: source.displayName || source.absolutePath.split(/[\\/]/).at(-1), path: source.absolutePath, exists: source.exists }));
      controller.modal({ candidates });
      return;
    }
    void controller.api(modal.resourceType === 'protocol' ? 'tc.protocol.list' : 'tc.bin.list', { limit: 100 }).then(result => { if (current) controller.modal({ candidates: result.protocols ?? result.items ?? [], nextOffset: result.nextOffset }); }).catch(error => { if (current) controller.patch({ error: String(error) }); });
    return () => { current = false; };
  }, [directory, firmware, modal.resourceType, state.modelId]);
  const choose = async () => {
    try {
      const path = directory ? await pickDirectory() : await (pickDesktopFile() ?? controller.request('pick_path').then(result => result.path));
      if (path) controller.modal({ path });
    } catch (error) { controller.patch({ error: String(error) }); }
  };
  const apply = async (existing?: string) => {
    if (firmware) {
      try {
        let resourceId = existing;
        if (!resourceId) {
          const resolution = await controller.request('resolve_path', { path: modal.path }, state.modelId);
          if (resolution.status === 'REGISTRATION_REQUIRED') throw new Error('RESOURCE_NOT_REGISTERED：该资源尚未登记，请先在型号库登记或导入。');
          resourceId = resolution.resourceId;
        }
        if (!resourceId) throw new Error('RESOURCE_NOT_FOUND：请选择当前型号已登记的资源。');
        const registered = library.getSnapshot().sources.some(source => source.modelId === state.modelId && source.type === 'file' && fileResourceId(source.id) === resourceId && /\.(elf|out|axf)$/i.test(source.absolutePath));
        if (!registered) throw new Error('FIRMWARE_NOT_REGISTERED：请先在型号库登记该固件文件。');
        await controller.selectFirmware(resourceId, false, modal.returnModal ?? null, state.modelId);
      } catch (error) { controller.patch({ error: String(error) }); }
      return;
    }
    let protocol: string | undefined, importProtocol: string | undefined;
    await controller.work('打开资源', async modelId => {
      let resourceId = existing;
      if (!resourceId) {
        const resolution = await controller.request('resolve_path', { path: modal.path }, modelId);
        if (resolution.status === 'REGISTRATION_REQUIRED') throw new Error('RESOURCE_NOT_REGISTERED：该资源尚未登记，请先在型号库登记或导入。');
        resourceId = resolution.resourceId;
      }
      if (!resourceId) throw new Error('RESOURCE_NOT_FOUND：请选择当前型号已登记的资源。');
      if (modal.resourceType === 'protocol') { if (modal.action === 'import') importProtocol = resourceId; else protocol = resourceId; controller.patch({ modal: null }, modelId); return; }
      await controller.api(directory ? 'tc.bin.workset.openDirectory' : 'tc.bin.workset.openFile', { resourceId }, modelId);
      if (!directory) {
        const info = await controller.api('tc.bin.describe', { resourceId }, modelId);
        controller.patch({ binId: resourceId, binInfo: info, binSettings: info.metadata, binSettingsDirty: false, binHex: undefined, decoded: undefined, binVerifiedHash: undefined }, modelId);
      }
      controller.patch({ modal: null, catalogFilter: { openedOnly: true } }, modelId);
      controller.catalogChanged(modelId);
      await controller.refreshBins();
    });
    if (protocol) await controller.openProtocol(protocol, false, modal.returnMode);
    if (importProtocol) await controller.importProtocol(importProtocol);
  };
  const candidates = modal.candidates ?? [];
  return <Frame title={firmware ? '选择当前固件' : modal.resourceType === 'protocol' ? modal.action === 'import' ? '选择要合并的协议' : '打开遥控协议' : directory ? '加载 BIN 目录' : '加载 BIN 文件'} controller={controller} wide footer={<><Cancel controller={controller}/>{!protocol && <button className="vtc-primary" disabled={!modal.path || !!state.busy} onClick={() => void apply()}>{firmware ? '打开' : '加载到工作集'}</button>}</>}>
    {!protocol && <label>已登记资源路径<div className="vtc-path-input"><input autoFocus aria-label="遥控资源本地路径" value={modal.path ?? ''} onChange={event => controller.modal({ path: event.target.value })}/><button onClick={() => void choose()}>{directory ? '选择目录…' : '选择文件…'}</button></div></label>}
    {<div className="vtc-candidate-list">{candidates.map((row: any) => <button key={row.resourceId} disabled={!!state.busy || row.exists === false} title={row.path} onClick={() => void apply(row.resourceId)}><strong>{row.name}</strong><small>{row.path}</small></button>)}{!candidates.length && <p>{protocol ? '暂无已登记的遥控协议，请先在型号库设置资料用途。' : firmware ? '没有可用的已登记固件。' : '暂无已登记的指令库，请先在型号库设置资料用途。'}</p>}{modal.nextOffset != null && <button onClick={() => void controller.work('读取资源', async () => { const result = await controller.api(modal.resourceType === 'protocol' ? 'tc.protocol.list' : 'tc.bin.list', { offset: modal.nextOffset, limit: 100 }); controller.modal({ candidates: [...candidates, ...(result.protocols ?? result.items ?? [])], nextOffset: result.nextOffset }); })}>更多</button>}</div>}
  </Frame>;
}
