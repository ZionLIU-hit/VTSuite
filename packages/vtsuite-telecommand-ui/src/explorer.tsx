import { commandDragProps } from '../../vtsuite-library-ui/src/command-drag.js';
import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { LibraryController } from '../../vtsuite-library-ui/src/client.js';
import { TelecommandController } from './controller.js';
import { useTc } from './components.js';
import { resourceMenuItems, type ResourceContext } from './resource-menus.js';
import { buildBinTree, dispatchBinMenuAction, selectionFromTree, type BinTreeNode } from './resource-tree.js';

interface MenuState { kind: 'resource-menu'; context: ResourceContext; x: number; y: number; commandId?: string; commandIds?: string[]; category?: string; resourceId?: string; resourceIds?: string[]; name?: string }

const FolderIcon = <svg aria-hidden="true" viewBox="0 0 16 16" width="13" height="13" fill="currentColor"><path d="M1.75 2.5A1.25 1.25 0 0 0 .5 3.75v8.5c0 .69.56 1.25 1.25 1.25h12.5c.69 0 1.25-.56 1.25-1.25V5.5c0-.69-.56-1.25-1.25-1.25H7.62L6.37 2.86A1.25 1.25 0 0 0 5.45 2.5H1.75Z"/></svg>;

export function Explorer({ controller, library, active }: { controller: TelecommandController; library: LibraryController; active: boolean }) {
  const state = useTc(controller), protocolList = useRef<HTMLDivElement>(null), binList = useRef<HTMLDivElement>(null);
  const [folderCollapsed, setFolderCollapsed] = useState<Record<string, boolean>>({});
  const [selectedBinsByModel, setSelectedBinsByModel] = useState<Record<string, string[]>>({});
  const selectedBins = selectedBinsByModel[state.modelId] ?? [];
  useEffect(() => {
    if (!active) return;
    void library.refresh(); void controller.refreshStatus();
    if (state.modelId && state.mode === 'bin') void controller.refreshBins(); else if (state.modelId) void controller.refreshCommands();
    const timer = setInterval(() => { void controller.refreshStatus(); if (controller.getSnapshot().modelId && !controller.getSnapshot().busy) void controller.refreshBins(); }, 3000);
    return () => clearInterval(timer);
  }, [active, state.modelId]);
  useEffect(() => { if (!active || !state.protocol) return; const timer = setTimeout(() => void controller.refreshCommands(), 180); return () => clearTimeout(timer); }, [active, state.commandQuery, state.protocol?.resourceId, state.protocolDraft?.commands.length]);
  useEffect(() => { if (!active || state.mode !== 'bin') return; const timer = setTimeout(() => void controller.refreshBins(), 180); return () => clearTimeout(timer); }, [active, state.binQuery]);
  useLayoutEffect(() => { const element = state.mode === 'protocol' ? protocolList.current : binList.current; if (element) element.scrollTop = controller.scrollPositions.get(state.modelId + ':explorer:' + state.mode) ?? 0; }, [state.modelId, state.mode]);
  useEffect(() => {
    if (state.modal?.kind !== 'resource-menu') return;
    const close = (event: MouseEvent) => { if (!(event.target instanceof Element) || !event.target.closest('[data-resource-context-menu]')) controller.patch({ modal: null }); };
    const key = (event: KeyboardEvent) => { if (event.key === 'Escape') controller.patch({ modal: null }); };
    window.addEventListener('mousedown', close); window.addEventListener('keydown', key);
    return () => { window.removeEventListener('mousedown', close); window.removeEventListener('keydown', key); };
  }, [state.modal?.kind]);

  const categories: string[] = state.protocolDraft?.categories ?? state.protocol?.categories ?? [...new Set(state.commands.map((command: any) => String(command.category ?? '未分类')))];
  const openMenu = (event: React.MouseEvent, context: ResourceContext, extra: Partial<MenuState> = {}) => {
    if (context.startsWith('protocol-') && !state.protocol) return;
    event.preventDefault(); event.stopPropagation();
    controller.patch({ modal: { kind: 'resource-menu', context, x: event.clientX, y: event.clientY, ...extra } });
  };
  const selectCommandRow = (event: React.MouseEvent, commandId: string) => {
    const ordered = state.commands.map(command => command.command_id), current = state.selectedCommandIds;
    controller.patch({ selectedCommandIds: selectionFromTree(ordered, current, commandId, event) });
    if (!event.ctrlKey && !event.metaKey && !event.shiftKey) void controller.selectCommand(commandId, true);
  };
  const selectBinFor = async (resourceId: string) => {
    if (controller.getSnapshot().binId !== resourceId) await controller.selectBin(resourceId);
    if (controller.getSnapshot().binId !== resourceId) return false;
    controller.patch({ mode: 'bin' }); return true;
  };
  const selectBinRows = (event: React.MouseEvent, resourceId: string) => {
    const order = state.bins.map(row => String(row.resourceId)), current = selectedBins;
    setSelectedBinsByModel(value => ({ ...value, [state.modelId]: selectionFromTree(order, current, resourceId, event) }));
    if (event.ctrlKey || event.metaKey || event.shiftKey) return;
    void selectBinFor(resourceId);
  };
  const invokeMenu = async (menu: MenuState, id: string) => {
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
      controller.patch({ collapsedCategories: state.collapsedCategories.includes(value) ? state.collapsedCategories.filter(category => category !== value) : [...state.collapsedCategories, value] }); return;
    }
    if (id === 'command-new') { controller.patch({ modal: { kind: 'command-new', name: '新指令', commandId: suggestedCommandId(state.commands), category: menu.category ?? '未分类' } }); return; }
    if (id === 'category-new') { controller.patch({ modal: { kind: 'create-category', name: '' } }); return; }
    if (id === 'category-rename') { controller.patch({ modal: { kind: 'category', category: menu.category ?? '', newCategory: menu.category ?? '', operation: 'rename' } }); return; }
    if (id === 'category-remove') { controller.patch({ modal: { kind: 'category', category: menu.category ?? '', newCategory: '', operation: 'remove' } }); return; }
    if (id === 'command-edit' && menu.commandId) { await controller.selectCommand(menu.commandId, true, 'edit'); return; }
    if (id === 'command-generate' && menu.commandId) { await controller.selectCommand(menu.commandId, true, 'generate'); return; }
    if (id === 'command-decode') { controller.patch({ page: 'decode', binTab: 'decode' }); return; }
    if (id === 'command-clone' && menu.commandId) { const source = state.protocolDraft?.commands.find(command => command.command_id === menu.commandId); controller.patch({ modal: { kind: 'command-clone', sourceCommandId: menu.commandId, commandId: suggestCloneId(menu.commandId, state.commands), name: (source?.name ?? menu.name ?? menu.commandId) + ' 副本' } }); return; }
    if (id === 'command-move' && menu.commandId) { controller.patch({ modal: { kind: 'move-category', commandIds: [menu.commandId], category: state.protocolDraft?.commands.find(command => command.command_id === menu.commandId)?.category ?? '' } }); return; }
    if (id === 'command-remove' && menu.commandId) { controller.patch({ modal: { kind: 'command-remove', commandId: menu.commandId, name: menu.name } }); return; }
    if (id === 'command-move-batch') { const commandIds = menu.commandIds ?? state.selectedCommandIds; controller.patch({ modal: { kind: 'move-category', commandIds, category: '' } }); return; }
    if (id === 'command-remove-batch') { const commandIds = menu.commandIds ?? state.selectedCommandIds; controller.patch({ modal: { kind: 'command-remove', commandIds } }); return; }
    if (id === 'bin-open-file') { controller.patch({ modal: { kind: 'resource', resourceType: 'bin', action: 'open', path: '', candidates: [], registration: false } }); return; }
    if (id === 'bin-open-directory') { controller.patch({ modal: { kind: 'resource', resourceType: 'bin', action: 'open-directory', path: '', candidates: [], registration: false } }); return; }
    if (id === 'bin-clear') { controller.patch({ modal: { kind: 'clear-bins' } }); return; }
    await dispatchBinMenuAction(menu.context, id, menu.resourceId, menu.resourceIds, menu.name, {
      selectFile: selectBinFor,
      locate: async resourceId => { await controller.work('定位资源', async modelId => { await controller.request('locate', { resourceId }, modelId); controller.patch({ notice: '已向文件管理器发送定位请求。' }, modelId); }); },
      remove: (resourceIds, name) => controller.patch({ modal: { kind: 'remove-bin', resourceId: resourceIds[0], resourceIds, name } }),
      refreshDirectory: async resourceId => { await controller.work('刷新 BIN 文件夹', async modelId => { await controller.api('tc.bin.workset.openDirectory', { resourceId }, modelId); }); await controller.refreshBins(); },
      runFileAction: async (action, resourceId, name) => {
        if (action === 'bin-verify') { await controller.verifyBin(); return; }
        if (action === 'bin-decode') { controller.patch({ page: 'decode', binTab: 'decode' }); await controller.decodeBin(); return; }
        if (action === 'bin-settings') { controller.patch({ modal: { kind: 'bin-settings' } }); return; }
        if (action === 'bin-send') { await controller.prepareSend('bin'); return; }
        if (action === 'bin-export') controller.patch({ modal: { kind: 'export', exportType: 'bin', directory: '', filename: name ?? 'command.bin' } });
      },
    });
  };

  const menu = state.modal?.kind === 'resource-menu' ? state.modal as MenuState : undefined;
  const pendingProtocol = state.dirty || state.protocolDraft?.dirty || state.externalChange;
  const categoryPaths = [...new Set(categories.flatMap(category => { const parts = category.split('/').filter(Boolean); return parts.map((_, index) => parts.slice(0, index + 1).join('/')); }))];
  const renderCategory = (category: string): React.ReactNode => {
    const children = categoryPaths.filter(path => path.includes('/') && path.slice(0, path.lastIndexOf('/')) === category);
    const direct = state.commands.filter(command => (command.category ?? '未分类') === category);
    const collapsed = state.collapsedCategories.includes(category);
    const categoryName = category.split('/').at(-1);
    const depth = category.split('/').length - 1;
    return <section className="vtc-category-node" key={category} role="treeitem" aria-expanded={!collapsed}
      style={{ '--tc-category-depth': depth } as React.CSSProperties}
      onContextMenu={event => openMenu(event, 'protocol-category', { category })}>
      <button className="vtc-category" data-category={category} title={category} aria-expanded={!collapsed} onClick={() => controller.patch({ collapsedCategories: collapsed ? state.collapsedCategories.filter(value => value !== category) : [...state.collapsedCategories, category] })}>
        <span className="vtc-tree-chevron" aria-hidden="true">{collapsed ? '▸' : '▾'}</span>
        <span className="vtc-tree-folder-icon" aria-hidden="true">{FolderIcon}</span>
        <span className="vtc-category-name">{categoryName}</span>
        <small className="vtc-folder-count">{direct.length}</small>
      </button>
      {!collapsed && <div role="group">
        {direct.map(command => {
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
              if (state.selectedCommandIds.length > 1 && multiSelected) {
                openMenu(event, 'protocol-commands', { ...row, commandIds: state.selectedCommandIds });
              } else {
                controller.patch({ selectedCommandIds: [command.command_id] });
                openMenu(event, 'protocol-command', row);
              }
            }}>
            <span className="vtc-command-name">{command.name}</span>
            <span className="vtc-command-id">{command.command_id}</span>
          </button>;
        })}
        {children.map(renderCategory)}
      </div>}
    </section>;
  };
  const binTree = buildBinTree(state.bins, library.getSnapshot().sources);
  const refreshOpenedBins = async () => {
    await controller.work('刷新 BIN 工作集', async modelId => {
      for (const folder of binTree.filter(node => !node.row && node.resourceId)) await controller.api('tc.bin.workset.openDirectory', { resourceId: folder.resourceId }, modelId);
    });
    await controller.refreshBins();
  };
  const descendants = (node: BinTreeNode): string[] => [...(node.row ? [String(node.row.resourceId)] : []), ...[...node.children.values()].flatMap(descendants)];
  const renderBinNode = (node: BinTreeNode, depth = 0): React.ReactNode => {
    if (node.row) {
      const row = node.row, resourceId = String(row.resourceId), selected = selectedBins.includes(resourceId);
      const menuIds = selected && selectedBins.length > 1 ? selectedBins : [resourceId];
      const editing = state.binSettingsDirty && state.binId === resourceId;
      return <div className={'vtc-bin-row ' + (selected || state.binId === resourceId ? 'is-selected' : '')}
        key={node.key} role="treeitem" aria-selected={selected || state.binId === resourceId}
        onContextMenu={event => openMenu(event, menuIds.length > 1 ? 'bin-files' : 'bin-file', { resourceId, resourceIds: menuIds, name: row.file?.name })}>
        <button data-bin-resource-id={resourceId}
          {...commandDragProps(row.file && !editing ? { kind: 'bin', modelId: state.modelId, resourceId, name: node.name } : undefined)}
          title={[row.file?.path ?? row.message, row.metadata?.category, row.metadata?.commandCode, row.file && (editing ? '保存设置后可拖入测试细则' : '可拖入测试细则')].filter(Boolean).join('\n')}
          onClick={event => selectBinRows(event, resourceId)}
          onDoubleClick={async () => {
            if (!await selectBinFor(resourceId)) return;
            controller.patch({ page: 'decode', binTab: 'decode' });
            await controller.decodeBin();
          }}>
          <span>{row.metadata?.commandName || node.name}</span><small>{row.metadata?.commandCode || (row.file ? row.file.size.toLocaleString() + ' 字节' : row.status)}</small>
        </button>
      </div>;
    }
    const collapsed = folderCollapsed[node.key] ?? controller.scrollPositions.get(`${state.modelId}:bin-folder:${node.key}`) === 1;
    const toggle = () => { const next = !collapsed; setFolderCollapsed(current => ({ ...current, [node.key]: next })); controller.scrollPositions.set(`${state.modelId}:bin-folder:${node.key}`, next ? 1 : 0); };
    const resourceIds = descendants(node);
    return <section className="vtc-bin-directory" key={node.key} role="treeitem" aria-expanded={!collapsed} onContextMenu={event => { const selectedInFolder = selectedBins.filter(id => resourceIds.includes(id)); openMenu(event, 'bin-directory', { resourceId: node.resourceId, resourceIds: selectedInFolder.length > 1 ? selectedInFolder : resourceIds, name: node.name }); }}><button className="vtc-bin-folder" data-folder-key={node.key} onClick={toggle}><span className="vtc-tree-chevron" aria-hidden="true">{collapsed ? '▸' : '▾'}</span><span className="vtc-tree-folder-icon" aria-hidden="true">{FolderIcon}</span><span className="vtc-bin-folder-name">{node.name}</span><small className="vtc-folder-count">{resourceIds.length}</small></button>{!collapsed && <div role="group">{[...node.children.values()].map(child => renderBinNode(child, depth + 1))}</div>}</section>;
  };
  const onTreeKeyDown = (event: React.KeyboardEvent<HTMLElement>) => {
    const target = event.target as HTMLElement;
    if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement || target.closest('[data-resource-context-menu]')) return;
    const commandRow = target.closest<HTMLElement>('.vtc-command-row'), category = target.closest<HTMLButtonElement>('.vtc-category'), binFile = target.closest<HTMLButtonElement>('[data-bin-resource-id]'), binFolder = target.closest<HTMLButtonElement>('.vtc-bin-folder');
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'a') {
      if (state.mode === 'protocol') controller.patch({ selectedCommandIds: state.commands.map(command => String(command.command_id)) });
      else setSelectedBinsByModel(current => ({ ...current, [state.modelId]: state.bins.map(row => String(row.resourceId)) }));
      event.preventDefault(); return;
    }
    if (category && (event.key === 'ArrowLeft' || event.key === 'ArrowRight')) {
      const path = category.dataset.category; if (!path) return;
      const collapsed = state.collapsedCategories.includes(path), shouldCollapse = event.key === 'ArrowLeft';
      if (shouldCollapse && !collapsed || !shouldCollapse && collapsed) controller.patch({ collapsedCategories: collapsed ? state.collapsedCategories.filter(value => value !== path) : [...state.collapsedCategories, path] });
      event.preventDefault(); return;
    }
    if (binFolder && (event.key === 'ArrowLeft' || event.key === 'ArrowRight')) {
      const collapsed = folderCollapsed[binFolder.dataset.folderKey ?? ''] ?? controller.scrollPositions.get(`${state.modelId}:bin-folder:${binFolder.dataset.folderKey}`) === 1;
      const shouldCollapse = event.key === 'ArrowLeft';
      if (shouldCollapse && !collapsed || !shouldCollapse && collapsed) binFolder.click();
      event.preventDefault(); return;
    }
    const commandItem = commandRow ?? category;
    const binItem = binFile ?? binFolder;
    if (!commandItem && !binItem) return;
    const collection = commandItem ? Array.from(protocolList.current?.querySelectorAll<HTMLElement>('.vtc-category, .vtc-command-row') ?? []).filter(item => item.getClientRects().length) : Array.from(binList.current?.querySelectorAll<HTMLElement>('.vtc-bin-folder, [data-bin-resource-id]') ?? []).filter(item => item.getClientRects().length);
    const current = commandItem ?? binItem!;
    const step = event.key === 'ArrowDown' ? 1 : event.key === 'ArrowUp' ? -1 : 0;
    if (step) {
      const at = collection.indexOf(current), next = collection[at + step]; if (!next) return;
      next.focus();
      if (commandItem && next.matches('.vtc-command-row')) {
        const id = next.dataset.commandId; if (id) controller.patch({ selectedCommandIds: selectionFromTree(state.commands.map(command => String(command.command_id)), state.selectedCommandIds, id, event) });
      } else if (!commandItem && next.dataset.binResourceId) {
        setSelectedBinsByModel(currentSelection => ({ ...currentSelection, [state.modelId]: selectionFromTree(state.bins.map(row => String(row.resourceId)), selectedBins, next.dataset.binResourceId!, event) }));
      }
      event.preventDefault(); return;
    }
    if (event.key !== 'Enter') return;
    if (commandRow) {
      const commandId = commandRow.dataset.commandId; if (!commandId) return;
      const page = event.shiftKey ? 'generate' : event.ctrlKey || event.metaKey ? 'edit' : state.page === 'edit' ? 'edit' : 'generate';
      controller.patch({ selectedCommandIds: [commandId] }); void controller.selectCommand(commandId, true, page); event.preventDefault();
    } else if (binFile) {
      const resourceId = binFile.dataset.binResourceId; if (resourceId) void selectBinFor(resourceId); event.preventDefault();
    } else if (binFolder) {
      if (folderCollapsed[binFolder.dataset.folderKey ?? ''] ?? controller.scrollPositions.get(`${state.modelId}:bin-folder:${binFolder.dataset.folderKey}`) === 1) binFolder.click();
      event.preventDefault();
    }
  };
  return <section className="vtc-explorer" aria-label="遥控资源管理器" onKeyDown={onTreeKeyDown}>
    <div className="vtc-resource-tabs" role="tablist" aria-label="遥控资源类别">
      <button role="tab" aria-selected={state.mode === 'protocol'} onClick={() => controller.patch({ mode: 'protocol' })}>协议</button>
      <button role="tab" aria-selected={state.mode === 'bin'} onClick={() => controller.patch({ mode: 'bin' })}>BIN</button>
    </div>
    <div className="vtc-explorer-mode" hidden={state.mode !== 'protocol'}>
      <input aria-label="遥控指令搜索" placeholder="搜索指令名称或编号" value={state.commandQuery} onChange={event => controller.patch({ commandQuery: event.target.value })}/>
      <div className="vtc-command-tree" ref={protocolList} onContextMenu={event => openMenu(event, 'protocol-empty')} onScroll={event => controller.scrollPositions.set(state.modelId + ':explorer:protocol', event.currentTarget.scrollTop)}>
        {[...categoryPaths.filter(path => !path.includes('/'))].map(renderCategory)}
        {!state.commands.length && <p className="vtc-empty-note">{state.protocol ? '当前协议库没有指令。' : '没有可显示的已登记协议。'}</p>}
        {state.commandOffset !== undefined && <button className="vtc-load-more" onClick={() => void controller.refreshCommands(state.commandOffset)}>继续加载指令（{state.commands.length}/{state.commandTotal}）</button>}
      </div>
    </div>
    <div className="vtc-explorer-mode" hidden={state.mode !== 'bin'}><div className="vtc-explorer-actions"><button onClick={() => controller.patch({ modal: { kind: 'resource', resourceType: 'bin', path: '', action: 'open-file' } })}>打开文件</button><button onClick={() => controller.patch({ modal: { kind: 'resource', resourceType: 'bin', path: '', action: 'open-directory' } })}>打开目录</button><button aria-label="刷新 BIN 工作集" title="刷新" onClick={() => void refreshOpenedBins()}>↻</button></div>
      <input aria-label="BIN 文件搜索" placeholder="搜索文件、编号、名称或分类" value={state.binQuery} onChange={event => controller.patch({ binQuery: event.target.value })}/>
      <div className="vtc-bin-workset" ref={binList} onContextMenu={event => openMenu(event, 'bin-empty')} onScroll={event => controller.scrollPositions.set(state.modelId + ':explorer:bin', event.currentTarget.scrollTop)}>
        {binTree.map(node => renderBinNode(node))}
        {!state.bins.length && <p className="vtc-empty-note">没有已打开的 BIN 文件。</p>}
        {state.binOffset !== undefined && <button className="vtc-load-more" onClick={() => void controller.refreshBins(state.binOffset)}>继续加载（{state.bins.length}/{state.binTotal}）</button>}
      </div>
      <footer><span>{state.binTotal} 个已打开资源</span><button disabled={!state.bins.length || !!state.busy} onClick={() => controller.patch({ modal: { kind: 'clear-bins' } })}>清空工作集</button></footer>
    </div>
    {menu && <div data-resource-context-menu role="menu" aria-label={menu.context} className="vtc-resource-context-menu" style={{ left: menu.x, top: menu.y }} onContextMenu={event => event.preventDefault()}>{resourceMenuItems(menu.context).map(item => <React.Fragment key={item.id}>{item.separatorBefore && <hr role="separator"/>}<button role="menuitem" onClick={() => void invokeMenu(menu, item.id)}>{item.label}</button></React.Fragment>)}</div>}
  </section>;
}

function suggestedCommandId(commands: Record<string, any>[]) {
  const used = new Set(commands.map(command => command.command_id));
  let index = 1;
  while (used.has('TC_' + String(index).padStart(3, '0'))) index++;
  return 'TC_' + String(index).padStart(3, '0');
}
function suggestCloneId(commandId: string, commands: Record<string, any>[]) {
  const used = new Set(commands.map(command => command.command_id));
  let suffix = 1, candidate = commandId + '_COPY';
  while (used.has(candidate)) candidate = commandId + '_COPY' + suffix++;
  return candidate;
}
