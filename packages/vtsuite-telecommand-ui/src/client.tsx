import { retainedPanel, ProtocolLeavePrompt, usePanelVisible } from '../../vtsuite-library-ui/src/retained-panel.js';
import { ownedPanel } from '../../vtsuite-library-ui/src/panel-ownership.js';
import { watchCommandChanges } from '../../vtsuite-library-ui/src/command-notifications.js';
import { commandDragProps } from '../../vtsuite-library-ui/src/command-drag.js';
import { FloatingMessage, FloatingMessages } from '../../vtsuite-library-ui/src/floating-messages.js';
import { createVtModeControl } from './vt-mode-control.js';
import React, { useEffect, useState, useSyncExternalStore } from 'react';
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
import { BinImportDialog } from '../../vtsuite-library-ui/src/resource-import-dialogs.js';
import { FileMenu } from './file-menu.js';
import { LocalBinDialog, pickLocalBin, type PickedBin } from './local-bin-dialog.js';
import { telecommandRemote, type TcCall } from './remote.js';
import { TelecommandController } from './controller.js';
import { ProtocolRoutes } from './protocol-interface.js';
import { PendingPanel, useSendRoutes } from './pending-panel.js';
import { ZlqSplitPage } from './zlq-split-modal.js';
import { ScenePage } from './scene-page.js';
import sceneStyles from './scene-page.css';
import compositionStyles from './composition-panel.css';
import splitStyles from './zlq-split-page.css';
import explorerStyles from './explorer-page.css';
import headerStyles from './zlq-header.css';
import generationStyles from './generation.css';
import { PresetCatalog } from './preset-catalog.js';
import { presetCommands } from './protocol-structures.js';
import presetStyles from './preset-catalog.css';
import sendStyles from './send.css';
import { InspectionDialog } from './decode-view.js';
import { VtcCatalog, pickCommandDirectory, type DirectoryPreview } from './vtc-catalog.js';
import { BinCatalog } from './bin-catalog.js';
import { CommandView, TcMark, useTc } from './components.js';
import { Explorer } from './explorer.js';
import { Modals } from './modals.js';
import styles from './styles.css';
import hexByteStyles from './hex-bytes.css';
import professionalStyles from './professional.css';
import resourceStyles from './resources.css';
import { shouldMountPlugin } from '../../vtsuite-library-ui/src/standalone-window.js';
const PANEL = 'vtsuite-telecommand' as MainPanelId;
declare module '@deepseek-ai/dsh-client-ui-slots' { interface SlotMap { 'vtsuite.tc-agent': { kind: 'single'; scope: 'session' } } }
export const inject = ['slots', 'layout', 'remote', 'sessions', 'uiWorkspace', 'vtsuiteWorkbench'];
export async function apply(root: Context) {
  if (!shouldMountPlugin(PANEL)) return;
  await root.remote.$mount(telecommandRemote);
  root.inject(['remote.vtsuiteTc', 'vtsuiteWorkbench'], mount);
}
function mount(root: Context) {
  const ctx = root as unknown as Omit<Context, 'sessions'> & { sessions: ISessions };
  const remote = ctx.remote as unknown as { vtsuiteTc: { request(operation: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<{ ok: boolean; value?: any; error?: { message: string } }> } };
  const call: TcCall = async (operation, args, signal) => { const result = await remote.vtsuiteTc.request(operation, args, signal); if (!result.ok) throw new Error(result.error?.message ?? '遥控 Host 连接失败。'); return result.value; };
  const { library, EventLog } = ctx.vtsuiteWorkbench, controller = new TelecommandController(library, call);
  const openModelFileDialog = (action: 'create' | 'import') => {
    if (!library.isPanelOwner(PANEL)) return ctx.vtsuiteWorkbench.links?.telecommandResource?.(action, '');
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
  const telecommandResource = (action: 'edit' | 'copy' | 'create' | 'import', resourceId: string, name = '') => {
    if (!library.isPanelOwner(PANEL)) throw new Error('遥控窗口已变更，请重试。');
    if (action === 'create' || action === 'import') return openModelFileDialog(action);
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
      const { modelId, protocol, bins, binTotal, catalogRevision } = controller.getSnapshot();
      return { modelId, binTotal, bins, catalogRevision,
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
    const unregister = library.registerPanelGuard(PANEL, controller.windowIssue);
    let active = false;
    const sync = () => {
      const next = library.isPanelOwner(PANEL) && ctx.layout.panelInfo.getSnapshot().activePanelId === PANEL;
      active = next;
      controller.setProtocolPanel(next ? library.getSnapshot().selectedId : '');
    };
    const off = ctx.layout.panelInfo.subscribe(sync), offLibrary = library.subscribe(sync);
    const timer = setInterval(() => {
      if (active && controller.getSnapshot().modal?.kind !== 'create-category') void controller.synchronizeResources();
    }, 2000);
    sync();
    return () => { unregister(); off(); offLibrary(); clearInterval(timer); };
  });
  const pickDirectory = () => { const desktop = (globalThis as unknown as { __DSH_DIRECTORY_PICKER__?: { pick(): Promise<string | null> } }).__DSH_DIRECTORY_PICKER__; return desktop ? desktop.pick() : ctx.uiWorkspace.pickDirectory(); };
  ctx.effect(() => { const style = document.createElement('style'); style.dataset.pluginCss = '@vtsuite/telecommand-ui'; style.textContent = styles + hexByteStyles + professionalStyles + resourceStyles + splitStyles + explorerStyles + generationStyles + sendStyles + presetStyles + sceneStyles + headerStyles + compositionStyles; document.head.append(style); const before = (event: BeforeUnloadEvent) => { if (library.windows.guard(PANEL)) { event.preventDefault(); event.returnValue = ''; } }; const keys = (event: KeyboardEvent) => { if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's' && library.isPanelOwner(PANEL) && ctx.layout.panelInfo.getSnapshot().activePanelId === PANEL && controller.getSnapshot().protocol) { event.preventDefault(); if (!controller.getSnapshot().modal) void controller.saveProtocol(); } }; const pageHide = () => { void controller.flushPendingValues(); }; window.addEventListener('pagehide', pageHide); window.addEventListener('blur', pageHide); window.addEventListener('beforeunload', before); window.addEventListener('keydown', keys); return () => { style.remove(); window.removeEventListener('pagehide', pageHide); window.removeEventListener('blur', pageHide); window.removeEventListener('beforeunload', before); window.removeEventListener('keydown', keys); void controller.dispose(); }; });
  function Agent(props: PropsRuntime<'vtsuite.tc-agent'> & PropsRenderFactories) { return <div className="vt-native-agent">{props.renderFactorySlot('conversation.content', { variant: 'embedded', phase: 'active', hero: false })}</div>; }
  function Workspace(props: PropsRuntime<'main'> & PropsRenderSlots<'vtsuite.tc-agent'> & PropsRenderFactories) {
    const state = useTc(controller), shared = useSyncExternalStore(library.subscribe, library.getSnapshot), model = shared.models.find(m => m.id === state.modelId);
    const visible = usePanelVisible();
    const sendRoutes = useSendRoutes(controller, state);
    useEffect(() => {
      if (!state.modelId) return;
      return watchCommandChanges(state.modelId, kind => {
        if (kind === 'bins') controller.invalidateCatalog(state.modelId);
        if (kind === 'firmware') void controller.refreshFirmwareStatus(state.modelId);
      });
    }, [state.modelId]);
    const presets = React.useMemo(() => presetCommands(state.protocolDraft?.commands ?? []), [state.protocolDraft?.commands]);
    const visiblePresets = React.useMemo(() => {
      const folder = state.presetFolder;
      return folder ? presets.filter(c => (c.category || '未分类') === folder || c.category?.startsWith(folder + '/')) : presets;
    }, [presets, state.presetFolder]);
    const [interfacesOpen, setInterfacesOpen] = useState(false);
    const [catalog, setCatalog] = useState<'history' | DirectoryPreview>();
    const importCommands = () => void pickCommandDirectory(controller, pickDirectory, setCatalog);
    useEffect(() => setCatalog(undefined), [state.modelId]);
    const [binSourceOpen, setBinSourceOpen] = useState(false);
    const [localBin, setLocalBin] = useState<PickedBin>();
    const [binImport, setBinImport] = useState<{ resourceId: string; name: string }>();
    useEffect(() => {
      if (!interfacesOpen && !binSourceOpen && !localBin && !binImport && (!catalog || catalog === 'history')) return;
      return library.registerPanelGuard(PANEL, () => '请先关闭遥控接口配置或导入窗口。');
    }, [interfacesOpen, binSourceOpen, localBin, binImport, catalog]);
    useEffect(() => { setInterfacesOpen(false); setBinSourceOpen(false); setBinImport(undefined); setLocalBin(undefined); }, [state.modelId]);
    useEffect(() => { void controller.refreshStatus(); }, []);
    useEffect(() => () => controller.dismissNotice(state.modelId), [controller, state.modelId]);
    const active = controller.runtime.status === 'OK';
    return <ProtocolRoutes.Provider value={sendRoutes}>
      <ProtocolLeavePrompt library={library} panel={PANEL} title="遥控协议"
        dirty={state.page === 'edit' && !!(state.dirty || state.protocolDraft?.dirty)
          || ['command-new','command-clone','field-editor','protocol-file'].includes(state.modal?.kind ?? '')}
        busy={!!state.busy || !!state.modal} save={go => void controller.saveProtocol(false, { type:'navigate', go })}/>
      <div className="vt-workbench vtc-workbench" data-agent-expanded={state.agentExpanded} data-testid="telecommand-workbench"><main className="vtc-main vt-message-anchor" aria-label="遥控工作区"><WorkbenchHeader kind="telecommand"
        model={model ? model.name + (model.code ? ' · ' + model.code : '') : undefined}
        actionsClassName="vtc-page-actions" context={<>
          <span className="vtc-library-indicator" title={state.protocol?.file?.path}
      {...commandDragProps(state.protocol?.resourceId && !state.dirty && !state.protocolDraft?.dirty && !state.externalChange
        ? { kind: 'protocol', modelId: state.modelId, resourceId: state.protocol.resourceId, name: state.protocol.file?.name || '遥控协议' }
        : undefined)}>{state.protocol ? <>{state.protocol.file?.name}{state.dirty && <span className="vtc-library-dirty">未保存</span>}</> : '未加载协议库'}</span>
          <span className={'vtc-runtime-status ' + (active ? 'is-ready' : '')}>{active ? controller.runtime.health?.state === 'BUSY' ? '服务忙' : '运行服务就绪' : controller.runtime.status === 'STARTING' ? '服务启动中' : '遥控服务不可用'}</span>
        </>}>
        <FileMenu controller={controller} state={state} model={model}
          onProtocol={() => openModelFileDialog('import')} onCommands={importCommands} onBin={() => void pickLocalBin(controller, setLocalBin)}
          onRegisteredBin={() => setBinSourceOpen(true)}
          onHistory={() => setCatalog('history')} onOpenInterface={() => setInterfacesOpen(true)}/><button aria-pressed={state.agentExpanded} onClick={() => controller.patch({ agentExpanded: !state.agentExpanded })}>DSH Agent</button>
      </WorkbenchHeader>
      <div className="vtc-work-tabs" role="tablist" aria-label="遥控工作页面">
        {([['catalog', '发送管理'], ['generate', '指令生成'], ['edit', '协议编辑'], ['split', '文件切包']] as const).map(([page, label]) =>
          <button key={page} role="tab" aria-selected={state.page === page || (page === 'generate' && state.page === 'scenes')} disabled={!!state.modal}
            onClick={() => {
              if (page === state.page) return;
              library.navigateFrom(PANEL, () => controller.patch(page === 'edit' || page === 'generate'
                ? { page, mode: 'protocol', protocolTab: page } : { page, mode: 'bin' }, state.modelId));
            }}>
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
            : <BinCatalog interfaces={sendRoutes} controller={controller} state={state}/>}
          <PendingPanel interfaces={sendRoutes} controller={controller} state={state} testing={(ctx.vtsuiteWorkbench.links ?? ctx.vtsuiteWorkbench).testing}/>
        </div>
        {state.page === 'scenes' && <ScenePage model={state.modelId} controller={controller} testing={(ctx.vtsuiteWorkbench.links ?? ctx.vtsuiteWorkbench).testing}/>}
        <div className="vtc-cut-workspace" hidden={state.page !== 'split'}><ZlqSplitPage controller={controller} state={state}/></div>
        {(state.page === 'edit' || state.page === 'generate') && <CommandView controller={controller} state={state}/>}
      </React.Fragment>}</div>
      <EventLog active={visible} modelId={state.modelId} modelCode={model?.code}
        onReviewRequest={requestId => void controller.reviewRequest(requestId)}
        collapsed={state.eventsCollapsed} height={state.eventHeight}
        onCollapsedChange={eventsCollapsed => controller.patch({ eventsCollapsed })}
        onHeightChange={eventHeight => controller.patch({ eventHeight })}/>
    </main><NativeAgentPane controller={library} model={model} sessions={ctx.sessions} Provider={props.SessionProvider} renderConversation={() => props.renderSlot('vtsuite.tc-agent', {})} openSession={sessionId => ctx.uiWorkspace.openSession(sessionId as never)} onClose={() => controller.patch({ agentExpanded: false })} onConfigureModel={() => { ctx.layout.selectPanel('vtsuite-library' as MainPanelId); if (model) library.patch({ dialog: { kind: 'root', model } }); }}/>
    {state.modal?.kind === 'inspection' ? <InspectionDialog controller={controller} state={state}/> : <Modals controller={controller} library={library} pickDirectory={pickDirectory}/>}
      {model && catalog && <VtcCatalog key={state.modelId} controller={controller} model={state.modelId} pickDirectory={pickDirectory}
        directory={catalog === 'history' ? undefined : catalog} close={() => setCatalog(undefined)}/>}
      {model && interfacesOpen && <CommunicationSettingsDialog model={model} call={library.call}
        onClose={() => setInterfacesOpen(false)} onChanged={settings => library.publishCommunicationRevision(model.id, settings)}/>}
      {model && (localBin || binSourceOpen) && <LocalBinDialog controller={controller} file={localBin} pickDirectory={pickDirectory}
        close={() => { setLocalBin(undefined); setBinSourceOpen(false); controller.patch({ error: '' }); }}
        review={(resourceId, name) => setBinImport({ resourceId, name })}/>}
      {model && binImport && <BinImportDialog modelId={model.id} resourceId={binImport.resourceId} name={binImport.name}
        request={library.call} onClose={() => setBinImport(undefined)} onComplete={notice => {
          setBinImport(undefined);
          void library.refresh().then(() => controller.synchronizeResources());
          controller.catalogChanged(model.id);
          controller.patch({ notice }, model.id);
        }}/>}
    </div></ProtocolRoutes.Provider>;
  }
  ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({ name: 'sidebar.panellist', id: PANEL, order: -90, label: '遥控' }, ({ size }) => <FeatureMark kind="telecommand" size={size}/>));
  ctx.slots.inject('vtsuite.explorer', () => ctx.slots.register({ name: 'vtsuite.explorer', id: PANEL }, (props: PropsRuntime<'vtsuite.explorer'> & { active: boolean }) => <Explorer controller={controller} library={library} active={props.active}/>));
  const MainWorkspace = retainedPanel(ctx, library, PANEL, Workspace);
  ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: PANEL, children: { 'vtsuite.tc-agent': { kind: 'single', scope: 'session' } } }, ownedPanel(library, PANEL, MainWorkspace)));
  ctx.slots.inject('vtsuite.tc-agent', () => ctx.slots.register({ name: 'vtsuite.tc-agent' }, Agent));
}
