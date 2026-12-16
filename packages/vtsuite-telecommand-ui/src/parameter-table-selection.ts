import { resolveInitial, type ParameterDefinition, type ParameterItem } from './parameter-table.js';

export type ParameterSelection = ReadonlyMap<number, ParameterDefinition>;

export function selectParameters(current: ParameterSelection, page: ParameterDefinition[], row: number, anchor: number | undefined,
  extend: boolean, toggle: boolean) {
  const next = new Map(toggle ? current : []);
  const index = page.findIndex(field => field.row === row);
  if (index < 0) return next;
  const start = extend ? page.findIndex(field => field.row === anchor) : -1;
  if (start >= 0) {
    for (const field of page.slice(Math.min(start, index), Math.max(start, index) + 1)) next.set(field.row, field);
  } else if (toggle && current.has(row)) next.delete(row);
  else next.set(row, page[index]);
  return next;
}

// Sheet row is the identity. Distinct rows can legitimately have the same code.
export function appendParameters(items: ParameterItem[], selection: ParameterSelection) {
  const used = new Set(items.map(item => item.field.row));
  const added = Array.from(selection.values()).filter(field => !used.has(field.row)).sort((a, b) => a.row - b.row);
  return items.concat(added.map(field => ({ field, value: resolveInitial(field) })));
}
