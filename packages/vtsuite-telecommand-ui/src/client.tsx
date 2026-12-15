import { commandDragProps } from '../../vtsuite-library-ui/src/command-drag.js';
import { FloatingMessage, FloatingMessages } from '../../vtsuite-library-ui/src/floating-messages.js';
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
import { WorkbenchHeader } from '../../vtsuite-library-ui/src/workbench-header.js';
import { FeatureMark } from '../../vtsuite-library-ui/src/icons.js';
import { CommunicationSettingsDialog } from '../../vtsuite-library-ui/src/communication-settings.js';
import { BinImportDialog, BinImportSourceDialog } from '../../vtsuite-library-ui/src/resource-import-dialogs.js';
import { uiResourceId } from '../../vtsuite-library-ui/src/remote.js';
import { isProtocolDirectory } from '../../vtsuite-library/src/resource-kinds.js';
import { telecommandRemote, type TcCall } from './remote.js';
import { TelecommandController, type TcState } from './controller.js';
import { PendingPanel, useSendRoutes } from './pending-panel.js';
import { ZlqSplitPage } from './zlq-split-modal.js';
import { ScenePage } from './scene-page.js';
import sceneStyles from './scene-page.css';
import splitStyles from './zlq-split-page.css';
import explorerStyles from './explorer-page.css';
import generationStyles from './generation.css';
import { PresetCatalog } from './preset-catalog.js';
import { presetCommands } from './protocol-structures.js';
import presetStyles from './preset-catalog.css';
import sendStyles from './send.css';
import { InspectionDialog } from './decode-view.js';
import { VtcCatalog } from './vtc-catalog.js';
import { BinCatalog } from './bin-catalog.js';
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
  await root.remote.$mount(telecommandRemote);
  root.inject(['remote.vtsuiteTc', 'vtsuiteWorkbench'], mount);
}
function mount(root: Context) {
  const ctx = root as unknown as Omit<Context, 'sessions'> & { sessions: ISessions };
  const remote = ctx.remote as unknown as { vtsuiteTc: { request(operation: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<{ ok: boolean; value?: any; error?: { message: string } }> } };
  const call: TcCall = async (operation, args, signal) => { const result = await remote.vtsuiteTc.request(operation, args, signal); if (!result.ok) throw new Error(result.error?.message ?? '遥控 Host 连接失败。'); return result.value; };
  const { library, EventLog } = ctx.vtsuiteWorkbench, controller = new TelecommandController(library, call);
  const openModelFileDialog = (action: 'create' | 'import') => {
    if (!library.getSnapshot().selectedId) return;
    ctx.layout.selectPanel(PANEL);
    if (action === 'create') controller.patch({ modal: { kind: 'protocol-file', action } });
    else {
      const { modelId } = controller.getSnapshot();
      void controller.preparePickedProtocolImport().then(preview => {
        if (!preview) return;
        if (controller.getSnapshot().modelId !== modelId) return controller.cancelPickedProtocolImport(preview.token, modelId);
        controller.patch({ modal: { kind: 'protocol-file', action, preview } });
      });
    }
  };
  const telecommandResource = (action: 'edit' | 'copy', resourceId: string, name = '') => {
    ctx.layout.selectPanel(PANEL);
    if (action === 'edit') {
      if (controller.getSnapshot().protocol?.resourceId === resourceId) {
        controller.patch({ mode: 'protocol', page: 'edit', protocolTab: 'edit' });
        return;
      }
      void controller.openProtocol(resourceId, false, 'protocol', 'open', 'edit');
      return;
    }
    const baseName = name.replace(/\.[^.]+$/, '') || '遥控协议库';
    controller.patch({ error: '', modal: { kind: 'copy-protocol', sourceResourceId: resourceId,
      sourceName: name, filename: baseName + ' 副本.json' } });
  };
  // Publish the current selection only. Command definitions are resolved from the saved protocol.
  const selection = {
    subscribe: controller.subscribe,
    getSnapshot() {
      const { modelId, protocol, bins, binTotal } = controller.getSnapshot();
      return { modelId, binTotal, bins: bins.map(({ resourceId }) => ({ resourceId })),
        protocol: protocol && { resourceId: protocol.resourceId, version: protocol.version, file: { name: protocol.file?.name } } };
    },
  };
  ctx.vtsuiteWorkbench.telecommandSelection = selection;
  ctx.vtsuiteWorkbench.telecommandResource = telecommandResource;
  ctx.effect(() => () => {
    if (ctx.vtsuiteWorkbench.telecommandSelection === selection) delete ctx.vtsuiteWorkbench.telecommandSelection;
    if (ctx.vtsuiteWorkbench.telecommandResource === telecommandResource) delete ctx.vtsuiteWorkbench.telecommandResource;
  });
  ctx.slots.inject('vtsuite.model-file-create', () => ctx.slots.register({ name: 'vtsuite.model-file-create', id: PANEL, order: 10 },
    () => <button role="menuitem" onClick={() => openModelFileDialog('create')}>新建遥控协议库…</button>));
  ctx.slots.inject('vtsuite.model-file-import', () => ctx.slots.register({ name: 'vtsuite.model-file-import', id: PANEL, order: 10 },
    () => <button role="menuitem" onClick={() => openModelFileDialog('import')}>导入遥控协议…</button>));
  const VtModeControl = createVtModeControl(call);
  ctx.slots.inject('conversation.input.left', () => ctx.slots.register({ name: 'conversation.input.left', id: 'vtsuite-vt-mode', order: 80 }, (props: PropsRuntime<'conversation.input.left'>) => <VtModeControl sessionId={props.sessionId}/>));
  ctx.effect(() => {
    const sync = () => { if (ctx.layout.panelInfo.getSnapshot().activePanelId === PANEL) void controller.synchronizeResources(); };
    const off = ctx.layout.panelInfo.subscribe(sync), timer = setInterval(sync, 2000); sync();
    return () => { off(); clearInterval(timer); };
  });
  const pickDirectory = () => { const desktop = (globalThis as unknown as { __DSH_DIRECTORY_PICKER__?: { pick(): Promise<string | null> } }).__DSH_DIRECTORY_PICKER__; return desktop ? desktop.pick() : ctx.uiWorkspace.pickDirectory(); };
  ctx.effect(() => { const style = document.createElement('style'); style.dataset.pluginCss = '@vtsuite/telecommand-ui'; style.textContent = styles + professionalStyles + resourceStyles + splitStyles + explorerStyles + generationStyles + sendStyles + presetStyles + sceneStyles; document.head.append(style); const before = (event: BeforeUnloadEvent) => { if (controller.hasUnsavedChanges()) { event.preventDefault(); event.returnValue = ''; } }; const keys = (event: KeyboardEvent) => { if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's' && ctx.layout.panelInfo.getSnapshot().activePanelId === PANEL && controller.getSnapshot().protocol) { event.preventDefault(); void controller.saveProtocol(); } }; const pageHide = () => { void controller.flushPendingValues(); }; window.addEventListener('pagehide', pageHide); window.addEventListener('blur', pageHide); window.addEventListener('beforeunload', before); window.addEventListener('keydown', keys); return () => { style.remove(); window.removeEventListener('pagehide', pageHide); window.removeEventListener('blur', pageHide); window.removeEventListener('beforeunload', before); window.removeEventListener('keydown', keys); void controller.dispose(); }; });
  function Agent(props: PropsRuntime<'vtsuite.tc-agent'> & PropsRenderFactories) { return <div className="vt-native-agent">{props.renderFactorySlot('conversation.content', { variant: 'embedded', phase: 'active', hero: false })}</div>; }
  function Workspace(props: PropsRuntime<'main'> & PropsRenderSlots<'vtsuite.tc-agent'> & PropsRenderFactories) {
    const state = useTc(controller), shared = useSyncExternalStore(library.subscribe, library.getSnapshot), model = shared.models.find(m => m.id === state.modelId);
    const sendRoutes = useSendRoutes(controller, state);
    const presets = React.useMemo(() => presetCommands(state.protocolDraft?.commands ?? []), [state.protocolDraft?.commands]);
    const visiblePresets = React.useMemo(() => {
      const folder = state.presetFolder;
      return folder ? presets.filter(c => (c.category || '未分类') === folder || c.category?.startsWith(folder + '/')) : presets;
    }, [presets, state.presetFolder]);
    const [interfacesOpen, setInterfacesOpen] = useState(false);
    const [vtcOpen, setVtcOpen] = useState(false);
    const readyForVtc = controller.runtime.status === 'OK' && shared.sources.some(s => s.modelId === state.modelId && s.type === 'directory' && s.resourceKind === 'command_library');
    useEffect(() => setVtcOpen(false), [state.modelId]);
    useEffect(() => {
      if (!state.modelId || !readyForVtc) return;
      const id = state.modelId;
      void controller.request('vtc_catalog', { action: 'startup' }, id).then(async result => {
        if (!result.loaded || controller.getSnapshot().modelId !== id) return;
        controller.catalogChanged(id);
        if (result.protocolId) {
          await library.refresh();
          const current = controller.getSnapshot();
          if (current.modelId !== id) return;
          if (!current.protocol && !current.dirty && !current.modal && !current.busy)
            await controller.openProtocol(result.protocolId, false, 'protocol', 'open', 'generate');
        }
        controller.patch({ notice: 'VTC 主控库 · ' + result.loaded.bins + ' 个 BIN · ' + result.loaded.count + ' 条协议' }, id);
      }).catch(error => controller.patch({error: String(error.message || error)}, id));
    }, [state.modelId, readyForVtc]);
    const [binSourceOpen, setBinSourceOpen] = useState(false);
    const [binImport, setBinImport] = useState<{ resourceId: string; name: string }>();
    useEffect(() => { setInterfacesOpen(false); setBinSourceOpen(false); setBinImport(undefined); }, [state.modelId]);
    useEffect(() => { void controller.refreshStatus(); }, []);
    useEffect(() => () => controller.dismissNotice(state.modelId), [controller, state.modelId]);
    const active = controller.runtime.status === 'OK';
    return <div className="vt-workbench vtc-workbench" data-agent-expanded={state.agentExpanded} data-testid="telecommand-workbench"><main className="vtc-main vt-message-anchor" aria-label="遥控工作区"><WorkbenchHeader kind="telecommand"
        model={model ? model.name + (model.code ? ' · ' + model.code : '') : undefined}
        actionsClassName="vtc-page-actions" context={<>
          <span className="vtc-library-indicator" title={state.protocol?.file?.path}
      {...commandDragProps(state.protocol?.resourceId && !state.dirty && !state.protocolDraft?.dirty && !state.externalChange
        ? { kind: 'protocol', modelId: state.modelId, resourceId: state.protocol.resourceId, name: state.protocol.file?.name || '遥控协议' }
        : undefined)}>{state.protocol ? <>{state.protocol.file?.name}{state.dirty && <span className="vtc-library-dirty">未保存</span>}</> : '未加载协议库'}</span>
          <span className={'vtc-runtime-status ' + (active ? 'is-ready' : '')}>{active ? controller.runtime.health?.state === 'BUSY' ? '服务忙' : '运行服务就绪' : controller.runtime.status === 'STARTING' ? '服务启动中' : '遥控服务不可用'}</span>
        </>}>
        <FileMenu controller={controller} state={state} model={model} active={active} onOpenInterface={() => setInterfacesOpen(true)} onVtc={() => setVtcOpen(true)}/><button aria-pressed={state.agentExpanded} onClick={() => controller.patch({ agentExpanded: !state.agentExpanded })}>DSH Agent</button>
      </WorkbenchHeader>
      <div className="vtc-work-tabs" role="tablist" aria-label="遥控工作页面">
        {([['catalog', '发送管理'], ['generate', '指令生成'], ['edit', '协议编辑'], ['split', '文件切包'], ['scenes', '动力学场景']] as const).map(([page, label]) =>
          <button key={page} role="tab" aria-selected={state.page === page} disabled={!!state.modal}
            onClick={() => controller.patch(page === 'edit' || page === 'generate' ? { page, mode: 'protocol', protocolTab: page } : { page, mode: 'bin' })}>
            {label}{page === 'edit' && state.dirty ? ' *' : page === 'catalog' && state.pending.length ? ' (' + state.pending.length + ')' : ''}
          </button>)}
      </div>
      <FloatingMessages>
        {!active && controller.runtime.status !== 'STARTING' && <FloatingMessage
          text={controller.runtime.message || '遥控服务不可用。'} tone="error">
          <button onClick={() => controller.patch({ modal: { kind: 'restart' } })}>重启服务</button>
        </FloatingMessage>}
        {state.protocol?.saveConvertsFormat && state.page === 'edit' && <FloatingMessage
          text="保存此 XML 导入协议时需确认格式转换。" tone="warning"/>}
        {state.externalChange && <FloatingMessage text="协议文件已更新，本地草稿已保留。" tone="warning">
          <button onClick={() => void controller.reloadProtocol()}>重新加载</button>
        </FloatingMessage>}
        {!state.modal && <FloatingMessage text={state.error} tone="error" dismiss={() => controller.patch({ error: '' })}>
          {controller.errorField() && <button onClick={() => {
            const field = controller.errorField();
            if (field) controller.patch({ fieldQuery: field.name, highlightedField: field.index });
          }}>定位字段</button>}
        </FloatingMessage>}
        <FloatingMessage text={state.notice} dismiss={() => controller.dismissNotice()}/>
        <FloatingMessage text={state.busy ? state.busy + '…' : ''} tone="progress"/>
      </FloatingMessages>
      <div className="vtc-editor-area">{!model ? <div className="vtc-central-empty"><TcMark size={42}/><h2>选择型号开始遥控工作</h2><p>协议、BIN 和固件继续由综合库统一登记。</p><button onClick={() => ctx.layout.selectPanel('vtsuite-library' as MainPanelId)}>到型号库创建或选择型号</button></div> : <React.Fragment key={state.modelId}>
        <div className="vtc-send-page" hidden={state.page !== 'catalog'}>
          {state.presetFolder !== undefined && presets.length
            ? <PresetCatalog key={JSON.stringify([state.modelId, state.protocol?.resourceId, state.presetFolder])} controller={controller} state={state} commands={visiblePresets}/>
            : <BinCatalog onVtc={() => setVtcOpen(true)} interfaces={sendRoutes} controller={controller} state={state} onImport={() => setBinSourceOpen(true)}/>}
          <PendingPanel interfaces={sendRoutes} controller={controller} state={state} testing={ctx.vtsuiteWorkbench.testing}/>
        </div>
        {state.page === 'scenes' && <ScenePage model={state.modelId} controller={controller} testing={ctx.vtsuiteWorkbench.testing}/>}
        <div className="vtc-cut-workspace" hidden={state.page !== 'split'}><ZlqSplitPage controller={controller} state={state}/></div>
        {(state.page === 'edit' || state.page === 'generate') && <CommandView controller={controller} state={state}/>}
      </React.Fragment>}</div>
      {state.page === 'catalog' && <EventLog modelId={state.modelId} modelCode={model?.code} onReviewRequest={requestId => void controller.reviewRequest(requestId)} collapsed={state.eventsCollapsed} height={state.eventHeight} onCollapsedChange={eventsCollapsed => controller.patch({ eventsCollapsed })} onHeightChange={eventHeight => controller.patch({ eventHeight })}/>}
    </main><NativeAgentPane controller={library} model={model} sessions={ctx.sessions} Provider={props.SessionProvider} renderConversation={() => props.renderSlot('vtsuite.tc-agent', {})} openSession={sessionId => ctx.uiWorkspace.openSession(sessionId as never)} onClose={() => controller.patch({ agentExpanded: false })} onConfigureModel={() => { ctx.layout.selectPanel('vtsuite-library' as MainPanelId); if (model) library.patch({ dialog: { kind: 'root', model } }); }}/>
    {state.modal?.kind === 'inspection' ? <InspectionDialog controller={controller} state={state}/> : <Modals controller={controller} library={library} pickDirectory={pickDirectory}/>}
      {model && vtcOpen && <VtcCatalog key={state.modelId} controller={controller} model={state.modelId} close={() => setVtcOpen(false)}/>}
      {model && interfacesOpen && <CommunicationSettingsDialog model={model} call={library.call}
        onClose={() => setInterfacesOpen(false)} onChanged={settings => library.publishCommunicationRevision(model.id, settings)}/>}
      {model && binSourceOpen && <BinImportSourceDialog sources={shared.sources.filter(source => source.modelId === model.id)}
        onClose={() => setBinSourceOpen(false)} onSelect={source => {
          setBinSourceOpen(false);
          setBinImport({ resourceId: uiResourceId(source.id, ''), name: source.displayName || source.absolutePath });
        }}/>}
      {model && binImport && <BinImportDialog modelId={model.id} resourceId={binImport.resourceId} name={binImport.name}
        request={library.call} onClose={() => setBinImport(undefined)} onComplete={notice => {
          setBinImport(undefined);
          void library.refresh().then(() => controller.synchronizeResources());
          controller.catalogChanged(model.id);
          controller.patch({ notice }, model.id);
        }}/>}
    </div>;
  }
  ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({ name: 'sidebar.panellist', id: PANEL, order: -90, label: '遥控' }, ({ size }) => <FeatureMark kind="telecommand" size={size}/>));
  ctx.slots.inject('vtsuite.explorer', () => ctx.slots.register({ name: 'vtsuite.explorer', id: PANEL }, (props: PropsRuntime<'vtsuite.explorer'> & { active: boolean }) => <Explorer controller={controller} library={library} active={props.active}/>));
  ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: PANEL, children: { 'vtsuite.tc-agent': { kind: 'single', scope: 'session' } } }, Workspace));
  ctx.slots.inject('vtsuite.tc-agent', () => ctx.slots.register({ name: 'vtsuite.tc-agent' }, Agent));
}

function FileMenu({ controller, state, model, active, onOpenInterface, onVtc }: { controller: TelecommandController; state: TcState; model?: { name: string; code?: string }; active: boolean; onOpenInterface(): void; onVtc(): void; }) {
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
  const createNew = () => controller.patch({ modal: { kind: 'protocol-file', action: 'create' } });
  const importIntoCurrent = () => controller.patch({ modal: { kind: 'resource', resourceType: 'protocol', action: 'import', path: '', candidates: [], returnMode: 'protocol' } });
  const copyProtocol = () => controller.patch({ error: '', modal: { kind: 'copy-protocol',
    sourceResourceId: state.protocol?.resourceId, sourceName: state.protocol?.file?.name,
    filename: basename + ' 副本.json' } });
  const saveAs = () => { const directory = controller.library.getSnapshot().sources.find(source => source.modelId === state.modelId && isProtocolDirectory(source, 'tc_protocol')); controller.patch({ modal: { kind: 'save-as', directory: directory?.absolutePath ?? '', filename: basename + ' 副本.json' } }); };
  const protocolExport = (extension: 'json' | 'xml' | 'docx') => controller.patch({ modal: { kind: 'export', exportType: 'protocol', directory: '', filename: basename + '.' + extension } });
  return <div className="vtc-heading-file"><details ref={rootMenu} open={menuOpen} onToggle={event => setMenuOpen(event.currentTarget.open)} className="vtc-file-menu"><summary>文件</summary><div className="vtc-file-dropdown" role="menu">
    <button role="menuitem" disabled={!model || !!state.busy} onClick={() => run(onVtc)}>VTC 指令库…</button>
    <button role="menuitem" onClick={() => run(createNew)}>新建协议库…</button>
    <button role="menuitem" disabled={!model} onClick={() => run(importIntoCurrent)}>合并导入协议…</button>
    <button role="menuitem" onClick={() => run(openLibrary)}>打开已登记协议库…</button>
    <button role="menuitem" disabled={!state.protocol || !state.dirty} onClick={() => run(() => void controller.saveProtocol())}>保存协议库 <kbd>Ctrl+S</kbd></button>
    <button role="menuitem" disabled={!state.protocol} onClick={() => run(() => controller.patch({ modal: { kind: 'protocol-info' } }))}>协议库信息…</button>
    <button role="menuitem" disabled={!state.protocol} onClick={() => run(copyProtocol)}>复制协议库…</button>
    <button role="menuitem" disabled={!state.protocol} onClick={() => run(saveAs)}>另存为…</button>
    <button role="menuitem" disabled={!state.protocol} onClick={() => run(() => void controller.closeProtocol())}>取消加载协议库</button>
    <hr/>
    <details open={submenu === 'export'}><summary onClick={event => { event.preventDefault(); setSubmenu(submenu === 'export' ? null : 'export'); }}>导出</summary><div className="vtc-submenu" role="menu" aria-label="导出"><button role="menuitem" disabled={!state.protocol} onClick={() => run(() => protocolExport('json'))}>遥控协议库（JSON）…</button><button role="menuitem" disabled={!state.protocol} onClick={() => run(() => protocolExport('xml'))}>遥控协议库（XML）…</button><button role="menuitem" disabled={!state.protocol} onClick={() => run(() => protocolExport('docx'))}>遥控协议库（DOCX）…</button></div></details>
    <hr/>
    <button role="menuitem" disabled={!model || !state.protocol || !!state.busy} title={!state.protocol ? '请先打开或新建协议库' : undefined} onClick={() => run(() => controller.patch({ error: '', modal: { kind: 'xlsx-protocol' } }))}>导入遥控协议（XLSX）…</button>
    <button role="menuitem" disabled={!model || !!state.busy} onClick={() => run(() => controller.patch({ error: '', modal: { kind: 'parameter-table' } }))}>参数总表…</button>
    <button role="menuitem" disabled={!model} onClick={() => run(() => controller.patch({ modal: { kind: 'resource', resourceType: 'firmware', action: 'open', path: '', candidates: [] } }))}>固件库…</button>
    <button role="menuitem" disabled={!model} onClick={() => run(onOpenInterface)}>接口设置…</button>
  </div></details></div>;
}
