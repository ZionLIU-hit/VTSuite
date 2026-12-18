import { controlInitial, controlInputValue } from './control-parameters.js';
import { checkOptions, compositionValues, type Composition, type CompositionSlot } from './composition.js';

type Json = Record<string, any>;
export interface CatalogInstance {
  command_id: string;
  name: string;
  category: string;
  resourceId: string;
  hash: string;
  control: Json;
  values?: Json[];
  totalLength?: number;
  unitId?: number;
  scene_slots?: (string | null)[];
}
export interface InstanceCatalog {
  instances: CatalogInstance[];
  snapshots: Record<string, { enum_profile: number; values: Json[] }>;
  profiles: Json[][];
}

export function sameControl(a: Json, b: Json, slots = a?.unit_id) {
  return !!a && !!b && a.node === b.node && a.function_id === b.function_id &&
    a.interface_id === b.interface_id && slots === b.unit_id && !!a.split_994 === !!b.split_994;
}

export function instanceParameters(template: Json, instance: CatalogInstance) {
  const fields: Json[] = template.parameters;
  const values = instance.values;
  if (!values || fields.length !== values.length || !sameControl(template.metadata.sunwise_control, instance.control))
    throw Error('指令字段或接口与模板不匹配。');
  return Object.fromEntries(fields.flatMap((field, i) => {
    if (field.input_mode === 'fixed') return [];
    const value = controlInitial({ ...values[i], metadata:values[i] });
    if (value == null) throw Error('缺少实例参数 ' + field.name);
    return [[field.name, controlInputValue(field, value)]];
  }));
}

// Preserve the source profile, repeated slots and reserved positions. Only
// compatible individual slots are deduplicated in the composition picker.
export function instanceScene(parsed: Composition, catalog: InstanceCatalog, chosen: CatalogInstance) {
  const first = chosen.scene_slots?.find(ref => ref !== null);
  const profile = first && catalog.snapshots[first]?.enum_profile;
  if (typeof profile !== 'number' || !catalog.profiles[profile]) throw Error('缺少场景枚举配置。');
  const fields = parsed.fields.map((field, i) => {
    if (i !== 2 && i !== 3) return field;
    const options = catalog.profiles[profile][i-2]?.input_options;
    if (!Array.isArray(options) || !options.length || options.some(o => !field.options.some(x =>
      x.value === String(o.value) && x.label === o.label))) throw Error('场景枚举与模板不匹配。');
    return { ...field, options: options.map(o => ({label:String(o.label), value:String(o.value)})) };
  });
  const unique = new Map<string, CompositionSlot>();
  let initial: CompositionSlot[] = [];
  for (const item of catalog.instances) {
    const refs = item.scene_slots;
    if (!refs || refs.some(ref => ref !== null && catalog.snapshots[ref]?.enum_profile !== profile)) continue;
    const slots = refs.map((ref, i): CompositionSlot => {
      if (ref === null) return {kind:'预留', name:'预留', values:[]};
      const name = item.name + (refs.length > 1 ? ' · 第 ' + (i+1) + ' 槽' : '');
      const values = catalog.snapshots[ref].values.map(v => String(controlInitial({...v,metadata:v}) ?? ''));
      const key = JSON.stringify(values), source = {name,commandId:item.command_id};
      const slot: CompositionSlot = { name, kind:'参数', values };
      const prior = unique.get(key);
      if (prior) prior.sources!.push(source);
      else unique.set(key, {...slot,sources:[source]});
      return slot;
    });
    if (item.command_id === chosen.command_id) initial = slots;
  }
  compositionValues(fields, initial);
  return {fields, initial, options:checkOptions(initial.length, chosen), presets:[...unique.values()]};
}

export function checkInstanceBin(item: CatalogInstance, result: Json) {
  const meta = result.metadata;
  if (result.resourceId !== item.resourceId || result.payloadHash !== item.hash ||
      meta?.sourceCommandId !== item.command_id || meta.category !== item.category ||
      meta.commandName !== item.name || meta.editRevision || !sameControl(item.control, meta.vtcControl))
    throw Error('指令已修改或绑定有变化，不能套用原始参数。');
}
