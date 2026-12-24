import React, { useEffect } from 'react';
import { isZlqGenerator, newZlqCommand, protocolPresets, templateRequest } from './packet-format.js';
import { parseComposition } from './composition.js';
import { commandControl, controlDraft, ProtocolControlIds, emptySourceDraft, sourceBinding, SourcePacketFields } from './command-control.js';
import { Frame, Cancel, type ModalProps as Props } from './modal-frame.js';
import { useTc } from './components.js';

export function NewDefinition({ controller }: Props) {
  const state = useTc(controller), modal = state.modal!, clone = modal.kind === 'command-clone';
  const original = clone ? state.protocolDraft?.commands.find(c => c.command_id === modal.sourceCommandId) : undefined;
  const inherited = original?.metadata?.sunwise_control && !original.binary_passthrough &&
    !original.metadata.scene_template && !parseComposition(original) ? controlDraft(original.metadata.sunwise_control) : undefined;
  const copyIds = inherited ? modal.copyIds ?? inherited : undefined;
  const generator = modal.generatorType ?? 'normal';
  const variableBlocks = generator === 'memory_write' && modal.variableBlocks === true;
  const preset = modal.preset ?? 'custom';
  const scene = preset === 'scene';
  const layout = modal.controlLayout ?? 'scene';
  const source = preset === 'sunwise_control';
  const draft = modal.sourceDraft ?? emptySourceDraft;
  const binding = source ? sourceBinding(draft) : undefined;
  const packetFormat = source ? preset : templateRequest(preset, generator, layout).packetFormat;
  useEffect(() => {
    // A source template depends on the five entered values. Fetch it once on submit.
    if (clone || source || modal.template) return;
    const request = templateRequest(preset, generator, layout);
    let active = true;
    void controller.api('tc.protocol.template', request, state.modelId).then(result => {
      if (!active) return;
      if (result.definition?.packet_format !== packetFormat || !Array.isArray(result.definition.parameters))
        throw new Error('协议模板读取失败。');
      const template = packetFormat === 'zlq' ? newZlqCommand(result.definition, generator, variableBlocks) : result.definition;
      controller.modal({ template });
    }).catch(error => { if (active) controller.patch({ error: String(error) }); });
    return () => { active = false; };
  }, [controller, state.modelId, modal.kind, generator, preset, layout, variableBlocks]);

  const selectPreset = (next: string) => {
    if (next === preset) return;
    const keepGenerator = next === 'zlq' || (next === 'tw2' && !isZlqGenerator(generator));
    const name = next === 'scene' && modal.name === '新协议' ? '动力学场景'
      : scene && modal.name === '动力学场景' ? '新协议' : modal.name;
    controller.modal({ preset: next, name, generatorType: keepGenerator ? generator : 'normal',
      variableBlocks: false, template: undefined });
  };
  const submit = async () => {
    if (clone) return controller.cloneCommand(modal.sourceCommandId, modal.commandId, modal.name, modal.copyIds);
    const identity = { command_id: modal.commandId, name: modal.name.trim(), category: modal.category ?? '未分类' };
    if (!source) return controller.createCommand({ ...modal.template, ...identity });
    if (!binding) return;
    return controller.work('创建主控源包', async id => {
      const request = templateRequest(preset, generator, layout, binding);
      const { definition } = await controller.api('tc.protocol.template', request, id);
      const current = controller.getSnapshot();
      if (current.modelId !== id || current.modal !== modal || current.protocolDraft !== state.protocolDraft) return;
      const saved = definition?.metadata?.sunwise_control;
      if (definition?.packet_format !== preset || !Array.isArray(definition.parameters)
          || !saved || Object.entries(binding).some(([key, value]) => saved[key] !== value))
        throw new Error('返回的主控源包参数不一致，未新增协议。');
      await controller.createCommand({ ...definition, ...identity });
    });
  };
  return <Frame title={clone ? '复制指令' : '新增协议'} controller={controller} footer={<>
    <Cancel controller={controller}/>
    <button className="vtc-primary" disabled={!!state.busy || !modal.commandId?.trim() || !modal.name?.trim() || (clone ? !!commandControl(copyIds).issue : source ? !binding : !modal.template)}
      onClick={() => void submit()}>加入当前协议库</button></>}>
    <fieldset className="vtc-new-definition" disabled={!!state.busy}>
      {!clone && <label>协议模板<select aria-label="协议模板" value={preset} onChange={e => selectPreset(e.target.value)}>
        {protocolPresets.map(([id, label]) => <option key={id} value={id}>{label}</option>)}
      </select></label>}
      <div className="vtc-form-grid vtc-new-identity">
        <label>指令 ID<input aria-label="新指令 ID" value={modal.commandId} onChange={e => controller.modal({ commandId: e.target.value })}/></label>
        <label>指令名称<input aria-label="新指令名称" value={modal.name ?? ''} onChange={e => controller.modal({ name: e.target.value })}/></label>
      </div>
      {copyIds && <>
        <p className="vtc-help">已带入原协议的主控帧头编号。仅修改副本，右侧显示实际 HEX 字节。</p>
        <ProtocolControlIds draft={copyIds} change={copyIds => controller.modal({ copyIds })}/>
      </>}
      {!clone && <>
        {source ? <SourcePacketFields draft={draft} change={sourceDraft => controller.modal({ sourceDraft })}/>
          : scene ? <label>坐标系<select aria-label="场景坐标系" value={layout} onChange={e =>
          controller.modal({ controlLayout: e.target.value, template: undefined })}>
          <option value="scene">标准</option><option value="scene_optional">允许不更新</option>
        </select></label> : <label>生成方式<select aria-label="新指令生成方式" value={generator} onChange={e => {
          const next = e.target.value;
          controller.modal({ generatorType: next, variableBlocks: false, template: undefined,
            preset: isZlqGenerator(next) ? 'zlq' : next !== 'normal' && preset === 'custom' ? 'tw2' : preset });
        }}>
          <option value="normal">普通指令</option><option value="parameter_injection">参数注入</option><option value="telemetry_replacement">遥测替换</option>
          <option value="memory_write">内存修改指令</option><option value="memory_dump">内存下卸指令</option>
        </select></label>}
        {generator === 'memory_write' && packetFormat === 'zlq' && <label>内存布局<select aria-label="内存修改布局" value={variableBlocks ? 'blocks' : 'cells'}
          onChange={e => controller.modal({ variableBlocks: e.target.value === 'blocks', template: undefined })}>
          <option value="cells">数据单元</option><option value="blocks">可变长度块</option>
        </select></label>}
        <label>分类<input list="vtc-category-options" value={modal.category ?? '未分类'} onChange={e => controller.modal({ category: e.target.value })}/>
          <datalist id="vtc-category-options">{state.protocolDraft?.categories.map(category => <option key={category}>{category}</option>)}</datalist>
        </label>
      </>}
    </fieldset>
  </Frame>;
}
