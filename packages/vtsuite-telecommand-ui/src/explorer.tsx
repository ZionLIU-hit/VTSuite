import React, { useEffect, useLayoutEffect, useRef } from 'react';
import type { LibraryController } from '../../vtsuite-library-ui/src/client.js';
import { TelecommandController } from './controller.js';
import { useTc } from './components.js';
import { resourceMenuItems, type ResourceContext } from './resource-menus.js';

interface MenuState { kind: 'resource-menu'; context: ResourceContext; x: number; y: number; commandId?: string; commandIds?: string[]; category?: string; resourceId?: string; name?: string }

export function Explorer({ controller, library, active }: { controller: TelecommandController; library: LibraryController; active: boolean }) {
  const state = useTc(controller), protocolList = useRef<HTMLDivElement>(null), binList = useRef<HTMLDivElement>(null);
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
    if (event.ctrlKey || event.metaKey) {
      const next = current.includes(commandId) ? current.filter(id => id !== commandId) : [...current, commandId];
      controller.patch({ selectedCommandIds: next });
      return;
    }
    if (event.shiftKey) {
      const anchor = current.at(-1) ?? state.commandId;
      const from = ordered.indexOf(anchor), to = ordered.indexOf(commandId);
      const range = from < 0 || to < 0 ? [commandId] : ordered.slice(Math.min(from, to), Math.max(from, to) + 1);
      controller.patch({ selectedCommandIds: range });
      return;
    }
    controller.patch({ selectedCommandIds: [commandId] });
    void controller.selectCommand(commandId, true);
  };
  const selectBinFor = async (resourceId: string) => {
    if (controller.getSnapshot().binId !== resourceId) await controller.selectBin(resourceId);
    controller.patch({ mode: 'bin' });
  };
  const invokeMenu = async (menu: MenuState, id: string) => {
    controller.patch({ modal: null });
    if (id === 'protocol-refresh') { await controller.refreshCommands(); return; }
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
    if (id === 'command-clone' && menu.commandId) { const source = state.protocolDraft?.commands.find(command => command.command_id === menu.commandId); controller.patch({ modal: { kind: 'command-clone', sourceCommandId: menu.commandId, commandId: suggestCloneId(menu.commandId, state.commands), name: (source?.name ?? menu.name ?? menu.commandId) + ' 副本' } }); return; }
    if (id === 'command-move' && menu.commandId) { controller.patch({ modal: { kind: 'move-category', commandIds: [menu.commandId], category: state.protocolDraft?.commands.find(command => command.command_id === menu.commandId)?.category ?? '' } }); return; }
    if (id === 'command-remove' && menu.commandId) { controller.patch({ modal: { kind: 'command-remove', commandId: menu.commandId, name: menu.name } }); return; }
    if (id === 'command-move-batch') { const commandIds = menu.commandIds ?? state.selectedCommandIds; controller.patch({ modal: { kind: 'move-category', commandIds, category: '' } }); return; }
    if (id === 'command-remove-batch') { const commandIds = menu.commandIds ?? state.selectedCommandIds; controller.patch({ modal: { kind: 'command-remove', commandIds } }); return; }
    if (id === 'bin-open-file') { controller.patch({ modal: { kind: 'resource', resourceType: 'bin', action: 'open', path: '', candidates: [], registration: false } }); return; }
    if (id === 'bin-open-directory') { controller.patch({ modal: { kind: 'resource', resourceType: 'bin', action: 'open-directory', path: '', candidates: [], registration: false } }); return; }
    if (id === 'bin-refresh') { await controller.refreshBins(); return; }
    if (id === 'bin-clear') { controller.patch({ modal: { kind: 'clear-bins' } }); return; }
    if (!menu.resourceId) return;
    await selectBinFor(menu.resourceId);
    if (id === 'bin-verify') { await controller.verifyBin(); return; }
    if (id === 'bin-decode') { controller.patch({ page: 'decode', binTab: 'decode' }); await controller.decodeBin(); return; }
    if (id === 'bin-settings') { controller.patch({ modal: { kind: 'bin-settings' } }); return; }
    if (id === 'bin-send') { await controller.prepareSend('bin'); return; }
    if (id === 'bin-export') { controller.patch({ modal: { kind: 'export', exportType: 'bin', directory: '', filename: menu.name ?? 'command.bin' } }); return; }
    if (id === 'bin-locate') { await controller.work('定位 BIN', async modelId => { await controller.request('locate', { resourceId: menu.resourceId }, modelId); controller.patch({ notice: '已在文件管理器中定位资源。' }, modelId); }); return; }
    if (id === 'bin-remove' || id === 'bin-remove-directory') controller.patch({ modal: { kind: 'remove-bin', resourceId: menu.resourceId, name: menu.name } });
  };

  const menu = state.modal?.kind === 'resource-menu' ? state.modal as MenuState : undefined;
  return <section className="vtc-explorer" aria-label="遥控资源管理器">
    <div className="vtc-resource-tabs" role="tablist" aria-label="遥控资源类别">
      <button role="tab" aria-selected={state.mode === 'protocol'} onClick={() => controller.patch({ mode: 'protocol' })}>协议</button>
      <button role="tab" aria-selected={state.mode === 'bin'} onClick={() => controller.patch({ mode: 'bin' })}>BIN</button>
    </div>
    <div className="vtc-explorer-mode" hidden={state.mode !== 'protocol'}>
      <div className="vtc-current-document" onContextMenu={event => openMenu(event, 'protocol-empty')}>
        <span>当前协议库</span>{state.protocol ? <><strong title={state.protocol.file?.path}>{state.protocol.file?.name}</strong><small>{state.protocol.commandCount ?? state.commands.length} 条指令{state.dirty ? ' · 未保存' : ''}</small></> : <p>从顶部“遥控”菜单新建或打开协议库</p>}
      </div>
      <input aria-label="遥控指令搜索" placeholder="搜索指令名称或 ID" value={state.commandQuery} onChange={event => controller.patch({ commandQuery: event.target.value })}/>
      <div className="vtc-command-tree" ref={protocolList} onContextMenu={event => openMenu(event, 'protocol-empty')} onScroll={event => controller.scrollPositions.set(state.modelId + ':explorer:protocol', event.currentTarget.scrollTop)}>
        {categories.map(category => <section key={category} onContextMenu={event => openMenu(event, 'protocol-category', { category })}>
          <button className="vtc-category" aria-expanded={!state.collapsedCategories.includes(category)} onClick={() => controller.patch({ collapsedCategories: state.collapsedCategories.includes(category) ? state.collapsedCategories.filter(value => value !== category) : [...state.collapsedCategories, category] })}><span>{state.collapsedCategories.includes(category) ? '▸' : '▾'}</span>{category}<small>{state.commands.filter(command => (command.category ?? '未分类') === category).length}</small></button>
          <div hidden={state.collapsedCategories.includes(category)}>{state.commands.filter(command => (command.category ?? '未分类') === category).map(command => { const multiSelected = state.selectedCommandIds.includes(command.command_id); return <button className={'vtc-command-row ' + (command.command_id === state.commandId || multiSelected ? 'is-selected' : '')} aria-selected={multiSelected} key={command.command_id} title={command.description || command.name} onClick={event => selectCommandRow(event, command.command_id)} onDoubleClick={() => { controller.patch({ selectedCommandIds: [command.command_id] }); void controller.selectCommand(command.command_id, true, 'generate'); }} onContextMenu={event => { if (state.selectedCommandIds.length > 1 && multiSelected) openMenu(event, 'protocol-commands', { commandId: command.command_id, commandIds: state.selectedCommandIds, category, name: command.name }); else { controller.patch({ selectedCommandIds: [command.command_id] }); openMenu(event, 'protocol-command', { commandId: command.command_id, category, name: command.name }); } }}><strong>{command.name}</strong><small>{command.command_id}</small></button>; })}</div>
        </section>)}
        {!state.commands.length && <p className="vtc-empty-note">{state.protocol ? '当前协议库没有指令。右键可创建。' : '打开协议库后显示分类和指令。'}</p>}
        {state.commandOffset !== undefined && <button className="vtc-load-more" onClick={() => void controller.refreshCommands(state.commandOffset)}>继续加载指令（{state.commands.length}/{state.commandTotal}）</button>}
      </div>
    </div>
    <div className="vtc-explorer-mode" hidden={state.mode !== 'bin'}>
      <input aria-label="BIN 文件搜索" placeholder="搜索已打开 BIN" value={state.binQuery} onChange={event => controller.patch({ binQuery: event.target.value })}/>
      <div className="vtc-bin-workset" ref={binList} onContextMenu={event => openMenu(event, 'bin-empty')} onScroll={event => controller.scrollPositions.set(state.modelId + ':explorer:bin', event.currentTarget.scrollTop)}>
        {state.bins.map(row => <div className={'vtc-bin-row ' + (state.binId === row.resourceId ? 'is-selected' : '')} key={row.resourceId} onContextMenu={event => openMenu(event, row.type === 'directory' ? 'bin-directory' : 'bin-file', { resourceId: row.resourceId, name: row.file?.name })}>
          <button title={row.file?.path ?? row.message} onClick={() => { controller.patch({ binId: row.resourceId }); void controller.selectBin(row.resourceId); }}><strong>{row.file?.name ?? '不可访问的 BIN'}</strong><small>{row.file ? row.file.size.toLocaleString() + ' 字节' : row.status}</small></button>
          <button title="从工作集移除，不删除原文件" aria-label={'移除 ' + (row.file?.name ?? 'BIN')} onClick={() => controller.patch({ modal: { kind: 'remove-bin', resourceId: row.resourceId, name: row.file?.name } })}>×</button>
        </div>)}
        {!state.bins.length && <p className="vtc-empty-note">本次工作集为空。右键打开 BIN 文件或目录；列表只读取元数据。</p>}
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
