import { blankControl, ControlFields, ControlNode, validControl } from './control-binding.js';
import { useEffect } from 'react';
import { isZlqGenerator, newZlqCommand } from './packet-format.js';
import { Frame, Cancel, type ModalProps as Props } from './modal-frame.js';
import { useTc } from './components.js';
export function NewDefinition({ controller }: Props) {
  const state = useTc(controller), modal = state.modal!, clone = modal.kind === 'command-clone';
  const generator = modal.generatorType ?? 'normal';
  const variableBlocks = generator === 'memory_write' && modal.variableBlocks === true;
  const dedicated = isZlqGenerator(generator);
  const packetFormat = dedicated ? 'zlq' : modal.packetFormat ?? 'tw2';
  const control = packetFormat === 'sunwise_control';
  const layout = modal.controlLayout ?? 'custom';
  const custom = control && layout === 'custom';
  const binding = modal.controlDraft ?? blankControl;
  const changeBinding = (controlDraft: Record<string, any>) => controller.modal({ controlDraft, template: undefined });
  useEffect(() => {
    if (clone || modal.template || (custom && !validControl(binding))) return;
    let active = true;
    void controller.api('tc.protocol.template', { generatorType: dedicated ? 'normal' : generator, packetFormat,
      ...(control && { controlLayout: layout }), ...(custom && { sunwiseControl: binding }),
    }, state.modelId).then(result => {
      if (!active) return;
      const template = packetFormat === 'zlq' ? newZlqCommand(result.definition, generator, variableBlocks) : result.definition;
      controller.modal({ template });
    }).catch(error => { if (active) controller.patch({ error: String(error) }); });
    return () => { active = false; };
  }, [controller, state.modelId, modal.kind, generator, packetFormat, variableBlocks, control, custom, layout, binding]);
  const submit = async () => {
    if (clone) {
      await controller.cloneCommand(modal.sourceCommandId, modal.commandId, modal.name);
      return;
    }
    const definition = { ...modal.template, command_id: modal.commandId, name: modal.name, category: modal.category ?? '未分类' };
    await controller.createCommand(definition);
  };
  return <Frame title={clone ? '复制指令' : '新增协议'} controller={controller} footer={<><Cancel controller={controller}/><button className="vtc-primary" disabled={!!state.busy || !modal.commandId || !modal.name || (!clone && !modal.template)} onClick={() => void submit()}>加入当前协议库</button></>}>
    <><label>指令 ID<input aria-label="新指令 ID" value={modal.commandId} onChange={e => controller.modal({ commandId: e.target.value })}/></label><label>指令名称<input aria-label="新指令名称" value={modal.name ?? ''} onChange={e => controller.modal({ name: e.target.value })}/></label>{!clone && <><label>生成方式<select aria-label="新指令生成方式" value={generator} onChange={e => controller.modal({ generatorType: e.target.value, variableBlocks: false, ...(control && { packetFormat: 'tw2' }), template: undefined })}>
      <option value="normal">普通指令</option><option value="parameter_injection">参数注入</option><option value="telemetry_replacement">遥测替换</option>
      <option value="memory_write">内存修改指令</option><option value="memory_dump">内存下卸指令</option>
    </select></label>
    <label>包格式<select aria-label="新指令包格式" value={packetFormat} disabled={dedicated} onChange={e => controller.modal({ packetFormat: e.target.value, template: undefined })}>
      <option value="tw2">TW2 标准格式</option><option value="zlq">ZLQ · CCSDS/PUS</option>
      {generator === 'normal' && <option value="sunwise_control">主控源包</option>}
    </select></label>
    {control && <>
      <label>主控结构<select aria-label="主控结构" value={layout}
        onChange={event => controller.modal({ controlLayout: event.target.value, template: undefined })}>
        <option value="custom">自定义字段</option>
        <option value="scene">动力学场景 · 38 参数</option>
        <option value="scene_optional">动力学场景 · 坐标系可选不更新</option>
      </select></label>
      {custom && <div className="vtc-form-grid">
        <ControlNode value={binding} change={changeBinding}/>
        <ControlFields value={binding} change={changeBinding}/>
      </div>}
    </>}
    {generator === 'memory_write' && packetFormat === 'zlq' && <label>内存布局<select aria-label="内存修改布局" value={variableBlocks ? 'blocks' : 'cells'}
      onChange={e => controller.modal({ variableBlocks: e.target.value === 'blocks', template: undefined })}>
      <option value="cells">数据单元</option><option value="blocks">可变长度块</option>
    </select></label>}
    <label>分类<input list="vtc-category-options" value={modal.category ?? '未分类'} onChange={e => controller.modal({ category: e.target.value })}/><datalist id="vtc-category-options">{state.protocolDraft?.categories.map(category => <option key={category}>{category}</option>)}</datalist></label></>}</>
  </Frame>;
}
