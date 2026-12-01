import React, { useEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import type { TelemetryController, TmState } from './controller.js';
import { newTelemetryPageActions, telemetryPageActions } from './page-actions.js';

interface DockState { open: string[]; closed: string[]; secondary?: string; detached: string[] }
const docks = new WeakMap<TelemetryController, Map<string, DockState>>();
const dockStyle = `.vtm-dock{display:flex;flex:1;min-height:0;flex-direction:column;overflow:hidden}.vtm-dock-panes{display:flex;flex:1;min-height:0;overflow:hidden}.vtm-dock-pane{display:flex;flex:1;min-width:0;flex-direction:column;overflow:hidden}.vtm-dock-pane+ .vtm-dock-pane{border-left:2px solid var(--tm-border)}.vtm-dock-pane>section{flex:1;min-height:0}.vtm-dock-pane-title{display:flex;align-items:center;gap:8px;padding:4px 8px;font-size:12px;border-bottom:1px solid var(--tm-border)}.vtm-dock-pane-title span{flex:1}.vtm-dock-menu{position:fixed;z-index:1500;display:flex;flex-direction:column;min-width:180px;background:var(--tm-bg);color:var(--tm-text);border:1px solid var(--tm-border);padding:5px;box-shadow:var(--dsw-elevation-prominent)}.vtm-dock-menu button{text-align:left;padding:7px 12px}.vtm-floating{position:fixed;z-index:950;display:flex;flex-direction:column;left:12%;top:12%;width:74%;height:72%;resize:both;overflow:hidden;background:var(--tm-bg);color:inherit;border:1px solid var(--tm-border);box-shadow:var(--dsw-elevation-prominent)}.vtm-floating>div:last-child{display:flex;flex-direction:column;flex:1;min-height:0;overflow:hidden}.vtm-floating>div:last-child>section{flex:1;min-height:0}.vtm-floating-title{display:flex;gap:8px;padding:6px 10px;cursor:move;border-bottom:1px solid var(--tm-border);touch-action:none}.vtm-floating-title strong{flex:1}.vtm-popout-root{height:100vh;display:flex;flex-direction:column;overflow:hidden}.vtm-popout-root>section{flex:1;min-height:0}`;

/** Tabs are views of shared model state. Detaching a view never owns Runtime. */
export function TelemetryDock({ controller, state, renderPage }: { controller: TelemetryController; state: TmState; renderPage(state: TmState): ReactNode }) {
  const [, redraw] = useState(0), [menu, setMenu] = useState<{ id: string; x: number; y: number }>();
  if (!docks.has(controller)) docks.set(controller, new Map());
  const models = docks.get(controller)!;
  if (!models.has(state.modelId)) models.set(state.modelId, { open: ['live'], closed: [], detached: [] });
  const dock = models.get(state.modelId)!;
  const change = (update: Partial<DockState>) => { Object.assign(dock, update); redraw(n => n + 1); };
  const title = (id: string) => id === 'live' ? '遥测显示' : id === 'editor' ? '协议编辑' : id === 'plot' ? '实时临时图' : state.pages.find(p => p.id === id)?.name ?? id;
  const available = ['live', ...[...state.pages].sort((a, b) => (a.order ?? 0) - (b.order ?? 0)).map(p => p.id), ...(state.plotReferences.length || state.plotTemplates?.length ? ['plot'] : [])];
  const all = [...new Set([...dock.open, ...dock.detached, ...(dock.secondary ? [dock.secondary] : [])])].filter(id => available.includes(id));
  useEffect(() => { controller.setActivePlotPages(state.modelId,all.filter(id=>id==='plot'||state.pages.some(page=>page.id===id&&page.layout?.kind==='plot'))); },[controller,state.modelId,state.pages,all.join('|')]);
  useEffect(() => { if (available.includes(state.page) && !dock.open.includes(state.page) && !dock.detached.includes(state.page)) change({ open: [...dock.open, state.page], closed: dock.closed.filter(id => id !== state.page) }); else if (dock.closed.includes(state.page)) change({ closed: dock.closed.filter(id => id !== state.page) }); }, [state.page, state.modelId, state.pages]);
  useEffect(() => { const hide = () => {setMenu(undefined);},key=(event:KeyboardEvent)=>{if(event.key==='Escape')hide();};window.addEventListener('pointerdown',hide);window.addEventListener('resize',hide);window.addEventListener('keydown',key);return()=>{window.removeEventListener('pointerdown',hide);window.removeEventListener('resize',hide);window.removeEventListener('keydown',key);}; }, []);
  const select = (id: string) => { change({ open: [...new Set([...dock.open, id])], closed: dock.closed.filter(x => x !== id) }); controller.patch({ page: id }); };
  const close = async (id: string, discard = false, afterClose?: () => void) => {
    const current = state.pages.find(p => p.id === id);
    const page = current && !discard ? await controller.flushPageEdits(current) : current;
    if (current && !page) return;
    if (page && (!page.saved || page.dirty) && !discard) {
      controller.patch({ modal: { kind: 'dock-close', page, onClose: () => void close(id, true, afterClose) } }); return;
    }
    const remaining = all.filter(x => x !== id && !dock.closed.includes(x) && !dock.detached.includes(x));
    change({ open: dock.open.filter(x => x !== id), closed: [...new Set([...dock.closed, id])], ...(dock.secondary === id ? { secondary: undefined } : {}) });
    if (state.page === id) controller.patch({ page: remaining.at(-1) ?? 'live' });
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
  return <div className="vtm-dock"><style>{dockStyle}</style><div className="vtm-tabs" role="tablist" aria-label="遥测页面标签"
    title="右键管理页面" onContextMenu={event => openMenu(event, '')}>
    {all.filter(id => !dock.closed.includes(id) && !dock.detached.includes(id)).map(id => <div className={'vtm-tab ' + (state.page === id ? 'active' : '')} key={id} draggable={state.pages.some(p => p.id === id)} onContextMenu={e => openMenu(e, id)} onDragStart={e => e.dataTransfer.setData('text/vtsuite-tm-page', id)} onDragOver={e => e.preventDefault()} onDrop={e => { const from = state.pages.find(p => p.id === e.dataTransfer.getData('text/vtsuite-tm-page')); const to = state.pages.find(p => p.id === id); if (from && to) void controller.updatePage(from, { order: to.order }); }}>
      <button role="tab" aria-selected={state.page === id} onClick={() => select(id)}
        onKeyDown={event => { if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) openMenu(event, id); }}>
        {title(id)}{id === 'editor' && state.dirty || state.pages.some(p => p.id === id && (!p.saved || p.dirty)) ? ' *' : ''}
      </button>
      {id !== 'live' && <button aria-label={'关闭 ' + title(id)} onClick={() => void close(id)}>×</button>}
    </div>)}
  </div><div className="vtm-dock-panes"><div className="vtm-dock-pane">{renderPage(state)}</div>{!(state.page === 'live' && state.comparison) && dock.secondary && !dock.detached.includes(dock.secondary) && all.includes(dock.secondary) && <div className="vtm-dock-pane"><div className="vtm-dock-pane-title"><span>{title(dock.secondary)}</span><select aria-label="右侧页面" value={dock.secondary} onChange={e => change({ open: [...new Set([...dock.open,e.target.value])], secondary: e.target.value })}>{available.map(id => <option key={id} value={id}>{title(id)}</option>)}</select><button title="收回右侧分栏" onClick={() => change({ secondary: undefined })}>×</button></div>{renderPage({ ...state, page: dock.secondary })}</div>}</div>
    {dock.detached.filter(id => available.includes(id)).map(id => <DetachedPage key={state.modelId + ':' + id} title={title(id)} onReturn={() => { change({ detached: dock.detached.filter(x => x !== id) }); select(id); }} onFallback={() => controller.patch({ notice: '当前 DSH 宿主未开放独立窗口；页面已移入可拖动、可缩放的浮动工作区，可随时移回。' })}>{renderPage({ ...state, page: id })}</DetachedPage>)}
    {menu && <div role="menu" className="vtm-dock-menu" style={{ left: menu.x, top: menu.y }} onPointerDown={e => e.stopPropagation()}>
      {newTelemetryPageActions(controller).map(action => <button role="menuitem" key={action.label} onClick={() => { setMenu(undefined); action.run(); }}>{action.label}</button>)}
      {menuPage && <><hr/>{telemetryPageActions(controller, state, menuPage).map(action => <button role="menuitem" key={action.label} onClick={() => { setMenu(undefined); action.run(); }}>{action.label}</button>)}</>}
      {menu.id && <><hr/>
      <button onClick={() => { change({ open: [...new Set([...dock.open, menu.id])], secondary: menu.id }); if (state.page === menu.id) controller.patch({ page: all.find(id => id !== menu.id && !dock.closed.includes(id) && !dock.detached.includes(id)) ?? 'live' }); setMenu(undefined); }}>移到右侧分栏</button>
      <button onClick={() => { const old = state.page; select(menu.id); change({ secondary: old === menu.id ? undefined : old }); setMenu(undefined); }}>移到左侧分栏</button>
      <button onClick={() => { change({ detached: [...new Set([...dock.detached, menu.id])] }); if (state.page === menu.id) controller.patch({ page: 'live' }); setMenu(undefined); }}>移出窗口</button>
      <button disabled={menu.id === 'live'} onClick={() => { void close(menu.id); setMenu(undefined); }}>关闭标签</button>
      <button onClick={() => { const ids = all.filter(id => id !== 'live' && id !== menu.id); let index = 0; const next = () => { if (index < ids.length) void close(ids[index++], false, next); }; next(); setMenu(undefined); }}>关闭其他标签</button>
      <button onClick={() => { const ids = state.pages.filter(p => p.saved && !p.dirty && p.id !== state.page && p.id !== dock.secondary).map(p => p.id); change({ open: dock.open.filter(id => !ids.includes(id)), closed: [...new Set([...dock.closed, ...ids])] }); setMenu(undefined); }}>清理未使用标签</button>
      </>}
    </div>}
    {state.modal?.kind === 'dock-close' && <div className="vtm-modal-backdrop"><section role="dialog" aria-modal="true" aria-label="保存修改？" className="vtm-modal vtm-compact-dialog" onKeyDown={event=>{if(event.key==='Escape')controller.patch({modal:null});}}>
      <header><strong>保存修改？</strong></header>
      <div className="vtm-modal-body"><p>临时页面「{state.modal.page.name}」包含未保存的修改。</p>{state.error && <p role="alert">{state.error}</p>}</div>
      <footer>
        <button autoFocus disabled={!!state.busy} onClick={()=>controller.patch({modal:null})}>取消</button>
        <button disabled={!!state.busy} className="vtm-danger-action" onClick={()=>void controller.run('放弃修改',async()=>{
          const modal=state.modal!;
          await controller.request('tm.page.discard',{pageId:modal.page.id,expectedRevision:modal.page.revision});
          await controller.refresh();
          controller.patch({modal:null});
          modal.onClose();
        })}>放弃并关闭</button>
        <button disabled={!!state.busy} onClick={()=>void (async()=>{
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
