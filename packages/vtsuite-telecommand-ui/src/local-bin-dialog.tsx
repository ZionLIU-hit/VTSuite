import React, { useEffect, useState } from 'react';
import { pickDesktopFile } from '../../vtsuite-library-ui/src/pickers.js';
import { uiResourceId } from '../../vtsuite-library-ui/src/remote.js';
import type { TelecommandController } from './controller.js';
import { Frame } from './modal-frame.js';
import { useTc } from './components.js';

export interface PickedBin {
  path: string;
  filename: string;
  size: number;
  modifiedMs: number;
  registered: boolean;
  container: boolean;
}

export async function pickLocalBin(controller: TelecommandController, selected: (file: PickedBin) => void) {
  await controller.work('选择 BIN 文件', async modelId => {
    const path = await (pickDesktopFile('.bin') ?? controller.request('pick_path', { purpose: 'bin' }, modelId).then(r => r.path));
    if (!path || controller.getSnapshot().modelId !== modelId) return;
    const file = await controller.request('inspect_local_bin', { path }, modelId);
    if (controller.getSnapshot().modelId === modelId) selected({
      path: file.path, filename: file.filename, size: file.size, modifiedMs: file.modifiedMs,
      registered: file.registered, container: file.container,
    });
  });
}

export function LocalBinDialog({ controller, file, close, review }: {
  controller: TelecommandController;
  file?: PickedBin;
  close(): void;
  review(resourceId: string, name: string): void;
}) {
  const state = useTc(controller);
  const roots = controller.library.getSnapshot().sources.filter(source => source.modelId === state.modelId &&
    (!file || source.type === 'directory') && source.exists && source.resourceKind === 'command_library' && !source.tags.includes('Runtime 产物'));
  const [mode, setMode] = useState(file && (file.registered || file.container || !roots.length) ? 'reference' : 'copy');
  const [sourceId, setSource] = useState(file ? roots[0]?.id ?? '' : '');
  const root = roots.find(source => source.id === sourceId);
  const [folder, setFolder] = useState('');
  const [filename, setFilename] = useState(file?.filename ?? '');
  const [destination, setDestination] = useState<{ path: string; children: string[] }>();
  const [error, setError] = useState('');
  const busy = !!state.busy;
  const copy = mode === 'copy';
  useEffect(() => {
    if (!copy || root?.type !== 'directory') return;
    const request = new AbortController();
    setDestination(undefined);
    setError('');
    void controller.request('bin_folders', { sourceId, folder }, state.modelId, request.signal)
      .then(result => { if (!request.signal.aborted) setDestination({ path: result.path, children: result.children }); })
      .catch(reason => { if (!request.signal.aborted) setError(String(reason)); });
    return () => request.abort();
  }, [copy, sourceId, root?.type, folder, controller, state.modelId]);
  const submit = () => void controller.work('登记 BIN', async modelId => {
    if (!file) {
      if (!root) return;
      close();
      review(uiResourceId(root.id, folder), destination?.path ?? root.absolutePath);
      return;
    }
    const result = await controller.request('import_local_bin', {
      path: file.path, size: file.size, modifiedMs: file.modifiedMs, mode,
      ...(copy ? { sourceId, folder, filename } : {}),
    }, modelId);
    controller.catalogChanged(modelId);
    await controller.library.refresh();
    if (controller.getSnapshot().modelId !== modelId) return;
    close();
    if (result.container) { review(result.resourceId, file.filename); return; }
    controller.patch({ mode: 'bin', page: 'catalog', presetFolder: undefined, catalogFilter: undefined,
      notice: `${result.copied ? '已复制并加载' : '已原地登记并加载'}：${result.path}（${result.size} 字节）` }, modelId);
  });
  const folderReady = root && (root.type === 'file' || !!destination);
  return <Frame title={file ? '导入 BIN' : '批量导入已登记 BIN'} controller={controller} onClose={close} footer={<>
    <button disabled={busy} onClick={close}>取消</button>
    <button className="vtc-primary" disabled={busy || (copy && (!folderReady || (!!file && !filename.trim())))} onClick={submit}>
      {!file ? '查看导入计划' : file.container ? '登记并查看拆分计划' : copy ? '复制并加载' : '原地登记并加载'}
    </button>
  </>}>
    {file && <label>来源文件（{file.size} 字节）<input readOnly value={file.path}/></label>}
    {file?.container ? <p>这是 VTCBIN01 容器。登记后将显示拆分计划，确认后导入其中的指令。</p> : <>
      {file ? <label>导入方式<select value={mode} disabled={busy} onChange={event => setMode(event.target.value)}>
        <option value="copy" disabled={!roots.length}>复制到指令库</option>
        <option value="reference">原地登记，引用源文件</option>
      </select></label> : <p>将所选来源中的 BIN 批量复制到运行库。每批最多 500 个，可逐级选择较小的子目录。</p>}
      {copy ? <>
        <label>{file ? '目标指令库' : '批量导入来源'}<select value={sourceId} disabled={busy} onChange={event => {
          setDestination(undefined); setSource(event.target.value); setFolder('');
        }}>{!file && <option value="">选择来源</option>}{roots.map(root => <option key={root.id} value={root.id}>{root.absolutePath}</option>)}</select></label>
        {root?.type === 'directory' && <label>{file ? '目标子目录' : '来源子目录'}<select disabled={busy || !destination} value="" onChange={event => {
          const next = event.target.value;
          if (!next) return;
          setDestination(undefined);
          setFolder(next === '..' ? folder.split('/').slice(0, -1).join('/') : [folder, next].filter(Boolean).join('/'));
        }}>
          <option value="">{folder || '指令库根目录'}</option>
          {folder && <option value="..">返回上一级</option>}
          {destination?.children.map(child => <option key={child} value={child}>{child}</option>)}
        </select></label>}
        {file && <label>文件名<input value={filename} disabled={busy} onChange={event => setFilename(event.target.value)}/></label>}
        {destination && <code style={{ overflowWrap: 'anywhere' }}>{destination.path}{file && '\\' + filename}</code>}
        {error && <p className="vtc-form-error" role="alert">{error}</p>}
      </> : <p>{file?.registered ? '文件已在当前型号的指令库内，直接加载到工作集。'
        : '将当前路径登记为本型号的指令库文件。移动或删除源文件会影响引用。'}</p>}
      {!roots.length && <p>当前型号没有已登记的指令库目录，可先原地登记。</p>}
      <p className="vtc-muted">带组合参数的指令请用「导入指令库」选择包含 bin-settings.json 的目录。</p>
    </>}
  </Frame>;
}
