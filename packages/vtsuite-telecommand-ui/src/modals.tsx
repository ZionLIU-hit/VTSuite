import { useEffect } from 'react';
import { useTc } from './components.js';
import { FieldDialog, type FieldDialogState } from './field-dialogs.js';
import { Frame, Cancel, type ModalProps as Props } from './modal-frame.js';
import { SimpleModal } from './simple-modals.js';
import { RegisteredResourcePicker } from './registered-resource-picker.js';
import { ProtocolFileModal } from './protocol-file-modal.js';
import { SaveBinModal } from './save-bin-modal.js';
export function Modals(props: Props) {
  const state = useTc(props.controller), modal = state.modal; if (!modal) return null;
  if (modal.kind === 'resource') return <RegisteredResourcePicker {...props}/>;
  if (modal.kind === 'protocol-file') return <ProtocolFileModal {...props}/>;
  if (modal.kind === 'save-bin') return <SaveBinModal {...props}/>;
  if (modal.kind === 'field-editor') return <FieldDialog key={state.commandId + ':' + modal.index + ':' + modal.editor} controller={props.controller} modal={modal as FieldDialogState}/>;
  if (modal.kind === 'bin-settings') return <BinSettings {...props}/>;
  if (modal.kind === 'command-new' || modal.kind === 'command-clone') return <NewDefinition {...props}/>;
  return <SimpleModal {...props}/>;
}
function BinSettings({ controller }: Props) {
  const state = useTc(controller);
  return <Frame title="BIN 发送目标与内容语义" controller={controller} footer={<><Cancel controller={controller}/><button className="vtc-primary" disabled={!state.binSettingsDirty || !!state.busy} onClick={() => void controller.saveBinSettings()}>保存设置</button></>}>
    <p className="vtc-help">{state.binInfo?.file?.name ?? '当前 BIN'}</p>
    <label>发送目标<select aria-label="BIN 发送目标" value={state.binSettings.targetType ?? 'standard'} onChange={e => controller.patch({ binSettings: { ...state.binSettings, targetType: e.target.value }, binSettingsDirty: true })}><option value="standard">标准接口</option><option value="dynamics">动态接口</option></select></label>
    <label>内容语义<select aria-label="BIN 内容语义" value={state.binSettings.payloadSemantics ?? 'unknown'} onChange={e => controller.patch({ binSettings: { ...state.binSettings, payloadSemantics: e.target.value }, binSettingsDirty: true })}><option value="command_payload">指令内容（按接口封装）</option><option value="full_datagram">完整通信报文（不再封装）</option><option value="unknown">未确认</option></select></label>
  </Frame>;
}
function NewDefinition({ controller }: Props) {
  const state = useTc(controller), modal = state.modal!, clone = modal.kind === 'command-clone';
  useEffect(() => {
    if (clone || modal.template) return;
    void controller.api('tc.protocol.template', { generatorType: modal.generatorType ?? 'normal' }).then(result => controller.modal({ template: result.definition })).catch(error => controller.patch({ error: String(error) }));
  }, [modal.kind, modal.generatorType]);
  const submit = async () => {
    if (clone) {
      await controller.cloneCommand(modal.sourceCommandId, modal.commandId, modal.name);
      controller.patch({ modal: null });
      return;
    }
    const definition = { ...modal.template, command_id: modal.commandId, name: modal.name, category: modal.category ?? '未分类' };
    await controller.createCommand(definition);
    controller.patch({ modal: null });
  };
  return <Frame title={clone ? '复制指令' : '新建指令'} controller={controller} footer={<><Cancel controller={controller}/><button className="vtc-primary" disabled={!!state.busy || !modal.commandId || !modal.name || (!clone && !modal.template)} onClick={() => void submit()}>加入当前协议库</button></>}>
    <><label>指令 ID<input aria-label="新指令 ID" value={modal.commandId} onChange={e => controller.modal({ commandId: e.target.value })}/></label><label>指令名称<input aria-label="新指令名称" value={modal.name ?? ''} onChange={e => controller.modal({ name: e.target.value })}/></label>{!clone && <><label>生成方式<select value={modal.generatorType ?? 'normal'} onChange={e => controller.modal({ generatorType: e.target.value, template: undefined })}><option value="normal">普通指令</option><option value="memory_write">内存修改指令</option><option value="memory_dump">内存下卸指令</option></select></label><label>分类<input list="vtc-category-options" value={modal.category ?? '未分类'} onChange={e => controller.modal({ category: e.target.value })}/><datalist id="vtc-category-options">{state.protocolDraft?.categories.map(category => <option key={category}>{category}</option>)}</datalist></label><p className="vtc-help">指令会加入当前 JSON 协议库草稿；保存协议库后写入文件。</p></>}</>
  </Frame>;
}
