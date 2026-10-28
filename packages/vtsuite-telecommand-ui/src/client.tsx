import React, { useEffect, useSyncExternalStore } from 'react';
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
import { TelecommandController } from './controller.js';
import { Explorer, CommandView, BinView, TcMark, useTc } from './components.js';
import { Modals } from './modals.js';
import styles from './styles.css';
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
  const eventRequest: EventRequest = async (operation, args, signal) => { const result = await remote.vtsuiteEvents.request(operation, args, signal); if (!result.ok) throw new Error(result.error?.message ?? '公共事件服务连接失败。'); return result.value; };
  const library = ctx.vtsuiteWorkbench.library, controller = new TelecommandController(library, call);
  const pickDirectory = () => { const desktop = (globalThis as unknown as { __DSH_DIRECTORY_PICKER__?: { pick(): Promise<string | null> } }).__DSH_DIRECTORY_PICKER__; return desktop ? desktop.pick() : ctx.uiWorkspace.pickDirectory(); };
  ctx.effect(() => { const style = document.createElement('style'); style.dataset.pluginCss = '@vtsuite/telecommand-ui'; style.textContent = styles; document.head.append(style); const before = (event: BeforeUnloadEvent) => { if (controller.hasUnsavedChanges()) { event.preventDefault(); event.returnValue = ''; } }; window.addEventListener('beforeunload', before); return () => { style.remove(); window.removeEventListener('beforeunload', before); controller.dispose(); }; });
  function Agent(props: PropsRuntime<'vtsuite.tc-agent'> & PropsRenderFactories) { return <div className="vt-native-agent">{props.renderFactorySlot('conversation.content', { variant: 'embedded', phase: 'active', hero: false })}</div>; }
  function Workspace(props: PropsRuntime<'main'> & PropsRenderSlots<'vtsuite.tc-agent'> & PropsRenderFactories) {
    const state = useTc(controller), shared = useSyncExternalStore(library.subscribe, library.getSnapshot), model = shared.models.find(m => m.id === state.modelId);
    useEffect(() => { void controller.refreshStatus(); }, []);
    const editing = state.mode === 'protocol' && state.protocolTab === 'edit', active = controller.runtime.status === 'OK';
    return <div className="vt-workbench vtc-workbench" data-agent-expanded={state.agentExpanded} data-testid="telecommand-workbench"><main className="vtc-main" aria-label="遥控工作区"><header className="vtc-page-header"><div><h1>遥控</h1><span>{model?.name ?? '尚未选择型号'}{model?.code ? ` · ${model.code}` : ''}</span><span className={'vtc-runtime-status ' + (active ? 'is-ready' : '')}>{active ? controller.runtime.health?.state === 'BUSY' ? '服务忙' : '运行服务就绪' : controller.runtime.status === 'STARTING' ? '服务启动中' : '遥控服务不可用'}</span></div><div className="vtc-page-actions"><button aria-pressed={state.agentExpanded} onClick={() => controller.patch({ agentExpanded: !state.agentExpanded })}>DSH Agent</button><button disabled={!model || !active} onClick={() => controller.patch({ modal: { kind: 'settings' } })}>接口设置</button><details className="vtc-tools-menu"><summary>工具</summary><div><button disabled={!state.protocol} onClick={() => controller.patch({ modal: { kind: 'memory', operation: 'write', addressMode: false, operations: [], value: '' } })}>内存修改…</button><button disabled={!state.protocol} onClick={() => controller.patch({ modal: { kind: 'memory', operation: 'dump', addressMode: false, operations: [], length: '' } })}>内存下卸…</button><button onClick={() => controller.patch({ modal: { kind: 'restart' } })}>受控重启服务…</button></div></details></div></header>
      {!active && controller.runtime.status !== 'STARTING' && <div className="vtc-service-error" role="alert"><strong>遥控服务不可用</strong><span>{controller.runtime.message ?? '请检查 Runtime 和 TC 插件依赖。'}</span><button onClick={() => controller.patch({ modal: { kind: 'restart' } })}>重启服务</button></div>}
      <div className="vtc-work-tabs" role="tablist" aria-label="遥控工作页面">{state.mode === 'protocol' ? <><button role="tab" aria-selected={!editing} onClick={() => controller.patch({ protocolTab: 'generate' })}>指令生成</button><button role="tab" aria-selected={editing} onClick={() => controller.patch({ protocolTab: 'edit', eventsCollapsed: true })}>协议编辑{state.dirty ? ' *' : ''}</button><span/>{state.protocol && <><button onClick={() => controller.patch({ modal: { kind: 'protocol-info' } })}>协议信息{state.protocol.warnings?.length ? `（${state.protocol.warnings.length}）` : ''}</button><button onClick={() => controller.patch({ modal: { kind: 'export', exportType: 'protocol', directory: '', filename: `${state.protocol?.file?.name?.replace(/\.[^.]+$/, '') ?? 'protocol'}.json` } })}>导出协议</button></>}</> : <><button role="tab" aria-selected={state.binTab === 'info'} onClick={() => controller.patch({ binTab: 'info' })}>文件信息</button><button role="tab" aria-selected={state.binTab === 'decode'} onClick={() => controller.patch({ binTab: 'decode' })}>指令解析</button><span/><small>BIN 工作集 · 不删除源文件</small></>}</div>
      {state.protocol?.saveConvertsFormat && editing && <div className="vtc-inline-warning">此 XML 导入格式保存时需明确确认转换。建议先导出副本编辑。</div>}
      {state.error && <div className="vtc-error" role="alert"><span>{state.error}</span>{state.fields.some(row => state.error.includes(controller.currentField(row).name)) && <button onClick={() => { const row = state.fields.find(row => state.error.includes(controller.currentField(row).name)); if (row) controller.patch({ fieldQuery: controller.currentField(row).name, highlightedField: row.index }); }}>定位字段</button>}<button aria-label="关闭错误提示" onClick={() => controller.patch({ error: '' })}>×</button></div>}
      {state.notice && <div className="vtc-notice" role="status"><span>{state.notice}</span><button aria-label="关闭提示" onClick={() => controller.patch({ notice: '' })}>×</button></div>}
      {state.busy && <div className="vtc-busy" role="status">{state.busy}…</div>}
      <div className="vtc-editor-area">{!model ? <div className="vtc-central-empty"><TcMark size={42}/><h2>选择型号开始遥控工作</h2><p>协议、BIN 和固件继续由综合库统一登记。</p><button onClick={() => ctx.layout.selectPanel('vtsuite-library' as MainPanelId)}>到型号库创建或选择型号</button></div> : state.mode === 'protocol' ? <CommandView controller={controller} state={state}/> : <BinView controller={controller} state={state}/>}</div>
      <EventPanel modelId={state.modelId} request={eventRequest} onReviewRequest={requestId => void controller.reviewRequest(requestId)} collapsed={state.eventsCollapsed} height={state.eventHeight} onCollapsedChange={eventsCollapsed => controller.patch({ eventsCollapsed })} onHeightChange={eventHeight => controller.patch({ eventHeight })}/>
    </main><NativeAgentPane controller={library} model={model} sessions={ctx.sessions} Provider={props.SessionProvider} renderConversation={() => props.renderSlot('vtsuite.tc-agent', {})} openSession={sessionId => ctx.uiWorkspace.openSession(sessionId as never)} onClose={() => controller.patch({ agentExpanded: false })} onConfigureModel={() => { ctx.layout.selectPanel('vtsuite-library' as MainPanelId); if (model) library.patch({ dialog: { kind: 'root', model } }); }}/><Modals controller={controller} library={library} pickDirectory={pickDirectory}/></div>;
  }
  ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({ name: 'sidebar.panellist', id: PANEL, order: -90, label: '遥控' }, () => <TcMark/>));
  ctx.slots.inject('vtsuite.explorer', () => ctx.slots.register({ name: 'vtsuite.explorer', id: PANEL }, (props: PropsRuntime<'vtsuite.explorer'> & { active: boolean }) => <Explorer controller={controller} library={library} active={props.active}/>));
  ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: PANEL, children: { 'vtsuite.tc-agent': { kind: 'single', scope: 'session' } } }, Workspace));
  ctx.slots.inject('vtsuite.tc-agent', () => ctx.slots.register({ name: 'vtsuite.tc-agent' }, Agent));
}
