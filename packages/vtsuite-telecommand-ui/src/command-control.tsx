import React from 'react';

const fields = [['function_id', '功能号', 65535], ['interface_id', '接口号', 65535], ['unit_id', '部件号', 255]] as const;
type Key = typeof fields[number][0];
export type ControlDraft = Record<Key, string>;
export function controlDraft(control?: Record<string, unknown>): ControlDraft | undefined {
  if (!control) return;
  return { function_id: String(control.function_id ?? ''), interface_id: String(control.interface_id ?? ''),
    unit_id: String(control.unit_id ?? '') };
}

export function commandControl(draft?: ControlDraft) {
  if (!draft) return { control: undefined, issue: '' };
  for (const [key, name, max] of fields) {
    if (!/^\d+$/.test(draft[key]) || Number(draft[key]) > max)
      return { control: undefined, issue: name + '应为 0–' + max + ' 的整数。' };
  }
  return { issue: '', control: { function_id: Number(draft.function_id), interface_id: Number(draft.interface_id),
    unit_id: Number(draft.unit_id) } };
}

export function CommandControl({ draft, inherited, defaults, defaultsLabel, disabled, change }: {
  draft?: ControlDraft; inherited?: ControlDraft; defaults?: ControlDraft; defaultsLabel?: string; disabled?: boolean;
  change(value?: ControlDraft): void;
}) {
  const usingOriginal = inherited && fields.every(([key]) => inherited[key] === draft?.[key]);
  return <>
    {inherited ? <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
      <span>主控封装参数 · {usingOriginal ? '指令原值' : '本条覆盖'}</span>
      <button type="button" disabled={disabled || usingOriginal}
        onClick={() => change(inherited)}>恢复原值</button>
    </div> : <label className="vtc-checkbox"><input type="checkbox" checked={!!draft} disabled={disabled}
      onChange={e => change(e.target.checked ? defaults ?? controlDraft({}) : undefined)}/>指定本条主控封装参数</label>}
    {!draft && defaults && <div className="vtc-control-defaults">
      <span>{defaultsLabel ?? '沿用封装默认值'}</span>
      {fields.map(([key, name]) => <span key={key}>{name} <b>{defaults[key]}</b></span>)}
    </div>}
    {draft && <div className="vtc-form-grid" style={{ gridTemplateColumns: 'repeat(3,minmax(0,1fr))' }}>
      {fields.map(([key, name, max]) => <label key={key}>{name}
        <input aria-label={name} disabled={disabled} inputMode="numeric" value={draft[key]} placeholder={'0–' + max}
          onChange={e => change({ ...draft, [key]: e.target.value })}/>
      </label>)}
    </div>}
  </>;
}

const sourceNodes = ['VXWORK', 'VXWORKB', 'VXWORKBB', 'VXWORKC'] as const;
type SourceDraft = ControlDraft & { node: string; split_994: boolean };
export const emptySourceDraft: SourceDraft = { node: '', function_id: '', interface_id: '', unit_id: '', split_994: false };

export function sourceBinding(draft: SourceDraft) {
  const { control } = commandControl(draft);
  if (!control || !sourceNodes.some(node => node === draft.node) || typeof draft.split_994 !== 'boolean') return;
  return { ...control, node: draft.node, split_994: draft.split_994 };
}

export function SourcePacketFields({ draft, change }: { draft: SourceDraft; change(value: SourceDraft): void }) {
  const invalid = fields.find(([key, , max]) => draft[key] && (!/^\d+$/.test(draft[key]) || Number(draft[key]) > max));
  return <>
    <p className="vtc-help">源包只含业务字段。接口号是报文参数，发送接口和封装另选。</p>
    <div className="vtc-form-grid">
      <label>终端<select aria-label="主控终端" value={draft.node} required
        onChange={event => change({ ...draft, node: event.target.value })}>
        <option value="">请选择终端</option>
        {sourceNodes.map(node => <option key={node}>{node}</option>)}
      </select></label>
      {fields.map(([key, name, max]) => <label key={key}>{name}
        <input aria-label={name} inputMode="numeric" required placeholder={'0–' + max + '，十进制'} value={draft[key]}
          aria-invalid={invalid?.[0] === key} onChange={event => change({ ...draft, [key]: event.target.value })}/>
      </label>)}
    </div>
    {invalid && <div className="vtc-form-error" role="alert">{invalid[1]}应为 0–{invalid[2]} 的整数。</div>}
    <label className="vtc-checkbox"><input type="checkbox" checked={draft.split_994}
      onChange={event => change({ ...draft, split_994: event.target.checked })}/>按 994 字节分帧（封装有明确设置时以封装为准）</label>
  </>;
}
