import { useEffect } from 'react';
import type { LibraryController } from '../../vtsuite-library-ui/src/client.js';
import { pickDesktopFile } from '../../vtsuite-library-ui/src/pickers.js';
import { TelecommandController } from './controller.js';
import { useTc, valueText, DATA_TYPES } from './components.js';
import { Frame, Cancel, type ModalProps as Props } from './modal-frame.js';
import { SimpleModal } from './simple-modals.js';
import { RegisteredResourcePicker } from './registered-resource-picker.js';
import { SaveBinModal } from './save-bin-modal.js';
export function Modals(props: Props) {
  const state = useTc(props.controller), modal = state.modal; if (!modal) return null;
  if (modal.kind === 'resource') return <RegisteredResourcePicker {...props}/>;
  if (modal.kind === 'save-bin') return <SaveBinModal {...props}/>;
  if (modal.kind === 'field') return <FieldSettings {...props}/>;
  if (modal.kind === 'bin-settings') return <BinSettings {...props}/>;
  if (modal.kind === 'new-protocol' || modal.kind === 'command-new' || modal.kind === 'command-clone') return <NewDefinition {...props}/>;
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
function NewDefinition({ controller, library }: Props) {
  const state = useTc(controller), modal = state.modal!, newFile = modal.kind === 'new-protocol', clone = modal.kind === 'command-clone';
  const directories = library.getSnapshot().sources.filter(s => s.modelId === state.modelId && s.type === 'directory' && (!s.resourceKind || s.resourceKind === 'unspecified' || s.resourceKind === 'tc_protocol'));
  const sourceId = modal.sourceId ?? directories.find(s => s.category === '协议与配置')?.id ?? directories[0]?.id ?? '';
  useEffect(() => {
    if (newFile || clone || modal.template) return;
    void controller.api('tc.protocol.template', { generatorType: modal.generatorType ?? 'normal' }).then(result => controller.modal({ template: result.definition })).catch(error => controller.patch({ error: String(error) }));
  }, [modal.kind, modal.generatorType]);
  const submit = async () => {
    if (newFile) {
      const name = String(modal.name ?? '').trim();
      if (!sourceId || !name || /[\\/]/.test(name) || name.includes('..')) return controller.patch({ error: '请使用当前型号允许目录中的单个 JSON 文件名。' });
      await controller.createEmptyProtocol(sourceId, /\.json$/i.test(name) ? name : name + '.json');
      controller.patch({ modal: null });
      return;
    }
    if (clone) {
      await controller.cloneCommand(modal.sourceCommandId, modal.commandId, modal.name);
      controller.patch({ modal: null });
      return;
    }
    const definition = { ...modal.template, command_id: modal.commandId, name: modal.name, category: modal.category ?? '未分类' };
    await controller.createCommand(definition);
    controller.patch({ modal: null });
  };
  return <Frame title={newFile ? '新建协议库' : clone ? '复制指令' : '新建指令'} controller={controller} footer={<><Cancel controller={controller}/><button className="vtc-primary" disabled={!!state.busy || (newFile ? !sourceId || !modal.name : !modal.commandId || !modal.name || !clone && !modal.template)} onClick={() => void submit()}>{newFile ? '创建空协议库' : clone ? '加入当前协议库' : '加入当前协议库'}</button></>}>
    {newFile ? <><label>目标登记目录<select aria-label="协议库目标目录" value={sourceId} onChange={e => controller.modal({ sourceId: e.target.value })}>{!directories.length && <option value="">请先在型号库登记目录</option>}{directories.map(s => <option key={s.id} value={s.id}>{s.displayName || s.absolutePath}</option>)}</select></label><label>协议库文件名<input aria-label="协议库文件名" value={modal.name} onChange={e => controller.modal({ name: e.target.value })}/></label><p className="vtc-help">将创建一个可保存空指令集合的 JSON 协议库。创建后从协议资源树添加指令。</p></> : <><label>指令 ID<input aria-label="新指令 ID" value={modal.commandId} onChange={e => controller.modal({ commandId: e.target.value })}/></label><label>指令名称<input aria-label="新指令名称" value={modal.name ?? ''} onChange={e => controller.modal({ name: e.target.value })}/></label>{!clone && <><label>生成方式<select value={modal.generatorType ?? 'normal'} onChange={e => controller.modal({ generatorType: e.target.value, template: undefined })}><option value="normal">普通指令</option><option value="memory_write">内存修改指令</option><option value="memory_dump">内存下卸指令</option></select></label><label>分类<input list="vtc-category-options" value={modal.category ?? '未分类'} onChange={e => controller.modal({ category: e.target.value })}/><datalist id="vtc-category-options">{state.protocolDraft?.categories.map(category => <option key={category}>{category}</option>)}</datalist></label><p className="vtc-help">指令会加入当前 JSON 协议库草稿；保存协议库后写入文件。</p></>}</>}
  </Frame>;
}function FieldSettings({ controller }: Props) {
  const state = useTc(controller), modal = state.modal!, field = modal.field as Record<string, any>;
  const set = (patch: Record<string, any>) => controller.modal({ field: { ...field, ...patch } });
  const numeric = (key: string, text: string) => controller.modal({ numericInputs: { ...modal.numericInputs, [key]: text } });
  const numericText = (key: string, fallback: string | number = '') => modal.numericInputs?.[key] ?? field[key] ?? fallback;
  const options: any[] = field.input_options ?? [], bits: any[] = field.bit_items ?? [];
  const save = () => { const saved = { ...field }; for (const [key, text] of Object.entries(modal.numericInputs ?? {})) { if (String(text).trim() === '') delete saved[key]; else { const value = Number(text); if (!Number.isFinite(value)) return controller.patch({ error: `字段 ${field.name} 的 ${key} 需要有效数字。` }); saved[key] = value; } } const original = controller.currentField({ index: modal.index, fieldId: state.fields.find(row => row.index === modal.index)?.fieldId ?? '', field }); controller.editField(modal.index, saved); for (const key of Object.keys(original)) if (!(key in saved)) controller.clearFieldProperty(modal.index, key); controller.patch({ modal: null }); };
  return <Frame title={`字段设置：${field.name}`} controller={controller} wide footer={<><Cancel controller={controller}/><button className="vtc-primary" onClick={save}>应用到草稿</button></>}><div className="vtc-form-grid"><label>字段名称<input value={field.name} onChange={e => set({ name: e.target.value })}/></label><label>输入类型<select value={field.input_type} onChange={e => set({ input_type: e.target.value })}>{DATA_TYPES.map(t => <option key={t}>{t}</option>)}</select></label><label>输入方式<select value={field.input_mode ?? 'parameter'} onChange={e => set({ input_mode: e.target.value })}><option value="parameter">参数</option><option value="fixed">协议常量</option><option value="raw">原码</option></select></label><label>字节序<select value={field.byte_order ?? 'big'} onChange={e => set({ byte_order: e.target.value })}><option value="big">大端</option><option value="little">小端</option></select></label><label>单位<input value={field.unit ?? ''} onChange={e => set({ unit: e.target.value })}/></label><label>输出类型<input value={field.output_type ?? ''} onChange={e => set({ output_type: e.target.value })}/></label><label>最小值<input value={numericText('min')} onChange={e => numeric('min', e.target.value)}/></label><label>最大值<input value={numericText('max')} onChange={e => numeric('max', e.target.value)}/></label>{field.input_mode === 'fixed' && <label>固定值<input value={valueText(field.fixed_value)} onChange={e => set({ fixed_value: e.target.value })}/></label>}<label>比例<input value={numericText('scale', 1)} onChange={e => numeric('scale', e.target.value)}/></label><label>偏移<input value={numericText('offset', 0)} onChange={e => numeric('offset', e.target.value)}/></label><label>内存字段角色<select value={field.memory_role ?? 'none'} onChange={e => set({ memory_role: e.target.value })}>{['none','write_count','write_address','write_data','dump_address','dump_length'].map(role => <option key={role}>{role}</option>)}</select></label><label className="vtc-checkbox"><input type="checkbox" checked={field.required !== false} onChange={e => set({ required: e.target.checked })}/>必填参数</label><label>说明<input value={field.remark ?? ''} onChange={e => set({ remark: e.target.value })}/></label></div>
    <details open={!!options.length}><summary>枚举与候选值</summary><table className="vtc-form-table"><thead><tr><th>名称</th><th>业务值 / HEX</th><th/></tr></thead><tbody>{options.map((option, i) => <tr key={i}><td><input value={option.label ?? ''} onChange={e => set({ input_options: options.map((o, n) => n === i ? { ...o, label: e.target.value } : o) })}/></td><td><input value={valueText(option.value)} onChange={e => set({ input_options: options.map((o, n) => n === i ? { ...o, value: e.target.value } : o) })}/></td><td><button onClick={() => set({ input_options: options.filter((_, n) => n !== i) })}>删除</button></td></tr>)}</tbody></table><button onClick={() => set({ input_options: [...options, { label: '新选项', value: '0' }] })}>添加枚举</button></details>
    <details open={!!bits.length}><summary>位域</summary><p className="vtc-help">位偏移与位宽由核心校验；此处只编辑字段定义。</p><table className="vtc-form-table"><thead><tr><th>位段名称</th><th>高位</th><th>低位</th><th>候选值</th><th/></tr></thead><tbody>{bits.map((bit, i) => <tr key={i}><td><input value={bit.name ?? ''} onChange={e => set({ bit_items: bits.map((b, n) => n === i ? { ...b, name: e.target.value } : b) })}/></td><td><input type="number" value={bit.high_bit ?? 0} onChange={e => set({ bit_items: bits.map((b, n) => n === i ? { ...b, high_bit: Number(e.target.value) } : b) })}/></td><td><input type="number" value={bit.low_bit ?? 0} onChange={e => set({ bit_items: bits.map((b, n) => n === i ? { ...b, low_bit: Number(e.target.value) } : b) })}/></td><td><details><summary>{bit.candidate_values?.length ?? 0} 项</summary>{(bit.candidate_values ?? []).map((candidate: any, j: number) => <div className="vtc-path-input" key={j}><input aria-label={`位段 ${i + 1} 候选名称 ${j + 1}`} value={candidate.label ?? ''} onChange={e => set({ bit_items: bits.map((b, n) => n === i ? { ...b, candidate_values: b.candidate_values.map((v: any, k: number) => k === j ? { ...v, label: e.target.value } : v) } : b) })}/><input aria-label={`位段 ${i + 1} 候选值 ${j + 1}`} value={valueText(candidate.value)} onChange={e => set({ bit_items: bits.map((b, n) => n === i ? { ...b, candidate_values: b.candidate_values.map((v: any, k: number) => k === j ? { ...v, value: e.target.value } : v) } : b) })}/><button onClick={() => set({ bit_items: bits.map((b, n) => n === i ? { ...b, candidate_values: b.candidate_values.filter((_: any, k: number) => k !== j) } : b) })}>×</button></div>)}<button onClick={() => set({ bit_items: bits.map((b, n) => n === i ? { ...b, candidate_values: [...(b.candidate_values ?? []), { label: '新选项', value: '0' }] } : b) })}>添加候选值</button></details></td><td><button onClick={() => set({ bit_items: bits.filter((_, n) => n !== i) })}>删除</button></td></tr>)}</tbody></table><button onClick={() => set({ bit_items: [...bits, { name: '新位段', high_bit: 0, low_bit: 0 }] })}>添加位段</button></details>
    {['校验和', '自动长度'].includes(field.input_type) && <fieldset><legend>{field.input_type}规则</legend>{(() => { const key = field.input_type === '校验和' ? 'checksum' : 'computed_length', rule = field[key] ?? {}; const update = (patch: any) => set({ [key]: { ...rule, ...patch } }); return <div className="vtc-form-grid">{key === 'checksum' && <label>算法<select value={rule.algorithm ?? 'sum'} onChange={e => update({ algorithm: e.target.value })}><option value="sum">sum</option></select></label>}<label>起始字段<input list="vtc-field-names" value={rule.start_field ?? ''} onChange={e => update({ start_field: e.target.value })}/></label><label>结束字段<input list="vtc-field-names" value={rule.end_field ?? ''} onChange={e => update({ end_field: e.target.value })}/></label><label>结果类型<select value={rule.result_type ?? 'uint16'} onChange={e => update({ result_type: e.target.value })}><option>uint8</option><option>uint16</option>{key === 'computed_length' && <option>uint32</option>}</select></label><label>结果字节序<select value={rule.byte_order ?? 'big'} onChange={e => update({ byte_order: e.target.value })}><option value="big">大端</option><option value="little">小端</option></select></label><datalist id="vtc-field-names">{modal.fieldNames?.map((name: string) => <option key={name}>{name}</option>)}</datalist></div>; })()}</fieldset>}
  </Frame>;
}
