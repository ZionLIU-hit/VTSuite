export type FolderCount = { path: string; count: number };
export type CatalogIndex = { folders: FolderCount[]; opened: number; total: number; revision: number };
export type CatalogBranch = FolderCount & { name: string; children: Map<string, CatalogBranch> };
export type CatalogFilter = { folder?: string; openedOnly?: boolean };

export function catalogTree(folders: FolderCount[], roots: string[]) {
  const tree = new Map<string, CatalogBranch>();
  const clean = (path: string) => path.replaceAll('\\', '/').replace(/\/+$/, '');
  const base = roots.map(clean).filter(Boolean).sort((a, b) => a.length - b.length);
  for (const entry of folders) {
    const path = clean(entry.path);
    const key = path.toLowerCase();
    if (!path || !entry.count) continue;
    const root = base.find(value => key === value.toLowerCase() || key.startsWith(value.toLowerCase() + '/')) ?? path;
    let current = root, level = tree;
    for (const [i, name] of [root.split('/').at(-1)!, ...path.slice(root.length).split('/').filter(Boolean)].entries()) {
      if (i) current += '/' + name;
      const id = current.toLowerCase();
      let branch = level.get(id);
      if (!branch) {
        branch = { path: current, name, count: 0, children: new Map() };
        level.set(id, branch);
      }
      branch.count += entry.count;
      level = branch.children;
    }
  }
  const names = new Set<string>();
  for (const item of tree.values()) {
    const key = item.name.toLowerCase();
    if (names.has(key)) item.name = item.path;
    names.add(key);
  }
  return tree;
}
