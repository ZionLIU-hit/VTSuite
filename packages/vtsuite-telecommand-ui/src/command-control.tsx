import React from 'react';

import { commandControl, controlDraft, controlHex, fields, type ControlDraft } from './control-ids.js';
export { commandControl, controlDraft, type ControlDraft } from './control-ids.js';

// Only the two 16-bit IDs are little-endian. The unit is a single byte.
export function ControlHeader({ draft }: { draft?: ControlDraft }) {
  const { control } = commandControl(draft);
  if (!control) return null;
  return <div className="vtc-control-defaults" title="主控封装的第 21–25 字节。功能号和接口号按小端写入，部件号占 1 字节。">
    <span>主控帧头 HEX</span>
    <span>功能号 <b>{controlHex(control.function_id, 2)}</b></span>
    <span>接口号 <b>{controlHex(control.interface_id, 2)}</b></span>
    <span>部件号 <b>{controlHex(control.unit_id, 1)}</b></span>
  </div>;
}

export function ProtocolControlIds({ draft, change, disabled }: {
  draft: ControlDraft; change(next: ControlDraft): void; disabled?: boolean;
}) {
  const { issue } = commandControl(draft);
  return <div className="vtc-protocol-ids" role="group" aria-label="主控帧头编号">
    {fields.map(([key, name, max]) => {
      const raw = draft[key], valid = /^\d+$/.test(raw) && Number(raw) <= max;
      return <label key={key} title={key === 'interface_id' ? '报文接口号，与网络端口分开设置' : name + '（十进制）'}>
        <span>{name}</span>
        <input aria-label={name} inputMode="numeric" required aria-invalid={!valid} disabled={disabled}
          placeholder={'0–' + max} value={raw} onChange={e => change({ ...draft, [key]: e.target.value })}/>
        <code aria-label={name + ' HEX'}>{valid ? controlHex(Number(raw), max === 255 ? 1 : 2) : '—'}</code>
      </label>;
    })}
    {issue && <div className="vtc-form-error" role="alert">{issue}</div>}
  </div>;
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
    <ControlHeader draft={draft ?? defaults}/>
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
    <p className="vtc-help">源包只填业务数据。主控封装会写入以下三项编号，接口号与网络端口分开设置。</p>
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
    <ControlHeader draft={draft}/>
    {invalid && <div className="vtc-form-error" role="alert">{invalid[1]}应为 0–{invalid[2]} 的整数。</div>}
    <label className="vtc-checkbox"><input type="checkbox" checked={draft.split_994}
      onChange={event => change({ ...draft, split_994: event.target.checked })}/>按 994 字节分帧（封装有明确设置时以封装为准）</label>
  </>;
}
