import { useSearchHighlight, ClearSearch } from '../../vtsuite-library-ui/src/search-highlight.js';
import { findCatalogFolders } from './folder-search.js';
import type { CatalogBranch } from './catalog-folders.js';
import { presetCommands, protocolStructures, structureCategory, protocolSections } from './protocol-structures.js';
import { createSearchMatcher } from '../../vtsuite-library/src/search/matcher.js';
import { displayCommandCode } from './bin-identity.js';
import { commandDragProps } from '../../vtsuite-library-ui/src/command-drag.js';
import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { LibraryController } from '../../vtsuite-library-ui/src/client.js';
import { TelecommandController } from './controller.js';
import { useTc } from './components.js';
import { newProtocolModal, resourceMenuItems, type ResourceContext } from './resource-menus.js';
import { catalogSelection, catalogSources, catalogTree } from './catalog-folders.js';
import { CatalogFolders, FolderIcon } from './catalog-view.js';
import { dispatchBinMenuAction, selectionFromTree } from './resource-tree.js';
import { SceneProtocols } from './scene-protocol-entry.js';
import { SceneSidebar } from './scene-page.js';
import { ZlqSplitSidebar } from './zlq-split-modal.js';

interface MenuState { kind: 'resource-menu'; folder?: string; count?: number; edit?(): void; stage?(): Promise<void>; vtcNode?: string; context: ResourceContext; x: number; y: number; commandId?: string; commandIds?: string[]; category?: string; resourceId?: string; resourceIds?: string[]; name?: string }

function FolderBrowser({ folders, children, onLocate, onMenu }: {
  onMenu?(event: React.MouseEvent, row: CatalogBranch): void;
  folders: Map<string, CatalogBranch>; children: React.ReactElement<{ hidden?: boolean }>; onLocate(path: string): void;
}) {
  const [query, setQuery] = useState('');
  const [limit, setLimit] = useState(80);
  const active = !!query.trim();
  const highlight = useSearchHighlight(query.replaceAll('\\', '/'));
  const { rows, total } = React.useMemo(() => findCatalogFolders(folders, query, limit), [folders, query, limit]);
  const search = (value: string) => { setQuery(value); setLimit(80); };
  const locate = (path: string) => { onLocate(path); search(''); };
  return <>
    <div className="vtc-explorer-search">
      <input type="search" aria-label="搜索指令文件夹" title="搜索文件夹名或完整路径，多个关键词用空格分隔" placeholder="搜索文件夹或路径" value={query}
        onChange={e => search(e.target.value)} onKeyDown={e => {
          if (e.nativeEvent.isComposing) return;
          if (e.key === 'Escape') search('');
          else if (e.key === 'Enter' && rows.length) locate(rows[0].path);
        }}/>
      <ClearSearch value={query} label="清空文件夹搜索" onClear={() => search('')}/>
    </div>
    {React.cloneElement(children, { hidden: active })}
    {active && <div className="vtc-catalog-filters vtc-folder-hits" key={query}>
      {rows.map(row => <button key={row.path} title={row.path} onClick={() => locate(row.path)} onContextMenu={event => onMenu?.(event, row)}>
        {FolderIcon}<span><span>{highlight(row.name)}</span>
          {row.name !== row.path && <span>{highlight(/[\\/]/.test(query) ? row.path : row.path.slice(0, row.path.lastIndexOf('/')))}</span>}
        </span><small>{row.count}</small>
      </button>)}
      {!total && <p className="vtc-empty-note" role="status">没有匹配的文件夹。</p>}
      {rows.length < total && <button onClick={() => setLimit(limit + 80)}>更多文件夹（{rows.length} / {total}）</button>}
    </div>}
  </>;
}

export function Explorer({ controller, library, active }: { controller: TelecommandController; library: LibraryController; active: boolean }) {
  const state = useTc(controller), protocolList = useRef<HTMLDivElement>(null), binList = useRef<HTMLDivElement>(null);
  const protocolPage = state.page === 'edit' || state.page === 'generate';
  const catalog = state.page === 'catalog';
  const [folderCollapsed, setFolderCollapsed] = useState<Record<string, boolean>>({});
  const folderKey = (key: string) => `${state.modelId}:${state.presetFolder === undefined ? "bin" : "preset"}-folder:${key}`;
  const isCollapsed = (key: string) => folderCollapsed[folderKey(key)] ?? controller.scrollPositions.get(folderKey(key)) === 1;
  const index = state.catalogIndex;
  const filter = state.catalogFilter;
  const definitions = state.protocolDraft?.commands;
  const presets = React.useMemo(() => presetCommands(definitions ?? []), [definitions]);
  const [byCategory, setByCategory] = useState(true);
  useEffect(() => setByCategory(true), [state.modelId, state.protocol?.resourceId]);
  const [expanded, setExpanded] = useState('');
  const templateLibrary = !!definitions?.some(c => c.metadata?.vtsuite_template_id);
  const grouped = templateLibrary || !!presets.length;
  useEffect(() => setExpanded(''), [state.modelId, state.protocol?.resourceId, state.commandQuery]);
  const presetView = !!presets.length && state.presetFolder !== undefined;
  const selectedFolder = presetView ? state.presetFolder : filter?.folder;
  const structures = React.useMemo(() => {
    if (!grouped || !definitions) return [];
    const matches = createSearchMatcher(state.commandQuery);
    return protocolStructures(definitions).flatMap(group => {
      const folder = structureCategory(group);
      const choices = group.members.filter(c => matches([folder, group.name, c.name, c.command_id, c.category, c.description,
        displayCommandCode(c.command_id, c.metadata?.sunwise_control)]));
      return choices.length ? [{ ...group, choices, folder }] : [];
    });
  }, [grouped, definitions, state.commandQuery]);
  const sections = React.useMemo(() => {
    if (!grouped) return [];
    const matches = createSearchMatcher(state.commandQuery);
    return protocolSections(structures, byCategory, state.protocolDraft?.categories ?? [], definitions ?? [],
      name => matches([name]));
  }, [grouped, structures, byCategory, state.protocolDraft?.categories, definitions, state.commandQuery]);
  const visibleInstances = expanded ? (structures.find(group => group.key === expanded)?.choices ?? [])
    : sections.flatMap(([folder, groups]) => folder && !state.commandQuery && state.collapsedCategories.includes('template:' + folder)
      ? [] : groups.filter(group => !group.preset).flatMap(group => group.choices));
  const presetFolders = React.useMemo(() => {
    const counts = new Map<string, number>();
    for (const row of presets) {
      const path = row.category || '未分类';
      counts.set(path, (counts.get(path) ?? 0) + 1);
    }
    return catalogTree([...counts].map(([path, count]) => ({ path, count })), [...counts.keys()].map(path => path.split('/')[0]));
  }, [presets]);
  const sources = library.getSnapshot().sources;
  const folders = React.useMemo(() => {
    const roots = sources.filter(row => row.modelId === state.modelId &&
      row.type === 'directory' && row.resourceKind === 'command_library').map(row => row.absolutePath);
    return catalogTree(index?.folders ?? [], roots);
  }, [sources, state.modelId, index?.folders]);
  useEffect(() => {
    if (!catalog || !filter?.folder || !index || index.revision !== state.catalogRevision ||
        controller.getSnapshot().catalogFilter !== filter) return;
    const selected = catalogSelection(index.folders, filter.folder);
    if (selected !== filter.folder)
      controller.patch({ catalogFilter: selected ? { ...filter, folder: selected } : undefined });
  }, [controller, catalog, filter, index, state.catalogRevision]);
  useEffect(() => {
    const folder = state.presetFolder;
    if (folder !== undefined && (!presets.length || folder && !presets.some(row =>
      (row.category || '未分类') === folder || row.category?.startsWith(folder + '/'))))
      controller.patch({ presetFolder: presets.length ? '' : undefined });
  }, [controller, presets, state.presetFolder]);
  const actions = useRef(Promise.resolve());
  const viewRevision = useRef(0);
  useEffect(() => () => { viewRevision.current++; }, [active, state.modelId, state.page, state.binQuery]);
  useEffect(() => {
    if (!active) return;
    // The panel already synchronizes resources on activation. An unconditional
    // refresh also invalidates every other plugin's directory cache.
    if (!state.modelId) void library.refresh();
    void controller.refreshStatus();
    const timer = setInterval(() => void controller.refreshStatus(), 3000);
    return () => clearInterval(timer);
  }, [active, state.modelId, controller, library]);
  useEffect(() => { if (!active || !protocolPage || !state.protocol) return; const timer = setTimeout(() => void controller.refreshCommands(), 180); return () => clearTimeout(timer); }, [active, protocolPage, state.modelId, state.commandQuery, state.protocol?.resourceId, state.protocolDraft?.commands.length]);
  useLayoutEffect(() => {
    const element = protocolPage ? protocolList.current : catalog ? binList.current : null;
    if (element) element.scrollTop = controller.scrollPositions.get(state.modelId + ':explorer:' + (protocolPage ? 'protocol' : 'bin')) ?? 0;
  }, [state.modelId, protocolPage, catalog, controller]);
  useLayoutEffect(() => {
    if (!active || !protocolPage || !state.revealCategory) return;
    if (grouped && !byCategory) { setByCategory(true); return; }
    const target = Array.from(protocolList.current?.querySelectorAll<HTMLButtonElement>('[data-category]') ?? [])
      .find(button => button.dataset.category === state.revealCategory);
    target?.scrollIntoView({ block:'nearest' });
    target?.focus({ preventScroll:true });
    controller.patch({revealCategory:undefined},state.modelId);
  }, [active, protocolPage, grouped, byCategory, state.revealCategory, state.modelId, controller]);
  useEffect(() => {
    if (state.modal?.kind !== 'resource-menu') return;
    const close = (event: MouseEvent) => { if (!(event.target instanceof Element) || !event.target.closest('[data-resource-context-menu]')) controller.patch({ modal: null }); };
    const key = (event: KeyboardEvent) => { if (event.key === 'Escape') controller.patch({ modal: null }); };
    window.addEventListener('mousedown', close); window.addEventListener('keydown', key);
    return () => { window.removeEventListener('mousedown', close); window.removeEventListener('keydown', key); };
  }, [state.modal?.kind]);

  const highlight = useSearchHighlight(state.commandQuery ?? '');
  const searchingCommands = !!state.commandQuery?.trim();
  const shownCategories = [...new Set(state.commands.map(command => String(command.category || '未分类')))];
  const categories: string[] = searchingCommands ? shownCategories
    : state.protocolDraft?.categories ?? state.protocol?.categories ?? shownCategories;
  const [collapsedMatches, setCollapsedMatches] = useState<string[]>([]);
  useEffect(() => setCollapsedMatches([]), [state.modelId, state.protocol?.resourceId, state.commandQuery]);
  const collapsedCategories = searchingCommands ? collapsedMatches : state.collapsedCategories;
  const toggleCategory = (name: string) => {
    const next = collapsedCategories.includes(name) ? collapsedCategories.filter(entry => entry !== name) : [...collapsedCategories, name];
    if (searchingCommands) setCollapsedMatches(next);
    else controller.patch({ collapsedCategories: next });
  };
  const openMenu = (event: React.MouseEvent, context: ResourceContext, extra: Partial<MenuState> = {}) => {
    if (context.startsWith('protocol-') && !state.protocol) return;
    event.preventDefault(); event.stopPropagation();
    controller.patch({ modal: { kind: 'resource-menu', context, x: event.clientX, y: event.clientY, ...extra } });
  };
  const selectCommandRow = (event: React.MouseEvent, commandId: string) => {
    const ordered = (grouped ? visibleInstances : state.commands).map(command => command.command_id);
    const current = grouped ? state.selectedCommandIds.filter(id => ordered.includes(id)) : state.selectedCommandIds;
    controller.patch({ selectedCommandIds: selectionFromTree(ordered, current, commandId, event) });
    if (!event.ctrlKey && !event.metaKey && !event.shiftKey) void controller.selectCommand(commandId, true);
  };
  const selectBinFor = async (resourceId: string) => {
    if (controller.getSnapshot().binId !== resourceId) await controller.selectBin(resourceId);
    const current = controller.getSnapshot();
    return current.modelId === state.modelId && current.page === 'catalog' && current.binId === resourceId;
  };
  // Serialize tree actions. A slow first click may still be reading when the
  // double click arrives. The controller otherwise ignores work while busy.
  const schedule = (action: () => Promise<unknown>) => {
    const revision = viewRevision.current;
    actions.current = actions.current.then(async () => {
      const current = controller.getSnapshot();
      if (revision !== viewRevision.current || current.modelId !== state.modelId || current.page !== 'catalog' || current.modal) return;
      if (current.busy) {
        controller.patch({ error: '当前任务尚未完成，请稍后重试。' });
        return;
      }
      await action();
    }).catch(error => controller.patch({ error: String(error) }, state.modelId));
  };
  const enqueue = (ids: string[]) => {
    if (ids.length) schedule(() => controller.enqueueBins(ids, state.modelId));
  };
  const invokeMenu = async (menu: MenuState, id: string) => {
    if (id === 'category-new') {
      controller.patch({ modal: { kind: 'create-category' }, error: '' });
      return;
    }
    controller.patch({ modal: null });
    if (id === 'protocol-refresh') { await controller.reloadProtocol(); return; }
    if (id === 'category-copy' || id === 'category-move') { controller.patch({ modal: { kind: id, category: menu.category ?? '', targetParent: '' } }); return; }
    if (id === 'command-copy-batch') { controller.stageCopyCommands(menu.commandIds ?? state.selectedCommandIds); return; }
    if (id === 'command-export' || id === 'command-export-batch' || id === 'category-export') {
      const draft = controller.snapshotForExport();
      const ids = id === 'category-export' ? draft.commands.filter(command => command.category === menu.category || command.category?.startsWith((menu.category ?? '') + '/')).map(command => command.command_id) : id === 'command-export' ? [menu.commandId!] : menu.commandIds ?? state.selectedCommandIds;
      if (!ids.length) { controller.patch({ error: '所选分类中没有可导出的指令。' }); return; }
      controller.patch({ modal: { kind: 'export', exportType: 'protocol', commandIds: ids, directory: '', filename: (id === 'category-export' ? String(menu.category).split('/').at(-1) : ids.length === 1 ? ids[0] : '所选指令') + '.json' } }); return;
    }
    if (id === 'category-toggle') {
      const value = menu.category ?? '';
      toggleCategory(grouped ? 'template:' + value : value); return;
    }
    if (id === 'command-new') { controller.patch({ modal: newProtocolModal(state.protocolDraft?.commands ?? state.commands, menu.category) }); return; }
    if (id === 'category-rename') { controller.patch({ modal: { kind: 'category', category: menu.category ?? '', newCategory: menu.category ?? '', operation: 'rename' } }); return; }
    if (id === 'category-remove') { controller.patch({ modal: { kind: 'category', category: menu.category ?? '', newCategory: '', operation: 'remove' } }); return; }
    if (id === 'command-edit' && menu.commandId) { await controller.selectCommand(menu.commandId, true, 'edit'); return; }
    if (id === 'command-generate' && menu.commandId) { await controller.selectCommand(menu.commandId, true, 'generate'); return; }
    if (id === 'command-clone' && menu.commandId) { const source = state.protocolDraft?.commands.find(command => command.command_id === menu.commandId); controller.patch({ modal: { kind: 'command-clone', sourceCommandId: menu.commandId, commandId: suggestCloneId(menu.commandId, state.commands), name: (source?.name ?? menu.name ?? menu.commandId) + ' 副本' } }); return; }
    if (id === 'command-move' && menu.commandId) { controller.patch({ modal: { kind: 'move-category', commandIds: [menu.commandId], category: state.protocolDraft?.commands.find(command => command.command_id === menu.commandId)?.category ?? '' } }); return; }
    if (id === 'command-remove' && menu.commandId) { controller.patch({ modal: { kind: 'command-remove', commandId: menu.commandId, name: menu.name } }); return; }
    if (id === 'command-move-batch') { const commandIds = menu.commandIds ?? state.selectedCommandIds; controller.patch({ modal: { kind: 'move-category', commandIds, category: '' } }); return; }
    if (id === 'command-remove-batch') { const commandIds = menu.commandIds ?? state.selectedCommandIds; controller.patch({ modal: { kind: 'command-remove', commandIds } }); return; }
    if (id === 'bin-open-file') { controller.patch({ modal: { kind: 'resource', resourceType: 'bin', action: 'open-file', path: '', candidates: [], registration: false } }); return; }
    if (id === 'bin-open-directory') { controller.patch({ modal: { kind: 'resource', resourceType: 'bin', action: 'open-directory', path: '', candidates: [], registration: false } }); return; }
    if (id === 'bin-clear') { controller.patch({ modal: { kind: 'clear-bins' } }); return; }
    if (id === 'bin-refresh' && menu.context === 'bin-empty') { await controller.refreshWorkset(); return; }
    if (id === 'bin-load-all' && menu.context === 'bin-empty') { await controller.scanBinLibraries(); return; }
    if (menu.context === 'bin-directory' && menu.folder) {
      const folder = menu.folder;
      if (id === 'bin-batch-interface') {
        controller.patch({ modal: { kind: 'bin-batch-interface', folder } });
        return;
      }
      if (id === 'bin-remove-directory') {
        controller.patch({ modal: { kind: 'remove-bin', folder, count: menu.count } });
        return;
      }
      const paths = catalogSources(index?.folders ?? [], folder);
      if (id === 'bin-refresh') {
        if (paths.length === 1 && paths[0] === folder) await controller.openBinDirectory(folder);
        else await controller.refreshWorkset();
        return;
      }
      await controller.work('定位指令目录', async modelId => {
        const path = paths[0];
        const target = await controller.request('resolve_path', { path, binDirectory: true }, modelId);
        if (paths.length > 1) controller.patch({ notice: '该目录合并了 ' + paths.length + ' 个来源，已定位到第一个来源 ' + path }, modelId);
        if (!target.resourceId || target.type !== 'directory') throw Error('请选择已登记的指令目录。');
        const resourceId = target.resourceId;
        if (id === 'bin-locate') await controller.request('locate', { resourceId }, modelId);
      });
      return;
    }
    if (id === 'bin-batch-interface' && menu.resourceIds?.length) {
      controller.patch({ error: '', modal: { kind: 'bin-batch-interface', resourceIds: menu.resourceIds } });
      return;
    }
    if (id === 'bin-enqueue') {
      if (menu.stage) schedule(menu.stage);
      else enqueue(menu.resourceIds ?? []);
      return;
    }
    if (id === 'bin-edit') { menu.edit?.(); return; }
    if (id === 'bin-decode' && menu.resourceId) { void controller.inspectCommand({ resourceId: menu.resourceId! }); return; }
    await dispatchBinMenuAction(menu.context, id, menu.resourceId, menu.resourceIds, menu.name, {
      selectFile: selectBinFor,
      locate: async resourceId => { await controller.work('定位资源', async modelId => { await controller.request('locate', { resourceId }, modelId); controller.patch({ notice: '已向文件管理器发送定位请求。' }, modelId); }); },
      remove: (resourceIds, name) => controller.patch({ modal: { kind: 'remove-bin', resourceId: resourceIds[0], resourceIds, name } }),
      refreshDirectory: async resourceId => { await controller.work('刷新 BIN 文件夹', async modelId => { await controller.api('tc.bin.workset.openDirectory', { resourceId }, modelId); controller.catalogChanged(modelId); }); },
      runFileAction: async (action, resourceId, name) => {
        if (action === 'bin-verify') { await controller.verifyBin(); return; }
        if (action === 'bin-export') controller.patch({ modal: { kind: 'export', exportType: 'bin', directory: '', filename: name ?? 'command.bin' } });
      },
    });
  };

  const menu = state.modal?.kind === 'resource-menu' ? state.modal as MenuState : undefined;
  const pendingProtocol = state.dirty || state.protocolDraft?.dirty || state.externalChange;
  const categoryPaths = [...new Set(categories.flatMap(category => { const parts = category.split('/').filter(Boolean); return parts.map((_, index) => parts.slice(0, index + 1).join('/')); }))];
  const renderCommand = (command: Record<string, any>) => {
    const category = command.category || '未分类';
    const multiSelected = state.selectedCommandIds.includes(command.command_id);
    const selected = command.command_id === state.commandId || multiSelected;
    return <button className={'vtc-command-row' + (selected ? ' is-selected' : '')} data-command-id={command.command_id} aria-selected={selected} key={command.command_id}
      {...commandDragProps(!pendingProtocol && state.protocol?.resourceId ? {
        kind: 'command', modelId: state.modelId, resourceId: state.protocol.resourceId,
        name: command.name || command.command_id, commandId: command.command_id,
      } : undefined)}
      title={[command.name, command.command_id, command.description,
        pendingProtocol ? '保存或刷新协议后可拖入测试细则' : '可拖入测试细则'].filter(Boolean).join('\n')}
      onClick={event => selectCommandRow(event, command.command_id)}
      onDoubleClick={() => { controller.patch({ selectedCommandIds: [command.command_id] }); void controller.selectCommand(command.command_id, true, 'generate'); }}
      onContextMenu={event => {
        const row = { commandId: command.command_id, category, name: command.name };
        const selection = grouped ? visibleInstances.map(c => c.command_id).filter(id => state.selectedCommandIds.includes(id)) : state.selectedCommandIds;
        if (selection.length > 1 && multiSelected) {
          openMenu(event, 'protocol-commands', { ...row, commandIds: selection });
        } else {
          controller.patch({ selectedCommandIds: [command.command_id] });
          openMenu(event, 'protocol-command', row);
        }
      }}>
      <span className="vtc-command-name">{highlight(command.name)}</span>
      <span className="vtc-command-id">{highlight(displayCommandCode(command.command_id, command.vtcNode ?? command.metadata?.sunwise_control))}</span>
    </button>;
  };
  const renderCategory = (category: string): React.ReactNode => {
    const children = categoryPaths.filter(path => path.includes('/') && path.slice(0, path.lastIndexOf('/')) === category);
    const direct = state.commands.filter(command => (command.category || '未分类') === category);
    const collapsed = collapsedCategories.includes(category);
    const categoryName = category.split('/').at(-1);
    const depth = category.split('/').length - 1;
    return <section className="vtc-category-node" key={category} role="treeitem" aria-expanded={!collapsed}
      style={{ '--tc-category-depth': depth } as React.CSSProperties}
      onContextMenu={event => openMenu(event, 'protocol-category', { category })}>
      <button className="vtc-category" data-category={category} title={category} aria-expanded={!collapsed} onClick={() => toggleCategory(category)}>
        <span className="vtc-tree-chevron" aria-hidden="true">{collapsed ? '▸' : '▾'}</span>
        <span className="vtc-tree-folder-icon" aria-hidden="true">{FolderIcon}</span>
        <span className="vtc-category-name">{highlight(categoryName ?? '')}</span>
        <small className="vtc-folder-count">{direct.length}</small>
      </button>
      {!collapsed && <div role="group">
        {direct.map(renderCommand)}
        {children.map(renderCategory)}
      </div>}
    </section>;
  };
  const activeFolders = presetView ? presetFolders : folders;
  const selectFolder = (path: string) => controller.patch(presetView ? { presetFolder: path } : { catalogFilter: { folder: path, openedOnly: true } });
  const reveal = useRef<string>();
  const locateFolder = (path: string) => {
    // Open only ancestors. Rows retain their original case and full path.
    const parents: Record<string, boolean> = {};
    let level = activeFolders;
    const key = path.toLowerCase();
    while (level.size) {
      const ancestor = [...level.values()].find(row => key.startsWith(row.path.toLowerCase() + '/'));
      if (!ancestor) break;
      parents[folderKey(ancestor.path)] = false;
      controller.scrollPositions.set(folderKey(ancestor.path), 0);
      level = ancestor.children;
    }
    setFolderCollapsed(previous => ({ ...previous, ...parents }));
    reveal.current = path;
    selectFolder(path);
  };
  useLayoutEffect(() => {
    if (!reveal.current || reveal.current !== selectedFolder) return;
    const button = binList.current?.querySelector<HTMLButtonElement>('.vtc-filter-row[data-active=true] button[aria-pressed=true]');
    button?.scrollIntoView({ block: 'nearest' });
    button?.focus({ preventScroll: true });
    reveal.current = undefined;
  });
  const folderMenu = presetView ? undefined : (event: React.MouseEvent, node: CatalogBranch) =>
    openMenu(event, 'bin-directory', { folder: node.path, count: node.count,
      x: Math.max(0, Math.min(event.clientX, window.innerWidth - 236)),
      y: Math.max(0, Math.min(event.clientY, window.innerHeight - 174)) });
  const catalogFolders = <CatalogFolders folders={activeFolders} selected={selectedFolder} onMenu={folderMenu}
    isCollapsed={isCollapsed} onToggle={(path, collapsed) => {
      const key = folderKey(path);
      setFolderCollapsed(current => ({ ...current, [key]: collapsed }));
      controller.scrollPositions.set(key, collapsed ? 1 : 0);
    }} onSelect={selectFolder}/>;
  const sceneFolder = active && state.modelId && state.page === 'generate' &&
    <SceneProtocols key={state.modelId + ':' + state.commandQuery} controller={controller}
      model={state.modelId} current={false} query={state.commandQuery ?? ''}/>;
  const onTreeKeyDown = (event: React.KeyboardEvent<HTMLElement>) => {
    if (!protocolPage || grouped) return;
    const target = event.target as HTMLElement;
    if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement || target.closest('[data-resource-context-menu]')) return;
    const commandRow = target.closest<HTMLElement>('.vtc-command-row'), category = target.closest<HTMLButtonElement>('.vtc-category');
    const sceneButton = target.closest<HTMLButtonElement>('.vs-protocols button');
    if (!sceneButton && (event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'a') {
      if (protocolPage) controller.patch({ selectedCommandIds: state.commands.map(command => String(command.command_id)) });
      event.preventDefault(); return;
    }
    if (category && (event.key === 'ArrowLeft' || event.key === 'ArrowRight')) {
      const path = category.dataset.category; if (!path) return;
      const collapsed = collapsedCategories.includes(path), shouldCollapse = event.key === 'ArrowLeft';
      if (shouldCollapse && !collapsed || !shouldCollapse && collapsed) toggleCategory(path);
      event.preventDefault(); return;
    }
    const current = commandRow ?? category ?? sceneButton;
    if (!current) return;
    const collection = Array.from(protocolList.current?.querySelectorAll<HTMLElement>('.vtc-category, .vtc-command-row, .vs-protocols button:not(:disabled)') ?? []).filter(item => item.getClientRects().length);
    const step = event.key === 'ArrowDown' ? 1 : event.key === 'ArrowUp' ? -1 : 0;
    if (step) {
      const at = collection.indexOf(current), next = collection[at + step]; if (!next) return;
      next.focus();
      if (next.matches('.vtc-command-row')) {
        const id = next.dataset.commandId; if (id) controller.patch({ selectedCommandIds: selectionFromTree(state.commands.map(command => String(command.command_id)), state.selectedCommandIds, id, event) });
      }
      event.preventDefault(); return;
    }
    if (event.key !== 'Enter') return;
    if (commandRow) {
      const commandId = commandRow.dataset.commandId; if (!commandId) return;
      const page = event.shiftKey ? 'generate' : event.ctrlKey || event.metaKey ? 'edit' : state.page === 'edit' ? 'edit' : 'generate';
      controller.patch({ selectedCommandIds: [commandId] }); void controller.selectCommand(commandId, true, page); event.preventDefault();
    }
  };
  return <section className="vtc-explorer" aria-label="遥控资源管理器" onKeyDown={onTreeKeyDown}>
    {active && state.page === 'scenes' && <SceneSidebar controller={controller} model={state.modelId}/>}
    {active && state.page === 'split' && <ZlqSplitSidebar controller={controller}/>}
    <div className="vtc-explorer-mode" hidden={!protocolPage}>
      <div className="vtc-tree-heading"><strong>{grouped ? '基础协议' : '遥控协议'} · {grouped ? structures.length : state.commandTotal}</strong>
        {grouped && <button className="vtc-clear-open" title="跨目录的基础协议只列一次。原分类见指令库中的预设指令" onClick={() => setByCategory(!byCategory)}>
          {byCategory ? '平铺' : '按分类'}</button>}
      </div>
      <div className="vtc-explorer-search">
        <input type="search" aria-label="遥控指令搜索" title="多个关键词用空格分隔" placeholder="搜索编号、名称、分类或说明" value={state.commandQuery} onChange={event => controller.patch({ commandQuery: event.target.value })}/>
        <ClearSearch value={state.commandQuery ?? ''} label="清空指令搜索" onClear={() => controller.patch({ commandQuery: '' })}/>
      </div>
      {grouped ? <div className="vtc-command-tree" ref={protocolList} aria-label="协议结构" onContextMenu={e => openMenu(e,'protocol-empty')}
          onKeyDown={e => {
            const row = (e.target as HTMLElement).closest('button');
            if (!row) return;
            if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'a' && row.matches('.vtc-command-row')) {
              controller.patch({ selectedCommandIds: visibleInstances.map(c => c.command_id) });
              e.preventDefault(); return;
            }
            if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
            const rows = Array.from(e.currentTarget.querySelectorAll('button:not(:disabled)'));
            const next = rows[rows.indexOf(row) + (e.key === 'ArrowUp' ? -1 : 1)];
            if (next instanceof HTMLButtonElement) { e.preventDefault(); next.focus(); }
          }}>
        {sceneFolder}
        {sections.map(([folder, groups]) => {
          const key = 'template:' + folder;
          const collapsed = !!folder && collapsedCategories.includes(key);
          return <section key={folder} className="vtc-category-node" style={{ '--tc-category-depth': 0 } as React.CSSProperties}>
            {folder && <button className="vtc-category" data-category={folder} title={folder} aria-expanded={!collapsed}
              onContextMenu={event => {
                if (!presets.length || !groups.length) openMenu(event, 'protocol-category', {category:folder});
              }}
              onClick={() => toggleCategory(key)}>
              <span aria-hidden="true">{collapsed ? '▸' : '▾'}</span>{FolderIcon}
              <span className="vtc-category-name">{highlight(folder)}</span><small className="vtc-folder-count">{groups.length}</small>
            </button>}
            {!collapsed && groups.map(group => {
              const selected = group.members.some(row => row.command_id === state.commandId);
              // Start a new scene from the single-slot definition. Exact instance
              // searches and an already-selected combination still take precedence.
              const row = group.choices.find(c => c.command_id === state.commandId)
                ?? (group.scene ? group.choices.find(c => c.metadata.sunwise_control.unit_id === 1) : undefined)
                ?? group.choices[0];
              const code = displayCommandCode(row.command_id, row.metadata?.sunwise_control);
              if (templateLibrary && !group.preset) return renderCommand(row);
              const open = expanded === group.key;
              return <React.Fragment key={group.key}>
                <div className="vtc-template-line">
                  <button className="vtc-structure-row" aria-pressed={selected} disabled={!!state.busy}
                    title={group.name + ' · ' + row.name + ' · ' + code}
                    onClick={() => {
                      if (state.commandId === row.command_id && state.definition && !state.reedit && !state.presetSession) return;
                      // Selecting a protocol uses its remembered inputs even if
                      // the same definition also has a shortcut in the catalog.
                      controller.patch({ selectedCommandIds: [row.command_id] });
                      void controller.selectCommand(row.command_id, true);
                    }}>
                    <span>{highlight(group.name)}</span>
                  </button>
                  <button className="vtc-template-instances" aria-expanded={open}
                    title={group.preset ? '展开匹配的实例，可右键操作或拖入测试细则' : '展开指令操作'}
                    onClick={() => setExpanded(open ? '' : group.key)}>
                    {group.preset ? group.members.length + ' 实例' : highlight(code)} {open ? '▴' : '▾'}
                  </button>
                </div>
                {open && <div role="group" aria-label={group.name + '的实例'}>{group.choices.map(renderCommand)}</div>}
              </React.Fragment>;
            })}
          </section>;
        })}
        {!sections.length && <p className="vtc-empty-note">没有匹配的协议结构。</p>}
      </div> : <div className="vtc-command-tree" role="tree" aria-label="协议指令" aria-multiselectable="true" ref={protocolList} onContextMenu={event => openMenu(event, 'protocol-empty')} onScroll={event => controller.scrollPositions.set(state.modelId + ':explorer:protocol', event.currentTarget.scrollTop)}>
        {sceneFolder}
        {[...categoryPaths.filter(path => !path.includes('/'))].map(renderCategory)}
        {!state.commands.length && <p className="vtc-empty-note">{state.commandQuery ? '没有匹配的指令。' : state.protocol ? '当前协议库没有指令。' : '请先打开遥控协议库。'}</p>}
        {state.commandOffset !== undefined && <button className="vtc-load-more" onClick={() => void controller.refreshCommands(state.commandOffset)}>继续加载指令（{state.commands.length}/{state.commandTotal}）</button>}
      </div>}
    </div>
    <div className="vtc-explorer-mode" hidden={!catalog}>
      <div className="vtc-tree-heading vtc-workset-heading">
        <strong>指令工作集</strong>
        {!presetView && <button type="button" className="vtc-clear-open" title="加载文件或加载目录" aria-haspopup="menu"
          onClick={event => {
            const rect = event.currentTarget.getBoundingClientRect();
            controller.patch({ modal: { kind: 'resource-menu', context: 'bin-empty', x: rect.left, y: rect.bottom } });
          }}>加载 ▾</button>}
        {!presetView && <button className="vtc-clear-open" title="清空工作集（保留文件和登记）" aria-label="清空工作集" disabled={!!state.busy || !index?.opened}
          onClick={() => controller.patch({ modal: { kind: 'clear-bins' } })}>清空</button>}
      </div>
      {!!presets.length && <div className="vtc-library-switch">
        <button aria-pressed={!presetView} onClick={() => controller.patch({ presetFolder: undefined })}>BIN{index ? ' · ' + index.opened : ''}</button>
        <button aria-pressed={presetView} onClick={() => controller.patch({ presetFolder: '' })}>预设指令 · {presets.length}</button>
      </div>}
      <FolderBrowser key={state.modelId + ':' + presetView} folders={activeFolders} onLocate={locateFolder} onMenu={folderMenu}>
      {presetView ? <div className="vtc-catalog-filters" ref={binList}>
        <button aria-pressed={!state.presetFolder} onClick={() => controller.patch({ presetFolder: '' })}>
          全部预设<small>{presets.length}</small></button>
        <div className="vtc-filter-divider"/>
        {catalogFolders}
      </div> : <div className="vtc-catalog-filters" ref={binList} onContextMenu={event => openMenu(event, 'bin-empty')}
        onScroll={event => controller.scrollPositions.set(state.modelId + ':explorer:bin', event.currentTarget.scrollTop)}>
        <button title="仅显示已加载的指令，重启保留。移除不影响原文件" aria-pressed={!filter?.folder}
          onClick={() => controller.patch({ catalogFilter: undefined })}>全部已加载<small>{index?.opened}</small></button>
        {!!folders.size && <div className="vtc-filter-divider"/>}
        {catalogFolders}
      </div>}
      </FolderBrowser>
    </div>
    {menu && <div data-resource-context-menu role="menu" aria-label={menu.context} className="vtc-resource-context-menu" style={{ left: menu.x, top: menu.y }} onContextMenu={event => event.preventDefault()}>{resourceMenuItems(menu.context).filter(item => item.id !== 'bin-edit' || menu.edit).map(item => <React.Fragment key={item.id}>{item.separatorBefore && <hr role="separator"/>}<button role="menuitem" onClick={() => void invokeMenu(menu, item.id)}>{item.label}</button></React.Fragment>)}</div>}
  </section>;
}

function suggestCloneId(commandId: string, commands: Record<string, any>[]) {
  const used = new Set(commands.map(command => command.command_id));
  let suffix = 1, candidate = commandId + '_COPY';
  while (used.has(candidate)) candidate = commandId + '_COPY' + suffix++;
  return candidate;
}
