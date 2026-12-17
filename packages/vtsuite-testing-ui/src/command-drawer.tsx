import React, { useEffect, useId, useMemo, useRef, useState } from 'react';
import { commandDragProps, type CommandDrag } from '../../vtsuite-library-ui/src/command-drag.js';
import { choices, filterChoices, type PickerItem } from './command-choices.js';
import { nameHighlighter } from './command-combo.js';
import { buildDrawerTree, type DrawerFolder } from './drawer-folders.js';
import type { EditorResources, ResourceChoice } from './step-editor.js';

// A detached testing panel has no local telecommand controller. Keep file discovery
// separate from the selected protocol, so opening a shelf never parses every file.
export function drawerProtocols(resources: Pick<EditorResources, 'protocols' | 'loadedProtocols'>) {
  const rows = new Map(resources.protocols.map(row => [row.id, row]));
  for (const row of resources.loadedProtocols ?? []) if (!rows.has(row.id)) rows.set(row.id, row);
  return [...rows.values()];
}

export function drawerProtocol(files: ResourceChoice[], current: ResourceChoice[] | undefined,
    choice: string, visible: boolean) {
  return files.find(file => file.id === choice) ?? current?.[0] ?? (visible ? files[0] : undefined);
}

const batch = 80;
const empty: PickerItem[] = [];

function ProtocolMenu({ files, protocol, disabled, choose }: {
  files: ResourceChoice[]; protocol?: ResourceChoice; disabled: boolean; choose(id: string): void;
}) {
  const [open, setOpen] = useState(false);
  const toggle = useRef<HTMLButtonElement>(null);
  const popup = useRef<HTMLDivElement>(null);
  const id = useId();
  useEffect(() => {
    if (open) (popup.current?.querySelector<HTMLButtonElement>('[aria-selected=true]') ?? popup.current?.querySelector('button'))?.focus();
  }, [open]);
  const close = () => { setOpen(false); toggle.current?.focus(); };
  return <div className="vt-drawer-files" onBlur={e => {
    if (!e.currentTarget.contains(e.relatedTarget)) setOpen(false);
  }} onKeyDown={e => {
    if (!open || !popup.current) return;
    if (e.key === 'Escape') { e.stopPropagation(); e.preventDefault(); close(); return; }
    const options = Array.from(popup.current.querySelectorAll('button'));
    const index = options.indexOf(e.target as HTMLButtonElement);
    const next = e.key === 'ArrowDown' ? (index + 1) % options.length
      : e.key === 'ArrowUp' ? (index + options.length - 1) % options.length
      : e.key === 'Home' ? 0 : e.key === 'End' ? options.length - 1 : -1;
    if (next >= 0) { e.preventDefault(); options[next].focus(); }
  }}>
    <button type="button" className="vt-command-file" aria-label="遥控协议文件" ref={toggle} aria-expanded={open}
      aria-controls={open ? id : undefined} aria-haspopup="listbox" data-tooltip={protocol?.label}
      disabled={disabled || !files.length} onClick={() => setOpen(!open)}>
      <span>{protocol?.label || '暂无协议'}</span><span aria-hidden="true">▾</span>
    </button>
    {open && <div id={id} role="listbox" aria-label="遥控协议文件" ref={popup}>
      {files.map(file => <button type="button" role="option" key={file.id} tabIndex={-1}
        aria-selected={file.id === protocol?.id} data-tooltip={file.label}
        onClick={() => { close(); choose(file.id); }}>{file.label}</button>)}
    </div>}
  </div>;
}

// A single delayed popover serves folders, commands and the protocol chooser.
// Keep it out of the scroll pane so long file paths remain readable.
function useDrawerTip() {
  const tip = useRef<HTMLDivElement>(null);
  const anchor = useRef<HTMLElement>();
  const timer = useRef<number>();
  const hide = React.useCallback(() => {
    window.clearTimeout(timer.current);
    anchor.current = undefined;
    if (tip.current?.matches(':popover-open')) tip.current.hidePopover();
  }, []);
  useEffect(() => {
    window.addEventListener('resize', hide);
    return () => { window.removeEventListener('resize', hide); hide(); };
  }, [hide]);
  const show = (event: React.MouseEvent) => {
    const node = (event.target as Element).closest<HTMLElement>('[data-tooltip]') ?? undefined;
    if (anchor.current === node) return;
    hide();
    if (!node?.dataset.tooltip) return;
    anchor.current = node;
    timer.current = window.setTimeout(() => {
      const panel = tip.current;
      if (!panel || !node.isConnected || !node.matches(':hover')) return;
      panel.textContent = node.dataset.tooltip!;
      panel.setAttribute('popover', 'manual');
      panel.showPopover?.();
      const box = node.getBoundingClientRect();
      panel.style.left = Math.max(6, Math.min(box.left, window.innerWidth - panel.offsetWidth - 6)) + 'px';
      panel.style.top = (box.bottom + panel.offsetHeight + 12 > window.innerHeight
        ? Math.max(6, box.top - panel.offsetHeight - 5) : box.bottom + 5) + 'px';
    }, 400);
  };
  return { tip, hide, show };
}

function Rows({ items, render }: { items: PickerItem[]; render(item: PickerItem): React.ReactNode }) {
  const [limit, setLimit] = useState(batch);
  return <>{items.slice(0, limit).map(render)}
    {items.length > limit && <button className="vt-drawer-more" onClick={() => setLimit(limit + batch)}>加载更多</button>}
  </>;
}

function QuickGroup({ label, items, render }: {
  label: string; items: PickerItem[]; render(item: PickerItem): React.ReactNode;
}) {
  const [open, setOpen] = useState(false);
  return <details className="vt-drawer-group" onToggle={e => setOpen(e.currentTarget.open)}>
    <summary>{label}<small>{items.length}</small></summary>
    {open && (items.length ? <Rows items={items} render={render}/> : <p>暂无指令</p>)}
  </details>;
}

function Directory({ root, paths, setPaths, render }: {
  root: DrawerFolder; paths: string[]; setPaths(paths: string[]): void; render(item: PickerItem): React.ReactNode;
}) {
  const nav = useRef<HTMLElement>(null);
  const trail = [root];
  for (const path of paths) {
    const next = trail[trail.length - 1].children.find(item => item.path === path);
    if (!next) break;
    trail.push(next);
  }
  const current = trail[trail.length - 1];
  useEffect(() => {
    const bar = nav.current!;
    bar.scrollLeft = bar.scrollWidth;
    bar.parentElement!.scrollTop = 0;
  }, [paths]);
  return <>
    <nav ref={nav} className="vt-drawer-crumbs" aria-label="指令路径">
      {trail.length > 1 && <button aria-label="上一级" onClick={() => setPaths(paths.slice(0, trail.length - 2))}>←</button>}
      {trail.map((folder, i) => <React.Fragment key={folder.path}>
        {i > 0 && <span>/</span>}
        <button data-tooltip={folder.path || '全部'} aria-current={folder === current ? 'location' : undefined}
          onClick={() => setPaths(paths.slice(0, i))}>{i ? folder.name : '全部'}</button>
      </React.Fragment>)}
    </nav>
    {current.children.map(folder => <button key={folder.path} className="vt-drawer-folder"
      data-tooltip={folder.path} onClick={() => setPaths([...paths.slice(0, trail.length - 1), folder.path])}>
      <svg aria-hidden="true" viewBox="0 0 16 16" width="15" height="15" fill="currentColor">
        <path d="M1 4a1.5 1.5 0 0 1 1.5-1.5h4L8.2 4H14a1 1 0 0 1 1 1v7a1.5 1.5 0 0 1-1.5 1.5h-11A1.5 1.5 0 0 1 1 12Z"/>
      </svg>
      <span>{folder.name}</span><small>{folder.count}</small><i aria-hidden="true">›</i>
    </button>)}
    <Rows key={current.path} items={current.items} render={render}/>
  </>;
}

export function CommandDrawer({ modelId, resources, protocol, selectProtocol, busy, close, insert, recentKeys, usedKeys }: {
  modelId: string; resources: EditorResources; protocol?: ResourceChoice;
  selectProtocol(id: string): void; busy: boolean; close(): void; insert(item: PickerItem): void;
  recentKeys?: string[]; usedKeys?: string[];
}) {
  const [source, setSource] = useState<boolean>();
  const bins = source ?? (!resources.protocols.length && !!resources.bins.length);
  const [paths, setPaths] = useState<string[]>([]);
  const [search, setSearch] = useState('');
  const [query, setQuery] = useState('');
  const term = search.trim();
  const pending = term !== query;
  useEffect(() => {
    if (!pending) return;
    const timer = window.setTimeout(() => setQuery(term), 150);
    return () => window.clearTimeout(timer);
  }, [term, pending]);
  const reset = () => { setSearch(''); setQuery(''); setPaths([]); };
  const rows = bins ? resources.bins : resources.catalog?.rows;
  const items = rows ? choices(rows) : empty;
  const byKey = useMemo(() => new Map(items.map(item => [item.key, item])), [items]);
  const resolve = (keys?: string[]) => (keys ?? []).map(key => byKey.get(key)).filter((row): row is PickerItem => !!row);
  const tree = useMemo(() => buildDrawerTree(items), [items]);
  const matches = useMemo(() => filterChoices(items, query), [items, query]);
  const highlight = useMemo(() => nameHighlighter(query), [query]);
  const loading = resources.loadingFiles || (!bins && resources.catalog?.loading);
  const error = resources.fileError || (!bins && resources.catalog?.error);
  const blocked = !!(busy || loading || error || pending);
  const tooltip = useDrawerTip();
  const render = (item: PickerItem) => {
    const drag: CommandDrag = item.kind === 'bin'
      ? { kind: 'bin', modelId, resourceId: item.row.id, name: item.row.label }
      : { kind: 'command', modelId, resourceId: item.protocolResourceId!, name: item.row.label, commandId: item.row.id };
    const path = item.folder && item.category && !item.folder.endsWith('/' + item.category)
      ? item.folder + ' · ' + item.category : item.folder || item.category || '未分类';
    const info = [item.name, item.code, item.category, item.path].filter(Boolean).join('\n');
    return <div key={item.key} className="vt-command-row" data-tooltip={info} aria-disabled={blocked}
      {...commandDragProps(blocked ? undefined : drag)}
      onDoubleClick={event => {
        if (!blocked && !(event.target as Element).closest('button')) insert(item);
      }}>
      <div className="vt-drawer-line">
        <span>{highlight(item.name)}</span>
        <code>{highlight(item.code)}</code>
        <button className="vt-drawer-insert" aria-label={'插入 ' + item.name} disabled={blocked}
          onClick={event => { if (event.detail < 2) insert(item); }}>+ 插入</button>
      </div>
      {query && <small>{highlight(path)}</small>}
    </div>;
  };
  return <aside className="vt-command-drawer" aria-label="协议与指令待选区"
    onMouseOver={tooltip.show} onMouseLeave={tooltip.hide} onMouseDown={tooltip.hide}
    onDragStartCapture={tooltip.hide} onScrollCapture={tooltip.hide}
    onKeyDown={event => {
      tooltip.hide();
      if (event.key !== 'Escape' || (event.target instanceof HTMLInputElement && event.target.value)) return;
      event.stopPropagation(); close();
    }}>
    <header>
      <div role="group" aria-label="指令来源">
        <button aria-pressed={!bins} onClick={() => { setSource(false); reset(); }}>协议</button>
        <button aria-pressed={bins} onClick={() => { setSource(true); reset(); }}>BIN</button>
      </div>
      <span>{query ? matches.length + ' / ' : ''}{items.length} 条</span>
      <button aria-label="刷新指令库" title="刷新指令库" disabled={!resources.refreshFiles || busy || loading}
        onClick={() => resources.refreshFiles?.()}>↻</button>
      <button aria-label="收起指令库" title="收起指令库" onClick={close}>×</button>
    </header>
    <div className="vt-command-filters">
      <input type="search" aria-label="搜索指令" placeholder={bins ? '编号、名称、目录或分类' : '编号、名称、分类'} value={search}
        onChange={event => { setSearch(event.target.value); if (!event.target.value.trim()) setQuery(''); }}/>
      {!bins && <ProtocolMenu files={resources.protocols} protocol={protocol} disabled={busy || !!resources.loadingFiles}
        choose={id => { reset(); selectProtocol(id); }}/>}
    </div>
    {error && <p role="alert" className="vt-test-inline-alert">{error}</p>}
    <div className="vt-command-drawer-list" key={bins ? 'bin' : protocol?.id} aria-busy={!!loading || pending}>
      {loading || pending ? <p>{loading ? '正在读取…' : '正在搜索…'}</p> : query
        ? matches.length ? <Rows key={query} items={matches} render={render}/> : <p>未找到匹配项</p>
        : <>
          <QuickGroup label="最近使用" items={resolve(recentKeys).slice(0, 10)} render={render}/>
          <QuickGroup label="本细则已用" items={resolve(usedKeys)} render={render}/>
          <Directory root={tree} paths={paths} setPaths={setPaths} render={render}/>
          {!items.length && !error && <p>{bins ? '没有已登记的 BIN 文件' : protocol ? '该协议没有可用指令' : '当前型号未登记遥控协议'}</p>}
        </>}
    </div>
    <div className="vt-drawer-tooltip" role="tooltip" ref={tooltip.tip}/>
  </aside>;
}
