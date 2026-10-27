import React, { useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { Context } from '@deepseek-ai/cordis';
import type { PropsRuntime, PropsRenderSlots } from '@deepseek-ai/dsh-client-ui-slots';
import type { MainPanelId } from '@deepseek-ai/dsh-client-ui-layout/client';
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client';
import type {} from '@deepseek-ai/dsh-client-ui-workspace/client';
import type { LibraryController } from './client.js';

type Seats = 'sidebar.workspaces' | 'sidebar.settings' | 'sidebar.footer.action' |
  'sidebar.panellist' | 'sidebar.panellist.actions' | 'sidebar.brand.mark' |
  'sidebar.brand.name' | 'sidebar.toggle.badge';
type SidebarContext = Pick<Context, 'slots' | 'layout' | 'uiWorkspace'>;
type PanelEntry = { id: string; label: string; order: number };
interface Actions {
  library: LibraryController;
  modelPanel: MainPanelId;
  selectPanel(id: MainPanelId | null): void;
  toggleSidebar(): void;
  startSession(): void;
  subscribePanels(listener: () => void): () => void;
  panelRevision(): number;
  panels(): PanelEntry[];
}
type SidebarProps = PropsRuntime<'sidebar'> & PropsRenderSlots<Seats> & Actions;

function NavIcon({ chat = false }: { chat?: boolean }) {
  return <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true">
    {chat ? <path d="M4 4h16v12H9l-5 4V4zM8 8h8M8 12h6"/> : <path d="M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4zM14 14h6v6h-6z"/>}
  </svg>;
}

/** Both panes stay mounted; mode changes never replace the Sidebar registration. */
function SharedSidebar(props: SidebarProps) {
  const { library, collapsed } = props;
  const state = useSyncExternalStore(library.subscribe, library.getSnapshot);
  const selectedPanel = props.usePanelInfo(info => info.activePanelId);
  const isModel = selectedPanel === props.modelPanel;
  const [filter, setFilter] = useState('');
  useSyncExternalStore(props.subscribePanels, props.panelRevision);
  const systemPanels = props.panels();
  const filtered = state.models.filter(model => `${model.name}\n${model.code}`.toLocaleLowerCase().includes(filter.toLocaleLowerCase()));
  const modelPane = useRef<HTMLDivElement>(null);
  const nativePane = useRef<HTMLDivElement>(null);
  const modelScroll = useRef(new Map<HTMLElement, number>());
  const nativeScroll = useRef(new Map<HTMLElement, number>());
  const rememberScroll = (event: React.UIEvent, visible: boolean, positions: Map<HTMLElement, number>) => {
    if (visible && !collapsed && event.target instanceof HTMLElement) positions.set(event.target, event.target.scrollTop);
  };
  useLayoutEffect(() => {
    if (collapsed) return;
    const positions = isModel ? modelScroll.current : nativeScroll.current;
    const restore = () => { for (const [element, top] of positions) if (element.isConnected) element.scrollTop = top; };
    restore();
    const frame = requestAnimationFrame(restore);
    return () => cancelAnimationFrame(frame);
  }, [isModel, collapsed]);

  return <aside className="vt-sidebar" data-testid="shared-sidebar" data-mode={isModel ? 'model' : 'dsh'} data-collapsed={collapsed}>
    <nav className="vt-rail" aria-label="VTSuite 导航">
      <span className="vt-monogram" title="VTSuite">VT</span>
      <button className={'vt-rail-link ' + (isModel ? 'is-active' : '')} aria-label="型号" aria-current={isModel ? 'page' : undefined} title="型号" onClick={() => props.selectPanel(props.modelPanel)}><NavIcon/><span>型号</span></button>
      <button className={'vt-rail-link ' + (selectedPanel === null ? 'is-active' : '')} aria-label="DSH" aria-current={selectedPanel === null ? 'page' : undefined} title="DSH 原生对话" onClick={() => props.selectPanel(null)}><NavIcon chat/><span>DSH</span></button>
      <div className="vt-system-navigation" aria-label="系统功能">
        <button className="vt-rail-link" aria-label="新建 DSH 会话" title="新建 DSH 会话" onClick={props.startSession}><span className="vt-nav-plus">＋</span><span>新会话</span></button>
        {systemPanels.map(panel => <button key={panel.id} className={'vt-rail-link ' + (selectedPanel === panel.id ? 'is-active' : '')} aria-label={panel.label} title={panel.label} onClick={() => props.selectPanel(panel.id as MainPanelId)}>
          {props.renderSlot('sidebar.panellist', { size: 20, active: selectedPanel === panel.id }, { only: panel.id })}<span>{panel.label}</span>
        </button>)}
      </div>
      <button className="vt-rail-fold" aria-label={collapsed ? '展开资源管理器' : '收起资源管理器'} onClick={props.toggleSidebar}>{collapsed ? '›' : '‹'}</button>
      <div className="vt-system-footer">{props.renderSlot('sidebar.settings', { wide: false })}{props.renderSlot('sidebar.footer.action', { wide: false })}</div>
    </nav>
    <section className="vt-explorer" aria-label="资源管理器" hidden={collapsed}>
      <header><div><strong>VTSuite</strong><span>资源管理器</span></div><button aria-label="收起资源管理器" onClick={props.toggleSidebar}>‹</button></header>
      <div className="vt-resource-pane vt-model-pane" ref={modelPane} hidden={!isModel} onScrollCapture={event => rememberScroll(event, isModel, modelScroll.current)} data-testid="model-resource-pane">
        <div className="vt-explorer-heading"><h2>型号</h2><span>{state.models.length}</span></div>
        <input aria-label="搜索型号" placeholder="搜索名称或编码" value={filter} onChange={event => setFilter(event.target.value)}/>
        <button className="vt-new-model" onClick={() => library.patch({ dialog: { kind: 'model' } })}>＋ 新建型号</button>
        <div className="vt-model-list">{filtered.map(model => <button className={'vt-model-row ' + (state.selectedId === model.id ? 'is-selected' : '')} key={model.id} aria-pressed={state.selectedId === model.id} onClick={() => library.select(model.id)}><span className="vt-model-mark"><NavIcon/></span><span className="vt-model-label"><strong>{model.name}</strong><small>{model.code || '未填写编码'}</small></span><span className="vt-count" title="已登记资料数量">{model.sourceCount}</span></button>)}
          {!filtered.length && <p className="vt-muted vt-list-empty">{state.loading ? '正在读取型号…' : state.models.length ? '没有匹配的型号' : '还没有型号，点击上方新建。'}</p>}
        </div>
        <footer><span>本机资料引用</span><button onClick={() => void library.refresh()} aria-label="刷新型号和资料">↻ 刷新</button></footer>
      </div>
      <div className="vt-resource-pane vt-native-workspaces" ref={nativePane} hidden={isModel} onScrollCapture={event => rememberScroll(event, !isModel, nativeScroll.current)} data-testid="native-resource-pane">
        {props.renderSlot('sidebar.workspaces', { wide: true, expandSidebar: props.toggleSidebar })}
      </div>
    </section>
  </aside>;
}

export function registerSharedSidebar(ctx: SidebarContext, library: LibraryController, modelPanel: MainPanelId) {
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
    },
    inject: (): Actions => ({
      library, modelPanel,
      selectPanel: id => ctx.layout.selectPanel(id),
      toggleSidebar: () => ctx.layout.toggleSidebar(),
      startSession: () => ctx.uiWorkspace.startSession(),
      subscribePanels: listener => ctx.slots.subscribe('sidebar.panellist', listener),
      panelRevision: () => ctx.slots.getVersion('sidebar.panellist'),
      panels: () => ctx.slots.entriesOfSlot('sidebar.panellist').filter(entry => entry.options.id && ![modelPanel, 'vtsuite-dsh'].includes(entry.options.id)).map(entry => ({ id: entry.options.id!, label: typeof entry.options.label === 'function' ? entry.options.label() : entry.options.label ?? entry.options.id!, order: entry.options.order ?? 0 })).sort((a, b) => a.order - b.order),
    }),
  }, SharedSidebar));
}
