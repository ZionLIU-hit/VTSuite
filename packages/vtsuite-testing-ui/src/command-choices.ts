export { filterCatalogItems as filterChoices } from '../../vtsuite-telecommand-ui/src/picker-catalog.js';
import { displayCommandCode } from '../../vtsuite-telecommand-ui/src/bin-identity.js';
import type { CommandOption } from './command-options.js';

export type PickerItem = {
  key: string; kind: 'command' | 'bin'; code: string; name: string;
  folder: string; category: string; path: string; row: CommandOption;
  protocolResourceId?: string; search?: string[];
};

export function commandKey(protocol: string, command: string) {
  return JSON.stringify([protocol, command]);
}

export function binKey(resourceId: string) {
  return JSON.stringify(['bin', resourceId, null]);
}

export function commandFolder(row: CommandOption, path: string) {
  return row.displayFolder?.trim().replaceAll('\\', '/').replace(/\/+$/, '')
    || path.slice(0, Math.max(0, path.lastIndexOf('/')));
}

// Share the lightweight BIN index across steps and conditional branches.
const indexes = new WeakMap<CommandOption[], PickerItem[]>();
export function choices(rows: (CommandOption & { protocolResourceId?: string })[]): PickerItem[] {
  const cached = indexes.get(rows);
  if (cached) return cached;
  const items = rows.map((row): PickerItem => {
    const protocol = row.protocolResourceId;
    const code = protocol ? displayCommandCode(row.id, row.vtcNode) : row.code ?? '';
    const path = row.path?.replaceAll('\\', '/') ?? '';
    const folder = commandFolder(row, path);
    const raw = row.label.startsWith(code + ' ') ? row.label.slice(code.length + 1) : row.label;
    const name = !protocol && row.path && raw === row.path ? path.split('/').pop()! : raw;
    return {
      key: protocol ? commandKey(protocol, row.id) : binKey(row.id),
      kind: protocol ? 'command' : 'bin', protocolResourceId: protocol,
      code, name, category: row.category ?? '', path, folder, row, search: [row.id, row.label],
    };
  });
  indexes.set(rows, items);
  return items;
}

// A selection on one tab must not change the relative order of earlier picks on either tab.
export function mergePicks(previous: string[], keys: string[], visible: Map<string, PickerItem>) {
  const keep = new Set(keys);
  const old = new Set(previous);
  return [...previous.filter(key => !visible.has(key) || keep.has(key)), ...keys.filter(key => !old.has(key))];
}
