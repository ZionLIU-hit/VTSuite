import type { PickerItem } from './command-choices.js';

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
  const virtualRoots = new Set<string>();
  for (const item of items) {
    const path = (item.kind === 'bin' && item.folder ? item.folder : item.category).trim().replaceAll('\\', '/');
    if (item.kind === 'bin' && item.row.displayFolder) {
      const group = path.match(/^(?:.*\/)?主控导出(?=\/|$)/)?.[0];
      if (group) virtualRoots.add(group.toLowerCase());
    }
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
      // Keep the export group as a navigation level, even with a single
      // subdirectory and no commands immediately inside the group.
      if (virtualRoots.size && (virtualRoots.has(child.path.toLowerCase()) || virtualRoots.has(node.path.toLowerCase()))) break;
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
