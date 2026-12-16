import React, { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { packetKeyFromPageId, packetPageTitles, type TelemetryController, type TmState, type WorkspaceDockPreference } from './controller.js';
import { newTelemetryPageActions, telemetryPageActions } from './page-actions.js';

type Pane = 'left' | 'right';
interface DockState extends WorkspaceDockPreference { maximized?: Pane; open: string[]; closed: string[]; hydrated: boolean }
const docks = new WeakMap<TelemetryController, Map<string, DockState>>();
const dockStyle = '.vtm-dock{display:flex;flex:1;min-height:0;flex-direction:column;overflow:hidden}.vtm-dock-panes{display:flex;flex:1;min-height:0;overflow:hidden}.vtm-dock-pane{display:flex;min-width:0;min-height:0;flex-direction:column;overflow:hidden}.vtm-dock-pane>section{flex:1;min-width:0;min-height:0}.vtm-dock-splitter{z-index:4;flex:0 0 7px;cursor:col-resize;touch-action:none;background:var(--tm-bg);border-inline:1px solid var(--tm-border)}.vtm-dock-splitter:hover,.vtm-dock-splitter:focus-visible{background:color-mix(in srgb,var(--tm-accent) 34%,var(--tm-bg));outline:0}.vtm-dock-right{display:flex;flex:1;min-width:0;min-height:0;flex-direction:column;overflow:hidden}.vtm-dock>.vtm-dock-panes .vtm-tabs{flex:0 0 35px;min-width:0;box-sizing:border-box;overflow-y:hidden;scrollbar-width:none}.vtm-dock-right-tab>button:first-child{max-width:185px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.vtm-dock-menu{position:fixed;z-index:1500;display:flex;flex-direction:column;min-width:180px;background:var(--tm-bg);color:var(--tm-text);border:1px solid var(--tm-border);padding:5px;box-shadow:var(--dsw-elevation-prominent)}.vtm-dock-menu button{text-align:left;padding:7px 12px}.vtm-floating{position:fixed;z-index:950;display:flex;flex-direction:column;left:12%;top:12%;width:74%;height:72%;resize:both;overflow:hidden;background:var(--tm-bg);color:inherit;border:1px solid var(--tm-border);box-shadow:var(--dsw-elevation-prominent)}.vtm-floating>div:last-child{display:flex;flex-direction:column;flex:1;min-height:0;overflow:hidden}.vtm-floating>div:last-child>section{flex:1;min-height:0}.vtm-floating-title{display:flex;gap:8px;padding:6px 10px;cursor:move;border-bottom:1px solid var(--tm-border);touch-action:none}.vtm-floating-title strong{flex:1}.vtm-popout-root{height:100vh;display:flex;flex-direction:column;overflow:hidden}.vtm-popout-root>section{flex:1;min-height:0}';

const paneStyle = `
.vtm-dock .vtm-pane-header{display:flex;align-items:stretch;min-width:0;flex:none;background:var(--tm-layer)}
.vtm-dock>.vtm-dock-panes .vtm-pane-header>.vtm-tabs{flex:1 1 0;min-width:0;height:35px}
.vtm-pane-header .vtm-pane-toggle{display:flex;flex:none;gap:5px;align-items:center;padding:0 10px;border:0;border-left:1px solid var(--tm-border);border-bottom:1px solid var(--tm-border);border-radius:0;color:var(--tm-text);background:var(--tm-layer);white-space:nowrap}
.vtm-pane-header .vtm-pane-toggle:hover{color:var(--tm-accent);background:var(--tm-bg)}
`;
function PaneToggle({side,maximized,toggle}:{side:Pane;maximized:boolean;toggle:()=>void}) {
  const label = maximized ? '恢复分屏' : '最大化' + (side === 'left' ? '左侧' : '右侧') + '工作区';
  return <button type="button" className="vtm-pane-toggle" onClick={toggle} title={label} aria-label={label}>
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
      <rect x="1.5" y="2.5" width="13" height="11" rx="1"/>{maximized && <path d="M8 3v10"/>}
    </svg>{maximized?'恢复分屏':'最大化'}
  </button>;
}

function initialDock(state: TmState): DockState {
  const saved = state.workspaceDockLoaded ? state.workspaceDock : undefined;
  const favorites = new Set(state.pages.filter(page => page.saved && !page.dirty).map(page => page.id));
  const primary = saved?.primary === 'live' || favorites.has(saved?.primary ?? '') ? saved!.primary : 'live';
  const rightPages = [...new Set([...(saved?.rightPages ?? []), ...(saved?.detached ?? [])])]
    .filter(id => favorites.has(id) && id !== primary);
  return { open: ['live', ...(primary === 'live' ? [] : [primary])], closed: [], primary, rightPages,
    activeRight: rightPages.includes(saved?.activeRight ?? '') ? saved?.activeRight : rightPages.at(-1),
    detached: [], splitRatio: Number.isFinite(saved?.splitRatio) ? Math.max(.25, Math.min(.75, saved!.splitRatio)) : .52,
    hydrated: state.workspaceDockLoaded };
}
function serializedDock(dock: DockState): WorkspaceDockPreference {
  return { primary: dock.primary, rightPages: [...dock.rightPages], activeRight: dock.activeRight,
    detached: [...dock.detached], splitRatio: dock.splitRatio };
}

/** Tabs are views of shared model state. Detaching a view never owns Runtime. */
export function TelemetryDock({ controller, state, renderPage }: { controller: TelemetryController; state: TmState; renderPage(state: TmState, close: () => void): ReactNode }) {
  const [, redraw] = useState(0), [menu, setMenu] = useState<{ id: string; x: number; y: number }>();
  const paneRoot = useRef<HTMLDivElement>(null), splitDrag = useRef<number>();
  if (!docks.has(controller)) docks.set(controller, new Map());
  const models = docks.get(controller)!;
  if (!models.has(state.modelId)) models.set(state.modelId, initialDock(state));
  const dock = models.get(state.modelId)!;
  const change = (update: Partial<DockState>, persist = true) => {
    // Only placement changes leave focus mode. Keeping both panes mounted preserves plot state.
    if (update.rightPages || update.detached || (update.primary && dock.maximized === 'right') ||
      (update.activeRight && dock.maximized === 'left')) dock.maximized = undefined;
    Object.assign(dock, update);
    redraw(n => n + 1);
    if (persist) controller.saveWorkspaceDock(serializedDock(dock));
  };
  const packetTitles = useMemo(() => packetPageTitles(state), [state.protocol, state.definitions]);
  const title = (id: string) => id === 'live' ? '遥测显示' : id === 'source' ? '接收与记录' : id === 'editor' ? '协议编辑' : id === 'plot' ? '实时临时图' : packetTitles.get(id) ?? state.pages.find(p => p.id === id)?.name ?? id;
  const available = ['live','source','editor', ...(state.plotReferences.length ? ['plot'] : []), ...packetTitles.keys(), ...[...state.pages].sort((a, b) => (a.order ?? 0) - (b.order ?? 0)).map(p => p.id)];
  const packetPatch = (id: string) => {
    if (id === 'live') return { packet: '' };
    const packet = packetKeyFromPageId(id);
    return packet !== undefined ? { packet } : {};
  };
  const rightPages = [...new Set(dock.rightPages)].filter(id => available.includes(id) && id !== 'source' && id !== dock.primary && !dock.detached.includes(id));
  const activeRight = rightPages.includes(dock.activeRight ?? '') ? dock.activeRight : rightPages.at(-1);
  const viewIds = [...new Set([...dock.open,dock.primary,...rightPages,...dock.detached])].filter(id=>available.includes(id));
  const canSplit = rightPages.length > 0 && dock.primary !== 'source';
  const maximized = canSplit ? dock.maximized : undefined;
  const split = canSplit && !maximized;
  const toggle = (side: Pane) => { if (canSplit) change({ maximized: maximized ? undefined : side }, false); };
  useEffect(() => {
    if (dock.maximized && (!canSplit || (state.selectionRequest && dock.maximized === 'right')))
      change({maximized: undefined}, false);
  }, [canSplit, state.modelId, !!state.selectionRequest]);
  useLayoutEffect(()=>{if(!state.workspaceDockLoaded||dock.hydrated)return;Object.assign(dock,initialDock(state));redraw(n=>n+1);},[controller,state.modelId,state.workspaceDockLoaded,state.workspaceDock,state.pages]);
  useEffect(() => { controller.setActivePlotPages(state.modelId,viewIds.filter(id=>state.pages.some(page=>page.id===id&&page.layout?.kind==='plot'))); },[controller,state.modelId,state.pages,viewIds.join('|')]);
  const savedPageSignature=state.pages.filter(page=>page.saved&&!page.dirty).map(page=>page.id).sort().join('|');
  const lastSavedPageSignature=useRef(savedPageSignature);
  useEffect(()=>{
    if(!state.workspaceDockLoaded||lastSavedPageSignature.current===savedPageSignature)return;
    lastSavedPageSignature.current=savedPageSignature;
    controller.saveWorkspaceDock(serializedDock(dock));
  },[controller,state.modelId,state.workspaceDockLoaded,savedPageSignature]);
  useLayoutEffect(()=>{
    const page=state.pages.find(item=>item.id===state.page);
    if(rightPages.includes(state.page)||dock.detached.includes(state.page)){
      if(dock.activeRight!==state.page||dock.maximized==='left')change({activeRight:state.page});
      const primary=available.includes(dock.primary)&&!rightPages.includes(dock.primary)&&!dock.detached.includes(dock.primary)?dock.primary:'live';
      if(state.page!==primary)controller.patch({page:primary},state.modelId);
      return;
    }
    // The unsaved live plot has no Page record. New plots still enter the
    // right stack, while an explicit move to the left is respected.
    if(state.page==='plot'){
      if(dock.primary==='plot')return;
      change({rightPages:[...new Set([...rightPages,'plot'])],activeRight:'plot'});
      const primary=available.includes(dock.primary)&&dock.primary!=='plot'?dock.primary:'live';
      if(state.page!==primary)controller.patch({page:primary},state.modelId);
      return;
    }
    if(!page||page.layout?.kind!=='plot'){
      const reveal = state.packetNavigation?.page === state.page && dock.maximized === 'right';
      if (available.includes(state.page) && (dock.primary !== state.page || reveal)) {
        change({ primary: state.page, open: [...new Set([...dock.open, state.page])],
          closed: dock.closed.filter(id => id !== state.page) });
      }
      return;
    }
    if(dock.primary===page.id)return;
    const primary=available.includes(dock.primary)&&dock.primary!==page.id?dock.primary:'live';
    change({rightPages:[...new Set([...dock.rightPages,page.id])],activeRight:page.id,primary,open:[...new Set([...dock.open,primary])]});
    if(state.page!==primary)controller.patch({page:primary},state.modelId);
  },[controller,state.page,state.modelId,state.pages,packetTitles,state.workspaceDockLoaded,state.packetNavigation]);
  useLayoutEffect(() => {
    // Reveal the active tab without scrolling the surrounding workbench.
    paneRoot.current?.querySelectorAll<HTMLElement>('[role="tab"][aria-selected="true"]').forEach(button => {
      const tab = button.parentElement, strip = tab?.parentElement;
      if (!tab || !strip || strip.scrollWidth <= strip.clientWidth) return;
      const item = tab.getBoundingClientRect(), bounds = strip.getBoundingClientRect();
      if (item.left < bounds.left) strip.scrollLeft += item.left - bounds.left;
      else if (item.right > bounds.right) strip.scrollLeft += item.right - bounds.right;
    });
  }, [dock.primary, activeRight, maximized, state.packetNavigation]);
  useEffect(()=>{const pointer=(event:PointerEvent)=>{if(!(event.target instanceof Element)||!event.target.closest('.vtm-dock-menu'))setMenu(undefined);};const key=(event:KeyboardEvent)=>{if(event.key==='Escape')setMenu(undefined);};const resize=()=>setMenu(undefined);window.addEventListener('pointerdown',pointer);window.addEventListener('resize',resize);window.addEventListener('keydown',key);return()=>{window.removeEventListener('pointerdown',pointer);window.removeEventListener('resize',resize);window.removeEventListener('keydown',key);};},[]);
  const select = (id: string) => {
    const packet = packetKeyFromPageId(id);
    if (packet !== undefined) return controller.showPacket(packet);
    change({primary:id,open:[...new Set([...dock.open,id])],closed:dock.closed.filter(value=>value!==id)});
    controller.patch({page:id,...packetPatch(id)});
  };
  const selectRight = (id: string) => {
    if (!rightPages.includes(id)) return;
    const packet = packetKeyFromPageId(id);
    if (packet !== undefined) return controller.showPacket(packet);
    change({activeRight:id});
  };
  const close = async (id: string, discard = false, afterClose?: () => void) => {
    const current = state.pages.find(p => p.id === id);
    const page = current && !discard ? await controller.flushPageEdits(current) : current;
    if (current && !page) return;
    if (page && (!page.saved || page.dirty) && !discard) {
      controller.patch({ modal: { kind: 'dock-close', page, onClose: () => void close(id, true, afterClose) } }); return;
    }
    const open=dock.open.filter(x=>x!==id),right=rightPages.filter(x=>x!==id);
    const primary=dock.primary===id?open.find(x=>!['source','editor'].includes(x))??'live':dock.primary;
    change({open,rightPages:right,primary,activeRight:dock.activeRight===id?right.at(-1):dock.activeRight,
      detached:dock.detached.filter(x=>x!==id),closed:[...new Set([...dock.closed,id])]});
    if(state.page===id)controller.patch({page:primary,...packetPatch(primary)});
    afterClose?.();
  };
  const openMenu = (event: React.MouseEvent | React.KeyboardEvent, id: string) => {
    event.preventDefault();
    event.stopPropagation();
    const anchor = event.currentTarget.getBoundingClientRect();
    const x = 'clientX' in event ? event.clientX : anchor.left;
    const y = 'clientY' in event ? event.clientY : anchor.bottom;
    setMenu({ id, x: Math.max(4, Math.min(x, window.innerWidth - 255)),
      y: Math.max(4, Math.min(y, window.innerHeight - 460)) });
  };
  const menuPage = state.pages.find(page => page.id === menu?.id);
  const moveRight = (id: string) => {
    const primary=dock.primary===id?dock.open.find(x=>x!==id&&!['source','editor'].includes(x))??'live':dock.primary;
    change({open:dock.open.filter(x=>x!==id),rightPages:[...new Set([...rightPages,id])],activeRight:id,primary,detached:dock.detached.filter(x=>x!==id)});
    if(state.page===id)controller.patch({page:primary,...packetPatch(primary)});
  };
  const moveLeft = (id: string) => {
    change({rightPages:rightPages.filter(x=>x!==id),activeRight:dock.activeRight===id?rightPages.find(x=>x!==id):dock.activeRight,
      detached:dock.detached.filter(x=>x!==id),open:[...new Set([...dock.open,id])],primary:id});
    controller.patch({page:id,...packetPatch(id)});
  };
  const detach = (id: string) => {
    const primary=dock.primary===id?dock.open.find(x=>x!==id)??'live':dock.primary;
    change({open:dock.open.filter(x=>x!==id),rightPages:rightPages.filter(x=>x!==id),
      activeRight:dock.activeRight===id?rightPages.find(x=>x!==id):dock.activeRight,
      detached:[...new Set([...dock.detached,id])],primary});
    if(state.page===id)controller.patch({page:primary,...packetPatch(primary)});
  };
  const returnDetached = (id: string) => {
    const page=state.pages.find(item=>item.id===id);
    if(page?.layout?.kind==='plot')change({detached:dock.detached.filter(x=>x!==id),rightPages:[...new Set([...rightPages,id])],activeRight:id});
    else change({detached:dock.detached.filter(x=>x!==id),open:[...new Set([...dock.open,id])],primary:id});
  };
  const renderPageView=(id:string)=>renderPage({...state,page:id}, () => void close(id));
  return <div className="vtm-dock"><style>{dockStyle}{paneStyle}</style>
    <div className="vtm-dock-panes" ref={paneRoot}>
      <div className="vtm-dock-pane" style={{display:maximized==='right'?'none':'flex', flex: split ? 'none' : '1 1 0', width: split ? String(dock.splitRatio * 100) + '%' : '100%'}}>
        <div className="vtm-pane-header"><div className="vtm-tabs" role="tablist" aria-label="左侧遥测页面"
          onContextMenu={event => openMenu(event, '')}
          onKeyDown={event => { if (event.target === event.currentTarget && (event.key === 'ContextMenu' || event.shiftKey && event.key === 'F10')) openMenu(event, ''); }}>
          {[...new Set(['live', ...dock.open.filter(id => !rightPages.includes(id) && !dock.detached.includes(id)), ...(dock.primary === 'source' ? ['source'] : []), ...(dock.primary === 'editor' ? ['editor'] : [])])]
            .filter(id => available.includes(id)).map(id => <div className={'vtm-tab ' + (dock.primary === id ? 'active' : '')} key={id} onContextMenu={event => openMenu(event, id)}>
              <button role="tab" aria-selected={dock.primary === id} onClick={() => select(id)} onDoubleClick={()=>toggle('left')}
                onKeyDown={event => { if (event.key === 'ContextMenu' || event.shiftKey && event.key === 'F10') openMenu(event, id); }}>
                {title(id)}{state.pages.some(page => page.id === id && (!page.saved || page.dirty)) ? ' *' : ''}
              </button>
              {id !== 'live' && <button aria-label={'关闭 ' + title(id)} onClick={() => void close(id)}>×</button>}
            </div>)}
        </div>
        {canSplit && <PaneToggle side="left" maximized={!!maximized} toggle={()=>toggle('left')}/>}</div>
        {renderPageView(available.includes(dock.primary) ? dock.primary : 'live')}
      </div>
      {rightPages.length > 0 && <>
        <div style={{display:split?undefined:'none'}} role="separator" aria-orientation="vertical" aria-label="调整左右工作区宽度" aria-valuemin={25} aria-valuemax={75}
          aria-valuenow={Math.round(dock.splitRatio * 100)} tabIndex={0} className="vtm-dock-splitter"
          onPointerDown={event => {splitDrag.current=event.pointerId;event.currentTarget.setPointerCapture(event.pointerId);event.preventDefault();}}
          onPointerMove={event => {if(splitDrag.current!==event.pointerId||!paneRoot.current)return;const rect=paneRoot.current.getBoundingClientRect();change({splitRatio:Math.max(.25,Math.min(.75,(event.clientX-rect.left)/Math.max(rect.width,1)))},false);}}
          onPointerUp={event => {if(splitDrag.current!==event.pointerId)return;splitDrag.current=undefined;controller.saveWorkspaceDock(serializedDock(dock));}}
          onPointerCancel={event => {if(splitDrag.current===event.pointerId){splitDrag.current=undefined;controller.saveWorkspaceDock(serializedDock(dock));}}}
          onKeyDown={event=>{if(event.key!=='ArrowLeft'&&event.key!=='ArrowRight')return;event.preventDefault();change({splitRatio:Math.max(.25,Math.min(.75,dock.splitRatio+(event.key==='ArrowLeft'?-.025:.025)))});}}/>
        <div className="vtm-dock-right" style={{display:canSplit && maximized!=='left'?'flex':'none',flex:'1 1 0',minWidth:0}}>
          <div className="vtm-pane-header"><div className="vtm-tabs vtm-dock-right-tabs" role="tablist" aria-label="右侧工作区页面" onContextMenu={event=>openMenu(event,'')}
            onKeyDown={event => { if (event.target === event.currentTarget && (event.key === 'ContextMenu' || event.shiftKey && event.key === 'F10')) openMenu(event, ''); }}>
            {rightPages.map(id=><div key={id} className={'vtm-tab vtm-dock-right-tab'+(activeRight===id?' active':'')} onContextMenu={event=>openMenu(event,id)}>
              <button role="tab" aria-selected={activeRight===id} title={title(id)} onClick={()=>selectRight(id)} onDoubleClick={()=>toggle('right')}
                onKeyDown={event=>{if(event.key==='ContextMenu'||event.shiftKey&&event.key==='F10')openMenu(event,id);}}>{title(id)}</button>
              <button aria-label={'关闭 '+title(id)} onClick={()=>void close(id)}>×</button>
            </div>)}
          </div>
          <PaneToggle side="right" maximized={!!maximized} toggle={()=>toggle('right')}/></div>
          {activeRight ? renderPageView(activeRight) : <div className="vtm-dock-empty">选择右侧页面</div>}
        </div>
      </>}
    </div>
    {dock.detached.filter(id => available.includes(id)).map(id => <DetachedPage key={state.modelId+':'+id} title={title(id)}
      onReturn={()=>returnDetached(id)}
      onFallback={()=>controller.patch({notice:'当前 DSH 宿主未开放独立窗口；页面已移入可拖动、可缩放的浮动工作区，可随时移回。'})}>{renderPageView(id)}</DetachedPage>)}
    {menu && <div role="menu" className="vtm-dock-menu" style={{ left: menu.x, top: menu.y }} onPointerDown={e => e.stopPropagation()}>
      {newTelemetryPageActions(controller).map(action => <button role="menuitem" key={action.label} onClick={() => { setMenu(undefined); action.run(); }}>{action.label}</button>)}
      {menuPage && <><hr/>{telemetryPageActions(controller, state, menuPage).map(action => <button role="menuitem" key={action.label} onClick={() => { setMenu(undefined); action.run(); }}>{action.label}</button>)}</>}
      {menu.id && <><hr/>
      {menu.id !== 'source' && !rightPages.includes(menu.id) && <button onClick={() => { moveRight(menu.id); setMenu(undefined); }}>移到右侧工作区</button>}
      {rightPages.includes(menu.id) && <button onClick={() => { moveLeft(menu.id); setMenu(undefined); }}>移到左侧工作区</button>}
      {!['live','source','editor'].includes(menu.id) && <button onClick={() => { detach(menu.id); setMenu(undefined); }}>移出窗口</button>}
      <button disabled={menu.id === 'live'} onClick={() => { void close(menu.id); setMenu(undefined); }}>关闭标签</button>
      <button onClick={() => { const ids = [...new Set([...dock.open,...rightPages,...dock.detached])].filter(id => id !== 'live' && id !== menu.id); let index = 0; const next = () => { if (index < ids.length) void close(ids[index++], false, next); }; next(); setMenu(undefined); }}>关闭其他页面</button>
      <button onClick={() => { const ids = state.pages.filter(page => page.saved && !page.dirty && page.id !== dock.primary && page.id !== dock.activeRight).map(page => page.id); change({ open: dock.open.filter(id => !ids.includes(id)), rightPages: rightPages.filter(id => !ids.includes(id)) }); setMenu(undefined); }}>清理未使用页面</button>
      </>}
    </div>}
    {state.modal?.kind === 'dock-close' && <div className="vtm-modal-backdrop"><section role="dialog" aria-modal="true" aria-label="保存修改？" className="vtm-modal vtm-compact-dialog" onKeyDown={event=>{if(event.key==='Escape')controller.patch({modal:null});}}>
      <header><strong>保存修改？</strong></header>
      <div className="vtm-modal-body"><p>页面「{state.modal.page.name}」包含未保存的修改。</p>{state.error && <p role="alert">{state.error}</p>}</div>
      <footer>
        <button autoFocus disabled={!!state.busy} onClick={()=>controller.patch({modal:null})}>取消</button>
        <button disabled={!!state.busy} className="vtm-danger-action" onClick={()=>void controller.run('放弃修改',async()=>{
          const modal=state.modal!;
          await controller.request('tm.page.discard',{pageId:modal.page.id,expectedRevision:modal.page.revision});
          await controller.refresh();
          controller.patch({modal:null});
          modal.onClose();
        })}>放弃并关闭</button>
        <button className="vtm-confirm-action" disabled={!!state.busy} onClick={()=>void (async()=>{
          const modal=state.modal!;
          await controller.savePage(modal.page);
          if(!controller.getSnapshot().error)modal.onClose();
        })()}>保存并关闭</button>
      </footer>
    </section></div>}
  </div>;
}

function DetachedPage({ title, children, onReturn, onFallback }: { title: string; children: ReactNode; onReturn(): void; onFallback(): void }) {
  const [target, setTarget] = useState<HTMLElement>(), [fallback, setFallback] = useState(false);
  const callbacks = useRef({ onReturn, onFallback }); callbacks.current = { onReturn, onFallback };
  const floating = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const popup = window.open('', 'vtsuite-tm-' + Math.random().toString(36).slice(2), 'popup,width=1000,height=700');
    if (!popup) { setFallback(true); callbacks.current.onFallback(); return; }
    let closing = false;
    try {
      popup.document.title = title + ' — VTSuite 遥测';
      for (const element of document.head.querySelectorAll('style,link[rel="stylesheet"]')) popup.document.head.append(element.cloneNode(true));
      const body = popup.document.body; body.style.margin = '0';
      const host = popup.document.createElement('div'); host.className = 'vtm-popout-root'; body.append(host);
      const theme = () => { body.className = document.body.className; const computed = getComputedStyle(document.body); for (let i = 0; i < computed.length; i++) { const key = computed[i]; if (key.startsWith('--') || ['background-color', 'color', 'font-family', 'font-size'].includes(key)) body.style.setProperty(key, computed.getPropertyValue(key)); } };
      theme(); const observer = new MutationObserver(theme); observer.observe(document.body, { attributes: true }); observer.observe(document.documentElement, { attributes: true });
      const closed = () => { if (!closing) callbacks.current.onReturn(); }; popup.addEventListener('beforeunload', closed);
      setTarget(host);
      return () => { closing = true; observer.disconnect(); popup.removeEventListener('beforeunload', closed); popup.close(); };
    } catch { popup.close(); setFallback(true); callbacks.current.onFallback(); }
  }, []);
  const content = <><div className="vtm-dock-pane-title"><span>{title}</span><button onClick={() => callbacks.current.onReturn()}>移回原窗口</button></div>{children}</>;
  if (target) return createPortal(content, target);
  if (!fallback) return null;
  return <div className="vtm-floating" ref={floating}><div className="vtm-floating-title" onPointerDown={event => {
    if ((event.target as HTMLElement).closest('button')) return;
    const panel = floating.current!, rect = panel.getBoundingClientRect(), startX = event.clientX, startY = event.clientY;
    const move = (e: PointerEvent) => { panel.style.left = Math.max(0, rect.left + e.clientX - startX) + 'px'; panel.style.top = Math.max(0, rect.top + e.clientY - startY) + 'px'; };
    const up = () => { window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up); };
    window.addEventListener('pointermove', move); window.addEventListener('pointerup', up);
  }}><strong>{title}</strong><button onClick={onReturn}>移回原窗口</button></div><div>{children}</div></div>;
}
