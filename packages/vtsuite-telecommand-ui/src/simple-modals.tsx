import { protocolStructures } from './protocol-structures.js';
import { protocolFilename, invalidProtocolName, ProtocolFilenameInput } from './protocol-filename.js';
import { PacketReview } from './packet-review.js';
import React, { useState } from 'react';
import { Frame, Cancel, type ModalProps } from './modal-frame.js';
import { useTc, valueText } from './components.js';
import { ExportCopyModal } from './export-copy-modal.js';
import { isProtocolDirectory } from '../../vtsuite-library/src/resource-kinds.js';
function SaveAsModal({ controller, library, pickDirectory, modal }: ModalProps & { modal: Record<string, any> & { kind: string } }) {
  const state = useTc(controller), overwriting = modal.kind === 'save-as-overwrite';
  const submit = async (overwrite = false) => {
    controller.patch({ busy: '检查另存位置', error: '' });
    try {
      const filename = protocolFilename(modal.filename ?? '');
      if (!filename) throw new Error(invalidProtocolName);
      let sourceId = modal.sourceId, base = modal.baseRelativePath ?? '';
      if (!sourceId) {
        let resolution = await controller.request('resolve_path', { path: modal.directory });
        if (resolution.status === 'REGISTRATION_REQUIRED') throw new Error('RESOURCE_NOT_REGISTERED：请先在型号库登记目标目录。');
        if (resolution.type !== 'directory') throw new Error('另存目标必须是已登记文件夹。');
        sourceId = resolution.sourceId; base = resolution.relativePath ?? '';
      }
      const relativePath = [base, filename].filter(Boolean).join('/');
      if (!overwrite) {
        const target = await controller.api('tc.protocol.destination', { sourceId, relativePath });
        if (target.exists) {
          controller.patch({ modal: { kind: 'save-as-overwrite', sourceId, baseRelativePath: base, relativePath, filename, directory: modal.directory, targetVersion: target.version, targetFile: target.file } });
          return;
        }
      }
      controller.patch({ busy: '' });
      await controller.saveAsProtocol(sourceId, relativePath, overwrite, modal.targetVersion);
    } catch (error) { controller.patch({ error: error instanceof Error ? error.message : String(error) }); }
    finally { controller.patch({ busy: '' }); }
  };
  if (overwriting) return <Frame title="确认覆盖协议库" controller={controller} footer={<><Cancel controller={controller}/><button className="vtc-danger" disabled={!!state.busy} onClick={() => void submit(true)}>确认覆盖并切换当前文件</button></>}><p>目标位置已存在协议库文件：</p><code>{modal.targetFile?.path ?? modal.relativePath}</code><p>覆盖时会保留当前整库草稿，并在写入前再次核对目标版本。</p></Frame>;
  return <Frame title="协议库另存为" controller={controller} footer={<><Cancel controller={controller}/><button className="vtc-primary" disabled={!modal.directory || !modal.filename || !!state.busy} onClick={() => void submit()}>另存为</button></>}><p className="vtc-help">当前整份协议库将另存到指定目录，并绑定到新文件。原文件保持不变。</p><label>目标文件夹<div className="vtc-path-input"><input aria-label="协议库另存目标目录" value={modal.directory ?? ''} onChange={e => controller.modal({ directory: e.target.value, registerDirectory: false })}/><button onClick={() => void pickDirectory().then(directory => { if (directory) controller.modal({ directory, registerDirectory: false }); }).catch(error => controller.patch({ error: String(error) }))}>选择目录…</button></div></label><label>新文件名<ProtocolFilenameInput aria-label="协议库另存文件名" disabled={!!state.busy} value={modal.filename ?? ''} onChange={e => controller.patch({ error: '', modal: { ...modal, filename: e.target.value } })}/></label></Frame>;
}
function CopyProtocolModal({ controller, library }: ModalProps) {
  const state = useTc(controller), modal = state.modal!;
  const directories = library.getSnapshot().sources.filter(source => source.modelId === state.modelId &&
    source.exists && isProtocolDirectory(source, 'tc_protocol'));
  const [destinationId, setDestinationId] = useState(() => directories[0]?.id ?? '');
  const [filename, setFilename] = useState(String(modal.filename ?? '遥控协议库 副本.json'));
  const copy = () => {
    const name = protocolFilename(filename);
    if (!name) return controller.patch({error: invalidProtocolName});
    void controller.copyProtocolLibrary(String(modal.sourceResourceId ?? ''), destinationId, name);
  };
  return <Frame title="复制遥控协议库" controller={controller} wide footer={<><Cancel controller={controller}/><button className="vtc-primary" disabled={!destinationId || !filename.trim() || !!state.busy} onClick={copy}>复制并保留当前协议</button></>}>
    <p className="vtc-help">来源：{modal.sourceName || state.protocol?.file?.name || '遥控协议库'}。创建一个独立 JSON 副本，不切换当前打开的协议库；源文件保持不变。</p>
    <label>目标协议目录<select aria-label="复制协议库目标目录" value={destinationId} onChange={event => { setDestinationId(event.target.value); if (state.error) controller.patch({ error: '' }); }}><option value="">选择已登记的遥控协议目录</option>{directories.map(source => <option key={source.id} value={source.id}>{source.displayName || source.absolutePath}</option>)}</select></label>
    <label>副本文件名<ProtocolFilenameInput aria-label="复制遥控协议库文件名" value={filename} disabled={!!state.busy} onChange={event => { setFilename(event.target.value); if (state.error) controller.patch({ error:'' }); }}/></label>
  </Frame>;
}
export function SimpleModal({ controller, library, pickDirectory }: ModalProps) {
  const state = useTc(controller), modal = state.modal!;
  const execute = (label: string, action: (id: string) => Promise<void>) => void controller.work(label, action);
  if (modal.kind === 'copy-protocol') return <CopyProtocolModal controller={controller} library={library} pickDirectory={pickDirectory}/>;
  if (modal.kind === 'reload-changed') return <Frame title="重新加载协议文件" controller={controller} footer={<><Cancel controller={controller}/><button className="vtc-danger" onClick={() => void controller.reloadProtocol(true)}>放弃本地修改并重载</button></>}><p>文件有更新，本地仍有未保存修改。取消可保留本地草稿。</p></Frame>;
  if (modal.kind === 'create-category') return <Frame title="新建分类" controller={controller} footer={<><Cancel controller={controller}/><button className="vtc-primary" disabled={!modal.name?.trim()} onClick={() => { controller.stageNewCategory(modal.name); if (controller.getSnapshot().modal?.kind !== 'unsaved') controller.patch({ modal: null }); }}>创建分类</button></>}><label>分类名称<input autoFocus value={modal.name ?? ''} onChange={e => controller.modal({ name: e.target.value })}/></label><p className="vtc-help">只修改当前协议库草稿；保存协议库后写入 JSON。</p></Frame>;
  if (modal.kind === 'move-category') return <Frame title="移动指令分类" controller={controller} footer={<><Cancel controller={controller}/><button className="vtc-primary" disabled={!modal.category?.trim()} onClick={() => { controller.stageMoveCommands(modal.commandIds ?? [], modal.category); if (controller.getSnapshot().modal?.kind !== 'unsaved') controller.patch({ modal: null }); }}>移动到分类</button></>}><label>目标分类<select value={modal.category ?? ''} onChange={e => controller.modal({ category: e.target.value })}><option value="">选择分类</option>{state.protocolDraft?.categories.map(category => <option key={category}>{category}</option>)}</select></label><label>或新建分类<input value={modal.newCategory ?? ''} onChange={e => controller.modal({ newCategory: e.target.value, category: e.target.value })}/></label></Frame>;
  if (modal.kind === 'save-as' || modal.kind === 'save-as-overwrite') return <SaveAsModal {...{ controller, library, pickDirectory }} modal={modal}/>;
  if (modal.kind === 'format') {
    const format = modal.format ?? {}, set = (patch: Record<string, unknown>) => controller.modal({ format: { ...format, ...patch } });
    const apply = () => { const template = state.commandPatch.command_packet_template ?? state.definition?.command_packet_template; controller.patch({ commandPatch: { ...state.commandPatch, target_type: modal.target, send_interface_profile: { ...(state.definition?.send_interface_profile ?? {}), target_type: modal.target, profile_id: modal.target }, generator_type: modal.generatorType, format, ...(template ? { command_packet_template: { ...template, compiled_format: format } } : {}) }, dirty: true, previewStale: true, modal: null }); };
    return <Frame title="报文格式与生成规则" controller={controller} wide footer={<><Cancel controller={controller}/><button onClick={apply}>应用到草稿</button></>}><div className="vtc-form-grid"><label>发送目标<select aria-label="协议发送目标" value={modal.target} onChange={e => controller.modal({ target: e.target.value })}><option value="standard">标准接口</option><option value="dynamics">动态接口</option></select></label><label>生成规则<select aria-label="协议生成规则" value={modal.generatorType} onChange={e => controller.modal({ generatorType: e.target.value })}><option value="normal">普通指令</option><option value="memory_write">内存修改</option><option value="memory_dump">内存下卸</option></select></label>{[['packet_id','报文标识（2 字节 HEX）'],['packet_control','控制字（2 字节 HEX）'],['packet_type','类型字（1 字节 HEX）'],['fill_byte','填充字节（HEX）']].map(([key,label]) => <label key={key}>{label}<input aria-label={label} value={format[key] ?? ''} onChange={e => set({ [key]: e.target.value })}/></label>)}{[['fixed_length_bytes','固定报文长度'],['fixed_count','固定内存单元数']].map(([key,label]) => <label key={key}>{label}<input type="number" min="0" value={format[key] ?? 0} onChange={e => set({ [key]: Number(e.target.value) })}/></label>)}<label>校验字节数<select value={format.checksum_bytes ?? 1} onChange={e => set({ checksum_bytes: Number(e.target.value) })}><option value="1">1（标准报文）</option><option value="4">4（无标准头报文）</option></select></label><div className="vtc-format-flags">{[['include_header','包含标准报文头'],['fixed_length','使用固定长度'],['auto_reserve','自动填充预留区']].map(([key,label]) => <label className="vtc-checkbox" key={key}><input type="checkbox" checked={!!format[key]} onChange={e => set({ [key]: e.target.checked })}/>{label}</label>)}</div></div></Frame>;
  }
  if (modal.kind === 'unsaved') return <Frame title="协议修改尚未保存" controller={controller} footer={<><Cancel controller={controller}/><button onClick={() => void controller.afterUnsaved(modal.next)}>放弃修改并继续</button><button className="vtc-primary" onClick={() => void controller.saveProtocol(false, modal.next)}>保存后继续</button></>}><p>关闭当前文档或切换到另一条指令将离开当前编辑内容。选择保存、明确放弃，或取消。</p><p className="vtc-help">切换型号、DSH 或协议/BIN 页面本身会保留当前草稿。</p></Frame>;
  if (modal.kind === 'convert-save') return <Frame title="确认协议格式转换" controller={controller} footer={<><Cancel controller={controller}/><button className="vtc-primary" onClick={() => void controller.saveProtocol(true, modal.next)}>确认转换并保存</button></>}><p>当前文件是 {state.protocol?.sourceFormat}。核心支持导入其业务定义，但不能原样写回该 XML 结构。保存将转换为标准协议 XML。</p><p>如需保留原始格式，请取消，先导出副本并在副本上编辑。</p></Frame>;
  if (modal.kind === 'unsaved-bin') return <Frame title="BIN 设置尚未保存" controller={controller} footer={<><Cancel controller={controller}/><button onClick={() => void controller.selectBin(modal.nextId, true)}>放弃设置并切换</button><button className="vtc-primary" onClick={() => void controller.saveBinSettings().then(() => { if (!controller.getSnapshot().binSettingsDirty) void controller.selectBin(modal.nextId, true); })}>保存后切换</button></>}><p>当前 BIN 的发送目标或内容语义有未保存修改。</p></Frame>;
  if (modal.kind === 'remove-bin' || modal.kind === 'clear-bins') {
    const clear = modal.kind === 'clear-bins';
    const ids = [...new Set<string>((modal.resourceIds ?? [modal.resourceId]).filter(Boolean))];
    return <Frame title={clear ? '清空 BIN 工作集' : `移除工作集项目（${ids.length}）`} controller={controller} footer={<><Cancel controller={controller}/><button className="vtc-danger" disabled={!!state.busy} onClick={() => execute('更新工作集', async id => {
      let removed = 0;
      try {
        if (clear) await controller.api('tc.bin.workset.clear', {}, id);
        else for (const resourceId of ids) { await controller.api('tc.bin.workset.remove', { resourceId }, id); removed++; }
        if (clear || ids.includes(state.binId)) controller.patch({ binId: '', binInfo: undefined, binHex: undefined, binSettingsDirty: false, decoded: undefined }, id);
        controller.patch({ modal: null, notice: clear ? '工作集已清空，源文件保留。' : `已移除 ${removed} 项，源文件保留。` }, id);
      } catch (error) { throw new Error(`已移除 ${removed} 项；其余项目未完成：${error instanceof Error ? error.message : String(error)}`); }
      finally { controller.catalogChanged(id); }
    })}>确认移除</button></>}><p>{clear ? '清空当前型号的指令工作集' : `移除所选 ${ids.length} 个 BIN`}，磁盘文件和型号登记保留。</p>{state.binSettingsDirty && <p className="vtc-warning">当前 BIN 的未保存设置将放弃。</p>}</Frame>;
  }
  if (modal.kind === 'send' || modal.kind === 'send-result') {
    const request = modal.request, target = request.target ?? {}, pending = request.state === 'PENDING_AUTH', model = library.getSnapshot().models.find(m => m.id === request.modelId);
    const reviewing = modal.kind === 'send' && pending;
    const cancel = () => void controller.cancelSend(request.requestId);
    const footer = !reviewing ? <button onClick={() => controller.patch({ modal: null })}>关闭</button> :
      modal.routeReview ? <>
        <button disabled={!!state.busy} onClick={cancel}>取消</button>
        <button className="vtc-primary" disabled={!!state.busy} onClick={() => void controller.confirmSend('approve', request.requestId)}>核对并发送</button>
      </> : <>
        <button disabled={!!state.busy} onClick={cancel}>取消本次请求</button>
        <button className="vtc-danger" disabled={!!state.busy} onClick={() => void controller.confirmSend('deny', request.requestId)}>拒绝发送</button>
        <button className="vtc-primary" disabled={!modal.checked || !!state.busy} onClick={() => void controller.confirmSend('approve', request.requestId)}>确认本次发送</button>
      </>;
    return <Frame title={modal.kind === 'send' ? '发送复核' : '发送结果'} controller={controller} wide
      onClose={modal.routeReview && reviewing ? cancel : undefined} footer={footer}>
      <p className={request.state === 'LOCAL_UDP_WRITTEN' ? 'vtc-send-local-success' : 'vtc-warning'}>
        {request.state === 'LOCAL_UDP_WRITTEN' ? '本机 UDP 已写入。设备执行结果未知。' :
          request.state === 'STATE_UNCERTAIN' ? '发送状态不确定，请核对发令记录。不会自动重发。' :
          request.state === 'LOCAL_SEND_FAILED' ? '本机写入失败，请核对发令记录。不会自动重发。' :
          pending ? '尚未发送。请核对型号、报文与发送目标。' : `请求状态：${request.state}；设备执行结果未知。`}
      </p>
      <dl className="vtc-review-list"><dt>型号</dt><dd>{model?.name ?? request.modelId}</dd><dt>目标接口</dt><dd>{target.interfaceName || (request.targetType === 'standard' ? '标准接口' : '动力学接口')} · {target.mode === 'simulation' ? '仿真' : '真实设备'}</dd><dt>目标</dt><dd>{target.host}:{target.port}</dd><dt>有效期</dt><dd>{new Date(request.binding?.expiresUtcMs).toLocaleString()}</dd></dl>
      <PacketReview key={request.requestId} request={request} onCopy={hex => void controller.copy(hex)}/>
      {reviewing && !modal.routeReview && <label className="vtc-checkbox"><input aria-label="已核对本次具体发送" type="checkbox" checked={!!modal.checked} onChange={e => controller.modal({ checked: e.target.checked })}/>我已核对本次型号、报文字节与发送目标</label>}{request.error && <p className="vtc-form-error">{request.errorCode}：{request.error}</p>}
    </Frame>;
  }
  if (modal.kind === 'protocol-info') return <Frame title="当前协议与导入诊断" controller={controller} wide footer={<button onClick={() => controller.patch({ modal: null })}>关闭</button>}><dl className="vtc-review-list"><dt>文件</dt><dd>{state.protocol?.file?.path}</dd><dt>格式</dt><dd>{state.protocol?.sourceFormat}</dd>{state.protocolDraft && <><dt>基础协议</dt><dd>{protocolStructures(state.protocolDraft.commands).length}</dd></>}{!state.protocolDraft?.commands.some(c => c.metadata?.vtsuite_template_id) && <><dt>指令实例</dt><dd>{state.protocolDraft?.commands.length ?? state.protocol?.commandCount}</dd></>}<dt>内容版本</dt><dd className="vtc-mono">{state.protocol?.version}</dd></dl><h3>导入警告（{state.protocol?.warnings?.length ?? 0}）</h3><div className="vtc-diagnostics">{state.protocol?.warnings?.length ? state.protocol.warnings.map((warning: string, i: number) => <p key={i}>{warning}</p>) : <p>当前协议无导入警告。</p>}</div></Frame>;
  if (modal.kind === 'bits') return <Frame title={`位域取值：${modal.field.name}`} controller={controller} footer={<><Cancel controller={controller}/><button className="vtc-primary" onClick={() => { controller.setValue(modal.field.name, modal.values); controller.patch({ modal: null }); }}>应用取值</button></>}><p className="vtc-help">按位段填写业务值；位域打包、范围与编码由核心执行。</p>{modal.field.bit_items?.map((bit: any) => <label key={bit.name}>{bit.name}（{bit.high_bit}..{bit.low_bit}）{bit.candidate_values?.length ? <select value={JSON.stringify(modal.values[bit.name]) ?? ''} onChange={e => controller.modal({ values: { ...modal.values, [bit.name]: bit.candidate_values.find((value: any) => JSON.stringify(value.value) === e.target.value)?.value } })}><option value="">请选择</option>{bit.candidate_values.map((option: any, i: number) => <option key={i} value={JSON.stringify(option.value)}>{option.label}（{valueText(option.value)}）</option>)}</select> : <input value={valueText(modal.values[bit.name])} onChange={e => controller.modal({ values: { ...modal.values, [bit.name]: e.target.value } })}/>}</label>)}</Frame>;
  if (modal.kind === 'command-remove' || modal.kind === 'category') {
    const removeCommand = modal.kind === 'command-remove';
    const submit = (remove = false) => {
      if (removeCommand && modal.commandIds?.length) controller.deleteCommands(modal.commandIds);
      else if (removeCommand) controller.deleteCommand(modal.commandId ?? state.commandId);
      else if (remove || modal.operation === 'remove') controller.stageCategoryRemove(modal.category);
      else controller.stageCategoryRename(modal.category, modal.newCategory);
      if (!['unsaved'].includes(controller.getSnapshot().modal?.kind ?? '')) controller.patch({ modal: null });
    };
    return <Frame title={removeCommand ? modal.commandIds?.length ? '批量删除指令' : '删除指令' : modal.operation === 'remove' ? '删除分类' : '重命名分类'} controller={controller} footer={<><Cancel controller={controller}/>{!removeCommand && modal.operation !== 'remove' && <button className="vtc-danger" onClick={() => submit(true)}>删除分类</button>}<button className={removeCommand || modal.operation === 'remove' ? 'vtc-danger' : 'vtc-primary'} disabled={!removeCommand && modal.operation !== 'remove' && !modal.newCategory?.trim()} onClick={() => submit()}>{removeCommand ? '确认移除' : modal.operation === 'remove' ? '确认删除分类' : '保存分类名称'}</button></>}>{removeCommand ? <p>{modal.commandIds?.length ? '将从当前协议库草稿删除所选 ' + modal.commandIds.length + ' 条指令。' : '将从当前协议库草稿删除“' + (modal.name ?? state.definition?.name ?? modal.commandId) + '”。'}保存协议库后从 JSON 移除，已生成 BIN 不受影响。</p> : <><label>当前分类<input value={modal.category ?? ''} readOnly/></label>{modal.operation !== 'remove' && <label>新分类名<input autoFocus value={modal.newCategory ?? ''} onChange={e => controller.modal({ newCategory: e.target.value })}/></label>}<p className="vtc-help">删除分类会将其中指令移入“未分类”，不会删除指令。</p></>}</Frame>;
  }
  if (modal.kind === 'category-copy' || modal.kind === 'category-move') {
    const copying = modal.kind === 'category-copy';
    const parents = state.protocolDraft?.categories.filter(category => category !== modal.category && !category.startsWith(modal.category + '/')) ?? [];
    const submit = () => {
      controller.patch({ error: '' });
      if (copying) controller.stageCopyCategory(modal.category, modal.targetParent ?? '');
      else controller.stageMoveCategory(modal.category, modal.targetParent ?? '');
      if (!controller.getSnapshot().error) controller.patch({ modal: null });
    };
    return <Frame title={copying ? '复制分类' : '移动分类'} controller={controller} footer={<><Cancel controller={controller}/><button className="vtc-primary" disabled={!!state.busy} onClick={submit}>{copying ? '复制到草稿' : '移动到草稿'}</button></>}><label>当前分类<input readOnly value={modal.category}/></label><label>目标父分类<select aria-label="分类目标父目录" value={modal.targetParent ?? ''} onChange={event => controller.modal({ targetParent: event.target.value })}><option value="">根目录</option>{parents.map(category => <option key={category}>{category}</option>)}</select></label></Frame>;
  }
  if (modal.kind === 'export') return <ExportCopyModal controller={controller} library={library} pickDirectory={pickDirectory}/>;
  if (modal.kind === 'restart') return <Frame title="受控重启运行服务" controller={controller} footer={<><Cancel controller={controller}/><button className="vtc-primary" onClick={() => void controller.work('重启 Runtime', async () => { await controller.request('restart'); await controller.refreshStatus(); controller.patch({ modal: null, notice: 'Runtime 已受控重启，没有自动重发指令。' }); }, false)}>确认重启</button></>}><p>重启会短暂中断此 Profile 共用的运行服务。历史事件与请求状态保留，状态不确定的指令不会自动重发。</p></Frame>;
  return null;
}
