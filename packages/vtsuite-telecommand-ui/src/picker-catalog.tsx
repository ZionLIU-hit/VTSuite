import { useSearchHighlight } from '../../vtsuite-library-ui/src/search-highlight.js';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { createSearchMatcher } from '../../vtsuite-library/src/search/matcher.js';
import { catalogTree } from './catalog-folders.js';
import { CatalogFolders, CatalogTable } from './catalog-view.js';

export type CatalogItem = {
  key: string; code: string; name: string; category: string; folder: string; path: string; search?: readonly string[];
};

export function filterCatalogItems<T extends CatalogItem>(items: T[], query: string): T[] {
  if (!query.trim()) return items;
  const matches = createSearchMatcher(query);
  return items.filter(item => matches([item.code, item.name, item.category, item.folder, item.path, ...item.search ?? []]));
}

function groupOf(row: CatalogItem, bin: boolean) {
  return ((bin && row.folder) || row.category).trim().replaceAll('\\', '/').replace(/\/+$/, '') || '未分类';
}

export function pickerFolders(items: CatalogItem[], bin: boolean) {
  const counts = new Map<string, number>();
  const roots = new Set<string>();
  for (const row of items) {
    const path = groupOf(row, bin);
    counts.set(path, (counts.get(path) ?? 0) + 1);
    roots.add(path.match(/^\/*[^/]+/)?.[0] ?? path);
  }
  let folders = catalogTree([...counts].map(([path, count]) => ({ path, count })), [...roots]);
  // Skip single-child drive/path prefixes with no files of their own.
  if (bin) while (folders.size === 1) {
    const root = [...folders.values()][0];
    if (root.name === '主控导出' || root.children.size !== 1 || [...root.children.values()][0].count !== root.count) break;
    folders = root.children;
  }
  return folders;
}

export function pickerRows(items: CatalogItem[], query: string, folder: string, bin: boolean) {
  const scope = folder.toLowerCase();
  const rows = filterCatalogItems(items, query);
  return !scope ? rows : rows.filter(row => {
    const path = groupOf(row, bin).toLowerCase();
    return path === scope || path.startsWith(scope + '/');
  });
}

export function updatePicks(selected: string[], keys: string[], checked: boolean) {
  if (checked) return [...new Set([...selected, ...keys])];
  const removed = new Set(keys);
  return selected.filter(key => !removed.has(key));
}

const pageSize = 80;
type PickerProps = {
  items: CatalogItem[]; bin: boolean; selected: string[]; onSelection(keys: string[]): void; onActivate(key: string): void;
  loading?: boolean; error?: string; disabled?: boolean;
};

export function PickerCatalog(props: PickerProps) {
  return <PickerPage key={props.bin ? 'bin' : 'command'} {...props}/>;
}

function PickerPage({ items, bin, selected, onSelection, onActivate, loading, error, disabled }: PickerProps) {
  const [folder, setFolder] = useState('');
  const [collapsed, setCollapsed] = useState(new Set<string>());
  const [query, setQuery] = useState('');
  const highlight = useSearchHighlight(query);
  const [start, setStart] = useState(0);
  const list = useRef<HTMLDivElement>(null);
  const folders = useMemo(() => pickerFolders(items, bin), [items, bin]);
  const matches = useMemo(() => pickerRows(items, query, folder, bin), [items, query, folder, bin]);
  const offset = start < matches.length ? start : 0;
  const page = matches.slice(offset, offset + pageSize);
  const keys = page.map(row => row.key);
  const checked = new Set(selected);
  const picked = keys.filter(key => checked.has(key)).length;
  const blocked = disabled || loading || !!error;
  const selectFolder = (path: string) => { setFolder(path); setStart(0); };
  useEffect(() => { if (list.current) list.current.scrollTop = 0; }, [offset, query, folder]);
  return <div className="vtc-picker-catalog">
    <nav className="vtc-catalog-filters" aria-label={bin ? '指令目录' : '指令分类'}>
      <button type="button" aria-pressed={!folder} onClick={() => selectFolder('')}>
        {bin ? '全部目录' : '全部分类'}<small>{items.length}</small>
      </button>
      <CatalogFolders folders={folders} selected={folder} isCollapsed={path => collapsed.has(path)}
        onToggle={(path, close) => setCollapsed(previous => {
          const next = new Set(previous);
          if (close) next.add(path); else next.delete(path);
          return next;
        })} onSelect={selectFolder}/>
    </nav>
    <CatalogTable mode="picker" list={list} folder={folder} pending={loading} query={query}
      onQuery={value => { setQuery(value); setStart(0); }}
      selection={<input type="checkbox" aria-label="选择本页指令" disabled={blocked || !page.length}
        ref={box => { if (box) box.indeterminate = picked > 0 && picked < page.length; }}
        checked={!!page.length && picked === page.length}
        onChange={event => onSelection(updatePicks(selected, keys, event.target.checked))}/>}
      notices={error ? <p role="alert">{error}</p> : !page.length && !loading && <p>{query || folder ? '没有匹配的指令。' : '暂无可选指令。'}</p>}
      status={loading ? '正在读取…' : matches.length ? (offset + 1) + '–' + (offset + page.length) + ' / ' + matches.length + ' 条' : '0 条'}
      previous={blocked || !offset ? undefined : () => setStart(offset - pageSize)}
      next={blocked || offset + pageSize >= matches.length ? undefined : () => setStart(offset + pageSize)}>
      {page.map(row => {
        const path = groupOf(row, bin);
        const directory = bin && row.folder ? path.split('/').at(-1) : '';
        const label = directory && row.category && row.category !== directory ? row.category + ' / ' + directory : directory || path;
        return <tr key={row.key} aria-selected={checked.has(row.key)} aria-disabled={blocked || undefined}
          onClick={event => {
            if (blocked || event.button !== 0 || event.detail > 1) return;
            onSelection(event.ctrlKey || event.metaKey ? updatePicks(selected, [row.key], !checked.has(row.key)) : [row.key]);
          }}
          onDoubleClick={event => {
            if (!blocked && event.button === 0) onActivate(row.key);
          }}>
          <td onClick={e => e.stopPropagation()} onDoubleClick={e => e.stopPropagation()}>
            <input type="checkbox" checked={checked.has(row.key)} disabled={blocked} aria-label={'选择 ' + row.name}
              onChange={event => onSelection(updatePicks(selected, [row.key], event.target.checked))}/>
          </td>
          <td title={row.code}><code>{highlight(row.code) || '—'}</code></td>
          <td title={[row.name, row.path].filter(Boolean).join('\n')}>{highlight(row.name)}</td>
          <td title={path}>{highlight(label)}</td>
        </tr>;
      })}
    </CatalogTable>
  </div>;
}
