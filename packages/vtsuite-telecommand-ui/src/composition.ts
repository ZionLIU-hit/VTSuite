import { createSearchMatcher } from '../../vtsuite-library/src/search/matcher.js';
import { displayCommandCode } from './bin-identity.js';
import { controlInitial } from './control-parameters.js';
import { fieldError, type CompositionDraft } from './composition-editor.js';

type Json = Record<string, any>;
export type CompositionSlot = {
  name: string; kind: '参数' | '预留' | 'BIN'; values: string[];
  sources?: { name: string; commandId: string }[];
};
export type CompositionField = {
  name: string; type: string; unit: string; remark: string;
  options: { label: string; value: string }[];
};
export type CompositionOptions = { totalLength?: number; unitId?: number };
export type SavedComposition = {
  name: string; resourceId: string; initial: CompositionSlot[]; options: CompositionOptions;
};
export interface CompositionProps {
  options?: CompositionOptions;
  loadCompositions?(): Promise<SavedComposition[]>;
  commandId: string;
  name: string;
  fields: CompositionField[];
  initial: CompositionSlot[];
  presets: CompositionSlot[];
  maxSlots: number;
  restored?: CompositionDraft;
  remember?(draft?: CompositionDraft): void;
  loadBins(): Promise<CompositionSlot[]>;
  preview(slots: CompositionSlot[], options?: CompositionOptions): Promise<{ hex: string; totalBytes: number; payloadHash: string; unitId?: number }>;
  save(slots: CompositionSlot[], name: string, expectedHash: string, options?: CompositionOptions, expectedUnitId?: number): Promise<{ name: string; resourceId: string }>;
  close(): void;
}
export const compositionBytes = 276;
export const maxCompositionSlots = Math.floor(65535 / compositionBytes);
const fieldCount = 38;

export function checkOptions(count: number, options: CompositionOptions) {
  const { totalLength, unitId } = options;
  if (totalLength !== undefined && (!Number.isInteger(totalLength) || totalLength < count * compositionBytes || totalLength > 65535))
    throw Error('总长度应为 ' + count * compositionBytes + ' 至 65535 的整数，不能截断场景。');
  if (unitId !== undefined && (!Number.isInteger(unitId) || unitId < 0 || unitId > 255))
    throw Error('部件号应为 0 至 255 的整数。');
  return { ...(totalLength !== undefined && { totalLength }), ...(unitId !== undefined && { unitId }) };
}

export function savedComposition(fields: CompositionField[], entry: Json): SavedComposition {
  if (!Array.isArray(entry.slots) || !entry.name || !entry.resourceId) throw Error('组合快照不完整。');
  const initial: CompositionSlot[] = entry.slots.map((values: unknown, index: number) => {
    if (values === null) return { kind:'预留', name:'预留位置', values:[] };
    if (!Array.isArray(values)) throw Error('组合快照的参数不完整。');
    return { kind:'参数', name:entry.slotNames?.[index] ?? '场景 ' + (index + 1), values:values.map(String) };
  });
  compositionValues(fields, initial);
  return { name:entry.name, resourceId:entry.resourceId, initial, options:checkOptions(initial.length, entry) };
}
export type Composition = {
  fields: CompositionField[];
  rawFields: Json[];
  initial: CompositionSlot[];
  templateKey: string;
  signature: string;
};

function canonical(_key: string, v: any) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return v;
  return Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]]));
}
function fieldLayout(field: Json, name: string) {
  const { metadata, default_value, output_value, ...definition } = field;
  const { xlsx_initial_value, ...layout } = metadata ?? {};
  return { ...definition, name, metadata: layout } as Json;
}

// Only this known extension of the two coordinate selectors shares a template.
// Actual compatibility for inserting snapshots includes the full enumerations.
function sharedLayout(field: Json, i: number) {
  if ((i !== 2 && i !== 3) || field.input_options?.length !== 3) return field;
  const optional = (entry: Json) => entry?.label === '不更新' && String(entry.value) === '0';
  if (!optional(field.input_options[0])) return field;
  const common: Json = { ...field, input_options: field.input_options.slice(1) };
  if (Array.isArray(field.enum_entries) && optional(field.enum_entries[0])) common.enum_entries = field.enum_entries.slice(1);
  if (String(field.enum?.['不更新']) === '0') {
    common.enum = { ...field.enum };
    delete common.enum['不更新'];
  }
  return common;
}

function inspect(command: Json): Composition | undefined {
  const { command_id, name, category, description, parameters, metadata, target_type, send_interface_profile, ...format } = command;
  const binding = metadata?.sunwise_control;
  const customScene = command.packet_format === 'custom' && metadata?.scene_template === true &&
    !command.format?.fixed_length && !command.command_packet_template?.compiled_format?.fixed_length;
  if (command.enabled === false || command.binary_passthrough || (!customScene && command.packet_format !== 'sunwise_control') || command.generator_type !== 'normal' ||
      metadata?.sunwise_payload_size != null ||
      binding?.node !== 'VXWORK' || binding.function_id !== 221 || binding.interface_id !== 91 ||
      binding.split_994 !== true || !Number.isInteger(binding.unit_id) || binding.unit_id < 1 ||
      binding.unit_id > maxCompositionSlots || !Array.isArray(parameters)) return;
  const { sunwise_source, sunwise_aliases, default_interface_id, sunwise_control, ...rest } = metadata;
  if (customScene) {
    // Use the common scene layout when matching existing presets and snapshots.
    delete rest.scene_template;
    format.packet_format = 'sunwise_control';
    const template = format.command_packet_template;
    if (template) format.command_packet_template = { ...template, template_id: 'legacy_dynamics', name: '旧动力学遥控兼容模板',
      compiled_format: { ...template.compiled_format, packet_format: 'sunwise_control', checksum_bytes: 4 } };
    if (format.format) format.format = { ...format.format, packet_format: 'sunwise_control', checksum_bytes: 4 };
  }
  const { unit_id, ...route } = binding;
  const initial: CompositionSlot[] = [], layout: Json[] = [], rawFields: Json[] = [];
  let offset = 0;
  for (let i = 0; i < parameters.length;) {
    const first = parameters[i];
    if (first?.input_mode === 'fixed') {
      const hex = String(first.fixed_value ?? '').replace(/\s/g, '');
      const count = hex.length / (2 * compositionBytes);
      if (initial.at(-1)?.kind === '预留' || !Number.isInteger(count) || count < 1 || count + initial.length > unit_id ||
          !/^0+$/.test(hex) || first.input_type !== '原码' || first.fixed_value !== hex ||
          first.byte_order !== 'big' || first.type !== 'raw' || first.metadata != null ||
          first.input_options?.length || first.bit_items?.length || first.enum_entries?.length ||
          first.name !== '保留字节 ' + offset + '–' + (offset + hex.length / 2 - 1)) return;
      for (let z = 0; z < count; z++) initial.push({ name: '预留', kind: '预留', values: [] });
      offset += count * compositionBytes;
      i++;
      continue;
    }
    const leading = !rawFields.length;
    const values: string[] = [];
    for (let j = 0; j < fieldCount; j++) {
      const field = parameters[i++];
      if (field?.input_mode !== 'parameter' || field?.byte_order !== 'little' ||
          field.input_type !== (j < 7 ? 'sint32' : 'float64') || !field.name ||
          field.output_type !== field.input_type + 'Inv' ||
          field.metadata?.sunwise_byte_offset != null || controlInitial(field) == null ||
          (field.input_options != null && !Array.isArray(field.input_options))) return;
      if (leading) {
        if ((j === 0 && field.name !== '场景编号') ||
            (j === 2 && field.name !== '注入四元数坐标系选择') ||
            (j === 3 && field.name !== '注入角速度坐标系选择')) return;
        rawFields.push(field);
        layout.push(fieldLayout(field, field.name));
      } else {
        const base = layout[j];
        if (field.name !== base.name + '（字节 ' + offset + '）' ||
            !equalLayout(base, fieldLayout(field, base.name))) return;
      }
      values.push(String(controlInitial(field)));
      offset += j < 7 ? 4 : 8;
    }
    const suffix = unit_id > 1 ? ' · 第 ' + (initial.length + 1) + ' 槽' : '';
    initial.push({ name: String(name || command_id) + suffix, kind: '参数', values });
  }
  if (!rawFields.length || initial.length !== unit_id) return;
  const fields = rawFields.map(field => ({
    name: field.name, type: field.input_type, unit: String(field.unit ?? ''), remark: String(field.remark || field.description || ''),
    options: (field.input_options ?? []).map((o: Json) => ({ label: String(o.label), value: String(o.value) })),
  }));
  const signature = JSON.stringify([format, route, rest, layout], canonical);
  const templateKey = JSON.stringify([format, route, rest, layout.map(sharedLayout)], canonical);
  return { fields, rawFields, initial, signature, templateKey };
}

// Compare repeated blocks without serializing thousands of parameter objects.
function equalLayout(a: any, b: any): boolean {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) !== Array.isArray(b)) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every(k => Object.hasOwn(b, k) && equalLayout(a[k], b[k]));
}

export function parseComposition(command?: Json): Composition | undefined {
  return command && inspect(command);
}

// Use current inputs for the starting copy only. The preset picker always
// offers original values and never writes back a modified copy to a template.
export function compositionInputs(command: Json, parsed: Composition, values: Json): CompositionSlot[] {
  const fields = command.parameters.filter((f: Json) => f.input_mode !== 'fixed');
  let index = 0;
  return parsed.initial.map(slot => ({ ...slot, values: slot.values.map(initial => {
    const key = fields[index++].name;
    return Object.hasOwn(values, key) ? String(values[key] ?? '') : initial;
  }) }));
}

export function compositionPresets(commands: Json[], parsed: Composition): CompositionSlot[] {
  // This is only a picker projection. Never collapse original commands,
  // duplicate slots in the working sequence, or values in different profiles.
  const unique = new Map<string, CompositionSlot>();
  for (const command of commands) {
    const candidate = parseComposition(command);
    if (candidate?.signature !== parsed.signature) continue;
    for (const slot of candidate.initial) {
      if (slot.kind === '预留') continue;
      const key = JSON.stringify(slot.values), source = { name: slot.name, commandId: command.command_id };
      const prior = unique.get(key);
      if (prior) prior.sources!.push(source);
      else unique.set(key, { ...slot, sources: [source] });
    }
  }
  return [...unique.values()];
}

export function filterCompositionSources(choices: CompositionSlot[], query: string) {
  if (!query.trim()) return choices;
  const matches = createSearchMatcher(query);
  return choices.filter(slot => matches([slot.name, slot.values[0],
    ...(slot.sources ?? []).flatMap(({ name, commandId }) => [
      name, commandId, displayCommandCode(commandId, true), displayCommandCode(commandId, true, false),
    ])]));
}

export function compositionValues(fields: CompositionField[], slots: CompositionSlot[]): (string[] | null)[] {
  if (!slots.length || slots.length > maxCompositionSlots || slots.every(slot => slot.kind === '预留'))
    throw Error('请至少保留一个有效场景，共计最多 ' + maxCompositionSlots + ' 槽。');
  return slots.map((slot, i) => {
    if (slot.kind === '预留') return null;
    if (slot.values.length !== fieldCount || fields.length !== fieldCount) throw Error('场景字段数不匹配。');
    return slot.values.map((raw, j) => {
      const error = String(raw).trim().length > 128 ? '数值过长' : fieldError(fields[j], raw);
      if (error) throw Error('第 ' + (i + 1) + ' 槽 · ' + fields[j].name + '，' + error + '。');
      return String(raw).trim();
    });
  });
}
