import { useSearchHighlight } from './search-highlight.js';
import { panelGroup } from './panel-ownership.js';
import { createSearchMatcher } from '../../vtsuite-library/src/search/matcher.js';
import React, { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { Context } from '@deepseek-ai/cordis';
import type { PropsRuntime, PropsRenderSlots } from '@deepseek-ai/dsh-client-ui-slots';
import type { MainPanelId } from '@deepseek-ai/dsh-client-ui-layout/client';
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client';
import type {} from '@deepseek-ai/dsh-client-ui-workspace/client';
import type { LibraryController } from './client.js';
import { FishLogo } from '@deepseek-ai/dsh-client-ui-primitives';
import { SatelliteMark, SidebarMark } from './icons.js';
import { DRAG_THRESHOLD_PX, getStandaloneWindow, isDetachablePlugin, isOutsidePluginRail } from './standalone-window.js';
import type {} from './workbench.js';

type Seats = 'sidebar.workspaces' | 'sidebar.settings' | 'sidebar.footer.action' |
  'sidebar.panellist' | 'sidebar.panellist.actions' | 'sidebar.brand.mark' |
  'sidebar.brand.name' | 'sidebar.toggle.badge' | 'vtsuite.explorer';
type SidebarContext = Pick<Context, 'slots' | 'layout' | 'uiWorkspace'>;
type PanelEntry = { id: string; label: string; order: number };

// Only the narrow rail abbreviates names. Keep the registered label for tooltips and window actions.
const railLabels = new Map([
  ['vtsuite-telecommand', '遥控'],
  ['vtsuite-telemetry', '遥测'],
  ['vtsuite-monitoring', '判读'],
  ['vtsuite-history', '历史'],
  ['vtsuite-testing', '细则'],
  ['vtsuite-testing-run', '运行'],
]);

function railLabel(panel: PanelEntry) {
  if (/^(?:插件(?:管理|中心|市场)?|社区插件|Plugins?|Plugin Manager)$/i.test(panel.label)) return '插件';
  return railLabels.get(panel.id);
}

interface Actions {
  library: LibraryController;
  modelPanel: MainPanelId;
  selectPanel(id: MainPanelId | null): void;
  toggleSidebar(): void;
  startSession(): void;
  subscribePanels(listener: () => void): () => void;
  panelRevision(): number;
  panels(): PanelEntry[];
  subscribeExplorers(listener: () => void): () => void;
  explorerRevision(): number;
  explorers(): string[];
}
type SidebarProps = PropsRuntime<'sidebar'> & PropsRenderSlots<Seats> & Actions;

/** Both panes stay mounted; mode changes never replace the Sidebar registration. */
function SharedSidebar(props: SidebarProps) {
  const { library, collapsed } = props;
  const standalone = getStandaloneWindow();
  const state = useSyncExternalStore(library.subscribe, library.getSnapshot);
  const selectedPanel = props.usePanelInfo(info => info.activePanelId);
  const effectivePanel = standalone && (!selectedPanel || panelGroup(selectedPanel) !== panelGroup(standalone.pluginId))
    ? standalone.pluginId : selectedPanel;
  const isModel = !standalone && effectivePanel === props.modelPanel;
  const hideAuthorList = effectivePanel === 'vtsuite-testing' && state.authorListHidden;
  const railOnly = !standalone && (effectivePanel === 'vtsuite-history' || !!hideAuthorList);
  const [filter, setFilter] = useState('');
  const [modelMenu, setModelMenu] = useState<{ model?: typeof state.models[number]; x: number; y: number } | null>(null);
  const [pluginMenu, setPluginMenu] = useState<{ panel: PanelEntry; x: number; y: number } | null>(null);
  const [dragPreview, setDragPreview] = useState<{ panel: PanelEntry; x: number; y: number; outside: boolean } | null>(null);
  const railRef = useRef<HTMLElement>(null);
  const dragSession = useRef<{ panel: PanelEntry; pointerId: number; startX: number; startY: number; dragging: boolean; cancelled?: boolean; element: HTMLButtonElement } | null>(null);
  const suppressClick = useRef<string | null>(null);
  const pluginMenuRef = useRef<HTMLDivElement>(null);
  useSyncExternalStore(props.subscribePanels, props.panelRevision);
  useSyncExternalStore(props.subscribeExplorers, props.explorerRevision);
  const explorers = props.explorers();
  const featurePanel = explorers.includes(String(effectivePanel)) ? String(effectivePanel) : undefined;
  const standaloneNoSidebar = !!standalone && (!featurePanel || !!hideAuthorList);
  const systemPanels = props.panels();
  const secondaryPanels = systemPanels.filter(p => /上下文|Context|自动化|Automat|技能|Skill/i.test(p.label)).sort((a,b) => { const rank = (label: string) => /上下文|Context/i.test(label) ? 0 : /自动化|Automat/i.test(label) ? 1 : 2; return rank(a.label) - rank(b.label) || a.order - b.order; });
  const pluginPanels = systemPanels.filter(p => !secondaryPanels.includes(p));
  const isDsh = !standalone && (selectedPanel === null || secondaryPanels.some(panel => panel.id === selectedPanel));
  useEffect(() => library.patch({ sidebarCollapsed: collapsed }), [collapsed]);
  const highlight = useSearchHighlight(filter);
  const matches = createSearchMatcher(filter);
  const filtered = state.models.filter(model => matches([model.name, model.code, model.description]));
  const menuRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!modelMenu) return;
    const close = (event: PointerEvent) => { if (!menuRef.current?.contains(event.target as Node)) setModelMenu(null); };
    const key = (event: KeyboardEvent) => { if (event.key === 'Escape') setModelMenu(null); };
    document.addEventListener('pointerdown', close); document.addEventListener('keydown', key);
    return () => { document.removeEventListener('pointerdown', close); document.removeEventListener('keydown', key); };
  }, [modelMenu]);
  useEffect(() => {
    if (!pluginMenu) return;
    const close = (event: PointerEvent) => { if (!pluginMenuRef.current?.contains(event.target as Node)) setPluginMenu(null); };
    const key = (event: KeyboardEvent) => { if (event.key === 'Escape') setPluginMenu(null); };
    document.addEventListener('pointerdown', close); document.addEventListener('keydown', key);
    return () => { document.removeEventListener('pointerdown', close); document.removeEventListener('keydown', key); };
  }, [pluginMenu]);
  useEffect(() => {
    if (!dragPreview) return;
    const cancel = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      const session = dragSession.current;
      // Keep capture through pointerup so cancelling over a button cannot activate it.
      if (session) session.cancelled = true;
      setDragPreview(null);
    };
    window.addEventListener('keydown', cancel);
    return () => window.removeEventListener('keydown', cancel);
  }, [!!dragPreview]);
  const startPluginDrag = (panel: PanelEntry, event: React.PointerEvent<HTMLButtonElement>) => {
    if (standalone || !isDetachablePlugin(panel.id) || event.button !== 0 || !event.isPrimary) return;
    suppressClick.current = null;
    dragSession.current = {
      panel,
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      dragging: false,
      element: event.currentTarget,
    };
    try { event.currentTarget.setPointerCapture(event.pointerId); } catch {}
  };
  const movePluginDrag = (event: React.PointerEvent<HTMLButtonElement>) => {
    const session = dragSession.current;
    if (!session || session.pointerId !== event.pointerId || session.cancelled) return;
    const distance = Math.hypot(event.clientX - session.startX, event.clientY - session.startY);
    if (!session.dragging) {
      if (distance < DRAG_THRESHOLD_PX) return;
      session.dragging = true;
    }
    const outside = isOutsidePluginRail(event.clientX, event.clientY, railRef.current?.getBoundingClientRect());
    setDragPreview({
      panel: session.panel,
      x: Math.max(12, Math.min(event.clientX + 14, window.innerWidth - 220)),
      y: Math.max(12, Math.min(event.clientY + 14, window.innerHeight - 72)),
      outside,
    });
  };
  const finishPluginDrag = (event: React.PointerEvent<HTMLButtonElement>, cancelled = false) => {
    const session = dragSession.current;
    if (!session || session.pointerId !== event.pointerId) return;
    dragSession.current = null;
    try { if (session.element.hasPointerCapture(session.pointerId)) session.element.releasePointerCapture(session.pointerId); } catch {}
    if (!session.dragging) return;
    suppressClick.current = session.panel.id;
    setTimeout(() => { if (suppressClick.current === session.panel.id) suppressClick.current = null; }, 250);
    setDragPreview(null);
    if (cancelled || session.cancelled) return;
    if (isOutsidePluginRail(event.clientX, event.clientY, railRef.current?.getBoundingClientRect())) {
      void library.openPluginWindow(session.panel.id, session.panel.label, { x: event.screenX, y: event.screenY });
    }
  };
  const openPluginMenu = (panel: PanelEntry, event: React.MouseEvent) => {
    if (standalone || !isDetachablePlugin(panel.id)) return;
    event.preventDefault();
    event.stopPropagation();
    setPluginMenu({
      panel,
      x: Math.min(event.clientX, window.innerWidth - 190),
      y: Math.min(event.clientY, window.innerHeight - 90),
    });
  };
  const openModelMenu = (event: React.MouseEvent, model?: typeof state.models[number]) => {
    event.preventDefault();
    setModelMenu({ model, x: Math.min(event.clientX, window.innerWidth - 210), y: Math.min(event.clientY, window.innerHeight - 250) });
  };
  const modelPane = useRef<HTMLDivElement>(null);
  const nativePane = useRef<HTMLDivElement>(null);
  const modelScroll = useRef(new Map<HTMLElement, number>());
  const nativeScroll = useRef(new Map<HTMLElement, number>());
  const featureScroll = useRef(new Map<string, Map<HTMLElement, number>>());
  const rememberScroll = (event: React.UIEvent, visible: boolean, positions: Map<HTMLElement, number>) => {
    if (visible && !collapsed && !railOnly && event.target instanceof HTMLElement) positions.set(event.target, event.target.scrollTop);
  };
  useLayoutEffect(() => {
    if (collapsed || railOnly) return;
    const positions = isModel ? modelScroll.current : featurePanel ? featureScroll.current.get(featurePanel) ?? new Map() : nativeScroll.current;
    const restore = () => { for (const [element, top] of positions) if (element.isConnected) element.scrollTop = top; };
    restore();
    const frame = requestAnimationFrame(restore);
    return () => cancelAnimationFrame(frame);
  }, [selectedPanel, collapsed, railOnly]);

  return <aside className="vt-sidebar" data-testid="shared-sidebar" data-mode={isModel ? 'model' : effectivePanel === 'vtsuite-history' ? 'history' : featurePanel ?? 'dsh'} data-collapsed={collapsed} data-rail-only={railOnly || undefined} data-standalone={standalone ? 'true' : undefined} data-standalone-no-sidebar={standaloneNoSidebar ? 'true' : undefined}>
    {!standalone && <nav ref={railRef} className="vt-rail" aria-label="VTSuite 导航">
      <span className="vt-monogram" title="VTSuite">VT</span>
      <button className={'vt-rail-link ' + (isModel ? 'is-active' : '')} aria-label="型号" aria-current={isModel ? 'page' : undefined} title="型号" onClick={() => props.selectPanel(props.modelPanel)}><SatelliteMark size={24}/><span>型号</span></button>
      <button className={'vt-rail-link ' + (isDsh ? 'is-active' : '')} aria-label="DSH" aria-current={isDsh ? 'page' : undefined} title="DSH 原生对话" onClick={() => props.selectPanel(null)}>{props.renderSlot('sidebar.brand.mark', { size: 24 }, { fallback: <FishLogo size={24}/> })}<span>DSH</span></button>
      <div className="vt-system-navigation" aria-label="系统功能">
        {(() => {
          const orderGroups: string[][] = [
            ['vtsuite-testing-run', 'vtsuite-telemetry', 'vtsuite-telecommand'],
            ['vtsuite-testing', 'vtsuite-monitoring'],
            ['vtsuite-history'],
          ];
          const used = new Set<string>();
          const groups: PanelEntry[][] = orderGroups.map(ids => {
            const items = ids.flatMap(id => {
              const found = pluginPanels.find(p => p.id === id);
              if (found) used.add(id);
              return found ? [found] : [];
            });
            return items;
          });
          const rest = pluginPanels.filter(p => !used.has(p.id));
          if (rest.length) groups.push(rest);
          return groups.filter(g => g.length > 0).map((group, groupIndex) => (
            <React.Fragment key={groupIndex}>
              {groupIndex > 0 && <hr className="vt-rail-sep" aria-hidden="true"/>}
              {group.map(panel => {
                const caption = railLabel(panel);
                const detachable = isDetachablePlugin(panel.id);
                const detached = library.detachedWindow(panel.id);
                return <button key={panel.id} className={'vt-rail-link ' + (selectedPanel === panel.id ? 'is-active' : '') + (dragPreview?.panel.id === panel.id ? ' is-dragging' : '')} aria-label={panel.label}
                  aria-current={selectedPanel === panel.id ? 'page' : undefined}
                  data-detached={detached ? 'true' : undefined}
                  title={detached ? '定位到独立窗口 · ' + panel.label : detachable ? `${panel.label}（拖出图标栏或右键移到独立窗口）` : panel.label}
                  data-detachable={detachable ? 'true' : undefined}
                  onPointerDown={event => startPluginDrag(panel, event)}
                  onPointerMove={movePluginDrag}
                  onPointerUp={event => finishPluginDrag(event, false)}
                  onPointerCancel={event => finishPluginDrag(event, true)}
                  onLostPointerCapture={event => finishPluginDrag(event, true)}
                  onContextMenu={event => openPluginMenu(panel, event)}
                  onClick={() => {
                    if (suppressClick.current === panel.id) { suppressClick.current = null; return; }
                    if (detached) { void library.openPluginWindow(panel.id, panel.label); return; }
                    props.selectPanel(panel.id as MainPanelId);
                  }}>
                  {props.renderSlot('sidebar.panellist', { size: panel.id.startsWith('vtsuite-') ? 24 : 20, active: selectedPanel === panel.id }, { only: panel.id })}
                  <span className={caption ? undefined : 'vt-rail-fallback'}>{caption ?? panel.label}</span>
                </button>;
              })}
            </React.Fragment>
          ));
        })()}
      </div>

      <div className="vt-system-footer">{props.renderSlot('sidebar.settings', { wide: false })}{props.renderSlot('sidebar.footer.action', { wide: false })}</div>
    </nav>}
    {dragPreview && <div className={'vt-plugin-drag-preview' + (dragPreview.outside ? ' is-outside' : '')} style={{ left: dragPreview.x, top: dragPreview.y }} role="status" aria-live="polite">
      <span className="vt-plugin-drag-icon">{props.renderSlot('sidebar.panellist', { size: 20, active: true }, { only: dragPreview.panel.id })}</span>
      <span className="vt-plugin-drag-text">
        <strong>{dragPreview.panel.label}</strong>
        <small>{!dragPreview.outside ? '拖出图标栏后松开（Esc 取消）'
          : library.detachedWindow(dragPreview.panel.id) ? '松开定位到已有窗口' : '松开移到独立窗口'}</small>
      </span>
    </div>}
    {pluginMenu && <div className="vt-model-context-menu" ref={pluginMenuRef} role="menu" aria-label={`${pluginMenu.panel.label} 窗口操作`} style={{ left: pluginMenu.x, top: pluginMenu.y }} onContextMenu={event => event.preventDefault()}>
      <button role="menuitem" onClick={() => { const target = pluginMenu.panel; setPluginMenu(null); void library.openPluginWindow(target.id, target.label); }}>{library.detachedWindow(pluginMenu.panel.id) ? '定位到独立窗口' : '移到独立窗口'}「{pluginMenu.panel.label}」</button>
    </div>}
    <section className="vt-explorer" aria-label="资源管理器" hidden={collapsed || railOnly || standaloneNoSidebar}>
      <header><div><strong>VTSuite</strong><span>资源管理器</span></div></header>
      <div className="vt-resource-pane vt-model-pane" ref={modelPane} hidden={!isModel} onScrollCapture={event => rememberScroll(event, isModel, modelScroll.current)} data-testid="model-resource-pane">
        <div className="vt-explorer-heading"><h2>型号</h2><span>{state.models.length}</span></div>
        <input aria-label="搜索型号" title="多个关键词用空格分隔" placeholder="搜索名称或编码" value={filter} onChange={event => setFilter(event.target.value)}/>
        <button className="vt-new-model" onClick={() => library.patch({ dialog: { kind: 'model' } })}>＋ 新建型号</button>
        <div className="vt-model-list" onContextMenu={event => openModelMenu(event)}>{filtered.map(model => <button className={'vt-model-row ' + (state.selectedId === model.id ? 'is-selected' : '')} key={model.id} aria-pressed={state.selectedId === model.id} onClick={() => library.select(model.id)} onContextMenu={event => { event.stopPropagation(); openModelMenu(event, model); }}><span className="vt-model-mark"><SatelliteMark/></span><span className="vt-model-label"><strong>{highlight(model.name)}</strong><small>{highlight(model.code) || '未填写编码'}</small></span><span className="vt-count" title="已登记资料数量">{model.sourceCount}</span></button>)}
          {!filtered.length && <p className="vt-muted vt-list-empty">{state.loading ? '正在读取型号…' : state.models.length ? '没有匹配的型号' : '还没有型号，点击上方新建。'}</p>}
        </div>
        <footer><span>本机资料引用</span><button onClick={() => void library.refresh()} aria-label="刷新型号和资料">↻ 刷新</button></footer>
      </div>
      {modelMenu && <div className="vt-model-context-menu" ref={menuRef} role="menu" aria-label={modelMenu.model ? `${modelMenu.model.name} 型号操作` : '型号列表操作'} style={{ left: modelMenu.x, top: modelMenu.y }} onContextMenu={event => event.preventDefault()}>
        <button role="menuitem" onClick={() => { setModelMenu(null); library.patch({ dialog: { kind: 'model' } }); }}>新建型号</button>
        {modelMenu.model && <>
          <button role="menuitem" onClick={() => { const model = modelMenu.model!; setModelMenu(null); library.patch({ dialog: { kind: 'copy-model', model } }); }}>复制型号配置…</button>
          <button role="menuitem" onClick={() => { const model = modelMenu.model!; setModelMenu(null); library.patch({ dialog: { kind: 'model', model } }); }}>编辑型号…</button>
          <button role="menuitem" disabled={!modelMenu.model.rootPath} onClick={() => { const model = modelMenu.model!; setModelMenu(null); void library.perform('model_root_open', { modelId: model.id }, '已请求打开型号主文件夹。'); }}>打开主文件夹</button>
          <button role="menuitem" className="vt-menu-danger" onClick={() => { const model = modelMenu.model!; setModelMenu(null); library.patch({ dialog: { kind: 'remove-model', model } }); }}>删除型号登记…</button>
        </>}
      </div>}
      <div className="vt-resource-pane vt-native-workspaces" ref={nativePane} hidden={isModel || !!featurePanel} onScrollCapture={event => rememberScroll(event, !isModel && !featurePanel, nativeScroll.current)} data-testid="native-resource-pane">
        <div className="vt-dsh-actions" aria-label="DSH 功能">
          <button onClick={props.startSession}>＋ 新会话</button>
          {secondaryPanels.map(panel => <button key={panel.id} aria-label={panel.label} className={selectedPanel === panel.id ? 'is-active' : ''} onClick={() => props.selectPanel(panel.id as MainPanelId)}>{props.renderSlot('sidebar.panellist', { size: 18, active: selectedPanel === panel.id }, { only: panel.id })}<span>{panel.label}</span></button>)}
        </div>
        {props.renderSlot('sidebar.workspaces' , { wide: true, expandSidebar: props.toggleSidebar })}
      </div>
      {explorers.filter(id => library.isPanelOwner(id)).map(id => <div className="vt-resource-pane vt-feature-pane" key={id} hidden={featurePanel !== id} data-feature-explorer={id} onScrollCapture={event => { let positions = featureScroll.current.get(id); if (!positions) { positions = new Map(); featureScroll.current.set(id, positions); } rememberScroll(event, featurePanel === id, positions); }}>{props.renderSlot('vtsuite.explorer', { active: featurePanel === id }, { only: id })}</div>)}
    </section>
  </aside>;
}

export function registerSharedSidebar(ctx: SidebarContext, library: LibraryController, modelPanel: MainPanelId) {
  function WindowSidebarToggle() {
    const state = useSyncExternalStore(library.subscribe, library.getSnapshot);
    return <button className="vt-window-sidebar-toggle" aria-label={state.sidebarCollapsed ? '展开侧边栏' : '收起侧边栏'} aria-expanded={!state.sidebarCollapsed} title="展开或收起侧边栏 (Mod+B)" onClick={() => ctx.layout.toggleSidebar()}><SidebarMark/></button>;
  }
  ctx.slots.inject('shell.overlay', () => ctx.slots.register({ name: 'shell.overlay', id: 'vtsuite-sidebar-toggle' }, WindowSidebarToggle));
  return ctx.slots.inject('sidebar', () => ctx.slots.register({
    name: 'sidebar', priority: -100,
    children: {
      'sidebar.workspaces': { kind: 'single', scope: 'root' },
      'sidebar.settings': { kind: 'single', scope: 'root' },
      'sidebar.footer.action': { kind: 'list', scope: 'root' },
      'sidebar.panellist': { kind: 'list', scope: 'root' },
      'sidebar.panellist.actions': { kind: 'list', scope: 'root' },
      'sidebar.brand.mark': { kind: 'single', scope: 'root' },
      'sidebar.brand.name': { kind: 'single', scope: 'root' },
      'sidebar.toggle.badge': { kind: 'single', scope: 'root' },
      'vtsuite.explorer': { kind: 'list', scope: 'root' },
    },
    inject: (): Actions => ({
      library, modelPanel,
      selectPanel: id => {
        const from = ctx.layout.panelInfo.getSnapshot().activePanelId;
        if (id === from) return;
        library.navigateFrom(from, () => {
          if (ctx.layout.panelInfo.getSnapshot().activePanelId === from) ctx.layout.selectPanel(id);
        });
      },
      toggleSidebar: () => ctx.layout.toggleSidebar(),
      startSession: () => ctx.uiWorkspace.startSession(),
      subscribePanels: listener => ctx.slots.subscribe('sidebar.panellist', listener),
      panelRevision: () => ctx.slots.getVersion('sidebar.panellist'),
      subscribeExplorers: listener => ctx.slots.subscribe('vtsuite.explorer', listener),
      explorerRevision: () => ctx.slots.getVersion('vtsuite.explorer'),
      explorers: () => ctx.slots.entriesOfSlot('vtsuite.explorer').map(entry => entry.options.id).filter((id): id is string => !!id),
      panels: () => ctx.slots.entriesOfSlot('sidebar.panellist').filter(entry => entry.options.id && ![modelPanel, 'vtsuite-dsh'].includes(entry.options.id)).map(entry => ({ id: entry.options.id!, label: typeof entry.options.label === 'function' ? entry.options.label() : entry.options.label ?? entry.options.id!, order: entry.options.order ?? 0 })).sort((a, b) => a.order - b.order),
    }),
  }, SharedSidebar));
}
