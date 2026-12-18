import React, { useEffect, useState } from 'react';
import { Frame, type ModalProps } from './modal-frame.js';
import { useTc } from './components.js';
import { protocolFilename, invalidProtocolName, ProtocolFilenameInput } from './protocol-filename.js';
import type { TcResult } from './remote.js';

type Location = { id: string; folder: string };
type Folder = Location & { label: string; path: string };

export function ProtocolFileModal({ controller }: ModalProps) {
  const state = useTc(controller), modal = state.modal!;
  const importing = modal.action === 'import';
  const [preview, setPreview] = useState<TcResult | undefined>(modal.preview);
  const token = preview?.token;
  const [filename, setFilename] = useState<string>(importing ? modal.preview?.suggestedFilename ?? '' : '新协议库.json');
  const [location, setLocation] = useState<Location>({ id: '', folder: '' });
  const [folders, setFolders] = useState<Folder[]>([]);
  const [listing, setListing] = useState(true);
  const [newFolder, setNewFolder] = useState<string>();
  const [error, setError] = useState('');
  const { modelId } = state;
  const busy = !!state.busy;
  const selected = folders.findIndex(row => row.id === location.id && row.folder === location.folder);
  useEffect(() => {
    let active = true;
    setListing(true);
    controller.request('protocol_folders', { sourceId: location.id, folder: location.folder }, modelId).then(result => {
      if (!active) return;
      const rows: Folder[] = [];
      for (const root of result.roots) {
        rows.push({ id: root.id, label: root.name, path: root.path, folder: '' });
        if (root.id !== result.id) continue;
        const append = (folder: string) => rows.push({ id: root.id, label: root.name + ' / ' + folder.replaceAll('/', ' / '),
          path: root.path + '/' + folder, folder });
        const parts = location.folder.split('/').filter(Boolean);
        parts.forEach((_, i) => append(parts.slice(0, i + 1).join('/')));
        result.children.forEach((child: string) => append([...parts, child].join('/')));
      }
      setFolders(rows);
    }).catch(reason => { if (active) setError((reason as Error).message); })
      .finally(() => { if (active) setListing(false); });
    return () => { active = false; };
  }, [controller, modelId, location]);

  const destination = folders[location.id ? selected : 0];
  const close = () => {
    if (busy) return;
    if (token) void controller.cancelPickedProtocolImport(token, modelId);
    controller.patch({ modal: null, error: '' }, modelId);
  };
  const clearError = () => {
    setError('');
    if (state.error) controller.patch({error:''}, modelId);
  };
  const chooseSource = async () => {
    setError('');
    const result = await controller.preparePickedProtocolImport();
    if (!result) return;
    if (controller.getSnapshot().modelId !== modelId) return controller.cancelPickedProtocolImport(result.token, modelId);
    setPreview(result);
    controller.patch({ modal: { ...modal, preview: result } }, modelId);
    setFilename(result.suggestedFilename);
  };
  const valid = !busy && !listing && destination && filename.trim() && (newFolder === undefined || newFolder.trim()) && (!importing || token);
  const submit = async () => {
    if (!valid || !destination) return;
    const value = protocolFilename(filename);
    if (!value) { setError(invalidProtocolName); return; }
    if (newFolder && /[\\/:*?"<>|]|\.$/.test(newFolder.trim())) { setError('请输入单个文件夹名称。'); return; }
    const folder = [destination.folder, newFolder?.trim()].filter(Boolean).join('/');
    setError('');
    const completed = importing
      ? await controller.importUnregisteredProtocol(token, destination.id, value, folder)
      : await controller.createProtocolLibrary(destination.id, value, folder);
    if (controller.getSnapshot().modelId !== modelId) return;
    if (completed) controller.patch({ modal: null, error: '' }, modelId);
    else if (/PROTOCOL_CHANGED|IMPORT_TOKEN_EXPIRED/.test(controller.getSnapshot().error)) setPreview(undefined);
  };

  return <Frame title={importing ? '导入遥控协议库' : '新建遥控协议库'} controller={controller} onClose={close}
    className="vtc-protocol-file" footer={<>
      <button disabled={busy} onClick={close}>取消</button>
      <button className="vtc-primary" disabled={!valid} onClick={() => void submit()}>{importing ? '导入并打开' : '创建并打开'}</button>
    </>}>
    {importing && <div className="vtc-import-preview" aria-label="遥控协议导入预览">
      {preview && <><strong title={preview.sourceName}>{preview.sourceName}</strong>
        <span>{preview.sourceFormat} · {preview.commandCount} 条指令</span></>}
      <button type="button" disabled={busy} onClick={() => void chooseSource()}>{preview ? '重选…' : '选择协议文件…'}</button>
    </div>}
    {!!preview?.warnings?.length && <details className="vtc-import-warnings"><summary>导入提示（{preview.warnings.length}）</summary>
      <ul>{preview.warnings.map((warning: string, index: number) => <li key={index}>{warning}</li>)}</ul></details>}
    <div className="vtc-protocol-fields">
      <label htmlFor="vtc-protocol-folder">保存目录</label>
      <div className="vtc-protocol-folder">
        <select id="vtc-protocol-folder" aria-label="遥控协议库保存目录" disabled={busy || listing} title={destination?.path}
          value={Math.max(0, selected)} onChange={event => {
            const { id, folder } = folders[Number(event.target.value)];
            setLocation({ id, folder }); setListing(true); clearError();
          }}>
          {!folders.length && <option value={0}>{listing ? '读取中…' : '没有可用的协议目录'}</option>}
          {folders.map((row,i) => <option key={i} value={i} title={row.path}>{row.label}</option>)}
        </select>
        <button type="button" disabled={busy || !destination} onClick={() => { setNewFolder(newFolder === undefined ? '' : undefined); clearError(); }}>
          {newFolder === undefined ? '新建文件夹' : '取消新建'}</button>
      </div>
      {newFolder !== undefined && <><label htmlFor="vtc-protocol-child">子目录</label>
        <input id="vtc-protocol-child" autoFocus disabled={busy} value={newFolder} placeholder="文件夹名称" onChange={e => { setNewFolder(e.target.value); clearError(); }}/></>}
      <label htmlFor="vtc-protocol-name">文件名</label>
      <ProtocolFilenameInput id="vtc-protocol-name" aria-label="遥控协议库文件名" disabled={busy} value={filename} onChange={e => { setFilename(e.target.value); clearError(); }}/>
    </div>
    {error && <p className="vtc-form-error" role="alert">{error}</p>}
  </Frame>;
}
