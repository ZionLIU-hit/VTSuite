import type { FieldRow, TcState } from './controller.js';
import { parseComposition } from './composition.js';
import { isZlqGenerator, packetPosition } from './packet-format.js';

export type FieldEdge = 'before' | 'after';
export type FieldOrder = Map<string, { group: FieldRow[]; at: number }>;

export function payloadRows(state: TcState) {
  const removed = new Set(state.removed);
  return [...state.fields.filter(row => !removed.has(row.index) && !row.field.packet_role),
    ...state.added.map((field, i) => ({ index: state.fieldCount + i, fieldId: state.addedFieldIds[i] ?? 'added-' + i, field }))];
}

// A fixed header/tail or a gap between loaded pages must never be crossed by
// rotating just the visible rows. Removed fields, however, are no longer slots.
export function fieldOrder(state: TcState, rows: FieldRow[]): FieldOrder {
  const order: FieldOrder = new Map();
  const metadata = state.commandPatch.metadata ?? state.definition?.metadata ?? {};
  const generator = String(state.commandPatch.generator_type ?? state.definition?.generator_type ?? 'normal');
  if (state.busy || state.modal || state.fieldQuery || state.page !== 'edit' ||
      metadata.scene_template || metadata.sunwise_payload_size !== undefined ||
      metadata.parameter_injection || metadata.telemetry_replacement || isZlqGenerator(generator) ||
      generator.startsWith('memory_') || parseComposition(state.definition)) return order;
  const removed = new Set(state.removed);
  let group: FieldRow[] = [], next = 0;
  for (const row of rows) {
    while (removed.has(next)) next++;
    if (row.index !== next) group = [];
    next = row.index + 1;
    const field = state.edits[row.index] ?? row.field;
    if (field.packet_role || packetPosition(field)) { group = []; continue; }
    order.set(row.fieldId, {group, at: group.length});
    group.push(row);
  }
  return order;
}

export function fieldInsertion(order: FieldOrder, source: string, target: string, edge: FieldEdge) {
  const start = order.get(source), end = order.get(target);
  if (!start || !end || start.group !== end.group) return;
  const slot = end.at + (edge === 'after' ? 1 : 0);
  const to = slot > start.at ? slot - 1 : slot;
  if (to !== start.at) return {group:start.group, from:start.at, to};
}

export function fieldMovePatch(state: TcState, source: string, target: string, edge: FieldEdge): Partial<TcState> | undefined {
  const move = fieldInsertion(fieldOrder(state, payloadRows(state)), source, target, edge);
  if (!move) return;
  const {group, from, to} = move;
  const edits = {...state.edits}, added = [...state.added], addedFieldIds = [...state.addedFieldIds];
  const originalFields = {...state.originalFields};
  const ids = [...(state.fieldIdsByCommand[state.commandId] ?? [])];
  for (const row of state.fields) ids[row.index] ??= row.fieldId;
  // Capture the initial identities once. Even a trip through a newly added
  // slot must not change which initial value belongs to a preset's field.
  const fieldOrigins = state.fieldOrigins ?? new Map(Array.from(ids, (id, i) => [id,i] as const));
  // Read from the unmodified state throughout. Edits are full replacements,
  // including deletions of type-specific settings, never shallow deltas.
  for (let i = Math.min(from,to); i <= Math.max(from,to); i++) {
    const destination = group[i];
    const row = group[i === to ? from : i + Math.sign(to - from)];
    const value = state.edits[row.index] ?? row.field;
    if (destination.index >= state.fieldCount) {
      const offset = destination.index - state.fieldCount;
      added[offset] = value;
      addedFieldIds[offset] = row.fieldId;
    } else {
      originalFields[destination.index] ??= destination.field;
      edits[destination.index] = value;
      ids[destination.index] = row.fieldId;
    }
  }
  const fields = state.fields.map(row => ids[row.index] && row.fieldId !== ids[row.index] ? {...row, fieldId:ids[row.index]} : row);
  return { fields, edits, originalFields, added, addedFieldIds, fieldOrigins,
    fieldIdsByCommand:{...state.fieldIdsByCommand,[state.commandId]:ids}, highlightedField:group[to].index,
    dirty:true, previewStale:state.previewStale || !!state.preview };
}
