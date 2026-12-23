export type LibrarySelection = { ids: Set<string>; anchor: string };
export type LibraryAction = 'move' | 'duplicate' | 'delete';
export const bulkLabels = { move: '移动', duplicate: '复制', delete: '删除' } as const;

export function selectSpec(visible: string[], previous: LibrarySelection, id: string,
    event: { ctrlKey?: boolean; shiftKey?: boolean; metaKey?: boolean }): LibrarySelection {
  const at = visible.indexOf(id);
  if (at < 0) return previous;
  const additive = event.ctrlKey || event.metaKey;
  const ids = new Set(additive ? visible.filter(key => previous.ids.has(key)) : []);
  if (event.shiftKey) {
    const from = visible.indexOf(previous.anchor);
    if (from >= 0) {
      for (const key of visible.slice(Math.min(at, from), Math.max(at, from) + 1)) ids.add(key);
      return { ids, anchor: previous.anchor };
    }
  }
  if (!ids.delete(id)) ids.add(id);
  return { ids, anchor: id };
}
