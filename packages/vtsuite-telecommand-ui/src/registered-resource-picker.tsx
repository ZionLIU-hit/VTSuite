import React, { useEffect, useState } from 'react';
import { pickDesktopFile } from '../../vtsuite-library-ui/src/pickers.js';
import { Frame, Cancel, type ModalProps } from './modal-frame.js';
import { useTc } from './components.js';
import { currentFirmware, firmwareLabel } from './firmware-label.js';
import { uiResourceId } from '../../vtsuite-library-ui/src/remote.js';

const fileResourceId = (sourceId: string) => uiResourceId(sourceId);
export function RegisteredResourcePicker(props: ModalProps) {
  const state = useTc(props.controller);
  return state.modal?.action === 'open-directory'
    ? <BinFolderPicker key={state.modelId} {...props}/> : <FilePicker {...props}/>;
}

function FilePicker({ controller, library }: ModalProps) {
  const state = useTc(controller), modal = state.modal!;
  const firmware = modal.resourceType === 'firmware';
  const protocol = modal.resourceType === 'protocol';
  useEffect(() => {
    let current = true;
    if (firmware) {
      const candidates = library.getSnapshot().sources.filter(source => source.modelId === state.modelId && source.type === 'file' && /\.(elf|out|axf)$/i.test(source.absolutePath)).map(source => ({ resourceId: fileResourceId(source.id), name: firmwareLabel(source.absolutePath, source.displayName), path: source.absolutePath, exists: source.exists }));
      controller.modal({ candidates });
      return;
    }
    void controller.api(modal.resourceType === 'protocol' ? 'tc.protocol.list' : 'tc.bin.list', { limit: 100 }).then(result => { if (current) controller.modal({ candidates: result.protocols ?? result.items ?? [], nextOffset: result.nextOffset }); }).catch(error => { if (current) controller.patch({ error: String(error) }); });
    return () => { current = false; };
  }, [firmware, modal.resourceType, state.modelId]);
  const choose = async () => {
    try {
      const path = await (pickDesktopFile() ?? controller.request('pick_path').then(result => result.path));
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
      await controller.api('tc.bin.workset.openFile', { resourceId }, modelId);
      controller.patch({ modal: null, catalogFilter: undefined }, modelId);
      controller.catalogChanged(modelId);
    });
    if (protocol) await controller.openProtocol(protocol, false, modal.returnMode);
    if (importProtocol) await controller.importProtocol(importProtocol);
  };
  const active = firmware ? currentFirmware(library.getSnapshot().sources, state) : undefined;
  const candidates = (modal.candidates ?? []).filter((row: any) => !active || row.resourceId !== state.firmwareId);
  return <Frame title={firmware ? '选择当前固件' : modal.resourceType === 'protocol' ? modal.action === 'import' ? '选择要合并的协议' : '打开遥控协议' : '加载 BIN 文件'} controller={controller} wide footer={<><Cancel controller={controller}/>{!protocol && <button className="vtc-primary" disabled={!modal.path || !!state.busy} onClick={() => void apply()}>{firmware ? active ? '替换当前固件' : '设为当前固件' : '加载到工作集'}</button>}</>}>
    {firmware && <section className="vtc-firmware-current">
      <div><span>当前固件</span><strong title={active?.title}>{active?.name || '未选择'}</strong>
        {active && <button type="button" disabled={!!state.busy}
          onClick={() => void controller.selectFirmware(state.firmwareId, true, modal.returnModal ?? null, state.modelId)}>重新解析</button>}
      </div>
      <small>每个型号只保留一份当前固件。新文件解析成功后自动替换，原文件不变。</small>
    </section>}
    {!protocol && <label>已登记资源路径<div className="vtc-path-input"><input autoFocus aria-label="遥控资源本地路径" value={modal.path ?? ''} onChange={event => controller.modal({ path: event.target.value })}/><button onClick={() => void choose()}>选择文件…</button></div></label>}
    {firmware && <h4 className="vtc-firmware-sources">{active ? '可替换来源' : '已登记来源'}</h4>}
    <div className="vtc-candidate-list">{candidates.map((row: any) => <button key={row.resourceId} disabled={!!state.busy || row.exists === false} title={row.path} onClick={() => void apply(row.resourceId)}><strong>{row.name}</strong><small>{row.path}</small>{firmware && <span>{row.exists === false ? '不可访问' : active ? '替换' : '使用'}</span>}</button>)}{!candidates.length && <p>{protocol ? '暂无已登记的遥控协议，请先在型号库设置资料用途。' : firmware ? active ? '暂无其他来源，可在型号库登记新固件。' : '请先在型号库登记固件。' : '暂无已登记的指令库，请先在型号库设置资料用途。'}</p>}{modal.nextOffset != null && <button onClick={() => void controller.work('读取资源', async () => { const result = await controller.api(modal.resourceType === 'protocol' ? 'tc.protocol.list' : 'tc.bin.list', { offset: modal.nextOffset, limit: 100 }); controller.modal({ candidates: [...candidates, ...(result.protocols ?? result.items ?? [])], nextOffset: result.nextOffset }); })}>更多</button>}</div>
  </Frame>;
}

function BinFolderPicker({ controller, library, pickDirectory }: ModalProps) {
  const state = useTc(controller);
  const roots = library.getSnapshot().sources.filter(row => row.modelId === state.modelId &&
    row.type === 'directory' && row.resourceKind === 'command_library' && row.exists);
  const [sourceId, setSource] = useState('');
  const [folder, setFolder] = useState('');
  const [path, setPath] = useState('');
  const [bind, setBind] = useState(false);
  const [rows, setRows] = useState<string[]>();
  const [error, setError] = useState('');
  const [limit, setLimit] = useState(100);
  const source = roots.find(row => row.id === sourceId);
  const navigate = (id = '', next = '') => {
    setSource(id); setFolder(next); setPath(''); setRows(undefined); setError(''); setLimit(100);
  };
  useEffect(() => {
    if (!sourceId) return;
    const request = new AbortController();
    void controller.request('bin_folders', { sourceId, folder }, state.modelId, request.signal).then(result => {
      if (request.signal.aborted) return;
      setRows(result.children);
      setPath(result.path);
    }).catch(reason => { if (!request.signal.aborted) setError(String(reason)); });
    return () => request.abort();
  }, [controller, sourceId, folder, state.modelId]);
  const parts = folder ? folder.split('/') : [];
  const load = () => void controller.openBinDirectory(path, bind);
  const browse = async () => {
    try {
      const picked = await pickDirectory();
      if (picked) { navigate(); setPath(picked); }
    } catch (reason) { setError(String(reason)); }
  };
  const disabled = !!state.busy;
  return <Frame controller={controller} title="加载 BIN 目录" wide footer={<>
    <label className="vtc-load-bind"><input type="checkbox" checked={bind} disabled={disabled}
      onChange={event => setBind(event.target.checked)}/>加载后批量设置接口与封装</label>
    <Cancel controller={controller}/>
    <button className="vtc-primary" disabled={disabled || !path.trim()} onClick={load}>加载此目录及子目录</button>
  </>}>
    <label>已登记资源路径<div className="vtc-path-input">
      <input aria-label="遥控资源本地路径" value={path} disabled={disabled} placeholder="选择登记目录或其子目录"
        onChange={event => { navigate(); setPath(event.target.value); }}/>
      <button disabled={disabled} onClick={() => void browse()}>选择目录…</button>
    </div></label>
    <nav className="vtc-load-path" aria-label="指令库目录层级">
      <button disabled={disabled || !source} onClick={() => navigate()}>全部指令库</button>
      {source && [source.displayName || source.absolutePath, ...parts].map((name, i) =>
        <React.Fragment key={i}>/<button title={name} disabled={disabled || i === parts.length}
          onClick={() => navigate(source.id, parts.slice(0, i).join('/'))}>{name}</button></React.Fragment>)}
    </nav>
    <div className="vtc-candidate-list vtc-load-directories" key={sourceId + '/' + folder}>
      {error ? <p role="alert">{error}</p> : !source ? roots.length ? roots.map(root =>
        <button key={root.id} title={root.absolutePath} disabled={disabled} onClick={() => navigate(root.id)}>
          <strong>{root.displayName || root.absolutePath}</strong><small>{root.absolutePath}</small><span>›</span>
        </button>) : <p>暂无已登记的指令库，请先在型号库设置资料用途。</p>
        : !rows ? <p>正在读取子目录…</p> : !rows.length ? <p>已到最下层，可直接加载当前目录。</p>
        : rows.slice(0, limit).map(name => <button key={name} title={name} disabled={disabled}
            onClick={() => navigate(source.id, [...parts, name].join('/'))}><strong>{name}</strong><span>›</span></button>)}
      {rows && rows.length > limit && <button disabled={disabled} onClick={() => setLimit(limit + 100)}>更多目录（{limit} / {rows.length}）</button>}
    </div>
  </Frame>;
}
