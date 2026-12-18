import type { CompositionField, CompositionSlot, CompositionOptions, SavedComposition } from './composition.js';

export type CompositionDraft = {
  single: CompositionSlot;
  items: CompositionSlot[];
  position: number;
  combo: boolean;
  totalLength?: string;
  unitId?: string;
  sourceName?: string;
};
export type CompositionEdit =
  | { type: 'insert'; value: CompositionSlot }
  | { type: 'layout'; field: 'totalLength' | 'unitId'; value?: string }
  | { type: 'open'; source: SavedComposition }
  | { type: 'join' | 'copy' | 'remove' }
  | { type: 'move'; from: number; to: number }
  | { type: 'mode'; combo: boolean }
  | { type: 'name'; value: string }
  | { type: 'value'; index: number; value: string };

const clone = (slot: CompositionSlot) => ({ ...slot, values: [...slot.values] });
export const currentSlot = (d: CompositionDraft) => d.combo ? d.items[d.position] : d.single;

export function createComposition(initial: CompositionSlot[], options: CompositionOptions = {}): CompositionDraft {
  const position = initial.findIndex(slot => slot.kind !== '预留');
  if (position < 0) throw Error('找不到可编辑的场景。');
  const combo = initial.length > 1 || options.totalLength !== undefined || options.unitId !== undefined;
  return {
    totalLength: options.totalLength?.toString(), unitId: options.unitId?.toString(),
    single: clone(initial[position]), combo,
    items: combo ? initial.map(clone) : [], position,
  };
}

// Every revision is immutable. Keeping a previous revision is enough for undo
// without copying hundreds of fields on each keystroke.
export function editComposition(d: CompositionDraft, change: CompositionEdit, max: number): CompositionDraft {
  const slot = currentSlot(d);
  const insert = (item: CompositionSlot, index: number) => {
    if (d.items.length >= max) return d;
    const items = [...d.items];
    items.splice(index, 0, clone(item));
    return { ...d, items, position: index, combo: true };
  };
  switch (change.type) {
    case 'layout': return { ...d, [change.field]: change.value };
    case 'open': {
      const source = change.source;
      const next = createComposition(source.initial, source.options);
      return { ...next, combo:true, items:source.initial.map(clone), single:d.single, sourceName:source.name };
    }
    case 'insert': return insert(change.value, d.items.length ? d.position + 1 : 0);
    case 'join': return insert(d.single, d.items.length);
    case 'mode': return change.combo && !d.items.length ? insert(d.single, 0) : { ...d, combo: change.combo };
    case 'copy': return insert({ ...slot, name: slot.kind === '预留' ? slot.name : slot.name + ' 副本' }, d.position + 1);
    case 'remove': {
      if (d.items.length <= 1) return d;
      const items = d.items.filter((_, i) => i !== d.position);
      return { ...d, items, position: Math.min(d.position, items.length - 1) };
    }
    case 'move': {
      if (!d.items[change.from] || !d.items[change.to] || change.from === change.to) return d;
      const items = [...d.items];
      items.splice(change.to, 0, items.splice(change.from, 1)[0]);
      return { ...d, items, position: change.to };
    }
    case 'name':
    case 'value': {
      if (slot.kind === '预留') return d;
      const next = change.type === 'name' ? { ...slot, name: change.value } :
        { ...slot, values: slot.values.map((value, index) => change.index === index ? change.value : value) };
      if (!d.combo) return { ...d, single: next };
      const items = [...d.items];
      items[d.position] = next;
      return { ...d, items };
    }
  }
}

export function fieldError(field: CompositionField, value: string) {
  const v = String(value ?? '').trim();
  if (!v) return '请填写参数';
  if (field.options.length && !field.options.some(o => String(o.value) === v)) return '请选择有效选项';
  if (field.type.toLowerCase().includes('int32')) {
    if (!/^[+-]?\d+$/.test(v) || +v < -2147483648 || +v > 2147483647) return '需要 32 位有符号整数';
  } else if (!/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(v) || !Number.isFinite(+v)) {
    return '需要有效数值';
  }
  return '';
}
