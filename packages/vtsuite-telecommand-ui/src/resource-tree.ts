import { COMMAND_CATEGORY, isGeneratedBin } from '../../vtsuite-library/src/resource-kinds.js';

export type BinTreeNode = {
  key: string;
  name: string;
  path: string;
  resourceId?: string;
  row?: Record<string, any>;
  children: Map<string, BinTreeNode>;
};

function sourcePath(resourceId: string): { sourceId: string; relativePath: string } | undefined {
  if (!resourceId.startsWith('vts1.')) return;
  try {
    const bytes = Uint8Array.from(atob(resourceId.slice(5).replaceAll('-', '+').replaceAll('_', '/')), character => character.charCodeAt(0));
    const [sourceId, relativePath] = JSON.parse(new TextDecoder().decode(bytes));
    if (typeof sourceId === 'string' && typeof relativePath === 'string') return { sourceId, relativePath };
  } catch {}
  return;
}

function pathResourceId(sourceId: string, relativePath: string) {
  return 'vts1.' + btoa(String.fromCharCode(...new TextEncoder().encode(JSON.stringify([sourceId, relativePath.replaceAll('\\', '/')])))).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/g, '');
}

export function buildBinTree(rows: Record<string, any>[], sources: Record<string, any>[]) {
  const roots = new Map<string, BinTreeNode>();
  for (const row of rows) {
    const file = row.file, resourceId = String(row.resourceId ?? '');
    let pathInfo = sourcePath(resourceId), source = pathInfo && sources.find(entry => (entry.sourceId ?? entry.id) === pathInfo!.sourceId);
    if (source?.type === 'file') {
      const actual = String(file?.path ?? source.absolutePath ?? '').replaceAll('\\', '/');
      const parents = sources.filter(entry => entry.modelId === source!.modelId && entry.type === 'directory' && entry.resourceKind === 'command_library' && actual.toLocaleLowerCase().startsWith(String(entry.absolutePath).replaceAll('\\', '/').replace(/\/$/, '').toLocaleLowerCase() + '/')).sort((a, b) => b.absolutePath.length - a.absolutePath.length);
      if (parents[0]) { source = parents[0]; const root = String(source.absolutePath).replaceAll('\\', '/').replace(/\/$/, ''); pathInfo = { sourceId: String(source.sourceId ?? source.id), relativePath: actual.slice(root.length + 1) }; }
      else if (isGeneratedBin(source)) {
        const key = `generated:${source.modelId}`;
        let group = roots.get(key);
        if (!group) {
          group = { key, name: COMMAND_CATEGORY, path: '', children: new Map() };
          roots.set(key, group);
        }
        const filename = String(file?.name ?? actual.split('/').at(-1));
        const legacy = /^artifact_([0-9a-f]{10})[0-9a-f]*_(?:standard|dynamics)\.bin$/i.exec(filename);
        const name = legacy && source.displayName && source.displayName !== filename
          ? `${source.displayName}_${legacy[1]}.bin` : filename;
        group.children.set(resourceId, { key: resourceId, name, path: actual, resourceId, row, children: new Map() });
        continue;
      }
    }
    if (!pathInfo) { roots.set(resourceId, { key: resourceId, name: String(file?.name ?? file?.path?.split(/[\\/]/).at(-1) ?? 'BIN'), path: String(file?.path ?? ''), resourceId, row, children: new Map() }); continue; }
    const sourceId = pathInfo.sourceId, rootName = String(source?.displayName || source?.absolutePath?.split(/[\\/]/).at(-1) || file?.path?.split(/[\\/]/).at(-2) || 'BIN');
    let root = roots.get(sourceId);
    if (!root) { root = { key: sourceId, name: rootName, path: source?.absolutePath ?? '', resourceId: pathResourceId(sourceId, ''), children: new Map() }; roots.set(sourceId, root); }
    if (source?.type === 'file' && !pathInfo.relativePath) { roots.set(resourceId, { key: resourceId, name: String(file?.name ?? rootName), path: String(file?.path ?? source.absolutePath), resourceId, row, children: new Map() }); roots.delete(sourceId); continue; }
    const parts = String(pathInfo.relativePath ?? file?.name ?? file?.path?.split(/[\\/]/).at(-1) ?? 'BIN').replaceAll('\\', '/').split('/').filter(Boolean);
    let node = root;
    const folderCount = parts.length - 1;
    for (const [index, part] of parts.entries()) {
      if (index === folderCount) { const fileKey = `file:${resourceId}`; node.children.set(fileKey, { key: fileKey, name: String(file?.name ?? part), path: String(file?.path ?? ''), resourceId, row, children: new Map() }); break; }
      const relative = parts.slice(0, index + 1).join('/');
      let child = node.children.get(part);
      if (!child) { child = { key: `${sourceId}:${relative}`, name: part, path: source?.absolutePath ? `${source.absolutePath.replace(/[\\/]$/,'')}\\${parts.slice(0,index+1).join('\\')}` : '', resourceId: pathResourceId(sourceId, relative), children: new Map() }; node.children.set(part, child); }
      node = child;
    }
  }
  return [...roots.values()];
}

// Range selection and Ctrl+A must follow the visible tree, not the ungrouped
// workset page. A collapsed folder must never contribute hidden pending rows.
export function visibleBinIds(roots: Iterable<BinTreeNode>, collapsed: (key: string) => boolean): string[] {
  const ids: string[] = [];
  const visit = (node: BinTreeNode) => {
    if (node.row) ids.push(String(node.row.resourceId));
    else if (!collapsed(node.key)) node.children.forEach(visit);
  };
  for (const root of roots) visit(root);
  return ids;
}

export function selectionFromTree(items: string[], selected: string[], id: string, modifiers: { ctrlKey?: boolean; metaKey?: boolean; shiftKey?: boolean }): string[] {
  if (modifiers.shiftKey && selected.length) {
    const first = items.indexOf(selected.at(-1)!), last = items.indexOf(id);
    return first < 0 || last < 0 ? [id] : items.slice(Math.min(first, last), Math.max(first, last) + 1);
  }
  if (modifiers.ctrlKey || modifiers.metaKey) return selected.includes(id) ? selected.filter(item => item !== id) : [...selected, id];
  return [id];
}

export interface BinMenuHandlers {
  selectFile(resourceId: string): Promise<boolean>;
  locate(resourceId: string): Promise<void>;
  remove(resourceIds: string[], name?: string): void;
  refreshDirectory(resourceId: string): Promise<void>;
  runFileAction(action: string, resourceId: string, name?: string): Promise<void>;
}

export async function dispatchBinMenuAction(context: string, action: string, resourceId: string | undefined, resourceIds: string[] | undefined, name: string | undefined, handlers: BinMenuHandlers): Promise<boolean> {
  if (context === 'bin-directory') {
    if (!resourceId) return false;
    if (action === 'bin-locate') { await handlers.locate(resourceId); return true; }
    if (action === 'bin-remove-directory') { handlers.remove(resourceIds ?? [], name); return true; }
    if (action === 'bin-refresh') { await handlers.refreshDirectory(resourceId); return true; }
    return false;
  }
  if (context === 'bin-files' && action === 'bin-remove-batch') { handlers.remove(resourceIds ?? [], name); return true; }
  if (context !== 'bin-file' || !resourceId) return false;
  if (action === 'bin-locate') { await handlers.locate(resourceId); return true; }
  if (action === 'bin-remove') { handlers.remove([resourceId], name); return true; }
  if (!['bin-verify', 'bin-decode', 'bin-settings', 'bin-export'].includes(action)) return false;
  if (!await handlers.selectFile(resourceId)) return true;
  await handlers.runFileAction(action, resourceId, name);
  return true;
}
