import { compileInjection, injectionName, type ParameterItem } from '../../vtsuite-telecommand-ui/src/parameter-table.js';
import { compileReplacement, replacementName, type ReplacementRow } from '../../vtsuite-telecommand-ui/src/telemetry-replacement.js';
import type { Json, Payload, Step } from './model.js';

export type SpecialCommand =
  | { kind: 'parameter_injection'; revision: string; items: ParameterItem[] }
  | { kind: 'telemetry_replacement'; rows: ReplacementRow[] };
export type SpecialKind = SpecialCommand['kind'];
export function emptySpecial(kind: SpecialKind): SpecialCommand {
  return kind === 'parameter_injection' ? { kind, revision: '', items: [] } : { kind, rows: [] };
}
export function specialKey(kind: SpecialKind) {
  return kind === 'parameter_injection' ? injectionName : replacementName;
}

// Clear the encoded value on incomplete edits to prevent replay of a previous value.
export function specialPatch(parameters: Json, special_command: SpecialCommand) {
  const hex = special_command.kind === 'parameter_injection'
    ? compileInjection(special_command.items).hex : compileReplacement(special_command.rows).hex;
  return { special_command, parameters: { ...parameters, [specialKey(special_command.kind)]: hex } };
}
export function validSpecial(value: unknown): value is SpecialCommand {
  const data = value as SpecialCommand | undefined;
  if (data?.kind === 'parameter_injection') return typeof data.revision === 'string' && Array.isArray(data.items)
    && data.items.every(item => typeof item?.value === 'string' && typeof item.field?.code === 'string'
      && typeof item.field.type === 'string' && typeof item.field.name === 'string' && Array.isArray(item.field.options)
      && item.field.options.every(option => typeof option?.value === 'string' && typeof option.label === 'string'));
  return data?.kind === 'telemetry_replacement' && Array.isArray(data.rows) &&
    data.rows.every(row => typeof row?.address === 'string' && typeof row.length === 'string' && typeof row.offset === 'string');
}
export function specialMatches(data: SpecialCommand, parameters: Json) {
  const key = specialKey(data.kind);
  return specialPatch({}, data).parameters[key] === (parameters[key] ?? '');
}
export function fromSpecialSnapshot(value: unknown, parameters: Json): SpecialCommand {
  const snapshot = structuredClone(value) as Json;
  const data = snapshot.items && !snapshot.rows
    ? { kind: 'parameter_injection', items: snapshot.items, revision: snapshot.revision }
    : { kind: 'telemetry_replacement', rows: snapshot.rows };
  if ((snapshot.items && snapshot.rows) || !validSpecial(data) || !parameters[specialKey(data.kind)] || !specialMatches(data, parameters))
    throw new Error('待发项的专用参数与指令码字不一致，请重新生成。');
  return data;
}

export function specialDetails(payload: Payload) {
  const data = payload.special_command;
  if (!validSpecial(data) || !specialMatches(data, payload.parameters ?? {})) return;
  const label = data.kind === 'parameter_injection' ? '参数注入' : '遥测替换';
  const key = specialKey(data.kind);
  if (!payload.parameters?.[key]) return;
  if (data.kind === 'parameter_injection') {
    return { label, key, rows: data.items.map(({ field, value }) => {
      const meaning = field.options.find(option => option.value === value)?.label;
      return { name: field.code + ' ' + field.name, value: [meaning ? meaning + ' (' + value + ')' : value, field.unit].filter(Boolean).join(' ') };
    }) };
  }
  const { parts } = compileReplacement(data.rows);
  return { label, key, rows: data.rows.map((row, index) => ({
    name: '#' + (index + 1) + ' 0x' + row.address.trim().replace(/^0x/i, ''),
    value: row.length + ' 字节 · 包 4 偏移 ' + parts[index].offset + (parts[index].automatic ? '（自动）' : ''),
  })) };
}

export function checkSpecialCommands(steps: Step[]) {
  const inspect = (payload: Payload | undefined, location: string) => {
    const data = payload?.special_command;
    if (data && (!validSpecial(data) || !specialMatches(data, payload.parameters ?? {})))
      throw new Error(location + '专用参数与码字不一致，请重新编制。');
  };
  steps.forEach((step, index) => {
    const label = '第 ' + (index + 1) + ' 步';
    inspect(step.payload, label);
    step.payload?.conditional_branches?.forEach((branch, i) => inspect(branch.payload, label + '第 ' + (i + 1) + ' 个分支'));
  });
}
