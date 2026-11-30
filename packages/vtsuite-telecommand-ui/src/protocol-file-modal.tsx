import React, { useEffect, useMemo, useState } from 'react';
import { Frame, type ModalProps } from './modal-frame.js';
import { useTc } from './components.js';
import { isProtocolDirectory } from '../../vtsuite-library/src/resource-kinds.js';

export function ProtocolFileModal({ controller, library }: ModalProps) {
  const state = useTc(controller), modal = state.modal!;
  const directories = useMemo(() => library.getSnapshot().sources.filter(source =>
    source.modelId === state.modelId && isProtocolDirectory(source, 'tc_protocol')),
  [library, state.modelId]);
  const [sourceId, setSourceId] = useState(() =>
    directories.find(source => source.resourceKind === 'tc_protocol')?.id ?? directories[0]?.id ?? '');
  const [filename, setFilename] = useState(modal.action === 'import' ? '' : '新协议库.json');
  const [token, setToken] = useState(''), [tokenModelId, setTokenModelId] = useState(state.modelId);
  const [preview, setPreview] = useState<Record<string, any>>();
  const [error, setError] = useState('');
  const importing = modal.action === 'import';
  useEffect(() => () => { if (token) void controller.cancelPickedProtocolImport(token, tokenModelId); }, [controller, token, tokenModelId]);

  const close = async () => {
    if (state.busy) return;
    if (token) await controller.cancelPickedProtocolImport(token, tokenModelId);
    controller.patch({ modal: null });
  };
  const chooseSource = async () => {
    if (token) await controller.cancelPickedProtocolImport(token, tokenModelId);
    setToken(''); setPreview(undefined); setFilename(''); setError('');
    const result = await controller.preparePickedProtocolImport(state.protocol?.resourceId ?? '');
    if (!result || result.cancelled) return;
    setToken(String(result.token ?? ''));
    setTokenModelId(state.modelId);
    setPreview(result);
    setFilename(String(result.suggestedFilename ?? '导入协议.json'));
  };

  const submit = async () => {
    const value = filename.trim();
    if (importing && (!preview || !token)) { setError('请先选择源协议并完成解析。'); return; }
    if (!sourceId || !value) { setError('请选择型号库中的遥控协议目录并填写 JSON 文件名。'); return; }
    if (!value.toLowerCase().endsWith('.json') || /[\\/]/.test(value) || value.includes('..')) {
      setError('遥控协议库必须使用当前目录中的单个 .json 文件名。'); return;
    }
    setError('');
    const completed = importing
      ? await controller.importUnregisteredProtocol(token, sourceId, value)
      : await controller.createProtocolLibrary(sourceId, value);
    if (!completed) {
      const currentError = controller.getSnapshot().error;
      if (/PROTOCOL_CHANGED|IMPORT_TOKEN_EXPIRED/.test(currentError)) {
        setToken(''); setPreview(undefined);
      }
      return;
    }
    controller.patch({ modal: null, error: '' });
  };

  return <Frame title={importing ? '导入遥控协议库' : '新建遥控协议库'} controller={controller} wide onClose={() => void close()}
    footer={importing ? <><button disabled={!!state.busy} onClick={() => void close()}>取消</button><button type="button" disabled={!!state.busy} onClick={() => void chooseSource()}>{preview ? '重新选择源文件…' : '选择源文件并解析…'}</button><button className="vtc-primary" disabled={!preview || !token || !sourceId || !filename.trim() || !!state.busy} onClick={() => void submit()}>导入并新建库</button></>
      : <><button disabled={!!state.busy} onClick={() => void close()}>取消</button><button className="vtc-primary" disabled={!!state.busy} onClick={() => void submit()}>创建并打开</button></>}>
    {importing && !preview && <p className="vtc-help">先选择 JSON 或 XML 源协议。Native 解析并校验后会显示摘要和警告，再选择目标目录与文件名；取消不会写入或登记文件。</p>}
    {importing && preview && <section className="vtc-import-preview" aria-label="遥控协议导入预览">
      <h3>源协议解析结果</h3>
      <dl><dt>文件</dt><dd>{preview.sourceName}</dd><dt>格式</dt><dd>{preview.sourceFormat}</dd>
        <dt>指令数</dt><dd>{preview.commandCount}</dd><dt>预览版本</dt><dd>{String(preview.sourceVersion ?? '').slice(0, 16)}</dd></dl>
      <p>协议已通过 Native 解析与校验。提交时会重新读取并核对预览版本。</p>
      {preview.warnings?.length ? <div className="vtc-import-warnings" role="note"><strong>导入提示（{preview.warnings.length}）</strong><ul>{preview.warnings.map((warning: string, index: number) => <li key={index}>{warning}</li>)}</ul></div> : <p className="vtc-help">未发现导入警告。</p>}
    </section>}
    {(!importing || preview) && <>
      <label>保存目录<select aria-label="遥控协议库保存目录" value={sourceId} onChange={event => setSourceId(event.target.value)}><option value="">选择已登记的协议目录</option>{directories.map(source => <option key={source.id} value={source.id}>{source.displayName || source.absolutePath}</option>)}</select></label>
      <label>{importing ? '建议 JSON 文件名' : '文件名'}<input aria-label="遥控协议库文件名" value={filename} onChange={event => setFilename(event.target.value)}/></label>
    </>}
    {error && <p className="vtc-form-error" role="alert">{error}</p>}
  </Frame>;
}
