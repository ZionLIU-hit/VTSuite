import type { CommandDefinition, ProtocolDraft } from './protocol-draft.js';

// One fixed field can stand for several reserved slots. Absolute indices in
// the expanded native command are therefore unrelated to the slot number.
export function sceneFieldIndices(fields: Record<string, any>[]) {
  const indices: number[][] = [];
  let column = 0;
  fields.forEach((field, index) => {
    if (field.input_mode === 'fixed') return;
    if (!column) indices.push([]);
    indices[indices.length - 1].push(index);
    column = (column + 1) % 38;
  });
  if (column || !indices.length) throw Error('场景字段不完整，请重新打开协议库。');
  return indices;
}

// Slot initial values are private to their instance. Only display attributes
// on the first active block are common across slots and both enum profiles.
// Do not copy whole definitions, especially across different reservation maps.
export function applySceneDocumentation(
  draft: ProtocolDraft, members: CommandDefinition[], source: CommandDefinition, edited: CommandDefinition,
) {
  const [first] = sceneFieldIndices(source.parameters);
  const changes = first.flatMap((index, column) => {
    const before = source.parameters[index], after = edited.parameters[index];
    const patch: Record<string, string> = {};
    for (const key of ['unit', 'remark']) if (before[key] !== after[key]) patch[key] = after[key];
    return Object.keys(patch).length ? [{ column, patch }] : [];
  });
  if (!changes.length) return;
  const ids = new Set(members.map(m => m.command_id));
  for (const original of draft.commands) {
    if (!ids.has(original.command_id)) continue;
    const target = original.command_id === source.command_id ? edited : original;
    for (const indices of sceneFieldIndices(target.parameters)) {
      for (const { column, patch } of changes) {
        const index = indices[column];
        target.parameters[index] = { ...target.parameters[index], ...patch };
      }
    }
    if (target !== edited) draft.changed.add(original.command_id);
  }
}
