import { createSearchMatcher } from '../../vtsuite-library/src/search/matcher.js';
import type { CommandDefinition } from './protocol-draft.js';
import type { FieldRow } from './controller.js';

type Field = Record<string, any>;

export function isControlProtocol(definition?: Field) {
  return !!definition?.metadata?.sunwise_control;
}

// Catalog initial values belong to the definition, never to persisted user edits.
export function controlInitial(field: Field) {
  return field.default_value ?? field.metadata?.xlsx_initial_value ?? field.output_value;
}

// The source workbook carries decimal text while a native enum may carry
// numbers. Keep the stored text and use the option's own type in controls.
export function controlInputValue(field: Field, raw: any) {
  if (typeof raw !== 'string' || !Array.isArray(field.input_options)) return raw;
  const options = field.input_options.filter(option => typeof option?.value === 'number' && String(option.value) === raw);
  if (options.length !== 1 || field.input_options.some(option => option?.value === raw)) return raw;
  return options[0].value;
}

function isSceneNumber(field: Field) {
  return /^场景编号(?:（字节\s*\d+）)?$/u.test(field.name);
}

export function controlSceneProtocols(commands: CommandDefinition[]) {
  return commands.filter(command => isControlProtocol(command) && command.parameters?.some(isSceneNumber));
}

// Use the catalog's actual section boundaries. Some scenes have reserved bytes
// before the first scene number or extra parameters after the last one.
export function controlSceneGroups(rows: FieldRow[]) {
  const starts = rows.filter(({ field }) => isSceneNumber(field));
  if (starts.length < 2) return [];
  return starts.map(({ field, index }, i) => ({
    start: i === 0 ? 0 : index,
    end: starts[i + 1]?.index ?? Infinity,
    label: '场景 ' + (controlInitial(field) ?? i + 1),
  }));
}

export function controlParameterRows(rows: FieldRow[], group: { start: number; end: number } | undefined, query: string) {
  const match = createSearchMatcher(query);
  return rows.filter(({ field, index }) =>
    (!group || (index >= group.start && index < group.end)) &&
    match([field.name, field.unit, field.remark, field.description, index + 1]));
}
