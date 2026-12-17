import { FloatingMessage, FloatingMessages } from '../../vtsuite-library-ui/src/floating-messages.js';
import { PacketPlan } from './import-plan.js';
import { SelectionBasket } from './selection-basket.js';
import basketStyles from './selection-basket.css';
import React, { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { Context } from '@deepseek-ai/cordis';
import type { MainPanelId } from '@deepseek-ai/dsh-client-ui-layout/client';
import type { PropsRuntime, PropsRenderSlots, PropsRenderFactories } from '@deepseek-ai/dsh-client-ui-slots';
import type { ISessions } from '@deepseek-ai/dsh-api-session-controller/client';
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client';
import type {} from '@deepseek-ai/dsh-api-remotes/client';
import type {} from '@deepseek-ai/dsh-client-ui-workspace/client';
import type {} from '../../vtsuite-library-ui/src/workbench.js';
import { uiResourceId } from '../../vtsuite-library-ui/src/remote.js';
import { experimentDataSource, isProtocolDirectory, RECORDING_SUBDIRECTORY, recordingSubdirectory } from '../../vtsuite-library/src/resource-kinds.js';
import { NativeAgentPane } from '../../vtsuite-library-ui/src/agent.js';
import { WorkbenchHeader } from '../../vtsuite-library-ui/src/workbench-header.js';
import { FeatureMark, TelemetryMark } from '../../vtsuite-library-ui/src/icons.js';
import { watchRecordingRecovery } from './recording-recovery.js';
import { telemetryRemote, type TmCall } from './remote.js';
import { TelemetryController, selectionLabels, packetDestination, collectPacketGroups, identity, definitionReferences, indexDefinitions, packetKey, packetKeyFromPageId, refKey, type TmState, type Definition, type Page } from './controller.js';
import { ProtocolExport } from './protocol-export.js';
import { sourceFormula } from './protocol-exchange.js';
import { definitionClipboard, displayCell, liveTableColumns, moveLiveColumn, columnFields, combinedCell, defaultHiddenColumns, fitColumnWidths, liveRowStripe, packetRowScrollTop, liveTelemetryClipboard, pairedDisplayEnabled, resizeAdjacentWidths, tableClipboard, cellSelectionClipboard, selectedCellMap, type CellSelection } from './table.js';
import { nextTelemetryId, renumberTelemetryIds, telemetryInsertionStart, telemetryOccupiedBits } from '../../vtsuite-telemetry/src/editor-operations.js';
import { initialSaveLocation, saveLocationGroup } from './save-locations.js';
import { TelemetryDock } from './workspace-tabs.js';
import { newTelemetryPageActions, telemetryPageActions } from './page-actions.js';
import { createSearchMatcher, telemetrySearch } from './telemetry-search.js';
import { filterTelemetryExplorerTree } from './explorer-search.js';
import { LivePlot } from './plot.js';
import { SourcesWorkspace } from './sources-workspace.js';
import { ProtocolSettings, FieldSettings } from './protocol-settings.js';
import { IssuePanel, type IssueSeverity, type ProtocolIssue } from './issue-panel.js';
import { ImportTableMapper } from './import-mapping.js';
import styles from './styles.css';
import reviewStyles from './protocol-review.css';
import { edsAddress } from './eds-offset.js';
import vtmButtons from '../../vtsuite-library-ui/src/vtm-buttons.css';

interface TelemetryContextAction {
  label: string;
  run?: () => void;
  children?: TelemetryContextAction[];
  disabled?: boolean;
  dividerBefore?: boolean;
}

function ContextSubmenu({ label, children }: { label: string; children: React.ReactNode }) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const options = useRef<HTMLDivElement>(null);
  const closing = useRef<ReturnType<typeof setTimeout>>();
  useEffect(() => () => clearTimeout(closing.current), []);
  useLayoutEffect(() => {
    if (!open) return;
    const position = () => {
      if (!trigger.current || !options.current) return;
      const box = trigger.current.getBoundingClientRect();
      const menu = trigger.current.closest('.vtm-context')?.getBoundingClientRect() ?? box;
      const width = options.current.offsetWidth, height = options.current.offsetHeight;
      const left = menu.right + width + 4 <= window.innerWidth ? menu.right - 1 : menu.left - width + 1;
      options.current.style.left = Math.max(4, Math.min(left, window.innerWidth - width - 4)) + 'px';
      options.current.style.top = Math.max(4, Math.min(box.top, window.innerHeight - height - 4)) + 'px';
    };
    position();
    window.addEventListener('resize', position);
    window.addEventListener('scroll', position, true);
    return () => {window.removeEventListener('resize', position);window.removeEventListener('scroll', position, true);};
  }, [open]);
  return <div className="vtm-submenu-root" onPointerEnter={() => clearTimeout(closing.current)}
    onPointerLeave={() => {closing.current = setTimeout(() => setOpen(false), 160);}} onBlur={event => {
    if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget as Node)) setOpen(false);
  }}>
    <button type="button" ref={trigger} className="vtm-submenu-trigger" role="menuitem" aria-haspopup="menu" aria-expanded={open}
      onPointerEnter={() => setOpen(true)} onClick={() => setOpen(true)}
      onKeyDown={event => {
        if (event.key === 'ArrowRight' || event.key === 'ArrowDown' || event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();setOpen(true);
          requestAnimationFrame(() => options.current?.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus());
        } else if (event.key === 'ArrowLeft') setOpen(false);
      }}>{label}<span aria-hidden="true">▸</span></button>
    {open && <div ref={options} className="vtm-dropdown vtm-flyout" role="menu" aria-label={label}
      onKeyDown={event => {if (event.key === 'ArrowLeft') {event.preventDefault();trigger.current?.focus();setOpen(false);}}}>{children}</div>}
  </div>;
}

function TelemetryContextActions({ actions, onChoose }: {
  actions: TelemetryContextAction[];
  onChoose(action: TelemetryContextAction): void;
}) {
  return <>{actions.map((action, index) => <React.Fragment key={action.label + index}>
    {action.dividerBefore && <hr/>}
    {action.children?.length ? <ContextSubmenu label={action.label}>
      <TelemetryContextActions actions={action.children} onChoose={onChoose}/>
    </ContextSubmenu> : <button type="button" role="menuitem" disabled={action.disabled} onClick={() => onChoose(action)}>{action.label}</button>}
  </React.Fragment>)}</>;
}
const PANEL = 'vtsuite-telemetry' as MainPanelId;
declare module '@deepseek-ai/dsh-client-ui-slots' { interface SlotMap { 'vtsuite.tm-agent': { kind: 'single'; scope: 'session' } } }
export const inject = ['slots', 'layout', 'remote', 'sessions', 'uiWorkspace', 'vtsuiteWorkbench'];
const useTm = (controller: TelemetryController) => useSyncExternalStore(controller.subscribe, controller.getSnapshot);
export async function apply(root: Context) { await root.remote.$mount(telemetryRemote); root.inject(['remote.vtsuiteTm', 'vtsuiteWorkbench'], mount); }
function mount(root: Context) {
  const ctx = root as unknown as Omit<Context, 'sessions'> & { sessions: ISessions };
  const remote = ctx.remote as unknown as { vtsuiteTm: { request(operation: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<{ ok: boolean; value?: any; error?: { message: string } }> } };
  const call: TmCall = async (operation, args, signal) => { const result = await remote.vtsuiteTm.request(operation, args, signal); if (!result.ok) throw new Error(result.error?.message ?? '遥测 Host 连接失败。'); return result.value; };
  const { library, EventLog } = ctx.vtsuiteWorkbench, controller = new TelemetryController(library, call);
  function ProtocolImportButton({ fromLibrary = false, disabled = false }) {
    return <button type="button" role={fromLibrary ? 'menuitem' : undefined} disabled={disabled}
      onClick={() => {
        controller.patch({ modal: { kind: 'open', importResource: true } });
        if (fromLibrary) ctx.layout.selectPanel(PANEL);
      }}>导入遥测协议／协议集…</button>;
  }
  const monitoring = ctx.vtsuiteWorkbench.monitoring;
  controller.addToMonitoring = monitoring ? definitions => monitoring.add(definitions) : undefined;
  controller.testingSelection = () => ctx.vtsuiteWorkbench.testing;
  controller.historySelection = () => ctx.vtsuiteWorkbench.history;
  ctx.effect(() => { const style = document.createElement('style'); style.dataset.pluginCss = '@vtsuite/telemetry-ui'; style.textContent = styles + vtmButtons + reviewStyles + basketStyles; document.head.append(style);
    const timer = setInterval(() => { void controller.poll(false); }, 400); void controller.refresh();
    const stopRecovery = watchRecordingRecovery(library, call);
    const before = (e: BeforeUnloadEvent) => { if (controller.hasUnsavedChanges()) { e.preventDefault(); e.returnValue = ''; } };
    const keys = (e: KeyboardEvent) => { if (ctx.layout.panelInfo.getSnapshot().activePanelId === PANEL && (e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') { e.preventDefault(); void controller.save(); } };
    window.addEventListener('beforeunload', before); window.addEventListener('keydown', keys);
    return () => { stopRecovery(); clearInterval(timer); style.remove(); window.removeEventListener('beforeunload', before); window.removeEventListener('keydown', keys); controller.dispose(); };
  });
  function Agent(props: PropsRuntime<'vtsuite.tm-agent'> & PropsRenderFactories) { return <div className="vt-native-agent">{props.renderFactorySlot('conversation.content', { variant: 'embedded', phase: 'active', hero: false })}</div>; }
  function Workspace(props: PropsRuntime<'main'> & PropsRenderSlots<'vtsuite.tm-agent'> & PropsRenderFactories) {
    const state = useTm(controller), shared = useSyncExternalStore(library.subscribe, library.getSnapshot), model = shared.models.find(m => m.id === state.modelId);
    const picking = state.selectionRequest;
    useEffect(() => {
      if (!picking) return;
      const escape = (e: KeyboardEvent) => {
        if (e.key === 'Escape' && !e.defaultPrevented && !controller.getSnapshot().modal &&
            !document.querySelector('.vtm-context, dialog[open][aria-modal=true]')) controller.cancelSelection();
      };
      window.addEventListener('keydown', escape);
      return () => window.removeEventListener('keydown', escape);
    }, [!!picking]);
    useEffect(() => {
      if (!state.editor || state.modal) return;
      const key = (event: KeyboardEvent) => {
        if (event.key === 'Escape') { event.preventDefault(); controller.closeEditor(); }
        if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
          event.preventDefault();
          if (state.editor?.importDraft) void controller.confirmImport();
          else void controller.save();
        }
      };
      window.addEventListener('keydown', key);
      return () => window.removeEventListener('keydown', key);
    }, [state.editor, state.modal]);
    return <div className={'vtm-shell ' + (state.agentExpanded ? 'with-agent' : '')}><main className="vtm-workspace vt-message-anchor"
      data-testid="telemetry-live-workspace" data-history-replay={state.historyReplay ? 'true' : 'false'}
      style={state.historyReplay ? { paddingBottom: 118, boxSizing: 'border-box' } : undefined}><WorkbenchHeader kind="telemetry" model={model?.name} actionsClassName="vtm-menubar"
        context={<span className={'vtm-live-badge ' + (state.historyReplay || state.status?.running ? 'active' : '')}>{state.historyReplay ? '历史回放' : state.paused ? '显示暂停' : 'LIVE'}</span>}><details><summary>文件</summary><div className="vtm-dropdown" onClick={event => {
      if (event.target instanceof Element && event.target.closest('button')) event.currentTarget.closest('details')?.removeAttribute('open');
    }}><button onClick={() => controller.patch({ modal: { kind: 'open' } })}>加载协议集…</button><button disabled={!model} onClick={() => void createModelProtocol('tm_protocol')}>新建遥测协议…</button><button disabled={!model} onClick={() => void createModelProtocol('tm_protocol_set')}>新建遥测协议集…</button><ProtocolImportButton disabled={!model}/><hr/><button disabled={!state.protocol} onClick={() => controller.openEditor()}>编辑协议…</button><button disabled={!state.protocol} onClick={() => controller.patch({ modal: { kind: 'save-as' } })}>另存为…</button><button disabled={!state.protocol} onClick={() => controller.patch({ modal: { kind: 'library-copy' } })}>复制协议文件…</button><button disabled={!state.protocol} onClick={() => void controller.unloadProtocol()}>取消加载协议</button><button disabled={!model} onClick={() => void controller.openExport(undefined, undefined, undefined, true)}>导出协议…</button><hr/><button disabled={state.metadata?.documentType !== 'vtm.protocol-set'} onClick={() => state.protocol && openProtocolSetSources(state.protocol.resourceId, state.metadata?.protocolSetName)}>协议集来源管理…</button><button disabled={!state.protocol} onClick={() => void controller.run('打开所在目录', async () => { await call('locate', { modelId: state.modelId, resourceId: state.protocol!.resourceId }); })}>打开所在目录</button></div></details><button className="vtm-toggle-action" aria-pressed={state.page === 'source'} onClick={() => controller.patch({ page: 'source' })}>接收与记录</button><button className="vtm-toggle-action" aria-pressed={state.agentExpanded} onClick={() => controller.patch({ agentExpanded: !state.agentExpanded })}>DSH Agent</button></WorkbenchHeader>
      <FloatingMessages key={state.modelId}>
        {!state.modal && !state.editor && <FloatingMessage text={state.error} tone="error" dismiss={() => controller.patch({ error: '' })}/>}
        <FloatingMessage text={state.notice} dismiss={() => controller.patch({ notice: '' })} timeout={5000}/>
        {state.externalChange && <FloatingMessage tone="warning" text="协议已更新，本地草稿已保留。">
          <button onClick={() => void controller.reloadChangedProtocol()}>重新加载</button>
        </FloatingMessage>}
        <FloatingMessage text={state.busy ? state.busy + '…' : ''} tone="progress"/>
      </FloatingMessages>
      {picking && <SelectionBasket title={picking.title} allowEmpty={picking.allowEmpty}
        limit={picking.max} message={picking.message}
        items={picking.keys.map(key => {
          const definition = picking.catalog.get(key)!;
          const { sourceId, packetId, telemetryId } = identity(definition);
          return { key, id: telemetryId, name: definition.name ?? definition.displayName ?? '',
            detail: [definition.sourceName || sourceId, definition.packetName || packetId].filter(Boolean).join(' · ') };
        })}
        onRemove={keys => controller.removeSelection(keys)} onClear={() => controller.removeSelection()}
        onCancel={() => controller.cancelSelection()} onComplete={() => controller.finishSelection()}/>}
      <TelemetryDock controller={controller} state={state} renderPage={(pageState,closeView) => { const plotPage=pageState.pages.find(page=>page.id===pageState.page&&page.layout?.kind==='plot'); const packetForPage=packetKeyFromPageId(pageState.page); return !model ? <div className="vtm-empty"><TelemetryMark size={48}/><h2>选择型号开始遥测工作</h2><p>协议、页面和接收设置由当前型号统一管理。</p><button onClick={() => ctx.layout.selectPanel('vtsuite-library' as MainPanelId)}>打开型号库</button></div> : pageState.page === 'source' ? <Sources controller={controller} state={pageState}/> : pageState.page === 'plot' || plotPage ? <LivePlot controller={controller} state={pageState} page={plotPage} templates={pageState.plotTemplates} onSaveTemplates={async templates => { await controller.request('tm.preferences.update', { preferences: { plotTemplates: templates } }); controller.patch({ plotTemplates: templates }); }} onClose={closeView}/> : pageState.page === 'live' ? <LiveTelemetry controller={controller} state={{ ...pageState, packet: '' }}/> : packetForPage !== undefined ? <LiveTelemetry controller={controller} state={{ ...pageState, packet: packetForPage }}/> : <TelemetryTable controller={controller} state={pageState}/>}}/>
      <EventLog modelId={state.modelId} modelCode={model?.code}/>
      <footer className="vtm-status"><span>{state.definitions.length} 项遥测</span><span>{state.selected.length} 项已选</span>{state.status?.pendingApply && <span className="vtm-pending-badge" title="下次启动接收时生效">协议待应用</span>}<span>{state.status ? `接收 ${state.status.receivedDatagrams ?? 0} · 解码 ${state.status.decodedPackets ?? 0} · 拒绝 ${state.status.rejectedPackets ?? 0} · ${state.status.state ?? 'READY'}` : '连接 TM Core…'}</span></footer>
    </main>{state.agentExpanded && <NativeAgentPane controller={library} model={model} sessions={ctx.sessions} Provider={props.SessionProvider} renderConversation={() => props.renderSlot('vtsuite.tm-agent', {})} openSession={sessionId => ctx.uiWorkspace.openSession(sessionId as never)} onClose={() => controller.patch({ agentExpanded: false })} onConfigureModel={() => { ctx.layout.selectPanel('vtsuite-library' as MainPanelId); if (model) library.patch({ dialog: { kind: 'root', model } }); }}/>}{state.editor && <div className="vtm-modal-backdrop vtm-editor-backdrop"><section className={'vtm-modal vtm-editor-dialog' + (state.editor.importDraft ? ' vtm-import-dialog' : '')} style={state.editor.importDraft ? { height: 'min(90vh, ' + Math.max(478, Math.min(780, 256 + 30 * state.editor.definitions.length)) + 'px)' } : undefined} role="dialog" aria-modal="true" aria-label="遥测协议编辑器"><header><strong>{state.editor.packetImport ? '导入分包 XLSX' : state.editor.importDraft ? '导入遥测协议' : '编辑遥测协议' + (state.editor.protocol?.file?.name ? ' · ' + state.editor.protocol.file.name : '')}</strong><button aria-label="关闭协议编辑器" onClick={() => controller.closeEditor()}>×</button></header>{state.error && <div role="alert" className="vtm-error">{state.error}</div>}<Editor key={String(state.editor.importDraft?.draftId ?? '') + '/' + String(state.editor.importDraft?.protocolSetSourceId ?? '')} controller={controller} state={{ ...state, ...state.editor }}/><footer>{state.editor.importDraft ? <>
        <span className="vtm-import-source" title={state.editor.importDraft.sourceNames?.join('、') ?? state.editor.sourceName}>
          {state.editor.importDraft.sourceNames?.length > 1 ? state.editor.importDraft.sourceNames.length + ' 个文件' : state.editor.sourceName}
          {(state.editor.metadata?.telemetryModel?.packets?.length ?? 0) > 1 && ' · ' + state.editor.metadata?.telemetryModel.packets.length + ' 个分包'}
          {' · '}{state.editor.definitions.length} 项遥测
        </span>
        <span className="vtm-flex"/>
        <button onClick={() => controller.closeEditor()}>取消</button><button className="vtm-review-primary"
          disabled={!!state.busy || !!state.editor.offsetError || packetNameMissing(state.editor) || (!!state.editor.importDraft.warningReviewRequired
            && Number(state.editor.importDraft.warningTotal) > 0
            && !state.editor.importDraft.warningReviewAccepted)}
          onClick={() => void controller.confirmImport()}>
          {state.editor.importDraft.warningReviewRequired && Number(state.editor.importDraft.warningTotal) > 0
            ? '继续导入' : importActionLabel(state.editor)}
        </button>
      </> : <><button onClick={() => controller.closeEditor()}>关闭</button>{state.editor.isNew ? <button onClick={() => controller.patch({ modal: { kind: 'save-as' } })}>选择位置并保存</button> : <><button disabled={!!state.editor.dirty || !state.editor.protocol?.resourceId} title={state.editor.dirty ? '请先保存修改' : undefined} onClick={() => void controller.openExport(state.editor?.protocol?.resourceId, state.editor?.protocol?.protocolSourceId)}>导出…</button><button onClick={() => controller.patch({ modal: { kind: 'save-as' } })}>另存为…</button><button onClick={() => void controller.save()}>保存</button></>}</>}</footer></section></div>}<Modals controller={controller} state={state}/></div>;
  }
  ctx.effect(() => {
    const empty: Record<string, any>[] = [];
    let wasActive = ctx.layout.panelInfo.getSnapshot().activePanelId === PANEL;
    const off = ctx.layout.panelInfo.subscribe(() => {
      const active = ctx.layout.panelInfo.getSnapshot().activePanelId === PANEL;
      const left = wasActive && !active;
      wasActive = active;
      if (left) controller.cancelSelection(false);
    });
    ctx.vtsuiteWorkbench.telemetrySelection = {
      subscribe: controller.subscribe,
      definitions: modelId => {
        const state = controller.getSnapshot();
        return modelId && state.modelId !== modelId ? empty : state.definitions;
      },
      historyContext: async () => {
        const state = controller.getSnapshot();
        if (!state.protocol) throw new Error('请先在遥测工作区加载协议。');
        const snapshot = await controller.request('tm.protocol.snapshot', {
          resourceId: state.protocol.resourceId, limit: 1, includeHistoryFingerprint: true,
        }, state.modelId);
        if (typeof snapshot.historyFingerprint !== 'string'
            || snapshot.version !== state.protocol.version
            || controller.getSnapshot().modelId !== state.modelId) {
          throw new Error('当前遥测协议已变化，请重新选择。');
        }
        return { protocolHash: snapshot.historyFingerprint, variables: state.definitions };
      },
      beginHistoryReplay: () => {
        const session = controller.beginHistoryReplayDisplay();
        ctx.layout.selectPanel(PANEL);
        return session;
      },
      browse: request => {
        if (!controller.beginSelection(request)) return '遥测显示正在编辑、回放或选取，请先结束当前操作。';
        ctx.layout.selectPanel(PANEL);
      }
    };
    ctx.vtsuiteWorkbench.telemetryResource = (action, resourceId, name) => {
      ctx.layout.selectPanel(PANEL);
      if(action==='edit')void controller.editRegisteredProtocol(resourceId);
      else if(action==='import')void controller.openFile(name ?? '',{resourceId},true);
      else if(action==='add-source')openProtocolSetAddSource(resourceId,name);
      else if(action==='export')void controller.openExport(resourceId);
      else if(action==='sources')openProtocolSetSources(resourceId,name);
      else void controller.loadProtocolSet(resourceId);
    };
    return () => { off(); controller.cancelSelection(false); delete ctx.vtsuiteWorkbench.telemetryResource; delete ctx.vtsuiteWorkbench.telemetrySelection; };
  });
  const createModelProtocol = async (resourceKind: 'tm_protocol' | 'tm_protocol_set') => {
    const modelId = library.getSnapshot().selectedId;
    if (!modelId) return;
    ctx.layout.selectPanel(PANEL);
    if (resourceKind === 'tm_protocol') {
      controller.beginNewProtocolDraft();
      return;
    }
    await library.perform('create_protocol_file', {
      modelId, resourceKind, category: '协议与配置',
    }, '遥测协议集已创建并登记。');
  };
  const openProtocolSetSources = (resourceId: string, name?: string) => {
    const modelId = library.getSnapshot().selectedId;
    if (!modelId) return;
    void controller.run('读取协议集来源', async () => {
      const document = await controller.request('tm.protocol.describe', { resourceId, saved: true, limit: 1 }, modelId);
      const protocol = document.protocol ?? document.metadata ?? {};
      if (protocol.documentType !== 'vtm.protocol-set') throw new Error('来源管理只适用于正式遥测协议集。');
      controller.patch({ modal: { kind: 'set-source', resourceId, version: document.version,
        name: protocol.protocolSetName || name || document.file?.name, protocol } }, modelId);
    });
  };
  const openProtocolSetAddSource = (resourceId: string, name?: string) => {
    const modelId = library.getSnapshot().selectedId;
    if (!modelId) return;
    void controller.run('读取目标协议集', async () => {
      const document = await controller.request('tm.protocol.describe', { resourceId, saved: true, limit: 1 }, modelId);
      const protocol = document.protocol ?? document.metadata ?? {};
      if (protocol.documentType !== 'vtm.protocol-set') throw new Error('只能向正式遥测协议集添加普通协议来源。');
      controller.patch({ modal: { kind: 'add-set-source', resourceId, version: document.version,
        name: protocol.protocolSetName || name || document.file?.name } }, modelId);
    });
  };
  ctx.slots.inject('vtsuite.model-file-create', () => ctx.slots.register({ name: 'vtsuite.model-file-create', id: PANEL, order: 20 }, () => <>
    <button role="menuitem" onClick={() => void createModelProtocol('tm_protocol')}>新建遥测协议…</button>
    <button role="menuitem" onClick={() => void createModelProtocol('tm_protocol_set')}>新建遥测协议集…</button>
  </>));
  ctx.slots.inject('vtsuite.model-file-import', () => ctx.slots.register({ name: 'vtsuite.model-file-import', id: PANEL, order: 20 }, () =>
    <ProtocolImportButton fromLibrary/>));
  ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({ name: 'sidebar.panellist', id: PANEL, order: -89, label: '遥测' }, ({ size }) => <FeatureMark kind="telemetry" size={size}/>));
  ctx.slots.inject('vtsuite.explorer', () => ctx.slots.register({ name: 'vtsuite.explorer', id: PANEL }, () => <Explorer controller={controller}/>));
  ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: PANEL, children: { 'vtsuite.tm-agent': { kind: 'single', scope: 'session' } } }, Workspace));
  ctx.slots.inject('vtsuite.tm-agent', () => ctx.slots.register({ name: 'vtsuite.tm-agent' }, Agent));
}
function usePacketGroups(state: TmState) {
  return useMemo(() => collectPacketGroups(state), [state.protocol, state.definitions]);
}
function useDismissContext(dismiss: (value: undefined) => void) {
  useEffect(() => {
    const pointer = (event: PointerEvent) => {
      if (!(event.target instanceof Element) || !event.target.closest('.vtm-context')) dismiss(undefined);
      for (const details of document.querySelectorAll('details[open]')) {
        if (details.querySelector(':scope > .vtm-dropdown') && !details.contains(event.target as Node)) details.removeAttribute('open');
      }
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      const hasOpenMenu = document.querySelector(
        '.vtm-context, details[open] .vtm-dropdown',
      ) !== null;
      dismiss(undefined);
      for (const details of document.querySelectorAll('details[open]')) {
        if (details.querySelector(':scope > .vtm-dropdown')) details.removeAttribute('open');
      }
      if (hasOpenMenu) {
        event.preventDefault();
        event.stopPropagation();
      }
    };
    document.addEventListener('pointerdown', pointer);
    document.addEventListener('keydown', escape);
    return () => { document.removeEventListener('pointerdown', pointer); document.removeEventListener('keydown', escape); };
  }, [dismiss]);
}
function Explorer({ controller }: { controller: TelemetryController }) {
  const [context, setContext] = useState<{ x: number; y: number; actions: TelemetryContextAction[] }>();
  const [query, setQuery] = useState('');
  const [collapsedSources, setCollapsedSources] = useState<Set<string>>(() => new Set());
  const [collapsedFolders, setCollapsedFolders] = useState<Set<string>>(() => new Set());
  const [searchCollapsedSources, setSearchCollapsedSources] = useState<Set<string>>(() => new Set());
  const [searchCollapsedFolders, setSearchCollapsedFolders] = useState<Set<string>>(() => new Set());
  useDismissContext(setContext);
  const tree = useRef<HTMLDetailsElement>(null);
  const openContext = (event: React.MouseEvent | React.KeyboardEvent, actions: TelemetryContextAction[]) => {
    event.preventDefault();
    event.stopPropagation();
    const anchor = event.currentTarget.getBoundingClientRect();
    const x = 'clientX' in event ? event.clientX : anchor.left;
    const y = 'clientY' in event ? event.clientY : anchor.bottom;
    setContext({ x: Math.max(4, Math.min(x, window.innerWidth - 220)), y: Math.max(4, Math.min(y, window.innerHeight - 315)), actions });
  };
  const state = useTm(controller);
  const matches = createSearchMatcher(query);
  const searching = !!query.trim();
  const clearSearch = () => {
    setQuery('');
    setSearchCollapsedSources(new Set());
    setSearchCollapsedFolders(new Set());
  };
  const active = state.protocol?.setMetadata ?? state.protocol?.protocol;
  const packetsBySource = usePacketGroups(state);
  const definitionsByReference = indexDefinitions(state.definitions);
  const pageMatches = (page: Page) => {
    const category = String(page.layout?.category ?? '').trim() || (page.saved ? '未分类' : '临时页面');
    const referencedDefinitions = (page.references ?? []).flatMap(reference => {
      const definition = definitionsByReference.get(refKey(reference));
      return definition ? [definition.id, definition.name, definition.variableName] : [];
    });
    return matches([page.id, page.name, category, page.layout?.kind,
      ...(page.references ?? []).flatMap(reference => [reference.sourceId, reference.packetId, reference.telemetryId]),
      ...referencedDefinitions]);
  };
  const hasMatchingPage = state.pages.some(pageMatches);
  const hasMatchingLoadedItem = !!active && (
    matches([state.protocol?.file?.name, active.protocolSetName, active.protocolName, active.protocolId])
    || active.telemetryModel?.packets?.some((packet: Definition) => matches([packet.id, packet.name]))
    || active.sources?.some((source: Definition) => matches([source.sourceId, source.groupName, source.protocol?.protocolName, source.originalFilename]))
    || active.sources?.some((source: Definition) => source.protocol?.telemetryModel?.packets?.some(
      (packet: Definition) => matches([source.sourceId, packet.id, packet.name])))
    || state.definitions.some((definition: Definition) => matches([
      definition.id, definition.name, definition.variableName, definition.sourceSymbol,
      definition.subsystem, definition.packetId, definition.sourceId, ...(definition.sourceIds ?? []),
    ]))
    || Object.values(state.packetOrganizations ?? {}).some((organization: Definition) =>
      (organization.folders ?? []).some((folder: Definition) => matches([folder.id, folder.name])))
  );
  const groupedPages = (saved: boolean) => {
    const groups = new Map<string, Page[]>();
    for (const page of state.pages.filter(item => item.saved === saved)) {
      const category = String(page.layout?.category ?? '').trim() || (saved ? '未分类' : '临时页面');
      groups.set(category, [...(groups.get(category) ?? []), page]);
    }
    return [...groups].sort(([a],[b]) => a.localeCompare(b, 'zh-CN'));
  };
  return <div className="vtm-explorer">
    <div className="vtm-explorer-title">
      <strong>{active?.documentType === 'vtm.protocol-set' || !state.protocol ? '已加载协议集' : '已加载协议'}</strong>
    </div>
    <label className="vtm-explorer-search-wrap">
      <input aria-label="搜索分包或页面" placeholder="搜索分包或页面…" value={query}
        onChange={event => {
          const value = event.target.value;
          setQuery(value);
          if (!value.trim()) clearSearch();
        }} />
      {query && <button type="button" aria-label="清空资源搜索" onClick={clearSearch}>清空</button>}
    </label>
    {state.protocol ? <details className="vtm-loaded-tree" ref={tree} open><summary onContextMenu={event=>openContext(event,[
      ...(active?.documentType === 'vtm.protocol-set' && state.protocol ? [{label:'添加协议来源…',run:()=>controller.patch({modal:{kind:'add-set-source',resourceId:state.protocol!.resourceId,name:active.protocolSetName}})}] : []),
      ...(active?.documentType !== 'vtm.protocol-set' ? [{label:'新建分包文件夹…',run:()=>controller.patch({modal:{kind:'packet-organize',action:'create',protocolSourceId:state.protocol?.protocolSourceId??'',folderId:'',parentId:'',name:''}})}] : []),
      ...(active?.documentType !== 'vtm.protocol-set' ? [{ label:'导入分包 XLSX…', run:()=>void controller.importPacketInto() }] : []),
      {label:'导出协议…',run:()=>void controller.openExport()},
      {label:'展开全部',run:()=>tree.current?.querySelectorAll('details').forEach(node=>node.open=true)},
      {label:'折叠全部',run:()=>tree.current?.querySelectorAll('details').forEach(node=>node.open=false)},
      {label:'取消加载',run:()=>void controller.unloadProtocol()},
    ])}><span className="vtm-loaded-tree-label" title={active?.protocolSetName ?? active?.protocolName ?? state.protocol.file?.name}>{active?.protocolSetName ?? active?.protocolName ?? state.protocol.file?.name ?? '遥测协议'}</span></summary>
      {[...packetsBySource].map(([sourceId, packets]) => {
        const source = active?.sources?.find((entry: Definition) => entry.sourceId === sourceId);
        const rootMatches = searching && matches([state.protocol?.file?.name, active?.protocolSetName, active?.protocolName, active?.protocolId]);
        const sourceMatches = rootMatches || (searching && matches([sourceId, source?.groupName, source?.protocol?.protocolName, source?.originalFilename]));
        const packetId = (key: string) => String(JSON.parse(key)[1] ?? '');
        const activePacket = state.page === 'live' || packetKeyFromPageId(state.page) !== undefined ? state.packet : '';
        const buttons = new Map([...packets].map(([key, packet]) => [key, <button key={key}
          className={'vtm-packet-node' + (activePacket === key ? ' active' : '')}
          onClick={() => controller.showPacket(key)} onContextMenu={event=>openContext(event,[
            {label:'打开分包',run:()=>controller.showPacket(key)},
            {label:'导入分包 XLSX…',disabled:!packetId(key),run:()=>void controller.importPacketInto(sourceId,packetId(key))},
            {label:'导出分包 XLSX…',disabled:!packetId(key),run:()=>void controller.openExport(state.protocol?.resourceId,sourceId,packetId(key))},
            {label:'移动到同来源的位置…',disabled:!packetId(key),run:()=>controller.patch({modal:{kind:'move-packet',protocolSourceId:sourceId,packetId:packetId(key)}})},
            ...(active?.documentType==='vtm.protocol-set'?[{label:'移动到其他来源…',disabled:!packetId(key),run:()=>controller.patch({modal:{kind:'packet-organize',action:'move',protocolSourceId:sourceId,packetId:packetId(key),packetName:packet.name}})}]:[]),
            {label:'移入文件夹…',disabled:!packetId(key),run:()=>controller.patch({modal:{kind:'packet-organize',action:'assign',protocolSourceId:sourceId,packetId:packetId(key)}})},
          ])} title={packet.name}>▤ <span className="vtm-tree-label">{packet.name}</span><small>{packet.count}</small></button>] as const));
        const org=state.packetOrganizations?.[JSON.stringify([state.protocol?.resourceId,sourceId])]??{folders:[],assignments:{}};
        const folderDialog=(action:string,folder?:Definition)=>controller.patch({modal:{kind:'packet-organize',action,protocolSourceId:sourceId,folderId:folder?.id,parentId:action==='create'?folder?.id:folder?.parentId,name:action==='rename'?folder?.name:''}});
        const folders=org.folders as Definition[];
        const treeSearch = filterTelemetryExplorerTree(query,
          folders.map((folder: Definition) => ({ id: String(folder.id), name: String(folder.name ?? ''), parentId: String(folder.parentId ?? '') })),
          [...packets].map(([key, packet]) => ({ key, id: packetId(key), name: packet.name, parentId: String(org.assignments[packetId(key)] ?? '') })),
          sourceMatches);
        const folderKey=(id:string)=>JSON.stringify([state.protocol?.resourceId,sourceId,id]);
        const nodes=(parentId:string):React.ReactNode=><>{folders.filter((f:Definition)=>String(f.parentId ?? '')===parentId).map((folder:Definition)=>{
          const key=folderKey(folder.id),open=!collapsedFolders.has(key);
          if (searching && !treeSearch.visibleFolders.has(String(folder.id))) return null;
          const expanded = searching
            ? treeSearch.expandedFolders.has(String(folder.id)) && !searchCollapsedFolders.has(key)
            : open;
          return <details key={key} open={expanded} onToggle={event=>{
            const isOpen=event.currentTarget.open;
            if(searching){setSearchCollapsedFolders(previous=>{const next=new Set(previous);isOpen?next.delete(key):next.add(key);return next;});return;}
            setCollapsedFolders(previous=>{const next=new Set(previous);isOpen?next.delete(key):next.add(key);return next;});
          }}><summary title={folder.name} onContextMenu={event=>openContext(event,[{label:'新建子文件夹…',run:()=>folderDialog('create',folder)},{label:'重命名文件夹…',run:()=>folderDialog('rename',folder)},{label:'删除文件夹…',run:()=>folderDialog('remove',folder)}])}><span className="vtm-tree-label">{folder.name}</span></summary>{nodes(String(folder.id))}</details>;
        })}{[...packets.keys()].filter(key=>(org.assignments[packetId(key)]??'')===parentId && (!searching || treeSearch.visiblePackets.has(key))).map(key=>buttons.get(key))}</>;
        const organized=<>{nodes('')}</>;
        const sourceOpen=!collapsedSources.has(String(sourceId));
        const hasResult = sourceMatches || treeSearch.visibleFolders.size > 0 || treeSearch.visiblePackets.size > 0;
        if (searching && !hasResult) return null;
        const expanded = searching ? hasResult && !searchCollapsedSources.has(String(sourceId)) : sourceOpen;
        return source ? <details className="vtm-source-node" key={sourceId} open={expanded} onToggle={event=>{
          const isOpen=event.currentTarget.open;
          if(searching){setSearchCollapsedSources(previous=>{const next=new Set(previous);isOpen?next.delete(String(sourceId)):next.add(String(sourceId));return next;});return;}
          setCollapsedSources(previous=>{const next=new Set(previous);isOpen?next.delete(String(sourceId)):next.add(String(sourceId));return next;});
        }}><summary onContextMenu={event=>openContext(event,[
          {label:'编辑来源…',run:()=>void controller.editSource(sourceId)},
          {label:'来源操作…',run:()=>controller.patch({modal:{kind:'set-source',resourceId:state.protocol?.resourceId,version:state.protocol?.version,protocol:active,name:active?.protocolSetName}})},
          {label:'新建分包文件夹…',run:()=>folderDialog('create')},
          {label:'导入分包 XLSX…',run:()=>void controller.importPacketInto(sourceId)},
          {label:'导出来源协议…',run:()=>void controller.openExport(state.protocol?.resourceId,sourceId)},
          {label:'导出完整协议集…',run:()=>void controller.openExport()},
        ])} title={source.groupName ?? source.protocol?.protocolName ?? '协议来源'}><span className="vtm-tree-label">{source.groupName ?? source.protocol?.protocolName ?? '协议来源'}</span></summary>{organized}</details> : <React.Fragment key={sourceId}>{organized}</React.Fragment>;
      })}
    </details> : <p className="vtm-muted">尚未加载协议</p>}
    <div className="vtm-explorer-title" tabIndex={0} title="右键新建临时表页或绘图"
      onContextMenu={event => openContext(event, newTelemetryPageActions(controller))}
      onKeyDown={event => { if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) openContext(event, newTelemetryPageActions(controller)); }}>
      <strong>临时页面</strong>
    </div>
    {[false, true].map(saved => (!saved || state.pages.some(page => page.saved)) && <React.Fragment key={String(saved)}>
      {saved && <div className="vtm-explorer-title"><strong>常用页面</strong></div>}
      {groupedPages(saved).map(([category, pages]) => {
        const visiblePages = pages.filter(page => !searching || pageMatches(page));
        return visiblePages.length ? <React.Fragment key={category}>
        {(saved || category !== '临时页面') && <div className="vtm-page-category">{category}</div>}
        {visiblePages.map(page => {
          const openPage = () => controller.patch({ page: page.id });
          const actions = [{ label: '打开页面', run: openPage }, ...telemetryPageActions(controller, state, page)];
          return <button className={state.page === page.id ? 'active' : ''} key={page.id}
            onContextMenu={event => openContext(event, actions)}
            onKeyDown={event => { if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) openContext(event, actions); }}
            onClick={openPage}>{page.layout?.kind === 'plot' ? '⌁' : '▦'} {page.name}{page.dirty ? ' *' : ''}</button>;
        })}
      </React.Fragment> : null; })}
    </React.Fragment>)}
    {searching && !hasMatchingLoadedItem && !hasMatchingPage
      && <p className="vtm-muted vtm-explorer-no-match">未找到匹配的分包或页面。</p>}
    {context && <div className="vtm-context" role="menu" style={{left:context.x,top:context.y}}>
      <TelemetryContextActions actions={context.actions} onChoose={action=>{setContext(undefined);action.run?.();}}/>
    </div>}
  </div>;
}
async function copy(controller: TelemetryController, text: string) { try { if (!text) throw new Error('请先选择需要复制的单元格或遥测。'); if (!navigator.clipboard) throw new Error('系统剪贴板不可用，请检查 Desktop 权限。'); await navigator.clipboard.writeText(text); controller.patch({ notice: '已复制到系统剪贴板。' }); } catch (error) { controller.patch({ error: error instanceof Error ? error.message : String(error) }); } }
function LiveTelemetry({ controller, state }: { controller: TelemetryController; state: TmState }) {
  const groups = usePacketGroups(state);
  const sources = (state.protocol?.setMetadata ?? state.protocol?.protocol)?.sources ?? [];
  const packets = [...groups].flatMap(([sourceId, group]) => {
    const source = sources.find((item: Definition) => item.sourceId === sourceId);
    return [...group].map(([key, packet]) => ({
      key, label: source ? `${source.groupName ?? source.protocol?.protocolName ?? '协议来源'} / ${packet.name}` : packet.name,
    }));
  });
  const comparison = state.comparison;
  if (comparison && packets.some(packet => packet.key === comparison.left) && packets.some(packet => packet.key === comparison.right)) {
    return <section className="vtm-packet-comparison" aria-label="分包并排对比">
      <header className="vtm-toolbar"><strong>分包对比</strong><span className="vtm-flex"/><button onClick={() => controller.patch({ comparison: undefined })}>退出对比</button></header>
      <div className="vtm-comparison-panes">
        {(['left','right'] as const).map(side => <div className="vtm-comparison-pane" key={side}>
          <label>{side === 'left' ? '左侧分包' : '右侧分包'}<select value={comparison[side]} onChange={event => controller.patch({ comparison: { ...comparison, [side]: event.target.value } })}>
            {packets.map(packet => <option key={packet.key} value={packet.key} disabled={packet.key === comparison[side === 'left' ? 'right' : 'left']}>{packet.label}</option>)}
          </select></label>
          <TelemetryTable controller={controller} state={{ ...state, packet: comparison[side] }} singleColumn/>
        </div>)}
      </div>
    </section>;
  }
  return <TelemetryTable controller={controller} state={state} onCompare={packets.length < 2 ? undefined : () => {
    const left = packets.find(packet => packet.key === state.packet)?.key ?? packets[0].key;
    const right = packets.find(packet => packet.key !== left)!.key;
    controller.patch({ comparison: { left, right } });
  }}/>;
}
function TelemetryTable({ controller, state, singleColumn = false, onCompare }: { controller: TelemetryController; state: TmState; singleColumn?: boolean; onCompare?(): void }) {
  const consumerId = useId();
  const [cellSelection,setCellSelection] = useState<CellSelection>();
  const dragging = useRef(false), dragSelection = useRef<CellSelection>(), dragFrame = useRef<number>();
  const [scroll, setScroll] = useState(0), [height, setHeight] = useState(600), [viewportWidth, setViewportWidth] = useState(0);
  const scrollDirection = useRef<1 | -1>(1), previousScroll = useRef(0);
  const draggedColumn = useRef<string>();
  const [insertion, setInsertion] = useState('');
  const [hidden, setHidden] = useState<string[]>(defaultHiddenColumns), [widths, setWidths] = useState<Record<string, number>>({});
  const [dragWidths, setDragWidths] = useState<Record<string, number>>();
  const [menu, setMenu] = useState<{ x: number; y: number; row: boolean }>();
  const root = useRef<HTMLDivElement>(null), toolbarRoot = useRef<HTMLDivElement>(null), currentPage = state.pages.find(p => p.id === state.page);
  const definitionIndex = useMemo(() => indexDefinitions(state.definitions), [state.definitions]);
  const crossPacketSearch = state.query.trim().length > 0;
  const candidates = useMemo<Definition[]>(() => currentPage ? currentPage.references.flatMap(reference => {
    const definition = definitionIndex.get(refKey(reference));
    return definition ? [{ ...definition, identity: reference }] : [];
  }) : state.definitions.flatMap(definition => definitionReferences(definition)
    .filter(ref => crossPacketSearch || !state.packet || packetKey(ref, definition) === state.packet)
    .map(reference => ({ ...definition, identity: reference }))), [currentPage, crossPacketSearch, definitionIndex, state.definitions, state.packet]);
  const rows = useMemo(() => candidates.filter(telemetrySearch(state.query)), [candidates, state.query]);
  const rowHeight = Number(state.tableDisplay.rowHeight ?? 27);
  const fontSize = Number(state.tableDisplay.fontSize ?? 15);
  useEffect(() => {
    setWidths(state.tableDisplay.widths ?? {});
    setHidden(state.tableDisplay.hiddenColumns ?? defaultHiddenColumns);
    setDragWidths(undefined);
  }, [state.modelId, JSON.stringify(state.tableDisplay.widths), JSON.stringify(state.tableDisplay.hiddenColumns)]);
  const { choices, visible: columns } = useMemo(() => liveTableColumns(hidden, state.tableDisplay.columnOrder),
    [hidden, state.tableDisplay.columnOrder]);
  const finishColumnDrag = () => { draggedColumn.current = undefined; setInsertion(''); };
  useEffect(finishColumnDrag, [state.modelId, state.page, state.packet, columns.map(c => c.key).join('|')]);
  const moveColumn = (source: string, target: string, after: boolean) => {
    const columnOrder = moveLiveColumn(choices, source, target, after);
    if (columnOrder && controller.getSnapshot().modelId === state.modelId) controller.display({ columnOrder });
  };
  const dropAfter = (event: React.DragEvent<HTMLTableCellElement>) => {
    const box = event.currentTarget.getBoundingClientRect();
    return event.clientX >= box.left + box.width / 2;
  };
  const paired = pairedDisplayEnabled(true, viewportWidth, columns, singleColumn);
  const fittedWidths = useMemo(() => fitColumnWidths(columns, widths, viewportWidth, paired),
    [columns, widths, viewportWidth, paired]);
  const visibleWidths = dragWidths ?? fittedWidths;
  const logicalCount = paired ? Math.ceil(rows.length / 2) : rows.length;
  const start = Math.max(0, Math.floor(scroll / rowHeight) - 8);
  const end = Math.min(logicalCount, start + Math.ceil(height / rowHeight) + 16);
  const indices = Array.from({ length: Math.max(0, end - start) }, (_, i) => i + start);
  const visibleRows = indices.flatMap(i => paired ? [rows[i], rows[i + logicalCount]].filter(Boolean) : [rows[i]]);
  const prefetchCount = Math.min(100, Math.max(12, Math.ceil(height / rowHeight)));
  const prefetchIndices = scrollDirection.current >= 0
    ? Array.from({ length: Math.min(prefetchCount, Math.max(0, logicalCount - end)) }, (_, i) => end + i)
    : Array.from({ length: Math.min(prefetchCount, start) }, (_, i) => start - i - 1);
  const prefetchRows = prefetchIndices.flatMap(i => paired ? [rows[i], rows[i + logicalCount]].filter(Boolean) : [rows[i]]);
  const visibleKey = visibleRows.map(d => refKey(identity(d))).join('|');
  const prefetchKey = prefetchRows.map(d => refKey(identity(d))).join('|');
  useEffect(() => {
    const hint = { prefetchReferences: prefetchRows.map(identity), viewportRevision: [state.page, state.packet, state.query, paired, start, end, logicalCount].join('|'), startIndex: start, endIndex: end, totalRows: logicalCount };
    controller.visible(visibleRows.map(identity), consumerId, hint, state.modelId);
    return () => controller.visible([], consumerId, {}, state.modelId);
  }, [controller, consumerId, state.modelId, state.page, state.packet, state.query, paired, start, end, logicalCount, visibleKey, prefetchKey]);
  useLayoutEffect(() => {
    const el = root.current;
    if (!el) return;
    const measure = () => {
      if (!el.clientWidth || !el.clientHeight) return;
      setHeight(el.clientHeight);
      setViewportWidth(el.clientWidth);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  useLayoutEffect(() => {
    setScroll(0);
    previousScroll.current = 0;
    scrollDirection.current = 1;
    if (root.current) root.current.scrollTop = 0;
  }, [state.page, state.packet, state.query]);
  useLayoutEffect(() => {
    const request = state.packetNavigation, el = root.current;
    if (!request || request.page !== state.page || !el?.clientWidth) return;
    if (viewportWidth !== el.clientWidth) {
      setViewportWidth(el.clientWidth);
      return;
    }
    // Wait for the destination pane and its single/paired layout before consuming the jump.
    if (request.rowKey) {
      const index = rows.findIndex(row => refKey(identity(row)) === request.rowKey);
      el.scrollTop = packetRowScrollTop(index, logicalCount, rowHeight, el.clientHeight);
      previousScroll.current = el.scrollTop;
      setScroll(el.scrollTop);
      el.focus({ preventScroll: true });
    }
    if (el.ownerDocument !== document) el.ownerDocument.defaultView?.focus();
    controller.patch({ packetNavigation: undefined }, state.modelId);
  }, [controller, state.modelId, state.page, state.packetNavigation, viewportWidth, rows, logicalCount, rowHeight]);
  useDismissContext(setMenu);
  useEffect(() => {
    const closeMenus = (event: PointerEvent) => {
      const toolbar = toolbarRoot.current;
      if (!toolbar || event.target instanceof Node && toolbar.contains(event.target)) return;
      toolbar.querySelectorAll<HTMLDetailsElement>('details[open]').forEach(details => details.removeAttribute('open'));
    };
    document.addEventListener('pointerdown', closeMenus);
    return () => document.removeEventListener('pointerdown', closeMenus);
  }, []);
  const clipboard = (headers: boolean, cell = false) => void copy(controller, cell && cellSelection ? cellSelectionClipboard(rows, columns, state.values, cellSelection, paired, headers) : tableClipboard(rows, state.selected, columns, state.values, headers, cell ? state.activeCell : undefined));
  const commitSelection = (selection: CellSelection) => {
    const chosen = [...selectedCellMap(rows.length, columns.length, selection, paired).keys()].sort((a,b)=>a-b);
    const selected = chosen.map(index => refKey(identity(rows[index])));
    controller.patch({ selected, activeCell: undefined });
    if (controller.getSnapshot().selectionRequest) controller.addSelection(selected);
  };
  useEffect(() => {
    const stop = (event: PointerEvent) => {
      dragging.current = false;
      if (dragFrame.current !== undefined) cancelAnimationFrame(dragFrame.current);
      dragFrame.current = undefined;
      if (!dragSelection.current) return;
      const selection = dragSelection.current;
      dragSelection.current = undefined;
      if (event.type === 'pointercancel') return;
      setCellSelection(selection);
      commitSelection(selection);
    };
    window.addEventListener('pointerup', stop);
    window.addEventListener('pointercancel', stop);
    return () => { window.removeEventListener('pointerup', stop); window.removeEventListener('pointercancel', stop); };
  }, [rows, columns.length, paired]);
  useEffect(() => setCellSelection(undefined), [state.page, state.packet, state.query, paired, columns.map(c=>c.key).join('|')]);
  useEffect(() => () => { if (dragFrame.current !== undefined) cancelAnimationFrame(dragFrame.current); }, []);
  const chooseTargetPage = (pageKind: 'table' | 'plot' = 'table', mode: 'add' | 'open' = 'add') => {
    setMenu(undefined);
    controller.patch({ modal: { kind: 'add-target-page', pageKind, pageMode: mode } });
  };
  const rangeSelect = (selection: CellSelection) => {
    dragSelection.current = selection;
    if (dragFrame.current !== undefined) return;
    dragFrame.current = requestAnimationFrame(() => {
      dragFrame.current = undefined;
      setCellSelection(dragSelection.current);
    });
  };
  const resizeCleanup = useRef<(() => void)>();
  useEffect(() => () => resizeCleanup.current?.(), [state.modelId]);
  const resize = (event: React.PointerEvent, columnIndex: number) => {
    const left = columns[columnIndex], right = columns[columnIndex + 1];
    if (event.button !== 0 || !left || !right) return;
    event.preventDefault();
    event.stopPropagation();
    resizeCleanup.current?.();
    const before = { ...fittedWidths }, initial = event.clientX, modelId = state.modelId;
    let next = before;
    const move = (e: PointerEvent) => {
      next = resizeAdjacentWidths(before, left.key, right.key, e.clientX - initial,
        before[left.key], before[right.key]);
      setDragWidths(next);
    };
    const cleanup = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', stop);
      window.removeEventListener('pointercancel', cancel);
      window.removeEventListener('blur', cancel);
      resizeCleanup.current = undefined;
    };
    const stop = () => {
      cleanup();
      setDragWidths(undefined);
      if (controller.getSnapshot().modelId === modelId) {
        setWidths(next);
        controller.display({ widths: next });
      }
    };
    const cancel = () => { cleanup(); setDragWidths(undefined); };
    resizeCleanup.current = cleanup;
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', stop);
    window.addEventListener('pointercancel', cancel);
    window.addEventListener('blur', cancel);
  };
  const missing = useMemo(() => currentPage?.references.filter(ref => !definitionIndex.has(refKey(ref))) ?? [], [currentPage, definitionIndex]);
  const selectedKeys = useMemo(() => new Set(state.selected), [state.selected]);
  const selectedRow = rows.find(row => selectedKeys.has(refKey(identity(row))));
  const openTableMenu = (x: number, y: number, row: boolean) => setMenu({
    x: Math.max(4, Math.min(x, window.innerWidth - 255)),
    y: Math.max(4, Math.min(y, window.innerHeight - 355)),
    row,
  });
  const renderRow = (definition: Definition | undefined, logicalIndex: number) => {
    if (!definition) return columns.map(column => <td className={liveRowStripe(paired ? logicalIndex % logicalCount : logicalIndex)} key={"empty-" + column.key}/>);
    const rowKey = refKey(identity(definition));
    const value = state.values[rowKey];
    return columns.map((column, columnIndex) => {
      const coordinate = {
        row: paired ? logicalIndex % logicalCount : logicalIndex,
        column: columnIndex + (paired && logicalIndex >= logicalCount ? columns.length : 0),
      };
      const inRange = cellSelection
        && coordinate.row >= Math.min(cellSelection.anchor.row, cellSelection.focus.row)
        && coordinate.row <= Math.max(cellSelection.anchor.row, cellSelection.focus.row)
        && coordinate.column >= Math.min(cellSelection.anchor.column, cellSelection.focus.column)
        && coordinate.column <= Math.max(cellSelection.anchor.column, cellSelection.focus.column);
      const selected = cellSelection ? inRange : selectedKeys.has(rowKey);
      const rowSelected = selectedKeys.has(rowKey);
      const qualityClass = column.key !== 'reading' || !value?.quality ? ''
        : ['INVALID', 'PARSE_ERROR'].includes(String(value.quality)) ? 'vtm-cell-quality-invalid'
        : value.quality === 'STALE' ? 'vtm-cell-quality-warning' : '';
      const stripeClass=liveRowStripe(paired ? logicalIndex % logicalCount : logicalIndex);
      const merged = column.key==='reading'||column.key==='codes' ? combinedCell(definition,value,column.key,logicalIndex) : undefined;
      const cellText = merged?.text ?? displayCell(definition,value,column.key,logicalIndex);
      return <td key={rowKey + column.key} className={[stripeClass, rowSelected ? 'vtm-row-selected' : '', selected ? 'selected' : '', qualityClass].filter(Boolean).join(' ')}
        data-telemetry-id={identity(definition).telemetryId} data-telemetry-column={column.key}
        data-telemetry-value={cellText}
        data-telemetry-quality={String(value?.quality ?? '')}
        title={merged?.title ?? cellText}
        onClick={event => {
          if (!state.selectionRequest || event.button !== 0 || event.detail > 1 || event.altKey || event.shiftKey) return;
          if ((event.ctrlKey || event.metaKey) && state.selectionRequest.keys.includes(rowKey)) controller.removeSelection([rowKey]);
          else controller.addSelection([rowKey]);
        }}
        onDoubleClick={event => {
          if ((!state.selectionRequest && !crossPacketSearch) || event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
          event.preventDefault();
          event.stopPropagation();
          if (state.selectionRequest) controller.finishSelection(rowKey);
          else controller.showPacketForRow(definition);
        }}
        onPointerDown={event => {
          if (event.button !== 0) return;
          root.current?.focus();
          event.preventDefault();
          if (event.ctrlKey || event.metaKey) {
            setCellSelection(undefined);
            controller.select(rowKey, true, column.key);
            return;
          }
          dragging.current = true;
          if (event.shiftKey && cellSelection) rangeSelect({ anchor: cellSelection.anchor, focus: coordinate });
          else {
            setCellSelection({ anchor: coordinate, focus: coordinate });
            controller.select(rowKey, false, column.key);
          }
        }}
        onPointerEnter={() => {
          const anchor = dragSelection.current?.anchor ?? cellSelection?.anchor;
          if (dragging.current && anchor) rangeSelect({ anchor, focus: coordinate });
        }}
        onContextMenu={event => {
          event.preventDefault();
          if (!state.selected.includes(rowKey)) {
            controller.select(rowKey, false);
            setCellSelection({ anchor: coordinate, focus: coordinate });
          }
          event.stopPropagation();
          openTableMenu(event.clientX, event.clientY, true);
        }}>
        {cellText}
      </td>;
    });
  };
  return <section className="vtm-table-view">
    <div ref={toolbarRoot} className="vtm-toolbar">
      <input aria-label="跨包搜索遥测" placeholder="搜索 ID、名称、变量名" title="多个关键词用空格分隔"
        value={state.query} onChange={event => controller.patch({ query: event.target.value })}/>
      <button className="vtm-pause-button vtm-toggle-action" title={state.paused ? '恢复显示' : '暂停显示'}
        aria-label={state.paused ? '恢复显示' : '暂停显示'} aria-pressed={state.paused}
        onClick={() => controller.patch({ paused: !state.paused })}>
        <svg aria-hidden="true" viewBox="0 0 16 16" width="14" height="14" fill="currentColor">
          {state.paused ? <path d="M5 2.5 13 8l-8 5.5z"/> : <path d="M4 3h3v10H4zm5 0h3v10H9z"/>}
        </svg>
      </button>
      <details><summary>显示设置</summary><div className="vtm-dropdown vtm-live-columns">
        <label>字体<input type="number" min={10} max={24} value={fontSize} onChange={e => controller.display({ fontSize: Number(e.target.value) })}/></label>
        <label>行高<input type="number" min={22} max={48} value={rowHeight} onChange={e => controller.display({ rowHeight: Number(e.target.value) })}/></label>
        <div className="vtm-visible-columns">{choices.map(column => <label key={column.key}><input type="checkbox" checked={columns.includes(column)} onChange={event => {
          const fields = columnFields(column.key);
          const rest = hidden.filter(key=>!fields.includes(key));
          const next = event.target.checked ? rest : [...rest,...fields];
          setHidden(next);
          controller.display({ hiddenColumns: next });
        }}/>{column.label}</label>)}</div>
      </div></details>
      <span className="vtm-flex"/><span>{rows.length} 项</span>
    </div>
    {missing.length > 0 && <div className="vtm-error">页面有 {missing.length} 项失效引用：{missing.map(r => r.telemetryId).join('、')}</div>}
    <div className="vtm-table-scroll" style={{ fontSize, ['--vtm-row-height' as any]: rowHeight + 'px' }} ref={root} tabIndex={0}
      onContextMenu={event => { event.preventDefault(); openTableMenu(event.clientX, event.clientY, false); }}
      onScroll={e => {
        const nextScroll = e.currentTarget.scrollTop;
        const delta = nextScroll - previousScroll.current;
        if (Math.abs(delta) > rowHeight / 2) scrollDirection.current = delta > 0 ? 1 : -1;
        previousScroll.current = nextScroll;
        setScroll(nextScroll);
      }} onKeyDown={e => {
        if (e.key === 'Enter' && e.target === e.currentTarget && crossPacketSearch && !state.selectionRequest &&
            selectedRow && state.selected.length === 1 && !e.ctrlKey && !e.metaKey && !e.shiftKey && !e.altKey) {
          e.preventDefault();
          controller.showPacketForRow(selectedRow);
          return;
        }
        if (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) {
          e.preventDefault();
          const anchor = e.currentTarget.getBoundingClientRect();
          openTableMenu(anchor.left + 16, anchor.top + 30, !!selectedRow);
        }
        if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'c') { e.preventDefault(); clipboard(false, true); } if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'a') { e.preventDefault(); setCellSelection(undefined); controller.patch({ selected: rows.map(d => refKey(identity(d))), activeCell: undefined }); } }}><table style={{ width: columns.reduce((sum, column) => sum + visibleWidths[column.key], 0) * (paired ? 2 : 1) + (paired ? 16 : 0), minWidth: '100%', tableLayout: 'fixed' }}>
      <colgroup>{[0, ...(paired ? [1] : [])].flatMap(side => [
        ...(side ? [<col key="gutter" style={{ width: 16 }}/>] : []),
        ...columns.map(column => <col key={side + column.key} style={{ width: visibleWidths[column.key] }}/>)
      ])}</colgroup>
      <thead><tr>{[0, ...(paired ? [1] : [])].flatMap(side => [
        ...(side ? [<th className="vtm-gutter" key="gutter"/>] : []),
        ...columns.map((column, columnIndex) => <th key={side + column.key}
          className="vtm-live-heading" data-column={column.key}
          data-insert={insertion === side + column.key + ':after' ? 'after' : insertion === side + column.key + ':before' ? 'before' : undefined}
          onDragOver={event => {
            if (!draggedColumn.current) return;
            event.preventDefault(); event.stopPropagation();
            event.dataTransfer.dropEffect = 'move';
            setInsertion(draggedColumn.current === column.key ? '' : side + column.key + (dropAfter(event) ? ':after' : ':before'));
          }}
          onDragLeave={event => {
            if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setInsertion('');
          }}
          onDrop={event => {
            if (!draggedColumn.current) return;
            event.preventDefault(); event.stopPropagation();
            moveColumn(draggedColumn.current, column.key, dropAfter(event));
            finishColumnDrag();
          }}>
          <span className="vtm-column-handle" draggable tabIndex={0} title="拖动调整列顺序，或按 Alt + 左右方向键"
            onDragStart={event => {
              event.stopPropagation();
              draggedColumn.current = column.key;
              event.dataTransfer.effectAllowed = 'move';
              event.dataTransfer.setData('application/x-vtsuite-tm-column', column.key);
            }}
            onDragEnd={finishColumnDrag}
            onKeyDown={event => {
              if (!event.altKey || !['ArrowLeft','ArrowRight'].includes(event.key)) return;
              event.preventDefault(); event.stopPropagation();
              const right = event.key === 'ArrowRight';
              const target = columns[columnIndex + (right ? 1 : -1)];
              if (target) moveColumn(column.key, target.key, right);
            }}>{column.label}</span>
          {columnIndex < columns.length - 1 && <span className="vtm-resizer" role="separator" aria-orientation="vertical"
            aria-label={'调整 ' + column.label + ' 和 ' + columns[columnIndex + 1].label + ' 列宽'}
            tabIndex={0}
            onClick={event => event.stopPropagation()}
            onDoubleClick={event => {
              event.stopPropagation();
              const next = { ...widths };
              delete next[column.key];
              delete next[columns[columnIndex + 1].key];
              setWidths(next);
              setDragWidths(undefined);
              controller.display({ widths: next });
            }}
            onPointerDown={event => resize(event, columnIndex)}/>}
        </th>)
      ])}</tr></thead>
      <tbody>
        {start > 0 && <tr aria-hidden="true" style={{ height: start * rowHeight }}><td colSpan={columns.length * (paired ? 2 : 1) + (paired ? 1 : 0)}/></tr>}
        {indices.map(index => <tr key={index}>{renderRow(rows[index], index)}{paired && <><td className="vtm-gutter"/>{renderRow(rows[index + logicalCount], index + logicalCount)}</>}</tr>)}
        {end < logicalCount && <tr aria-hidden="true" style={{ height: (logicalCount - end) * rowHeight }}><td colSpan={columns.length * (paired ? 2 : 1) + (paired ? 1 : 0)}/></tr>}
      </tbody>
    </table>{!rows.length && <div className="vtm-empty">{state.protocol ? '当前页面没有匹配的遥测。' : '从「文件」菜单加载协议集，或新建、导入遥测协议。'}</div>}</div>
    {menu && <div className="vtm-context vtm-table-menu" role="menu"
      style={{ left: menu.x, top: menu.y, maxHeight: `calc(100vh - ${menu.y + 4}px)` }}
      onPointerDown={event => event.stopPropagation()}>
      {menu.row && <>
        {state.selectionRequest && <button role="menuitem" disabled={!state.selected.length}
          onClick={() => { controller.addSelection(state.selected); setMenu(undefined); }}>加入本轮选择</button>}
        <ContextSubmenu label="复制">
          <button role="menuitem" onClick={() => { clipboard(false, true); setMenu(undefined); }}>单元格 <kbd>Ctrl+C</kbd></button>
          <button role="menuitem" onClick={() => { clipboard(false); setMenu(undefined); }}>选中行</button>
          <button role="menuitem" onClick={() => { clipboard(true, true); setMenu(undefined); }}>含表头</button>
          <button role="menuitem" onClick={() => { void copy(controller, liveTelemetryClipboard(rows, state.selected, state.values)); setMenu(undefined); }}>实时值、原码与物理字节</button>
          <hr/>
          {(['id', 'variable', 'formula', 'id-name', 'full'] as const).map((kind, index) => <button role="menuitem" key={kind} onClick={() => {
            void copy(controller, definitionClipboard(rows.filter(row => selectedKeys.has(refKey(identity(row)))), kind));
            setMenu(undefined);
          }}>{['遥测 ID', '变量名', '公式', 'ID 与名称', '完整信息'][index]}</button>)}
        </ContextSubmenu>
        {state.selected.length === 1 && selectedRow && Object.keys(selectedRow.enumMapping ?? {}).length > 0
          && <button role="menuitem" onClick={() => { controller.patch({ modal: { kind: 'view-enum', definition: selectedRow } }); setMenu(undefined); }}>查看对查值…</button>}
        {state.selected.length === 1 && selectedRow && <button role="menuitem" onClick={() => {
          controller.showPacketForRow(selectedRow);
          setMenu(undefined);
        }}>跳转所属分包</button>}
        <hr/>
        <ContextSubmenu label="临时及常用页面">
          <button role="menuitem" onClick={() => { void controller.addPage(true); setMenu(undefined); }}>新建临时表页并加入</button>
          <button role="menuitem" disabled={!state.selected.length} onClick={() => chooseTargetPage('table')}>加入目标表页…</button>
          <button role="menuitem" disabled={!state.selected.length} onClick={() => chooseTargetPage('plot')}>加入目标绘图页面…</button>
          <button role="menuitem" disabled={!state.pages.some(page => page.saved && page.layout?.kind === 'plot')}
            onClick={() => chooseTargetPage('plot','open')}>打开常用绘图页面…</button>
          {currentPage && <button role="menuitem" disabled={!state.selected.length} onClick={() => {
            void controller.updatePage(currentPage, { references: currentPage.references.filter(ref => !selectedKeys.has(refKey(ref))) });
            setMenu(undefined);
          }}>从当前页面移除</button>}
        </ContextSubmenu>
        {controller.addToMonitoring && <>
          <hr/>
          <button role="menuitem" disabled={!state.selected.length} onClick={() => {
          controller.addToMonitoring?.(controller.selectedDefinitions());
          setMenu(undefined);
          }}>加入监视准则…</button>
        </>}
        {controller.testingSelection?.() && <>
          <hr/>
          <button role="menuitem" disabled={!state.selected.length} onClick={() => {
            controller.testingSelection?.()?.addTelemetry(controller.selectedDefinitions());
            setMenu(undefined);
          }}>加入测试细则判据…</button>
        </>}
        {controller.historySelection?.() && <>
          <hr/>
          <button role="menuitem" disabled={!state.selected.length} onClick={() => {
            const labels = selectionLabels(state);
            controller.historySelection?.()?.append(controller.selectedDefinitions().map(definition => ({
              ...identity(definition), ...labels(definition),
              name: String(definition.name ?? ''),
              variableName: String(definition.sourceSymbol ?? definition.variableName ?? ''),
              unit: String(definition.unit ?? ''),
            })));
            setMenu(undefined);
          }}>加入历史查询…</button>
        </>}
        <hr/>
        <ContextSubmenu label="临时绘图">
          {(['time', 'step', 'xy', 'xyz'] as const).map((kind, index) => {
            const count=state.selected.length;
            const disabled=count===0||(kind==='xy'&&count!==2)||(kind==='xyz'&&count!==3);
            return <button role="menuitem" key={kind} disabled={disabled} onClick={() => {
              void controller.plot(kind);
              setMenu(undefined);
            }}>{['时间曲线', '状态阶梯图', 'XY', 'XYZ'][index]}</button>;
          })}
          <button role="menuitem" onClick={() => { controller.patch({ modal: { kind: 'plot-templates' } }); setMenu(undefined); }}>加载绘图模板…</button>
        </ContextSubmenu>
      </>}
      {!menu.row && newTelemetryPageActions(controller).map(action => <button role="menuitem" key={action.label} onClick={() => {
        setMenu(undefined);
        action.run();
      }}>{action.label}</button>)}
      {onCompare && <button role="menuitem" onClick={() => { onCompare(); setMenu(undefined); }}>分包并排对比</button>}
    </div>}
  </section>;
}
const editorColumns: { key: string; label: string; width: number; optional?: boolean; read(d: Definition): unknown }[] = [
  { key: 'id', label: 'ID', width: 125, read: (d: Definition) => d.id },
  { key: 'name', label: '名称', width: 175, read: (d: Definition) => d.name },
  { key: 'variable', label: '变量名', width: 120, read: (d: Definition) => d.sourceSymbol },
  { key: 'packet', label: '分包', width: 112, read: (d: Definition) => d.subsystem },
  { key: 'type', label: '数据类型', width: 92, read: (d: Definition) => d.dataType },
  { key: 'position', label: '位置', width: 72, read: (d: Definition) => String(d.streamPosition ?? 0) + ' D' + String(d.streamBit ?? 7) },
  { key: 'length', label: '长度', width: 64, read: (d: Definition) => d.declaredLength },
  { key: 'unit', label: '单位', width: 68, read: (d: Definition) => d.unit },
  { key: 'description', label: '数据说明', width: 160, optional: true, read: (d: Definition) => d.description },
  { key: 'formula', label: '处理公式', width: 180, optional: true, read: (d: Definition) => sourceFormula(d) || (d.conversion?.formula ?? d.formula)?.expression },
  { key: 'sourceCoefficient', label: '公式系数', width: 144, optional: true, read: (d: Definition) => d.sourceCoefficient },
  { key: 'normalRange', label: '正常值范围', width: 116, optional: true, read: (d: Definition) => d.normalRange },
  { key: 'displayType', label: '缺省显示类型', width: 110, optional: true, read: (d: Definition) => d.displayType },
  { key: 'positions', label: '对位位置', width: 180, optional: true, read: (d: Definition) => Array.isArray(d.positions) ? d.positions.map((p: Definition) => String(p.byteOffset ?? p.byte ?? 0) + ':D' + String(p.bit)).join(', ') : '' },
  { key: 'enum', label: '对查值', width: 180, optional: true, read: (d: Definition) => Object.entries(d.enumMapping ?? {}).map(([raw, text]) => raw + '=' + text).join(', ') },
  { key: 'endianness', label: '字节序', width: 90, optional: true, read: (d: Definition) => d.endianness },
  { key: 'rawFloat', label: 'Float32 补零', width: 160, optional: true, read: (d: Definition) => d.rawFloatPaddingMode },
  { key: 'source', label: '来源', width: 150, optional: true, read: (d: Definition) => d.identity?.sourceId ?? d.sourceId ?? d.sourceIds?.join(', ') },
  { key: 'preview', label: '报文位置预览', width: 162, read: (d: Definition) => {
    const byte = Number(d.streamPosition ?? 0), bit = Number(d.streamBit ?? 7);
    const end = byte * 8 + 7 - bit + telemetryOccupiedBits(d) - 1;
    return String(byte) + ' 字节 D' + bit + ' ～ ' + Math.floor(end / 8) + ' 字节 D' + (7 - end % 8);
  } },
];
function reviewColumns(offset: number, metadata?: Definition): typeof editorColumns {
  const packetMap = new Map<string, Definition>((metadata?.telemetryModel?.packets ?? []).map((p: Definition) => [p.id, p]));
  const byKey = (key: string) => editorColumns.find(column => column.key === key)!;
  const primary = [
    { ...byKey('id'), label: '参数代号', width: 86 },
    { ...byKey('name'), label: '参数名称', width: 100 },
    { ...byKey('variable'), label: '符号', width: 60 },
    { ...byKey('packet'), width: 78, optional: true, read: (d: Definition) =>
      d.packetBindings?.map((b: Definition) => packetMap.get(b.packetId)?.name || b.packetId).join('、') || d.subsystem },
    { ...byKey('type'), width: 88 },
    { key: 'eds', label: 'EDS 位置', width: 78, read: (d: Definition) => edsAddress(d, offset) },
    { ...byKey('position'), label: '解码位置', width: 80, read: (d: Definition) => edsAddress(d) },
    { ...byKey('length'), label: '长度 (B)', width: 72, read: (d: Definition) => d.isDerived ? '—' : telemetryOccupiedBits(d) / 8 },
    { ...byKey('formula'), label: '公式', width: 80 },
    { ...byKey('sourceCoefficient'), label: '系数', width: 60 },
    { ...byKey('unit'), width: 52 },
    { key: 'condition', label: '条件', width: 106, optional: true, read: (d: Definition) => {
      const condition = d.decodeCondition ?? metadata?.conditionDefinitions?.[d.conditionRef] ?? d.conditionRef;
      if (condition?.telemetryId && condition.value != null)
        return [condition.telemetryId, condition.operator ?? condition.operation ?? '=', condition.value].join(' ');
      return typeof condition === 'object' && condition ? JSON.stringify(condition) : condition;
    } },
    { ...byKey('endianness'), label: '字节顺序', width: 78, optional: true, read: (d: Definition) => {
      const fallback = d.endianness || metadata?.defaultEndianness || 'BigEndian';
      const orders = (d.packetBindings?.length ? d.packetBindings : [{}]).map((b: Definition) => {
        const packetOrder = packetMap.get(b.packetId)?.byte_order;
        const order = d.payloadByteOrderOverride || (['big', 'little'].includes(packetOrder) ? packetOrder : fallback);
        return /^little/i.test(order) ? '小端' : '大端';
      });
      return [...new Set(orders)].join(' / ');
    } },
    { ...byKey('enum'), label: '物理意义', width: 122, read: (d: Definition) => byKey('enum').read(d) || d.description },
  ];
  const keys = new Set(primary.map(c => c.key));
  return [...primary, ...editorColumns.filter(c => !keys.has(c.key)).map(c => ({ ...c, optional: true }))];
}

function EdsOffset({ controller, state }: { controller: TelemetryController; state: TmState }) {
  const offset = Number(state.metadata?.edsByteOffset ?? 0);
  const error = state.editor?.offsetError;
  const text = state.editor?.offsetText ?? (offset > 0 ? '+' : '') + offset;
  return <div className="vtm-eds-offset" title="对当前协议来源的全部物理字段生效。正数向后移，负数向前移。分包头和外层封装不参与平移。">
    <label>报文偏置
      <input aria-label="报文偏置（字节）" aria-invalid={!!error} value={text} spellCheck={false}
        onFocus={e => e.currentTarget.select()}
        onKeyDown={e => { if (e.key === 'Escape') { e.stopPropagation(); controller.setEdsOffset(String(offset)); } }}
        onChange={e => controller.setEdsOffset(e.target.value)}/>
      <span>字节</span>
    </label>
    {(!!offset || error) && <button type="button" onClick={() => controller.setEdsOffset('0')}>归零</button>}
  </div>;
}

function packetNameMissing(editor: TmState['editor']) {
  const packet = packetDestination(editor);
  return !!packet && !packet.packetId && !packet.name.trim();
}

function importActionLabel(editor: TmState['editor']) {
  const packet = packetDestination(editor);
  if (editor?.importTarget?.replaceFlat) return '替换未分包遥测草稿';
  if (!packet) return editor?.importTarget ? '合并至草稿' : '确认导入…';
  return !packet.packetId ? '新建分包并加入草稿' : packet.replace ? '替换分包草稿' : '追加至分包草稿';
}

function Editor({ controller, state }: { controller: TelemetryController; state: TmState }) {
  const [scroll, setScroll] = useState(0), [query, setQuery] = useState(''), [selected, setSelected] = useState<number[]>([]), [context, setContext] = useState<{ x: number; y: number }>();
  const draft = state.editor?.importDraft;
  const target = state.editor?.packetImport;
  const destination = state.editor?.importTarget;
  const packetTarget = packetDestination(state.editor);
  const parent = destination?.base ?? target?.parent;
  const conflicts = useMemo(() => {
    if (!packetTarget || !parent || packetTarget.replace || destination?.replaceFlat) return [];
    const existing = new Set(parent.definitions.map(d => d.id));
    return state.definitions.filter(d => existing.has(String(d.id).trim())).map(d => d.id);
  }, [!!packetTarget, packetTarget?.replace, destination?.replaceFlat, parent?.definitions, state.definitions]);
  const chooseTarget = draft && !target && !draft.protocolSetResourceId;
  const jsonFiles = chooseTarget ? state.resources.filter(item => /\.json$/i.test(item.name ?? item.path ?? '')
    && item.telemetryKind !== 'external' && item.documentType !== 'vtm.protocol-set') : [];
  const [panel, setPanel] = useState<'table' | 'settings' | 'issues' | 'mapping'>('table');
  const problems = Number(draft?.errorTotal ?? 0);
  const warnings = Number(draft?.warningTotal ?? 0);
  const offset = Number(state.metadata?.edsByteOffset ?? 0);
  const mappingAvailable = !(draft?.sourceNames?.length > 1) && Number(draft?.tableCount) > 0 &&
    !/\.xlsx$/i.test(state.editor?.sourceName ?? '') && draft?.statistics?.source_format !== 'VTSuite.Telemetry.1';
  useEffect(() => {
    if (problems || draft?.warningReviewRequired) setPanel('issues');
  }, [problems, draft?.warningReviewRequired]);
  const columnKey = draft ? 'importHiddenColumns' : 'editorHiddenColumns';
  const hiddenColumns: string[] = state.tableDisplay[columnKey] ?? (draft
    ? ['description', 'normalRange', 'displayType', 'positions', 'rawFloat', 'source', 'preview', ...((state.metadata?.telemetryModel?.packets?.length ?? 0) <= 1 ? ['packet'] : [])]
    : ['sourceCoefficient', 'normalRange', 'displayType', 'positions', 'enum', 'endianness', 'rawFloat', 'source']);
  const columnWidths: Record<string, number> = state.tableDisplay.editorColumnWidths ?? {};
  const columns = useMemo(() => draft ? reviewColumns(offset, state.metadata) : editorColumns,
    [!!draft, offset, state.metadata]);
  const visibleEditorColumns = columns.filter(column => !column.optional || !hiddenColumns.includes(column.key));
  const editorTableWidth = 40 + visibleEditorColumns.reduce((total, column) => total + (columnWidths[column.key] ?? column.width), 0);
  const table = useRef<HTMLDivElement>(null);
  const resizeCleanup = useRef<(() => void)>();
  useEffect(() => () => resizeCleanup.current?.(), [state.modelId]);
  const resizeEditorColumn = (event: React.PointerEvent, column: typeof editorColumns[number], startWidth: number) => {
    event.preventDefault(); event.stopPropagation(); resizeCleanup.current?.();
    const startX = event.clientX;
    const movePointer = (next: PointerEvent) => {
      const width = Math.max(48, Math.min(720, startWidth + next.clientX - startX));
      controller.display({ editorColumnWidths: { ...(controller.getSnapshot().tableDisplay.editorColumnWidths ?? {}), [column.key]: Math.round(width) } });
    };
    const stop = () => {
      window.removeEventListener('pointermove', movePointer); window.removeEventListener('pointerup', stop);
      window.removeEventListener('pointercancel', stop); resizeCleanup.current = undefined;
    };
    resizeCleanup.current = stop;
    window.addEventListener('pointermove', movePointer); window.addEventListener('pointerup', stop, { once: true });
    window.addEventListener('pointercancel', stop, { once: true });
  };
  const [packetIndex, setPacketIndex] = useState(-1);
  const packets: Definition[] = state.metadata?.telemetryModel?.packets ?? [];
  const packet = packets[packetIndex];
  const matchesPacket = (definition: Definition, packet: Definition) =>
    definitionReferences(definition).some(ref => ref.packetId === packet.id) ||
    (definition.subsystem === packet.name && definitionReferences(definition).every(ref => !ref.packetId));
  const selectPacket = (index: number) => {
    setPacketIndex(index);
    setSelected([]);
    if (table.current) table.current.scrollTop = 0;
    setScroll(0);
  };
  useDismissContext(setContext);
  useEffect(() => {
    const focus = state.editorFocus;
    if (!focus) return;
    setPanel('table');
    const focusPacketIndex = focus.packetId
      ? packets.findIndex(item => String(item.id ?? '') === focus.packetId) : -1;
    const focusPacket = packets[focusPacketIndex];
    selectPacket(focusPacketIndex);
    setQuery('');
    const visibleIndex = state.definitions
      .map((definition, index) => ({ definition, index }))
      .filter(({ definition }) => !focusPacket || matchesPacket(definition, focusPacket))
      .findIndex(item => item.index === focus.rowIndex);
    const top = Math.max(0, (Math.max(0, visibleIndex) - 5) * 30);
    if (table.current) {
      table.current.scrollTop = top;
      table.current.focus();
    }
    setScroll(top);
    setSelected([focus.rowIndex]);
    controller.patch({ editorFocus: undefined });
    if (focus.edit) {
      const definition = state.definitions[focus.rowIndex];
      if (definition) window.setTimeout(() => controller.patch({
        modal: { kind: 'field', index: focus.rowIndex, definition, focusField: focus.field },
      }), 0);
    }
  }, [state.editorFocus, state.definitions, packets]);
  const filtered = useMemo(() => {
    const matchesSearch = telemetrySearch(query);
    return state.definitions.map((d, index) => ({ d, index })).filter(({ d }) => (!packet || matchesPacket(d, packet)) && matchesSearch(d));
  }, [state.definitions, query, packet]), start = Math.max(0, Math.min(filtered.length - 1, Math.floor(scroll / 30) - 6)), shown = filtered.slice(start, start + 45);
  const add = (below: boolean) => {
    if (isSetRoot) return;
    try {
      const selectedIndex = selected[0];
      const selectedDefinition = selectedIndex === undefined ? state.definitions.at(-1) : state.definitions[selectedIndex];
      const targetPacket = packet ?? packets.find(item => selectedDefinition && matchesPacket(selectedDefinition, item));
      const packetRows = state.definitions.flatMap((definition, index) => !targetPacket || matchesPacket(definition, targetPacket) ? [{ definition, index }] : []);
      const last = packetRows.at(-1);
      const index = selectedIndex === undefined ? (last ? last.index + 1 : state.definitions.length) : selectedIndex + (below ? 1 : 0);
      const anchor = selectedIndex === undefined ? last?.definition : state.definitions[selectedIndex];
      const startBit = (definition: Definition) => Number(definition.streamPosition ?? 0) * 8 + 7 - Number(definition.streamBit ?? 7);
      const occupiedEnd = packetRows.reduce((end, {definition}) => definition.isDerived || definition.isDerivedBitField ? end : Math.max(end, startBit(definition) + telemetryOccupiedBits(definition)), 0);
      const placement = {
        subsystem: targetPacket?.name ?? anchor?.subsystem ?? '',
        ...(anchor?.packetBindings ? { packetBindings: anchor.packetBindings } : targetPacket ? { packetBindings: [{ packetId: targetPacket.id }] } : {}),
        ...(anchor?.sourceIds ? { sourceIds: anchor.sourceIds } : {}),
        ...(anchor?.routeIdentity ? { routeIdentity: anchor.routeIdentity } : {}),
        ...(anchor?.route ? { route: anchor.route } : {}),
        ...(anchor?.identity?.sourceId ? { identity: { sourceId: anchor.identity.sourceId } } : {}),
      };
      const nextBit = state.metadata?.defaultNewTelemetryStart === 'NextBit';
      const start = state.autoUpdateFollowing ? telemetryInsertionStart(state.definitions, index, placement, nextBit)
        : nextBit ? occupiedEnd : Math.ceil(occupiedEnd / 8) * 8;
      const definition = {
        name: '', dataType: 'UInt8', streamPosition: Math.floor(start / 8), streamBit: 7 - start % 8,
        endianness: state.metadata?.defaultEndianness ?? 'BigEndian', bitNumbering: state.metadata?.defaultBitNumbering ?? 'LSB0',
        declaredLength: Math.ceil((start % 8 + 8) / 8), bitWidth: 8, ...placement,
      };
      controller.operate({ kind: 'insert', index, definition: { ...definition, name: '新遥测', id: nextTelemetryId(state.definitions, state.metadata ?? {}, definition) } });
      const updated = controller.editorState().definitions;
      if (updated.length === state.definitions.length + 1) {
        setSelected([index]);
        controller.patch({ modal: { kind: 'field', index, definition: updated[index] } });
      }
    } catch (error) {
      controller.patch({ error: error instanceof Error ? error.message : String(error) });
    }
  };

  const isSetRoot = state.metadata?.documentType === 'vtm.protocol-set' && !state.protocol?.protocolSourceId;
  const setDisplayViews: Definition[] = state.protocol?.setMetadata?.displayViews ?? [];
  const protocolDisplayViews: Definition[] = state.protocol?.protocol?.displayViews ?? [];
  const externalPacketIds = [...new Set([
    ...state.pages.flatMap(page => page.references.map(reference => reference.packetId)),
    ...[...setDisplayViews, ...protocolDisplayViews].flatMap(view => [...(view.telemetry ?? []), ...(view.references ?? [])]
      .map((reference: Definition) => String(reference.packetId ?? ''))),
  ].filter(Boolean))];
  const editRow = (index: number) => {
    const definition = state.definitions[index];
    if (definition && !isSetRoot) controller.patch({ modal: { kind: 'field', index, definition } });
  };
  const duplicateRow = () => {
    const index = selected[0], definition = state.definitions[index];
    if (!definition || isSetRoot) return;
    try {
      controller.patch({ modal: { kind: 'field', index: index + 1, insert: true, definition: { ...definition, id: nextTelemetryId(state.definitions, state.metadata ?? {}, definition) } } });
    } catch (error) { controller.patch({ error: error instanceof Error ? error.message : String(error) }); }
  };
  const remove = () => { selected.slice().sort((a, b) => b - a).forEach(index => controller.operate({ kind: 'delete', index })); setSelected([]); setContext(undefined); };
  const move = (delta: number) => { const definitions = [...state.definitions]; const indices = delta < 0 ? [...selected].sort((a,b) => a-b) : [...selected].sort((a,b) => b-a); for (const index of indices) { if (index + delta < 0 || index + delta >= definitions.length) return; [definitions[index], definitions[index + delta]] = [definitions[index + delta], definitions[index]]; } controller.patchEditor({ definitions, dirty: true }); setSelected(selected.map(i => i + delta)); };
  const renumber = () => {
    try {
      const metadata = state.metadata ?? {};
      const width = Math.max(1, Math.min(9, Number(metadata.telemetryIdNumberWidth ?? 3)));
      const result = renumberTelemetryIds(state.definitions, {
        ...metadata,
        telemetryIdFixedPrefix: metadata.telemetryIdFixedPrefix ?? 'TMK',
        telemetryIdIncludesPacketNumber: metadata.telemetryIdIncludesPacketNumber ?? true,
        telemetryIdNumberWidth: width,
        telemetryIdNumberStart: metadata.telemetryIdNumberStart ?? 1,
        telemetryIdNumberEnd: metadata.telemetryIdNumberEnd ?? (10 ** width - 1),
      });
      controller.patchEditor({ definitions: result.definitions, metadata: result.metadata, dirty: true, editorIssues: [] });
      controller.patch({ notice: '已按分包和表格顺序重新编号，并更新可唯一识别的遥测引用。' });
    } catch (error) { controller.patch({ error: error instanceof Error ? error.message : String(error) }); }
  };
  const copyDefinitions = () => {
    if (!selected.length) { controller.patch({ error: '请先选择要复制的遥测。' }); return; }
    void copy(controller, JSON.stringify(selected.map(index => state.definitions[index]), null, 2));
  };
  const importSetSources: Definition[] = state.editor?.importDraft?.protocolSetSources ?? [];
  const selectedImportSource = String(state.editor?.importDraft?.protocolSetSourceId ?? '');
  const plannedDefinitions = state.editor?.importDraft
    ? state.definitions.filter(definition => definition.availability === 'planned') : [];
  const plannedEnabled = plannedDefinitions.length > 0
    && plannedDefinitions.every(definition => definition.enabled === true);

  return <section className="vtm-editor vtm-protocol-review">{isSetRoot && <div className="vtm-notice">请选择协议集中的来源进行编辑。<select aria-label="编辑协议集来源" defaultValue="" onChange={e => state.editor?.protocol?.resourceId ? void controller.editRegisteredProtocol(state.editor.protocol.resourceId, e.target.value) : void controller.editSource(e.target.value)}><option value="" disabled>选择来源…</option>{(state.metadata?.sources ?? []).map((source: Definition) => <option key={source.sourceId} value={source.sourceId}>{source.groupName ?? source.sourceId}</option>)}</select></div>}{importSetSources.length > 0 && <div className="vtm-notice vtm-import-source-picker"><strong>正在修正协议集来源</strong><select aria-label="选择待导入协议集来源" value={selectedImportSource} disabled={!!state.busy} onChange={event => void controller.switchImportSetSource(event.target.value)}>{importSetSources.map(source => <option key={source.sourceId} value={source.sourceId}>{[source.groupName || source.originalFilename || source.sourceId, Number(source.errorTotal)>0 ? ('错误 ' + source.errorTotal) : Number(source.warningTotal)>0 ? ('警告 ' + source.warningTotal) : source.reviewed ? '已完成' : '待核对'].join(' · ')}</option>)}</select><span>逐项修正来源错误并确认警告，保存时保留完整协议集。</span></div>}
    {draft ? <div className="vtm-import-summary">
      {chooseTarget && <label>导入到
        <select aria-label="导入目标 JSON" value={destination?.resourceId ?? ''} disabled={!!state.busy}
          onChange={event => void controller.selectImportTarget(event.target.value)}>
          <option value="">新建 JSON</option>
          {jsonFiles.length > 0 && <optgroup label="已有 JSON · 追加或替换分包">
            {jsonFiles.map(item => <option key={item.resourceId} value={item.resourceId} title={item.path}>
              {item.relativePath || item.name || item.displayName}
            </option>)}
          </optgroup>}
        </select>
      </label>}
      {chooseTarget && !destination && <label>协议名称
        <input aria-label="协议名称" value={String(state.metadata?.protocolName ?? '')}
          onChange={e => controller.metadata({ ...state.metadata, protocolName: e.target.value })}/>
      </label>}
      {destination && !!parent?.definitions.length && !parent.metadata?.telemetryModel?.packets?.length &&
        <label>原有遥测<select className="vtm-packet-choice" value={destination.replaceFlat ? 'replace' : 'keep'}
          disabled={!!state.busy} onChange={e => controller.setReplaceFlat(e.target.value === 'replace')}>
          <option value="keep">保留 {parent.definitions.length} 项</option>
          <option value="replace">替换全部 {parent.definitions.length} 项</option>
        </select></label>}
      {packetTarget && parent && <>
        <label>目标分包<select className="vtm-packet-choice" value={packetTarget.packetId} disabled={!!state.busy}
          onChange={e => controller.updatePacketDestination({ packetId: e.target.value, replace: false })}>
          <option value="">＋ 新建分包</option>
          {(parent.metadata?.telemetryModel?.packets ?? []).map((p: Definition) =>
            <option key={p.id} value={p.id}>{p.name || p.id}</option>)}
        </select></label>
        {packetTarget.packetId
          ? <label>写入方式<select className="vtm-packet-choice" value={packetTarget.replace ? 'replace' : 'append'} disabled={!!state.busy}
              onChange={e => controller.updatePacketDestination({ replace: e.target.value === 'replace' })}>
              <option value="append">追加遥测</option><option value="replace">替换包内全部遥测</option>
            </select></label>
          : <label>分包名称<input value={packetTarget.name} disabled={!!state.busy} placeholder="输入新分包名称"
              onChange={e => controller.updatePacketDestination({ name: e.target.value })}/></label>}
      </>}
      {destination ? <span className="vtm-import-base" title={'原有 ' + destination.base.definitions.length + ' 项遥测'}>偏置 {destination.base.metadata?.edsByteOffset ?? 0} 字节</span>
        : <EdsOffset controller={controller} state={state}/>}
      <span className="vtm-flex"/>
      {mappingAvailable && <button aria-expanded={panel === 'mapping'}
        onClick={() => setPanel(panel === 'mapping' ? 'table' : 'mapping')}>来源映射</button>}
      <button aria-expanded={panel === 'settings'} onClick={() => setPanel(panel === 'settings' ? 'table' : 'settings')}>
        {destination || target ? '分包设置' : '协议设置'}
      </button>
      <button className={problems ? 'has-errors' : warnings ? 'has-warnings' : ''} aria-expanded={panel === 'issues'}
        onClick={() => setPanel(panel === 'issues' ? 'table' : 'issues')}>
        校验结果 {problems > 0 && <span>{problems} 错误</span>} {warnings > 0 && <span>{warnings} 警告</span>}
      </button>
    </div> : <nav className="vtm-review-tabs" aria-label="协议视图">
      <button aria-pressed={panel === 'table'} onClick={() => setPanel('table')}>遥测定义 <span>{state.definitions.length}</span></button>
      <button aria-pressed={panel === 'settings'} onClick={() => setPanel('settings')}>协议与分包</button>
      <span className="vtm-flex"/>
      {!isSetRoot && <EdsOffset controller={controller} state={state}/>}
    </nav>}
    {destination && !packetTarget && <PacketPlan controller={controller} state={state}/>}
    {conflicts.length > 0 && <div role="alert" className="vtm-offset-error">
      {conflicts.slice(0, 3).join('、')}{conflicts.length > 3 ? ' 等 ' + conflicts.length + ' 项' : ''} 与原协议编号重复
      <button disabled={!!state.busy || isSetRoot} onClick={() => controller.renumberImportConflicts()}>仅重编冲突项</button>
    </div>}
    {state.editor?.offsetError && <div role="alert" className="vtm-offset-error">{state.editor.offsetError}</div>}
    {panel === 'settings' && <div className="vtm-editor-header">{!destination && !target && <fieldset className="vtm-protocol-meta"><legend>协议基本信息</legend>{[['protocolId', '协议 ID'], ['protocolName', '协议名称'], ['protocolVersion', '版本'], ['createdAt', '创建时间'], ['description', '协议说明']].filter(([key]) => !chooseTarget || key !== 'protocolName').map(([key, label]) => <label key={key}>{label}{key === 'description' ? <textarea rows={2} value={String(state.metadata?.[key] ?? '')} onChange={e => controller.metadata({ ...state.metadata, [key]: e.target.value })}/> : <input readOnly={key === 'createdAt'} value={String(state.metadata?.[key] ?? '')} onChange={e => controller.metadata({ ...state.metadata, [key]: e.target.value })}/>}</label>)}</fieldset>}<fieldset><legend>协议与分包设置</legend><ProtocolSettings value={state.metadata ?? {}} onChange={metadata=>controller.metadata(metadata)} definitions={state.definitions} packetIndex={packetIndex} setPacketIndex={selectPacket} onDefinitionsChange={definitions=>controller.patchEditor({definitions,dirty:true})} onRenumber={renumber} onError={message=>controller.patch({error:message})} externalPacketIds={externalPacketIds}/></fieldset></div>}
    {(draft || panel === 'table') && <div className="vtm-review-tools">
      <input type="search" placeholder="搜索编号或名称" aria-label="筛选编辑列表" value={query} onChange={e => { setQuery(e.target.value); setSelected([]); setScroll(0); if (table.current) table.current.scrollTop = 0; }}/>
      {packets.length > 0 && <select aria-label="筛选分包" value={packetIndex} onChange={e => selectPacket(Number(e.target.value))}>
        <option value={-1}>全部分包</option>{packets.map((item, i) => <option key={item.id} value={i}>{item.name || item.id}</option>)}
      </select>}
      {filtered.length !== state.definitions.length && <small>{filtered.length} 项</small>}
      <span className="vtm-flex"/>
      {!draft && !isSetRoot && <button disabled={!!state.busy || !!state.editor?.offsetError}
        onClick={() => void controller.pickPacketWorkbook(packet?.id)}>导入分包 XLSX…</button>}
      {!draft && packet && !state.editor?.dirty && state.editor?.protocol?.resourceId &&
        <button disabled={!!state.busy} onClick={() => void controller.openExport(state.editor?.protocol?.resourceId, state.editor?.protocol?.protocolSourceId, packet.id)}>导出分包 XLSX…</button>}
      {!draft && <button disabled={isSetRoot} onClick={() => add(true)}>添加遥测</button>}
      <button disabled={selected.length !== 1 || isSetRoot} onClick={() => editRow(selected[0])}>编辑</button>
      <details className="vtm-editor-column-menu" onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget as Node)) event.currentTarget.open = false; }}><summary>显示列</summary><div className="vtm-dropdown">{columns.filter(column => column.optional).map(column => <label key={column.key}><input type="checkbox" checked={!hiddenColumns.includes(column.key)} onChange={event => controller.display({ [columnKey]: event.target.checked ? hiddenColumns.filter(key => key !== column.key) : [...hiddenColumns, column.key] })}/>{column.label}</label>)}</div></details>
      <details className="vtm-editor-column-menu" onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget as Node)) event.currentTarget.open = false; }}>
        <summary>更多</summary>
        <div className="vtm-dropdown" onClick={event => {
          if ((event.target as HTMLElement).closest('button')) event.currentTarget.closest('details')!.open = false;
        }}>{draft && <button disabled={isSetRoot} onClick={() => add(true)}>添加遥测</button>}<button disabled={selected.length !== 1 || isSetRoot} onClick={duplicateRow}>复制</button><button disabled={!selected.length} onClick={remove}>删除</button><button disabled={!selected.length} onClick={() => move(-1)}>上移</button><button disabled={!selected.length} onClick={() => move(1)}>下移</button><button disabled={!selected.length} onClick={copyDefinitions}>复制选中定义</button><button onClick={() => controller.patch({ modal: { kind: 'paste' } })}>粘贴定义…</button><button disabled={isSetRoot} onClick={renumber}>按 ID 格式重新编号</button><button onClick={() => { if (draft) setPanel('issues'); void controller.validate(); }}>验证公式 / 协议</button><label className="vtm-linked"><input type="checkbox" checked={state.autoUpdateFollowing} onChange={e => void controller.preference(e.target.checked)}/>自动更新后续遥测 ID 和报文位置</label></div>
      </details>
    </div>}
    {state.editor?.importDraft && panel === 'issues' && <section className="vtm-review-issues">
      <button className="vtm-review-validate" disabled={!!state.busy || !!state.editor.offsetError} onClick={() => void controller.validate()}>重新校验</button>
      {plannedDefinitions.length > 0 && <label className="vtm-planned-import"><input type="checkbox" checked={plannedEnabled} onChange={event => controller.patchEditor({ definitions: state.definitions.map(definition => definition.availability === 'planned' ? { ...definition, enabled: event.target.checked } : definition), dirty: true, importDraft: { ...state.editor!.importDraft!, warningReviewRequired: false, warningReviewAccepted: false } })}/>导入并启用 {plannedDefinitions.length} 条 planned 遥测</label>}      {state.editor.importDraft.warningReviewRequired && Number(state.editor.importDraft.warningTotal) > 0 &&
        Number(state.editor.importDraft.errorTotal) === 0 && <label className="vtm-warning-review-ack">
          <input type="checkbox" checked={!!state.editor.importDraft.warningReviewAccepted}
            onChange={event => {
              const draft = state.editor?.importDraft;
              if (draft) controller.patchEditor({ importDraft: {
                ...draft, warningReviewAccepted: event.target.checked,
              } });
            }}/>
          我已查看以上警告，确认继续导入
        </label>}
      <IssuePanel issues={state.editor.importDraft.issues ?? []}
        severity={(state.editor.importDraft.issueSeverity ?? 'all') as IssueSeverity}
        query={String(state.editor.importDraft.issueQuery ?? '')}
        errorTotal={Number(state.editor.importDraft.errorTotal ?? 0)}
        warningTotal={Number(state.editor.importDraft.warningTotal ?? 0)}
        issueTotal={Number(state.editor.importDraft.issueTotal ?? 0)}
        matchedTotal={Number(state.editor.importDraft.matchedIssueTotal ?? 0)}
        offset={Number(state.editor.importDraft.issueOffset ?? 0)}
        nextOffset={state.editor.importDraft.nextIssueOffset}
        loading={state.busy === '筛选导入诊断'}
        onSeverity={severity => void controller.filterIssues(severity, String(state.editor?.importDraft?.issueQuery ?? ''))}
        onQuery={query => void controller.filterIssues((state.editor?.importDraft?.issueSeverity ?? 'all') as IssueSeverity, query)}
        onNext={() => void controller.nextImportIssues()}
        onLocate={(issue, edit) => { setPanel('table'); controller.locateIssue(issue, edit); }}/>

    </section>}
    {state.editor?.importDraft && panel === 'mapping' && mappingAvailable && !state.editor.offsetError &&
      <div className="vtm-review-mapping"><ImportTableMapper controller={controller}
        draft={state.editor.importDraft} protocol={controller.importProtocol()}
        onDraft={(draft, protocol) => {
          controller.setImportDraft({
            ...draft, warningReviewRequired: false, warningReviewAccepted: false,
            sourceEdited: true,
          }, protocol, state.editor?.sourceName, target);
          controller.patchEditor({ dirty: true, importTarget: destination });
          if (destination) controller.setEdsOffset(String(destination.base.metadata?.edsByteOffset ?? 0));
          setPanel('table');
        }}/></div>}
    <div className="vtm-table-scroll" style={draft || panel === 'table' ? undefined : { display: 'none' }} ref={table} onScroll={e => setScroll(e.currentTarget.scrollTop)}><table className="vtm-editor-table" style={{width:editorTableWidth}}>
      <colgroup><col style={{width:40}}/>{visibleEditorColumns.map(column=><col key={column.key} style={{width:columnWidths[column.key] ?? column.width}}/>)}</colgroup><thead><tr><th scope="col" className="vtm-editor-row-number">序号</th>{visibleEditorColumns.map(column => <th key={column.key} style={{width:columnWidths[column.key] ?? column.width}}>{column.label}<span role="separator" aria-orientation="vertical" className="vtm-column-resizer" onPointerDown={event => resizeEditorColumn(event,column,columnWidths[column.key] ?? column.width)}/></th>)}</tr></thead><tbody>
      {start > 0 && <tr style={{ height: start * 30 }}><td colSpan={visibleEditorColumns.length + 1}/></tr>}
      {shown.map(({ d, index }) => <tr data-definition-index={index} className={selected.includes(index) ? 'selected' : ''} key={index} onDoubleClick={() => editRow(index)} onClick={event => setSelected(event.ctrlKey || event.metaKey ? selected.includes(index) ? selected.filter(i => i !== index) : [...selected, index] : [index])} onContextMenu={event => { event.preventDefault(); if (!selected.includes(index)) setSelected([index]); setContext({ x: Math.min(event.clientX, window.innerWidth - 200), y: Math.min(event.clientY, window.innerHeight - 260) }); }}>
        <th scope="row" className="vtm-editor-row-number">{index + 1}</th>
        {visibleEditorColumns.map(column => { const text = String(column.read(d) ?? ''); return <td key={column.key} data-column={column.key} title={text}>{text}</td>; })}
      </tr>)}
      {start + shown.length < filtered.length && <tr style={{ height: (filtered.length - start - shown.length) * 30 }}><td colSpan={visibleEditorColumns.length + 1}/></tr>}
    </tbody></table></div>
    {context && <div role="menu" className="vtm-context" style={{ left: context.x, top: context.y }}><button onClick={() => { editRow(selected[0]); setContext(undefined); }}>编辑当前遥测…</button><button onClick={() => { void copy(controller, JSON.stringify(selected.map(i => state.definitions[i]), null, 2)); setContext(undefined); }}>复制定义 JSON</button><button onClick={() => { add(false); setContext(undefined); }}>插入上方</button><button onClick={() => { add(true); setContext(undefined); }}>插入下方</button><button onClick={remove}>删除</button><button onClick={() => { move(-1); setContext(undefined); }}>上移</button><button onClick={() => { move(1); setContext(undefined); }}>下移</button></div>}
  </section>;
}
function Sources({ controller, state }: { controller: TelemetryController; state: TmState }) {
  return <SourcesWorkspace controller={controller} state={state} recordingLabel={recordingLabel}/>;
}
function Modals({ controller, state }: { controller: TelemetryController; state: TmState }) { const modal = state.modal; if (modal?.kind === 'export') return <ProtocolExport key={JSON.stringify([state.modelId,modal.resourceId,modal.protocolSourceId,modal.packetId])} controller={controller} state={state} modal={modal}/>; const view = state.editor ? { ...state, ...state.editor } : state; return modal && !modal.kind.startsWith('dock-close') ? <ModalForm key={modal.kind + String(modal.index ?? '')} controller={controller} state={view} modal={modal}/> : null; }
function ModalForm({ controller, state, modal }: { controller: TelemetryController; state: TmState; modal: NonNullable<TmState['modal']> }) {
  const group = saveLocationGroup(modal.kind);
  const copyFile = modal.kind === 'library-copy';
  const library = controller.library.getSnapshot();
  const projectRoot = library.models.find(model => model.id === state.modelId)?.rootPath;
  const sources = library.sources.filter(s =>
    s.modelId === state.modelId && s.exists && ((group !== 'saveAs' && !copyFile) || isProtocolDirectory(s, 'tm_protocol')));
  const originalName = String(state.editor?.sourceName ?? state.protocol?.file?.name ?? state.metadata?.protocolName ?? state.metadata?.protocolSetName ?? 'telemetry.json');
  const baseName = originalName.replace(/\.[^.]+$/, '').replace(/[<>:"/\\|?*]/g, '_');
  const extension = originalName.match(/\.[^.]+$/)?.[0] ?? '.json';
  const defaultFilename = modal.kind === 'open' ? 'telemetry.json' : modal.kind === 'raw' ? baseName + '-frame.bin'
    : copyFile ? baseName + '-副本' + extension : baseName + '.json';
  const location = initialSaveLocation(sources, state.saveLocations, group ?? 'new', defaultFilename, projectRoot);
  const [path, setPath] = useState(modal.kind === 'open' ? modal.resource?.path ?? '' : modal.sourceResourceId ?? '');
  const [name, setName] = useState(modal.page?.name ?? modal.resource?.displayName ?? modal.resource?.name ?? modal.category ?? modal.name ?? '');
  const [sourceId, setSourceId] = useState(location.sourceId);
  const [relativePath, setRelativePath] = useState(group === 'record' ? location.relativeDirectory : copyFile ? defaultFilename : location.relativePath);
  const [overwrite, setOverwrite] = useState(false);
  const [json, setJson] = useState(JSON.stringify(modal.definition ?? (modal.kind === 'paste' ? [] : {}), null, 2));
  const [field, setField] = useState<Definition>(structuredClone(modal.definition ?? {}));
  const [protocolSourceId, setProtocolSourceId] = useState(String(modal.protocolSourceId ?? ''));
  const [sourceReplacement, setSourceReplacement] = useState<Definition>();
  const [acknowledgeSourceImpact, setAcknowledgeSourceImpact] = useState(false);
  const [sourceFileToken, setSourceFileToken] = useState('');
  const [result, setResult] = useState<Definition>();
  const [selectedSourceName, setSelectedSourceName] = useState('');
  const [pageReferences,setPageReferences] = useState<import('./controller.js').Reference[]>(structuredClone(modal.page?.references ?? []));
  const [formula, setFormula] = useState('raw'), [variables, setVariables] = useState('{"raw":0}'), [formulaResult, setFormulaResult] = useState('');
  const [pageCategory,setPageCategory]=useState(String(modal.page?.layout?.category??''));
  const [targetPageId, setTargetPageId] = useState('');
  const targetPlot = modal.pageKind === 'plot';
  const openFavorite = modal.pageMode === 'open';
  const targetPages = modal.kind === 'add-target-page' ? state.pages.filter(page =>
    (page.layout?.kind === 'plot') === targetPlot && (!openFavorite || page.saved)) : [];
  const [settingsPacket, setSettingsPacket] = useState(() => modal.packetId
    ? (state.metadata?.telemetryModel?.packets ?? []).findIndex((packet: Definition) => packet.id === modal.packetId)
    : -1);
  const [issueSeverity, setIssueSeverity] = useState<IssueSeverity>(
    modal.issueSeverity ?? (Number(modal.result?.errorTotal) > 0 ? 'error'
      : Number(modal.result?.warningTotal) > 0 ? 'warning' : 'all'));
  const [issueQuery, setIssueQuery] = useState(String(modal.issueQuery ?? ''));
  const [protocolSets, setProtocolSets] = useState<Definition[]>([]);
  const [listingSets, setListingSets] = useState(false);
  useEffect(() => {
    if (modal.kind !== 'add-set-source' && modal.kind !== 'replace-set-source') return;
    setPath(String(modal.sourceResourceId ?? ''));
    setSourceFileToken('');
    setSelectedSourceName('');
    setSourceReplacement(undefined);
    setAcknowledgeSourceImpact(false);
  }, [modal.kind, modal.resourceId, modal.protocolSourceId]);
  useEffect(() => {
    if (modal.kind !== 'open' || modal.importResource) return;
    let cancelled = false;
    setListingSets(true);
    void (async () => {
      const items: Definition[] = [];
      let offset = 0;
      for (;;) {
        const page = await controller.request('tm.protocol.list', { protocolSetsOnly: true, offset, limit: 200 }, state.modelId);
        if (cancelled) return;
        items.push(...(page.items ?? []));
        if (page.nextOffset == null) break;
        if (page.nextOffset <= offset) throw new Error('协议集分页未前进。');
        offset = page.nextOffset;
      }
      setProtocolSets(items);
    })().catch(error => {
      if (!cancelled) controller.patch({ error: error instanceof Error ? error.message : String(error) }, state.modelId);
    }).finally(() => { if (!cancelled) setListingSets(false); });
    return () => { cancelled = true; };
  }, [controller, modal.kind, modal.importResource, state.modelId]);
  const [packetTarget, setPacketTarget] = useState(-1), [organizationTarget,setOrganizationTarget]=useState('');
  const currentProtocol = state.protocol?.setMetadata ?? state.protocol?.protocol;
  const movePackets: Definition[] = (modal.protocolSourceId
    ? currentProtocol?.sources?.find((source:Definition)=>source.sourceId===modal.protocolSourceId)?.protocol
    : currentProtocol)?.telemetryModel?.packets ?? [];
  const title: Record<string, string> = { 'add-set-source': '添加遥测协议', 'packet-organize':({move:'跨来源移动分包',assign:'分包归组',create:'新建分包文件夹',rename:'重命名分包文件夹',remove:'删除分包文件夹'} as Definition)[modal.action], open: modal.importResource ? '导入遥测协议' : '加载遥测协议集', 'import-mapping': '来源与字段映射', 'save-as': state.editor?.isNew ? '保存新遥测协议' : state.editor?.importDraft ? '保存导入协议（JSON）' : '协议另存为', 'library-copy': '复制遥测协议文件', 'add-target-page': openFavorite ? '打开常用绘图' : targetPlot ? '加入目标绘图页面' : '加入目标页面', 'view-enum': ['对查值', modal.definition?.id, modal.definition?.name].filter(Boolean).join(' · '), 'rename-page': '重命名页面', 'page-category':'设置页面分类', 'delete-page': '删除页面？', 'move-packet': '移动分包', 'page-refs': '页面遥测成员与顺序', 'set-source': '协议集来源', 'rename-set-source': '重命名协议来源', 'replace-set-source': '替换协议来源', field: modal.insert ? '添加遥测' : ['编辑遥测', modal.definition?.id, modal.definition?.name].filter(Boolean).join(' · '), metadata: '协议报文与高级设置', paste: '粘贴遥测定义', issues: '校验结果', 'formula-preview': '公式试算', unsaved: '协议有未保存的修改', 'close-page': '页面有未保存的修改', 'close-editor': '协议有未保存的修改', 'record-location': '自动记录目录', record: '开始记录遥测', raw: modal.captureKind === 'rejected' ? '捕获失败 UDP 数据报' : '原始报文与下一帧导出' };
  const close = () => controller.patch({ modal: null });
  const dataRoot = group === 'record' ? experimentDataSource(sources, projectRoot)?.id : undefined;
  const selectDestination = (id: string) => {
    if (group === 'record') {
      if (sourceId === dataRoot && relativePath === RECORDING_SUBDIRECTORY) setRelativePath('');
      if (id === dataRoot && !relativePath) setRelativePath(RECORDING_SUBDIRECTORY);
    }
    setSourceId(id);
  };
  const recordDir = recordingSubdirectory(relativePath, sourceId === dataRoot);
  const saveTo = { sourceId, relativePath: group === 'record' ? [recordDir, 'recording.sqlite'].filter(Boolean).join('/')
    : relativePath };
  const remember = async () => { if(group) await controller.rememberSaveLocation(group,saveTo.sourceId,saveTo.relativePath,state.modelId); };
  const saveProtocol = async () => { await controller.save(saveTo, overwrite); if (!controller.getSnapshot().editor?.dirty && !controller.getSnapshot().error) await remember(); };
  const copyProtocol = () => controller.run('复制遥测协议文件', async () => {
    const result = await controller.library.call('telemetry_resource_copy', {
      modelId: state.modelId, resourceId: state.protocol?.resourceId, destinationId: sourceId, filename: relativePath,
    });
    await controller.library.refresh();
    controller.patch({ modal: null, notice: '副本已保存并登记：' + (result.path ?? relativePath) });
  });
  const readDefinitionClipboard = async () => {
    try {
      if (!navigator.clipboard?.readText) throw new Error('系统剪贴板不可用，请检查 Desktop 权限。');
      setJson(await navigator.clipboard.readText());
    } catch (error) {
      controller.patch({ error: error instanceof Error ? error.message : String(error) });
    }
  };
  const pickAddSetSource = () => controller.run('浏览普通遥测协议', async () => {
    const picked = await controller.call('pick_protocol_source', { modelId: state.modelId });
    if (picked.status !== 'OK') throw new Error(picked.message ?? picked.status);
    if (!picked.sourceFileToken) return;
    setPath('');
    setSourceFileToken(String(picked.sourceFileToken));
    setSelectedSourceName(String(picked.fileName ?? picked.protocolName ?? '遥测协议'));
  });
  const setOperation = async (operation: string) => { await controller.run('更新协议集来源', async () => {
    const resourceId = String(modal.resourceId ?? '');
    if (!resourceId) throw new Error('缺少目标协议集资源身份。');
    const current = controller.getSnapshot();
    if ((current.dirty && current.protocol?.resourceId === resourceId) ||
        (current.editor?.dirty && current.editor.protocol?.resourceId === resourceId)) throw new Error('请先保存或放弃此协议集的草稿。');
    const args: Definition = { resourceId, version: String(operation === 'replace' ? sourceReplacement?.targetVersion ?? modal.version ?? state.protocol?.version ?? '' : modal.version ?? state.protocol?.version ?? ''), protocolSourceId, name, overwrite: true };
    if (['replace', 'reimport'].includes(operation)) {
      if (sourceFileToken) args.sourceFileToken = sourceFileToken;
      else args.sourceResourceId = path;
      if (sourceReplacement?.sourceVersion) args.expectedSourceVersion = sourceReplacement.sourceVersion;
      if (operation === 'replace' && sourceReplacement) args.acknowledgeSourceImpact = acknowledgeSourceImpact;
    }
    const response = await controller.request('tm.protocolSet.' + operation, args);
    if (response.pendingApply) controller.patch({ notice: '协议集已保存，当前接收继续使用原配置，停止并重新启动接收后应用。' });
    else if (current.protocol?.resourceId === resourceId) await controller.refreshActiveProtocolSet(resourceId);
    await controller.refresh();
    close();
  }); };
  const removeProtocolSetSource = (sourceId: string) => controller.run('移除协议集来源', async () => {
    const resourceId = String(modal.resourceId ?? '');
    const current = controller.getSnapshot();
    if ((current.dirty && current.protocol?.resourceId === resourceId) ||
        (current.editor?.dirty && current.editor.protocol?.resourceId === resourceId)) throw new Error('请先保存或放弃此协议集的草稿。');
    const result = await controller.request('tm.protocolSet.remove', {
      resourceId, version: String(modal.version ?? ''), protocolSourceId: sourceId,
    });
    if (result.pendingApply) controller.patch({ notice: '来源已移除，正在接收的数据继续使用原配置，停止并重新启动接收后应用。' });
    else if (current.protocol?.resourceId === resourceId) await controller.refreshActiveProtocolSet(resourceId);
    await controller.refresh();
    close();
  });
  const activeSet = state.protocol?.setMetadata ?? state.protocol?.protocol;
  const packetSources = modal.protocol?.sources ?? activeSet?.sources ?? state.metadata?.sources ?? [];
  const ordinaryProtocols = state.resources.filter((resource: Definition) => resource.telemetryKind === 'protocol');
  const choosingImport = modal.kind === 'open' && modal.importResource;
  return <div className="vtm-modal-backdrop" onMouseDown={e => { if (e.target === e.currentTarget) close(); }}><section className={'vtm-modal ' + (['field', 'metadata', 'paste', 'replace-set-source', 'page-refs'].includes(modal.kind) ? 'wide' : choosingImport ? 'vtm-import-picker' : modal.kind === 'open' ? 'vtm-compact-dialog' : '') + (modal.kind === 'field' ? ' vtm-field-dialog' : '')} role="dialog" aria-modal="true" aria-label={title[modal.kind] ?? modal.kind}><header><strong>{title[modal.kind] ?? modal.kind}</strong><button aria-label="关闭对话框" onClick={close}>×</button></header><div className="vtm-modal-body">{state.error && <div role="alert" className="vtm-error">{state.error}</div>}
    {modal.kind === 'add-set-source' && <>
      <p>目标协议集　<strong>{modal.name || modal.resourceId}</strong></p>
      <label>遥测协议<select value={path} onChange={event => { setPath(event.target.value); setSourceFileToken(''); setSelectedSourceName(''); }}>
        <option value="">选择普通遥测协议</option>
        {ordinaryProtocols.map((resource: Definition) =>
          <option key={resource.resourceId} value={resource.resourceId} title={resource.file?.path}>{resource.telemetryName || resource.displayName || resource.name || resource.file?.name || resource.resourceId}</option>)}
      </select></label>
      <div className="vtm-toolbar"><button type="button" onClick={() => void pickAddSetSource()}>浏览…</button><span className="vtm-muted">{selectedSourceName || (ordinaryProtocols.length ? '只显示已识别的普通遥测 JSON。' : '当前型号尚未找到可用的普通遥测协议。')}</span></div>
    </>}
    {modal.kind === 'open' && !modal.importResource && <label className="vtm-inline-check">协议集<select aria-label="选择型号库协议集" value={protocolSourceId} disabled={listingSets} onChange={event=>setProtocolSourceId(event.target.value)}>
      <option value="">{listingSets ? '正在读取…' : '选择已登记的协议集'}</option>
      {protocolSets.map(resource=><option key={resource.resourceId} value={resource.resourceId}>{resource.displayName ?? resource.name}</option>)}
    </select></label>}
    {choosingImport && <div className="vtm-import-sources">
      <button type="button" disabled={!!state.busy} onClick={() => void controller.pickImportProtocol()}>选择协议文件</button>
      <button type="button" disabled={!!state.busy} onClick={() => void controller.pickImportProtocol(true)}>选择协议文件夹</button>
    </div>}
    {modal.kind === 'formula-preview' && <>
      <label>表达式<input value={formula} onChange={event => setFormula(event.target.value)}/></label>
      <label>变量 JSON<textarea rows={3} value={variables} onChange={event => setVariables(event.target.value)}/></label>
      {formulaResult && <output aria-live="polite">{formulaResult}</output>}
    </>}
    {['save-as', 'record', 'record-location', 'raw', 'library-copy'].includes(modal.kind) && <><Destination sources={sources} sourceId={sourceId} setSourceId={selectDestination} relativePath={relativePath} setRelativePath={path => {
      setRelativePath(path);
      setOverwrite(false);
    }} directoryOnly={group === 'record'} compact={modal.kind === 'save-as' || copyFile}/>{modal.kind === 'save-as' && <button className="vtm-pick-save" onClick={()=>void controller.run('选择保存位置',async()=>{
      const result=await controller.call('pick_save_protocol',{modelId:state.modelId,sourceId,filename:relativePath});
      if(result.status!=='OK')throw new Error(result.message??result.status);
      if(result.sourceId&&result.relativePath){setSourceId(result.sourceId);setRelativePath(result.relativePath);setOverwrite(false);}
    })}>选择保存位置…</button>}{group !== 'record' && !copyFile && <label className="vtm-inline-check"><input type="checkbox" checked={overwrite} onChange={e => setOverwrite(e.target.checked)}/>确认覆盖同名目标文件</label>}</>}
    {modal.kind === 'add-target-page' && <label>{targetPlot ? '绘图页面' : '遥测页面'}<select value={targetPageId} onChange={e => setTargetPageId(e.target.value)}>
      <option value="">{targetPages.length ? '选择目标页面' : '暂无可选页面'}</option>
      {!openFavorite && <option value="new">{targetPlot ? '新建临时绘图' : '新建临时页面'}</option>}
      {[true, false].map(saved => {
        const pages = targetPages.filter(page => page.saved === saved);
        return pages.length > 0 && <optgroup key={String(saved)} label={saved ? '常用页面' : '临时页面'}>
          {pages.map(page => <option key={page.id} value={page.id}>{page.name}</option>)}
        </optgroup>;
      })}
    </select></label>}
    {modal.kind === 'view-enum' && <table className="vtm-settings-table vtm-enum-view">
      <thead><tr><th scope="col">数值</th><th scope="col">含义</th></tr></thead>
      <tbody>{Object.entries(modal.definition?.enumMapping ?? {}).map(([raw, meaning]) =>
        <tr key={raw}><td>{raw}</td><td>{String(meaning ?? '')}</td></tr>)}</tbody>
    </table>}
    {modal.kind === 'rename-page' && <label>页面名称<input value={name} onChange={e=>setName(e.target.value)}/></label>}{modal.kind==='page-category'&&<label>分类<input value={pageCategory} onChange={e=>setPageCategory(e.target.value)} placeholder="如：温控 / 总线"/></label>}{modal.kind === 'page-refs' && <><div className="vtm-toolbar"><button onClick={()=>setPageReferences([...new Map([...pageReferences,...controller.selectedDefinitions().map(identity)].map(r=>[refKey(r),r])).values()])}>加入当前所选遥测</button><span>{pageReferences.length} 项</span></div><div className="vtm-page-references">{pageReferences.map((reference,index)=><div key={refKey(reference)}><span>{index+1}</span><strong>{reference.telemetryId}</strong><small>{reference.sourceId} / {reference.packetId}</small><button disabled={!index} onClick={()=>setPageReferences(value=>{const next=[...value];[next[index-1],next[index]]=[next[index],next[index-1]];return next;})}>上移</button><button disabled={index===pageReferences.length-1} onClick={()=>setPageReferences(value=>{const next=[...value];[next[index+1],next[index]]=[next[index],next[index+1]];return next;})}>下移</button><button onClick={()=>setPageReferences(value=>value.filter((_,i)=>i!==index))}>移除</button></div>)}</div></>}
    {modal.kind === 'field' && <FieldSettings value={field} onChange={setField} definitions={state.definitions} packets={state.metadata?.telemetryModel?.packets ?? []} focusField={modal.focusField}/>}
    {modal.kind==='packet-organize'&&<>
      {['create','rename'].includes(modal.action)&&<label>文件夹名称<input value={name} onChange={e=>setName(e.target.value)}/></label>}
      {modal.action==='move'&&<label>目标协议来源<select value={organizationTarget} onChange={e=>setOrganizationTarget(e.target.value)}><option value="">请选择</option>{currentProtocol?.sources?.filter((v:Definition)=>v.sourceId!==modal.protocolSourceId).map((v:Definition)=><option key={v.sourceId} value={v.sourceId}>{v.groupName??v.sourceId}</option>)}</select></label>}
      {modal.action==='assign'&&<label>目标文件夹<select value={organizationTarget} onChange={e=>setOrganizationTarget(e.target.value)}><option value="">未归组</option>{(state.packetOrganizations?.[JSON.stringify([state.protocol?.resourceId,modal.protocolSourceId??''])]?.folders??[]).map((f:Definition)=><option key={f.id} value={f.id}>{(()=>{const folders=state.packetOrganizations?.[JSON.stringify([state.protocol?.resourceId,modal.protocolSourceId??''])]?.folders??[];const parts=[f.name];let parent=f.parentId;while(parent){const entry=folders.find((v:Definition)=>v.id===parent);if(!entry)break;parts.unshift(entry.name);parent=entry.parentId;}return parts.join(' / ');})()}</option>)}</select></label>}
      {modal.action==='remove'&&<p>删除此文件夹及子文件夹？其中分包回到未归组，不删除协议或遥测。</p>}
      {modal.action==='move'&&<p>分包和所属遥测定义将转移到目标来源，显示页面引用同步更新。请先停止接收、记录和状态监视。</p>}
    </>}
    {modal.kind === 'move-packet' && <label>目标位置<select value={packetTarget} onChange={event=>setPacketTarget(Number(event.target.value))}>
      <option value={-1}>选择同来源的位置</option>
      {movePackets.map((packet,index)=><option key={packet.id} value={index}>{index+1} · {packet.name??packet.id}</option>)}
    </select></label>}
    {modal.kind === 'delete-page' && <p>删除{modal.page.saved ? '常用' : '临时'}{modal.page.layout?.kind === 'plot' ? '绘图' : '表页'}「{modal.page.name}」？</p>}
    {modal.kind === 'close-editor' && <p>关闭前可以保存协议。放弃修改会丢弃这次尚未保存的编辑。</p>}
    {['paste'].includes(modal.kind) && <><p className="vtm-muted">{modal.kind === 'metadata' ? 'telemetryModel 包含报文模板、分包条件、包级字节序、位序及路由。未显示的定义字段会完整保留。' : '粘贴遥测定义 JSON 数组；新定义在列表末尾加入，按照联动选项处理。'}</p><button type="button" onClick={() => void readDefinitionClipboard()}>读取系统剪贴板</button><textarea className="vtm-json" aria-label={modal.kind === 'metadata' ? '报文与分包配置 JSON' : '粘贴遥测定义 JSON'} value={json} onChange={e => setJson(e.target.value)}/></>}
    {modal.kind === 'metadata' && <><ProtocolSettings value={field} onChange={setField} definitions={state.definitions} packetIndex={settingsPacket} setPacketIndex={setSettingsPacket}/><details><summary>完整配置 JSON</summary><textarea className="vtm-json" aria-label="完整协议配置 JSON" value={JSON.stringify(field, null, 2)} onChange={e => { try { setField(JSON.parse(e.target.value)); } catch { setJson(e.target.value); } }}/></details></>}
    {modal.kind === 'set-source' && <><p>目标协议集　<strong>{modal.protocol?.protocolSetName || modal.name || modal.resourceId}</strong></p><button disabled={!!state.busy} onClick={() => controller.patch({ modal: { kind: 'add-set-source', resourceId: modal.resourceId, name: modal.protocol?.protocolSetName || modal.name } })}>添加协议来源…</button>{packetSources.length ? <ul className="vtm-set-source-list">{packetSources.map((source:Definition)=><li key={source.sourceId}><div><strong>{source.groupName || source.protocol?.protocolName || source.originalFilename || source.sourceId}</strong><small>{source.originalFilename || '来源协议'} · {source.telemetryCount ?? 0} 项</small></div><details className="vtm-source-actions"><summary>操作 ▾</summary><div className="vtm-dropdown"><button onClick={() => controller.patch({modal:{kind:'rename-set-source',resourceId:modal.resourceId,version:modal.version,protocolSourceId:source.sourceId,name:source.groupName,setName:modal.protocol?.protocolSetName||modal.name}})}>重命名…</button><button onClick={() => controller.patch({modal:{kind:'replace-set-source',resourceId:modal.resourceId,version:modal.version,protocolSourceId:source.sourceId,name:source.groupName,sourceName:source.groupName,setName:modal.protocol?.protocolSetName||modal.name}})}>替换来源…</button><button onClick={() => { close(); void controller.editRegisteredProtocol(String(modal.resourceId),String(source.sourceId)); }}>编辑来源</button><button onClick={() => void controller.openExport(modal.resourceId, source.sourceId)}>导出协议…</button><button onClick={() => { if (window.confirm('从协议集中移除此来源？原文件不会删除。')) void removeProtocolSetSource(String(source.sourceId)); }}>移除来源</button></div></details></li>)}</ul> : <p className="vtm-muted">此协议集尚无来源，可以直接添加第一份普通遥测协议。</p>}</>}
    {modal.kind === 'rename-set-source' && <><p>目标协议集　<strong>{modal.setName || modal.resourceId}</strong></p><label>来源名称<input value={name} onChange={e=>setName(e.target.value)}/></label></>}
    {modal.kind === 'replace-set-source' && <><p>目标协议集　<strong>{modal.setName || modal.resourceId}</strong></p><p>替换来源　<strong>{modal.sourceName || modal.protocolSourceId}</strong></p><label>普通遥测协议<select value={path} onChange={event=>{setPath(event.target.value);setSourceFileToken('');setSelectedSourceName('');setSourceReplacement(undefined);setAcknowledgeSourceImpact(false);}}><option value="">选择普通遥测协议</option>{ordinaryProtocols.map((resource:Definition)=><option key={resource.resourceId} value={resource.resourceId}>{resource.telemetryName || resource.name || resource.file?.name || resource.resourceId}</option>)}</select></label><div className="vtm-toolbar"><button type="button" onClick={()=>void pickAddSetSource()}>浏览普通协议…</button><span className="vtm-muted">{selectedSourceName}</span><button disabled={!path&&!sourceFileToken || !!state.busy} onClick={()=>void controller.run('比较协议来源',async()=>{const preview=await controller.previewSourceReplacement(String(modal.resourceId),protocolSourceId,path||undefined,sourceFileToken||undefined);setSourceReplacement(preview);setAcknowledgeSourceImpact(false);})}>预览替换影响</button></div>{sourceReplacement&&<section className="vtm-replacement-preview"><strong>替换影响 · {sourceReplacement.sourceName}</strong><p>新增 {sourceReplacement.added.length} 项　修改 {sourceReplacement.modified.length} 项　删除 {sourceReplacement.deleted.length} 项　重复 ID 冲突 {sourceReplacement.conflicts.length} 项</p><p>页面引用 {sourceReplacement.affectedReferences.length} 项；接收通道绑定 {sourceReplacement.receiverChannels.length} 个。来源 ID 会保留。</p>{sourceReplacement.conflicts.length>0&&<div className="vtm-error">存在重复遥测 ID，请核对后再继续。</div>}{sourceReplacement.affectedReferences.length>0&&<><p>受影响的页面引用</p><ul>{sourceReplacement.affectedReferences.slice(0,20).map((ref:Definition,index:number)=><li key={index}>{ref.page} · {ref.telemetryId}</li>)}</ul>{sourceReplacement.affectedReferences.length>20&&<p className="vtm-muted">另有 {sourceReplacement.affectedReferences.length-20} 项。</p>}</>}{sourceReplacement.receiverChannels.length>0&&<p>受影响的接收通道：{sourceReplacement.receiverChannels.join('、')}</p>}{(sourceReplacement.conflicts.length>0||sourceReplacement.affectedReferences.length>0||sourceReplacement.receiverChannels.length>0)&&<label><input type="checkbox" checked={acknowledgeSourceImpact} onChange={event=>setAcknowledgeSourceImpact(event.target.checked)}/>我已核对重复 ID、页面引用和接收通道</label>}</section>}</>}
    {modal.kind === 'issues' && <><p className="vtm-diagnostic-validity">{modal.result.valid
      ? Number(modal.result.warningTotal) > 0 ? '协议校验通过，存在提示信息。' : '协议校验通过。'
      : '存在未解决错误，修正后重新验证。'}</p>
      <IssuePanel issues={(result?.issues ?? modal.result.issues ?? []) as ProtocolIssue[]}
        severity={issueSeverity} query={issueQuery}
        errorTotal={Number(modal.result.errorTotal ?? 0)}
        warningTotal={Number(modal.result.warningTotal ?? 0)}
        issueTotal={Number(modal.result.issueTotal ?? 0)}
        matchedTotal={Number(modal.result.matchedIssueTotal ?? modal.result.issueTotal ?? (modal.result.issues ?? []).length)}
        offset={Number(modal.result.issueOffset ?? 0)}
        nextOffset={modal.result.nextIssueOffset}
        loading={state.busy === '筛选协议诊断'}
        onSeverity={value => { setIssueSeverity(value); void controller.validateIssuePage(value, issueQuery); }}
        onQuery={value => { setIssueQuery(value); void controller.validateIssuePage(issueSeverity, value); }}
        onNext={() => void controller.validateIssuePage(issueSeverity, issueQuery,
          Number(modal.result.nextIssueOffset ?? 0))}
        onLocate={(issue, edit) => controller.locateIssue(issue, edit)}/>

</>}

    {modal.kind === 'unsaved' && <p>当前协议草稿尚未保存。请保存或放弃后继续打开其他协议。</p>}
    {modal.kind === 'close-page' && <p>页面“{modal.page.name}”尚未保存。保存到当前型号后可从侧栏重新打开。</p>}
    {modal.kind === 'raw' && <><p>{modal.captureKind === 'rejected' ? '保存完整 UDP 数据报，失败切片和原因见通道诊断。' : '下一帧导出保存成功解码的内部报文。'}</p><button onClick={() => void controller.run('读取原始报文', async () => setResult(await controller.request('tm.source.raw')))}>查看最近 UDP 原始报文</button>{result && <pre className="vtm-diagnostics">{JSON.stringify(result, null, 2)}</pre>}</>}
  </div>{!choosingImport && <footer><button onClick={close}>{['issues', 'set-source', 'raw'].includes(modal.kind) ? '关闭' : '取消'}</button>
    {modal.kind === 'save-as' && <button className="vtm-confirm-action" disabled={!sourceId || !relativePath || state.busy !== ''} onClick={() => void saveProtocol()}>{state.editor?.isNew ? '创建并登记' : '保存'}</button>}
    {copyFile && <button className="vtm-confirm-action" disabled={!sourceId || !relativePath || !!state.busy} onClick={() => void copyProtocol()}>复制</button>}
    {['rename-page','page-category','page-refs'].includes(modal.kind) && <button className="vtm-confirm-action" disabled={modal.kind==='rename-page'&&!name.trim()} onClick={()=>void controller.updatePage(modal.page,modal.kind==='rename-page'?{name}:modal.kind==='page-category'?{layout:{...(modal.page.layout??{}),category:pageCategory.trim()||undefined}}:{references:pageReferences}).then(()=>{if(!controller.getSnapshot().error)controller.patch({modal:null});})}>应用页面修改</button>}
    {modal.kind === 'add-target-page' && <button className="vtm-confirm-action" disabled={!targetPageId || !!state.busy} onClick={() => {
      if (openFavorite) {
        controller.patch({ page: targetPageId, modal: null });
      } else if (targetPlot) {
        void (targetPageId === 'new' ? controller.addPlotPage('time', controller.selectedDefinitions().map(identity)) : controller.addSelectionToPlotPage(targetPageId));
      } else {
        void (targetPageId === 'new' ? controller.addPage(true) : controller.addSelectionToPage(targetPageId));
      }
    }}>{openFavorite ? '打开' : '加入'}</button>}

    {modal.kind === 'rename-set-source' && <button className="vtm-confirm-action" disabled={!protocolSourceId || !name.trim() || !!state.busy} onClick={() => void setOperation('rename')}>保存名称</button>}
    {modal.kind === 'replace-set-source' && sourceReplacement && <button className="vtm-confirm-action" disabled={!!state.busy || ((sourceReplacement.conflicts.length > 0 || sourceReplacement.affectedReferences.length > 0 || sourceReplacement.receiverChannels.length > 0) && !acknowledgeSourceImpact)} onClick={() => void setOperation('replace')}>确认替换来源</button>}
    {modal.kind === 'field' && <button className="vtm-confirm-action" onClick={() => { try { const definition = field; controller.operate({ kind: modal.insert ? 'insert' : 'replace', index: modal.index, definition }); close(); } catch (error) { controller.patch({ error: error instanceof Error ? error.message : String(error) }); } }}>应用修改</button>}
    {modal.kind === 'metadata' && <button className="vtm-confirm-action" onClick={() => { try { controller.metadata(field); close(); } catch { controller.patch({ error: '协议配置 JSON 无效。' }); } }}>应用配置草稿</button>}
    {modal.kind === 'paste' && <button onClick={() => { try { const definitions = JSON.parse(json); if (!Array.isArray(definitions)) throw new Error('需要遥测定义数组。'); definitions.forEach(definition => controller.operate({ kind: 'insert', index: controller.editorState().definitions.length, definition })); close(); } catch (error) { controller.patch({ error: error instanceof Error ? error.message : String(error) }); } }}>粘贴到末尾</button>}
    {modal.kind === 'unsaved' && <><button onClick={() => { controller.discard(); void controller.openNow(modal.resourceId); }}>放弃并继续</button><button className="vtm-confirm-action" onClick={() => void controller.run('保存并打开', async () => { await controller.save(); if (!controller.getSnapshot().dirty) await controller.openNow(modal.resourceId); })}>保存并继续</button></>}
    {modal.kind === 'add-set-source' && <button className="vtm-confirm-action" disabled={(!path && !sourceFileToken) || !modal.resourceId || !!state.busy}
      onClick={() => void controller.addProtocolToSet(modal.resourceId, path || undefined, sourceFileToken || undefined)}>添加到协议集</button>}
    {modal.kind === 'open' && !modal.importResource && <button className="vtm-confirm-action" disabled={!protocolSourceId || listingSets || !!state.busy} onClick={()=>void controller.loadProtocolSet(protocolSourceId)}>加载</button>}
    {modal.kind==='packet-organize'&&<button className="vtm-confirm-action" disabled={!!state.busy||modal.action==='move'&&!organizationTarget||['create','rename'].includes(modal.action)&&!name.trim()} onClick={()=>void controller.organizePacket({...modal,name,targetSourceId:organizationTarget,folderId:modal.action==='assign'?organizationTarget:modal.folderId})}>确定</button>}
    {modal.kind === 'move-packet' && <button className="vtm-confirm-action" disabled={packetTarget<0||!!state.busy} onClick={()=>void controller.movePacket(modal.protocolSourceId,modal.packetId,packetTarget)}>移动</button>}
    {modal.kind === 'delete-page' && <button onClick={()=>void controller.run('删除临时页面',async()=>{
      await controller.request('tm.page.remove',{pageId:modal.page.id,expectedRevision:modal.page.revision});
      await controller.refresh();
      controller.patch({modal:null,...(state.page===modal.page.id?{page:'live'}:{})});
    })}>删除页面</button>}
    {modal.kind === 'formula-preview' && <button disabled={!formula.trim() || !!state.busy} onClick={() => void controller.run('公式试算', async () => {
      setFormulaResult('');
      const result = await controller.request('tm.formula.preview', { expression: formula, variables: JSON.parse(variables) });
      setFormulaResult(JSON.stringify(result));
    })}>试算</button>}
    {modal.kind === 'close-editor' && <><button onClick={() => controller.discardEditor()}>放弃并关闭</button><button className="vtm-confirm-action" onClick={() => { if (state.editor?.importDraft) { void controller.confirmImport(); return; } void controller.save(); }}>{state.editor?.packetImport ? '加入协议草稿' : '保存并关闭'}</button></>}
    {modal.kind === 'close-page' && <><button onClick={() => void controller.closePage(modal.page, true)}>放弃并关闭</button><button className="vtm-confirm-action" onClick={() => void controller.savePage(modal.page).then(() => controller.patch({ page: 'live', modal: null }))}>保存并关闭</button></>}
    {modal.kind === 'record-location' && <button disabled={!sourceId} onClick={() => void controller.run('保存自动记录目录', async () => { await remember(); close(); })}>保存目录</button>}
    {modal.kind === 'record' && <button disabled={!sourceId} onClick={() => void controller.run('开始记录', async () => { const started=await controller.request('tm.recording.start', { saveTo }); await remember(); controller.patch({ notice: '数据记录已启动：'+String(started.recording?.path??started.recording?.raw?.path??''), modal: null }); })}>开始记录</button>}
    {modal.kind === 'raw' && modal.captureKind && <button onClick={() => void controller.run(modal.captureKind === 'rejected' ? '捕获下一条失败数据报' : '捕获下一帧解码报文', async () => { const rejected = modal.captureKind === 'rejected'; const result = await controller.request(rejected ? 'tm.source.captureNextRejected' : 'tm.source.captureNext', { configurationId: modal.configurationId, saveTo, overwrite }); await remember(); controller.patch({ status: { ...(state.status ?? {status:'OK'}), capture: { ...result, captureKind: modal.captureKind, configurationId: modal.configurationId } }, notice: rejected ? '已开始等待指定通道的下一条失败数据报。' : '已开始等待指定通道的下一帧解码报文。', modal: null }); })}>{modal.captureKind === 'rejected' ? '开始失败报文捕获' : '导出下一帧内部报文'}</button>}
    {modal.kind === 'raw' && !modal.captureKind && <button onClick={() => void controller.run('设置下一帧导出', async () => { await controller.request('tm.source.captureNext', { saveTo, overwrite }); await remember(); controller.patch({ notice: '等待下一帧成功解码的内部报文写入指定文件。', modal: null }); })}>导出下一帧内部报文</button>}
  </footer>}</section></div>;
}
function Destination({ sources, sourceId, setSourceId, relativePath, setRelativePath, directoryOnly = false, compact = false }: { sources: any[]; sourceId: string; setSourceId(value: string): void; relativePath: string; setRelativePath(value: string): void; directoryOnly?: boolean; compact?: boolean }) { return <div className="vtm-form-grid"><label>当前型号资料目录<select value={sourceId} onChange={e => setSourceId(e.target.value)}><option value="">{compact && !sources.some(s=>s.type==='directory') ? '请先在型号库登记遥测协议目录' : '请选择已登记目录'}</option>{sources.filter(s => s.type === 'directory').map(s => <option key={s.id} value={s.id}>{s.displayName ?? s.name ?? s.absolutePath ?? s.path}</option>)}</select></label><label>{directoryOnly?'记录子目录（可空）':'文件名 / 相对路径'}<input value={relativePath} onChange={e => setRelativePath(e.target.value)}/></label>{!compact && <p className="vtm-muted">{directoryOnly?'试验数据的默认录波子目录为 database。文件按记录会话自动命名。':'保存到所选资料目录下。原文件保持原位。'}</p>}</div>; }


function recordingLabel(value?:Definition) { const states=[value?.raw?.state,value?.typed?.state].filter(Boolean);if(states.includes('FAULT'))return '记录故障 · 请停止后处理';if(states.includes('DRAINING'))return '正在完成记录写入';return value?.active?'正在记录':'未记录'; }
