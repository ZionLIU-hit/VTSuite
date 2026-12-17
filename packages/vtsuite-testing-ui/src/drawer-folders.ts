import { binKey, commandKey, type PickerItem } from './command-choices.js';
import { asJson, type Json, type Step } from './model.js';

export type DrawerFolder = {
  name: string;
  path: string;
  children: DrawerFolder[];
  items: PickerItem[];
  count: number;
};

const collate = new Intl.Collator('zh-CN', { numeric: true });

export function buildDrawerTree(items: PickerItem[]): DrawerFolder {
  const root: DrawerFolder = { name: '全部', path: '', children: [], items: [], count: items.length };
  const folders = new Map<string, DrawerFolder>();
  for (const item of items) {
    const path = (item.kind === 'bin' && item.folder ? item.folder : item.category).trim().replaceAll('\\', '/');
    const known = folders.get(path.toLowerCase());
    if (known) {
      known.items.push(item);
      continue;
    }
    let prefix = path.startsWith('//') ? '//' : path.startsWith('/') ? '/' : '';
    let parent = root;
    for (const name of path.split('/')) {
      if (!name) continue;
      const full = prefix + name;
      const key = full.toLowerCase();
      let node = folders.get(key);
      if (!node) {
        node = { name, path: full, children: [], items: [], count: 0 };
        folders.set(key, node);
        parent.children.push(node);
      }
      parent = node;
      prefix = node.path + '/';
    }
    parent.items.push(item);
  }

  // Parents enter the map before children. Count each directory once even
  // when thousands of BIN files share the same deep prefix.
  for (const node of [...folders.values()].reverse()) {
    node.count = node.children.reduce((sum, child) => sum + child.count, node.items.length);
  }

  // Hide shared path prefixes. Below a fork keep the distinguishing names in
  // a single clickable label, even when two paths end in the same folder.
  const pending = [root];
  while (pending.length) {
    const node = pending.pop()!;
    while (!node.items.length && node.children.length === 1) {
      const child = node.children[0];
      if (node !== root) {
        node.name += ' / ' + child.name;
        node.path = child.path;
      }
      node.items = child.items;
      node.children = child.children;
    }
    node.children.sort((a, b) => collate.compare(a.name, b.name));
    for (const child of node.children) pending.push(child);
  }
  return root;
}

const protocolSources = new Set(['protocol_command', 'memory_write', 'firmware_memory', 'firmware_memory_write', 'elf_memory_write']);
const nonempty = (value: unknown): value is string => typeof value === 'string' && !!value.trim();

// Match the execution model: the editor retains the old payload when changing
// step kind, and a physical-command list takes priority over its container.
export function usedCommandKeys(steps: Step[]): string[] {
  const keys = new Set<string>();
  const collect = (payload: Json) => {
    const entries = payload.physical_commands;
    for (const entry of Array.isArray(entries) && entries.length ? entries : [payload]) {
      const data = asJson(entry);
      const source = String(data.command_source ?? '').trim().toLowerCase();
      const bin = data.bin_resource_id ?? data.resourceId ?? data.resource_id;
      if (source === 'bin' || source === 'bin_artifact' || (!source && nonempty(bin))) {
        if (nonempty(bin)) keys.add(binKey(bin));
      } else if (!source || protocolSources.has(source)) {
        const file = data.protocol_resource_id ?? data.protocolResourceId;
        const command = data.command_id ?? data.commandId;
        if (nonempty(file) && nonempty(command)) keys.add(commandKey(file, command));
      }
    }
  };
  for (const step of steps) {
    const payload = step.payload ?? {};
    const kind: string = step.step_kind;
    if (kind === 'CONDITIONAL_SINGLE' || kind === 'BRANCH' || (kind === 'COMMAND' && payload.dispatch_mode === 'CONDITIONAL_SINGLE')) {
      const branches = payload.conditional_branches?.length ? payload.conditional_branches : step.conditional_branches;
      if (Array.isArray(branches)) for (const entry of branches) {
        const branch = asJson(entry);
        const nested = asJson(branch.payload);
        collect(Object.keys(nested).length ? nested : branch);
      }
    } else if (kind === 'COMMAND') collect(payload);
  }
  return [...keys];
}

// Existing keys are newest first; a batch arrives in insertion order.
export function recentCommandKeys(old: string[], inserted: string[]): string[] {
  const keys = new Set<string>();
  for (let i = inserted.length - 1; i >= 0 && keys.size < 10; --i) {
    if (nonempty(inserted[i])) keys.add(inserted[i]);
  }
  for (const key of old) {
    if (keys.size === 10) break;
    if (nonempty(key)) keys.add(key);
  }
  return [...keys];
}
