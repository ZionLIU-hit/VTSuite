import { createVtModeControl } from './vt-mode-control.js';
import React, { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { Context } from '@deepseek-ai/cordis';
import type { PropsRuntime, PropsRenderSlots, PropsRenderFactories } from '@deepseek-ai/dsh-client-ui-slots';
import type { MainPanelId } from '@deepseek-ai/dsh-client-ui-layout/client';
import type { ISessions } from '@deepseek-ai/dsh-api-session-controller/client';
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client';
import type {} from '@deepseek-ai/dsh-api-remotes/client';
import type {} from '@deepseek-ai/dsh-client-ui-workspace/client';
import type {} from '../../vtsuite-library-ui/src/workbench.js';
import { NativeAgentPane } from '../../vtsuite-library-ui/src/agent.js';
import { EventPanel, type EventRequest } from '../../vtsuite-events/src/client.js';
import { eventsRemote } from '../../vtsuite-events/src/remote.js';
import { telecommandRemote, type TcCall } from './remote.js';
import { TelecommandController, type TcState } from './controller.js';
import { CommandView, TcMark, useTc } from './components.js';
import { Explorer } from './explorer.js';
import { Modals } from './modals.js';
import styles from './styles.css';
import professionalStyles from './professional.css';
import resourceStyles from './resources.css';
const PANEL = 'vtsuite-telecommand' as MainPanelId;
declare module '@deepseek-ai/dsh-client-ui-slots' { interface SlotMap { 'vtsuite.tc-agent': { kind: 'single'; scope: 'session' } } }
export const inject = ['slots', 'layout', 'remote', 'sessions', 'uiWorkspace', 'vtsuiteWorkbench'];
export async function apply(root: Context) {
  await root.remote.$mount(telecommandRemote); await root.remote.$mount(eventsRemote);
  root.inject(['remote.vtsuiteTc', 'remote.vtsuiteEvents', 'vtsuiteWorkbench'], mount);
}
function mount(root: Context) {
  const ctx = root as unknown as Omit<Context, 'sessions'> & { sessions: ISessions };
  const remote = ctx.remote as unknown as { vtsuiteTc: { request(operation: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<{ ok: boolean; value?: any; error?: { message: string } }> }; vtsuiteEvents: { request(operation: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<{ ok: boolean; value?: any; error?: { message: string } }> } };
  const call: TcCall = async (operation, args, signal) => { const result = await remote.vtsuiteTc.request(operation, args, signal); if (!result.ok) throw new Error(result.error?.message ?? '遥控 Host 连接失败。'); return result.value; };
  const eventRequest: EventRequest = async (operation, args, signal) => { const result = await remote.vtsuiteEvents.request(operation, args, signal); if (!result.ok) throw new Error(result.error?.message ?? '事件记录服务连接失败。'); return result.value; };
  const library = ctx.vtsuiteWorkbench.library, controller = new TelecommandController(library, call);
  const VtModeControl = createVtModeControl(call);
  ctx.slots.inject('conversation.input.left', () => ctx.slots.register({ name: 'conversation.input.left', id: 'vtsuite-vt-mode', order: 80 }, (props: PropsRuntime<'conversation.input.left'>) => <VtModeControl sessionId={props.sessionId}/>));
  ctx.effect(() => {
    const sync = () => { if (ctx.layout.panelInfo.getSnapshot().activePanelId === PANEL) void controller.synchronizeResources(); };
    const off = ctx.layout.panelInfo.subscribe(sync), timer = setInterval(sync, 2000); sync();
    return () => { off(); clearInterval(timer); };
  });
  const pickDirectory = () => { const desktop = (globalThis as unknown as { __DSH_DIRECTORY_PICKER__?: { pick(): Promise<string | null> } }).__DSH_DIRECTORY_PICKER__; return desktop ? desktop.pick() : ctx.uiWorkspace.pickDirectory(); };
  ctx.effect(() => { const style = document.createElement('style'); style.dataset.pluginCss = '@vtsuite/telecommand-ui'; style.textContent = styles + professionalStyles + resourceStyles; document.head.append(style); const before = (event: BeforeUnloadEvent) => { if (controller.hasUnsavedChanges()) { event.preventDefault(); event.returnValue = ''; } }; const keys = (event: KeyboardEvent) => { if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's' && ctx.layout.panelInfo.getSnapshot().activePanelId === PANEL && controller.getSnapshot().protocol) { event.preventDefault(); void controller.saveProtocol(); } }; const pageHide = () => { void controller.flushPendingValues(); }; window.addEventListener('pagehide', pageHide); window.addEventListener('blur', pageHide); window.addEventListener('beforeunload', before); window.addEventListener('keydown', keys); return () => { style.remove(); window.removeEventListener('pagehide', pageHide); window.removeEventListener('blur', pageHide); window.removeEventListener('beforeunload', before); window.removeEventListener('keydown', keys); void controller.dispose(); }; });
  function Agent(props: PropsRuntime<'vtsuite.tc-agent'> & PropsRenderFactories) { return <div className="vt-native-agent">{props.renderFactorySlot('conversation.content', { variant: 'embedded', phase: 'active', hero: false })}</div>; }
  function Workspace(props: PropsRuntime<'main'> & PropsRenderSlots<'vtsuite.tc-agent'> & PropsRenderFactories) {
    const state = useTc(controller), shared = useSyncExternalStore(library.subscribe, library.getSnapshot), model = shared.models.find(m => m.id === state.modelId);
    useEffect(() => { void controller.refreshStatus(); }, []);
    useEffect(() => () => controller.dismissNotice(state.modelId), [controller, state.modelId]);
    const openModelCommunicationSettings = () => {
      if (!model) return;
      library.patch({ dialog: { kind: 'communication-settings', model } });
      ctx.layout.selectPanel('vtsuite-library' as MainPanelId);
    };
    const editing = state.page === 'edit', active = controller.runtime.status === 'OK';
    return <div className="vt-workbench vtc-workbench" data-agent-expanded={state.agentExpanded} data-testid="telecommand-workbench"><main className="vtc-main" aria-label="遥控工作区"><header className="vtc-page-header"><div><FileMenu controller={controller} state={state} model={model} active={active} onOpenInterface={openModelCommunicationSettings}/><span>{model?.name ?? '尚未选择型号'}{model?.code ? ` · ${model.code}` : ''}</span><span className={'vtc-runtime-status ' + (active ? 'is-ready' : '')}>{active ? controller.runtime.health?.state === 'BUSY' ? '服务忙' : '运行服务就绪' : controller.runtime.status === 'STARTING' ? '服务启动中' : '遥控服务不可用'}</span></div><div className="vtc-page-actions"><VtModeControl modelId={state.modelId}/><button aria-pressed={state.agentExpanded} onClick={() => controller.patch({ agentExpanded: !state.agentExpanded })}>DSH Agent</button></div></header>
      {!active && controller.runtime.status !== 'STARTING' && <div className="vtc-service-error" role="alert"><strong>遥控服务不可用</strong><span>{controller.runtime.message ?? '请检查 Runtime 和 TC 插件依赖。'}</span><button onClick={() => controller.patch({ modal: { kind: 'restart' } })}>重启服务</button></div>}
      <div className="vtc-work-tabs" role="tablist" aria-label="遥控工作页面"><button role="tab" aria-selected={state.page === 'edit'} onClick={() => controller.patch({ page: 'edit', protocolTab: 'edit', eventsCollapsed: true })}>指令编辑{state.dirty ? ' *' : ''}</button><button role="tab" aria-selected={state.page === 'generate'} onClick={() => controller.patch({ page: 'generate', protocolTab: 'generate' })}>指令生成</button><button role="tab" aria-selected={state.page === 'decode'} onClick={() => controller.patch({ page: 'decode', binTab: 'decode' })}>指令解析</button><span/>{state.protocol && <button onClick={() => controller.patch({ modal: { kind: 'protocol-info' } })}>库信息{state.protocol.warnings?.length ? `（${state.protocol.warnings.length}）` : ''}</button>}</div>
      {state.protocol?.saveConvertsFormat && editing && <div className="vtc-inline-warning">此 XML 导入格式保存时需明确确认转换。建议先导出副本编辑。</div>}
      {state.externalChange && <div className="vtc-inline-warning" role="status">协议文件已更新，本地草稿已保留。<button onClick={() => void controller.reloadProtocol()}>重新加载</button></div>}
      {state.error && <div className="vtc-error" role="alert"><span>{state.error}</span>{controller.errorField() && <button onClick={() => { const field = controller.errorField(); if (field) controller.patch({ fieldQuery: field.name, highlightedField: field.index }); }}>定位字段</button>}<button aria-label="关闭错误提示" onClick={() => controller.patch({ error: '' })}>×</button></div>}
      {state.notice && <div className="vtc-notice" role="status"><span>{state.notice}</span><button aria-label="关闭提示" onClick={() => controller.dismissNotice()}>×</button></div>}
      {state.busy && <div className="vtc-busy" role="status">{state.busy}…</div>}
      <div className="vtc-editor-area">{!model ? <div className="vtc-central-empty"><TcMark size={42}/><h2>选择型号开始遥控工作</h2><p>协议、BIN 和固件继续由综合库统一登记。</p><button onClick={() => ctx.layout.selectPanel('vtsuite-library' as MainPanelId)}>到型号库创建或选择型号</button></div> : <CommandView controller={controller} state={state}/>}</div>
      <EventPanel modelId={state.modelId} modelCode={model?.code} onPickDirectory={pickDirectory} request={eventRequest} onReviewRequest={requestId => void controller.reviewRequest(requestId)} collapsed={state.eventsCollapsed} height={state.eventHeight} onCollapsedChange={eventsCollapsed => controller.patch({ eventsCollapsed })} onHeightChange={eventHeight => controller.patch({ eventHeight })}/>
    </main><NativeAgentPane controller={library} model={model} sessions={ctx.sessions} Provider={props.SessionProvider} renderConversation={() => props.renderSlot('vtsuite.tc-agent', {})} openSession={sessionId => ctx.uiWorkspace.openSession(sessionId as never)} onClose={() => controller.patch({ agentExpanded: false })} onConfigureModel={() => { ctx.layout.selectPanel('vtsuite-library' as MainPanelId); if (model) library.patch({ dialog: { kind: 'root', model } }); }}/><Modals controller={controller} library={library} pickDirectory={pickDirectory}/></div>;
  }
  ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({ name: 'sidebar.panellist', id: PANEL, order: -90, label: '遥控' }, () => <TcMark/>));
  ctx.slots.inject('vtsuite.explorer', () => ctx.slots.register({ name: 'vtsuite.explorer', id: PANEL }, (props: PropsRuntime<'vtsuite.explorer'> & { active: boolean }) => <Explorer controller={controller} library={library} active={props.active}/>));
  ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: PANEL, children: { 'vtsuite.tc-agent': { kind: 'single', scope: 'session' } } }, Workspace));
  ctx.slots.inject('vtsuite.tc-agent', () => ctx.slots.register({ name: 'vtsuite.tc-agent' }, Agent));
}

function FileMenu({ controller, state, model, active, onOpenInterface }: { controller: TelecommandController; state: TcState; model?: { name: string; code?: string }; active: boolean; onOpenInterface(): void }) {
  const [menuOpen, setMenuOpen] = useState(false), rootMenu = useRef<HTMLDetailsElement>(null);
  const [submenu, setSubmenu] = useState<'export' | null>(null);
  useEffect(() => {
    if (!menuOpen) { setSubmenu(null); return; }
    const outside = (event: PointerEvent) => { if (!(event.target instanceof Node) || !rootMenu.current?.contains(event.target)) setMenuOpen(false); };
    const escape = (event: KeyboardEvent) => { if (event.key === 'Escape') setMenuOpen(false); };
    window.addEventListener('pointerdown', outside); window.addEventListener('keydown', escape);
    return () => { window.removeEventListener('pointerdown', outside); window.removeEventListener('keydown', escape); };
  }, [menuOpen]);
  const run = (action: () => void) => { setMenuOpen(false); action(); };
  const openLibrary = () => controller.patch({ mode: 'protocol', modal: { kind: 'resource', resourceType: 'protocol', action: 'open', path: '', candidates: [], returnMode: 'protocol' } });
  const basename = String(state.protocol?.file?.name ?? '新协议库.json').replace(/\.[^.]+$/, '');
  const protocolExport = (extension: 'json' | 'xml' | 'docx') => controller.patch({ modal: { kind: 'export', exportType: 'protocol', directory: '', filename: basename + '.' + extension } });
  return <div className="vtc-heading-file"><details ref={rootMenu} open={menuOpen} onToggle={event => setMenuOpen(event.currentTarget.open)} className="vtc-file-menu"><summary>遥控 ▾</summary><div className="vtc-file-dropdown" role="menu">
    <button role="menuitem" onClick={() => run(() => controller.requestNewLibrary())}>新建协议库…</button>
    <button role="menuitem" onClick={() => run(openLibrary)}>打开协议库…</button>
    <button role="menuitem" disabled={!state.protocol || !state.dirty} onClick={() => run(() => void controller.saveProtocol())}>保存协议库 <kbd>Ctrl+S</kbd></button>
    <button role="menuitem" disabled={!state.protocol} onClick={() => run(() => controller.patch({ modal: { kind: 'save-as', directory: '', filename: basename + '.json' } }))}>另存为…</button>
    <hr/>
    <details open={submenu === 'export'}><summary onClick={event => { event.preventDefault(); setSubmenu(submenu === 'export' ? null : 'export'); }}>导出</summary><div className="vtc-submenu" role="menu" aria-label="导出"><button role="menuitem" disabled={!state.protocol} onClick={() => run(() => protocolExport('json'))}>遥控协议库（JSON）…</button><button role="menuitem" disabled={!state.protocol} onClick={() => run(() => protocolExport('xml'))}>遥控协议库（XML）…</button><button role="menuitem" disabled={!state.protocol} onClick={() => run(() => protocolExport('docx'))}>遥控协议库（DOCX）…</button></div></details>
    <hr/><button role="menuitem" disabled={!model} onClick={() => run(onOpenInterface)}>接口设置…</button>
  </div></details><span className="vtc-library-indicator" title={state.protocol?.file?.path}>{state.protocol ? <>当前协议库：<strong>{state.protocol.file?.name}</strong>{state.dirty && <span className="vtc-library-dirty">未保存</span>}</> : '未加载协议库'}</span></div>;
}
