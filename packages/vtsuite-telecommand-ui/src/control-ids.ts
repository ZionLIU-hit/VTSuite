export const fields = [['function_id', '功能号', 65535], ['interface_id', '接口号', 65535], ['unit_id', '部件号', 255]] as const;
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


export function controlHex(value: number, width: 1 | 2) {
  const byte = (n: number) => (n & 255).toString(16).padStart(2, '0').toUpperCase();
  return width === 1 ? byte(value) : byte(value) + ' ' + byte(value >> 8);
}

// Keep routing, splitting and any additional import metadata independent of
// the IDs. Changes must never become editable payload bytes.
export function withControlIds(metadata: Record<string, any>, draft: ControlDraft) {
  const { control, issue } = commandControl(draft);
  if (!control) throw new Error(issue);
  if (!metadata?.sunwise_control) throw new Error('当前指令没有主控编号。');
  return { ...metadata, sunwise_control: { ...metadata.sunwise_control, ...control } };
}
