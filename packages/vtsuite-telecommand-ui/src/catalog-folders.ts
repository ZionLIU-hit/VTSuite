export type FolderCount = { path: string; count: number; sourceFolders?: string[] };
export type CatalogIndex = { folders: FolderCount[]; opened: number; total: number; revision: number };
export type CatalogBranch = FolderCount & { name: string; children: Map<string, CatalogBranch> };
export type CatalogFilter = { folder?: string; openedOnly?: boolean };

const clean = (path: string) => path.replaceAll('\\', '/').replace(/\/+$/, '');
const under = (path: string, root: string) => path === root || path.startsWith(root + '/');

// Translate logical paths only at the boundary with filesystem actions.
export function catalogSources(folders: FolderCount[], selection: string) {
  const selected = clean(selection);
  const paths = new Map<string, string>();
  for (const row of folders) {
    const path = clean(row.path);
    if (!under(path.toLowerCase(), selected.toLowerCase())) continue;
    if (path.slice(selected.length).startsWith('/主控导出/') || path.slice(selected.length) === '/主控导出') return [selected];
    for (const real of row.sourceFolders ?? [path]) {
      const source = clean(real);
      const suffix = path.slice(selected.length);
      const target = suffix && source.toLowerCase().endsWith(suffix.toLowerCase())
        ? source.slice(0, -suffix.length) : source;
      paths.set(target.toLowerCase(), target);
    }
  }
  return paths.size ? [...paths.values()] : [selected];
}

export function catalogSelection(folders: FolderCount[], selection: string) {
  const selected = clean(selection).toLowerCase();
  if (folders.some(row => under(clean(row.path).toLowerCase(), selected))) return clean(selection);
  for (const row of folders) {
    for (const source of row.sourceFolders ?? []) {
      const physical = clean(source).toLowerCase();
      if (!under(physical, selected)) continue;
      const suffix = physical.slice(selected.length);
      if (!suffix) return row.path;
      if (row.path.toLowerCase().endsWith(suffix)) return row.path.slice(0, -suffix.length);
    }
  }
  return undefined;
}

export function catalogTree(folders: FolderCount[], roots: string[]) {
  const tree = new Map<string, CatalogBranch>();
  const base = roots.map(clean).filter(Boolean).sort((a, b) => a.length - b.length);
  for (const entry of folders) {
    const path = clean(entry.path);
    const key = path.toLowerCase();
    if (!path || !entry.count) continue;
    const master = entry.sourceFolders?.length ? path.match(/^.*?\/主控导出(?=\/|$)/)?.[0] : undefined;
    const root = base.find(value => under(key, value.toLowerCase())) ?? master ?? path;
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
