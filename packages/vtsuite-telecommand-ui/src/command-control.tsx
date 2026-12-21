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
