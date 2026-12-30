import { readRunSnapshot, needsStopReview } from './run-control.js';
import { ReviewDefinitions } from './telemetry-label.js';
import { validateInlineRules } from './process-rule-editor.js';
import { retainedPanel, usePanelVisible } from '../../vtsuite-library-ui/src/retained-panel.js';
import { watchCommandChanges } from '../../vtsuite-library-ui/src/command-notifications.js';
import { useSearchHighlight } from '../../vtsuite-library-ui/src/search-highlight.js';
import { ownedPanel } from '../../vtsuite-library-ui/src/panel-ownership.js';
import { createSearchMatcher } from '../../vtsuite-library/src/search/matcher.js';
import type { RouteRule } from '../../vtsuite-telecommand-ui/src/route-defaults.js';
import React, { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import type { Context } from '@deepseek-ai/cordis';
import type {} from '@deepseek-ai/dsh-api-remotes/client';
import type {} from '@deepseek-ai/dsh-client-ui-workspace/client';
import type { ISessions } from '@deepseek-ai/dsh-api-session-controller/client';
import type { MainPanelId } from '@deepseek-ai/dsh-client-ui-layout/client';
import type { PropsRenderFactories, PropsRenderSlots, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots';
import { NativeAgentPane } from '../../vtsuite-library-ui/src/agent.js';
import { WorkbenchHeader } from '../../vtsuite-library-ui/src/workbench-header.js';
import { FeatureMark } from '../../vtsuite-library-ui/src/icons.js';
import { createVerdictAlertTracker, runIndicator } from './verdict-alert.js';
import { FloatingMessage, FloatingMessages } from '../../vtsuite-library-ui/src/floating-messages.js';
import { uiResourceId } from '../../vtsuite-library-ui/src/remote.js';
import type { VTSuiteWorkbench } from '../../vtsuite-library-ui/src/workbench.js';
import { BinLinks } from './bin-links.js';
import { binReferences, useBinDiagnostics } from './bin-diagnostics.js';
import { Authoring } from './authoring.js';
import { TelemetrySearch } from './telemetry-combo.js';
import { SpecGroups } from './spec-groups.js';
import { useSpecMenu } from './spec-menu.js';
import { Dialog, downloadRecord, Empty } from './components.js';
import type { TcRead } from './command-fields.js';
import type { CriterionValidator } from './step-editor.js';
import { bindTestingAgent } from './agent-context.js';
import { TestingController, isPublished, explorerVersion, type CommandDestination, type CommandTransfer } from './controller.js';
import { ImportDialog } from './imports.js';
import { validateEnd } from './end-strategy.js';
import { LaunchDialog, startQueuedItem, type LaunchMeta } from './launch.js';
import { asJson, statusLabels, isLive, publicationCommands, publicRef, type Json, type Phase, type Publication, type QueueItem, type Run } from './model.js';
import { Review, type LaunchMode } from './review.js';
import { RunExplorer } from './run-explorer.js';
import { saveRunMeta, type RunPurpose } from './run-meta.js';
import { MonitorController } from '../../vtsuite-monitoring/src/controller.js';
import { IndependentMonitor } from './independent-monitor.js';
import { readMonitorReport } from '../../vtsuite-monitoring/src/report-items.js';
import { ReportController } from './report-controller.js';
import { ProcessArchive } from './process-history.js';
import type { RenderReportPlot } from '../../vtsuite-library-ui/src/report-types.js';
import { ReportPreview } from './report-preview.js';
import workbenchStyles from '../../vtsuite-library-ui/src/vt-workbench.css';
import reportStyles from './report-preview.css';
import rulePickerStyles from './monitor-rule-picker.css';
import { Running } from './running.js';
import phaseStyles from './phase-outline.css';
import desktopEditor from './desktop-editor.css';
import commandAuthoring from './command-authoring.css';
import styles from './styles.css';
import editorStyles from './focus-editor.css';
import stepConfigStyles from './step-config.css';
import stepMenuStyles from './step-context-menu.css';
import resourceStyles from './resource-focus.css';
import drawerStyles from './command-drawer.css';
import comboStyles from './command-combo.css';
import { authoringSelection, processRuleBrowser } from './authoring-selection.js';
import launchStyles from './launch.css';
import runningStyles from './running.css';
import groupStyles from './author-groups.css';
import processStyles from './process-monitor.css';
import reviewStyles from './review.css';
import reviewCompact from './review-compact.css';
import { activeCommandSource, currentProtocols } from './command-options.js';
import { useCommandFiles } from './command-shelf.js';

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface SlotMap {
    'vtsuite.testing-agent': { kind: 'single'; scope: 'session' };
    'vtsuite.testing-run-agent': { kind: 'single'; scope: 'session' };
  }
}
declare module '../../vtsuite-library-ui/src/workbench.js' {
  interface VTSuiteWorkbench {
    testing?: {
      addTelemetry(definitions: Json[]): boolean | void;
      addCommand(payload: Json): void;
      commandDestination(): CommandDestination | Promise<CommandDestination>;
      addCommands(payloads: Json[], expected?: CommandDestination): CommandTransfer | Promise<CommandTransfer>;
    };
  }
}

const noSelection = () => () => {};
const PANEL = 'vtsuite-testing' as MainPanelId;
const MONITOR_PANEL = 'vtsuite-testing-run' as MainPanelId;
const phases: [Phase, string][] = [['author', '编制'], ['review', '审核固化']];
type PanelProps = PropsRuntime<'main'> & PropsRenderSlots<'vtsuite.testing-agent'>;
type MonitorPanelProps = PropsRuntime<'main'> & PropsRenderSlots<'vtsuite.testing-run-agent'>;
type Remote = {
  request(modelId: string, method: string, args: Json): Promise<unknown>;
  approvePublication(modelId: string, args: Json): Promise<unknown>;
  startExecution(modelId: string, args: Json): Promise<unknown>;
  confirmStep(modelId: string, args: Json): Promise<unknown>;
};
type MonitorModalState = { kind: 'launch'; mode: LaunchMode; publication: Publication; item?: QueueItem; selectedSteps?: string[]; parentRunId?: string; runPurpose?: RunPurpose };
type ModalState =
  | { kind: 'bins' }
  | { kind: 'import' }
  | { kind: 'remove' }
  | MonitorModalState;

function getResult(response: unknown) {
  const envelope = asJson(response);
  if (envelope.ok === false) throw new Error(String(asJson(envelope.error).message ?? '测试服务请求失败。'));
  const result = envelope.ok === true ? asJson(envelope.value) : envelope;
  if (!Object.keys(result).length || (typeof result.status === 'string' && !['OK', 'REVIEW_REQUIRED', 'PARTIAL_RESULT'].includes(result.status))) {
    throw new Error(String(result.message ?? asJson(result.error).message ?? result.status ?? '测试服务没有返回结果。'));
  }
  return result;
}
export function mountTesting(ctx: Context) {
  const workbench: VTSuiteWorkbench = ctx.vtsuiteWorkbench;
  const { library, EventLog } = workbench;
  // The author list shares the explorer slot. Keep its visibility local to this panel.
  const setListHidden = (hidden: boolean) => {
    if (!!library.getSnapshot().authorListHidden !== hidden) library.patch({ authorListHidden: hidden });
  };
  const expandList = () => ctx.layout.toggleSidebar();
  const links = workbench.links ?? workbench;
  const remote = (ctx.remote as unknown as { vtsuiteTesting: Remote }).vtsuiteTesting;
  const rpcArgs = (args: Json) => JSON.parse(JSON.stringify(args)) as Json;
  const validateProfile = async (modelId: string, profile: Json) => {
    const monitoring = ctx.get('remote.vtsuiteMonitoring') as { request(operation: string, args: Json): Promise<unknown> } | undefined;
    if (!monitoring) throw new Error('判读服务尚未就绪。');
    const result = getResult(await monitoring.request('validate', rpcArgs({ modelId, profile })));
    if (!result.validation) throw new Error('未收到判读规则校验结果。');
    const validation = asJson(result.validation);
    const errors = validation.errors;
    if (Array.isArray(errors) && errors.length) throw new Error(errors.join('\n'));
    if (validation.status === 'ERROR') throw new Error('过程判读规则未通过校验，请核对遥测和判据。');
  };
  const requireOwner = (id: string) => {
    if (!library.isPanelOwner(PANEL) || library.getSnapshot().selectedId !== id) throw new Error('测试窗口已暂停或型号已变化。');
  };
  const c = new TestingController(async (id, method, args) => {
    requireOwner(id);
    return getResult(await remote.request(id, method, rpcArgs(args)));
  }, async (id, method, args) => {
    requireOwner(id);
    return getResult(await remote[method](id, rpcArgs(args)));
  },
    (id, snapshot) => validateInlineRules(snapshot, profile => validateProfile(id, profile)));
  const select = () => library.windows.config ? library.showOwnedPanel(PANEL) : ctx.layout.selectPanel(PANEL);
  const selectMonitor = () => library.windows.config ? library.showOwnedPanel(MONITOR_PANEL) : ctx.layout.selectPanel(MONITOR_PANEL);
  const renderPlot: RenderReportPlot = (run, item) => {
    if (!workbench.renderReportPlot) throw new Error('历史查询服务尚未就绪。');
    return workbench.renderReportPlot(run,item);
  };
  const reports = new ReportController({
    call: id => c.call(id), show: selectMonitor,
    notify: (id, message, error) => c.patch(error ? {error:message} : {notice:message}, id),
    renderPlot,
  });
  let monitorModalState: MonitorModalState | undefined;
  const monitorModalListeners = new Set<() => void>();
  const setMonitorModal = (next: MonitorModalState | undefined) => {
    monitorModalState = next;
    for (const listener of monitorModalListeners) listener();
  };
  const subscribeMonitorModal = (listener: () => void) => {
    monitorModalListeners.add(listener);
    return () => { monitorModalListeners.delete(listener); };
  };
  const getMonitorModal = () => monitorModalState;
  let launchOpen = false;
  const alertTracker = createVerdictAlertTracker();
  const notifyFailures = (modelId: string, runs: Run[]) => {
    const alert = alertTracker.collect(modelId, runs);
    if (alert) void library.call('system_alert', alert).catch(() => {});
  };
  ctx.effect(() => {
    const style = document.createElement('style'); style.dataset.pluginCss = '@vtsuite/testing-ui'; style.textContent = workbenchStyles + '\n' + styles + '\n' + reviewStyles + '\n' + reviewCompact + '\n' + rulePickerStyles + '\n' + reportStyles + '\n' + runningStyles + '\n' + groupStyles + '\n' + processStyles + '\n' + launchStyles + '\n' + editorStyles + '\n' + stepConfigStyles + '\n' + stepMenuStyles + '\n' + resourceStyles + '\n' + drawerStyles + '\n' + comboStyles + '\n' + phaseStyles + '\n' + desktopEditor + '\n' + commandAuthoring;
    document.head.append(style);
    const guard = () => {
      if (!library.isPanelOwner(PANEL)) return;
      const { dirty, busy, liveRuns, stops } = c.getSnapshot();
      if ([...stops.getSnapshot().values()].some(needsStopReview)) return '停止结果未知，请在运行监视中核对发令记录并确认。';
      if (stops.getSnapshot().size) return '停止请求尚未完成，请等待运行结束。';
      if (dirty) return '请先保存或放弃测试细则草稿。';
      if (busy || launchOpen || monitorModalState?.kind === 'launch') return '请先完成当前测试操作。';
      if (reports.get().runs) return '请先完成测试报告编辑。';
      if (liveRuns.some(run => isLive(run.status))) return '测试正在运行，请在运行监视中确认结束后再切换。';
    };
    const unregister = library.registerPanelGuard(PANEL, guard);
    let lastDirectoryRevision = library.getSnapshot().directoryRevision;
    const sync = () => {
      if (!library.isPanelOwner(PANEL)) {
        if (library.windows.config || library.windows.closed) { reports.suspend(); return; }
        reports.select('');
        if (!library.windows.config && c.getSnapshot().modelId) {
          setMonitorModal(undefined);
          c.releaseWindow();
        }
        return;
      }
      const snapshot = library.getSnapshot();
      const modelId = snapshot.selectedId;
      const switched = modelId !== c.getSnapshot().modelId;
      if (switched) setMonitorModal(undefined);
      c.selectModel(modelId);
      reports.select(modelId);
      if (snapshot.directoryRevision !== lastDirectoryRevision) {
        lastDirectoryRevision = snapshot.directoryRevision;
        if (modelId && !switched) {
          void c.list(modelId).catch(error => c.patch({ error: error instanceof Error ? error.message : String(error) }, modelId));
        }
      }
    };
    const off = library.subscribe(sync); sync();
    let wasVisible = false;
    const panelChanged = () => {
      const visible = ctx.layout.panelInfo.getSnapshot().activePanelId === PANEL;
      if (visible === wasVisible) return;
      wasVisible = visible;
      if (visible && !c.getSnapshot().authorEntry && library.isPanelOwner(PANEL)) {
        setListHidden(false);
        if (library.getSnapshot().sidebarCollapsed) expandList();
      }
    };
    const offPanel = ctx.layout.panelInfo.subscribe(panelChanged);
    panelChanged();
    // The run workspace may unmount while the test continues on the host.
    let checkingRun = false;
    const watchRun = setInterval(async () => {
      const { modelId, liveRuns, stops } = c.getSnapshot();
      if (!(library.isPanelOwner(MONITOR_PANEL) || library.isPanelOwner(PANEL)) || checkingRun ||
          !reports.needsFallback(modelId, !!stops.getSnapshot().size || liveRuns.some(run => isLive(run.status)))) return;
      const observed = stops.getSnapshot();
      checkingRun = true;
      try {
        const result = await reports.readSummary(modelId);
        if (c.getSnapshot().modelId === modelId && c.getSnapshot().stops === stops && stops.getSnapshot() === observed
            && c.getSnapshot().liveRuns === liveRuns && (library.isPanelOwner(MONITOR_PANEL) || library.isPanelOwner(PANEL))) {
          const { runs, complete } = readRunSnapshot(result);
          const nextRuns = stops.reconcile(runs, complete);
          c.patch({ liveRuns: nextRuns }, modelId);
          notifyFailures(modelId, nextRuns);
        }
      } catch { /* A failed read cannot establish that the run has stopped. */ }
      finally { checkingRun = false; }
    }, 2000);
    const previous = workbench.testing;
    const previousReports = workbench.report;
    library.windows.recovery = reports.recoveryText;
    workbench.report = reports;
    const previousMonitorReport = workbench.monitoringReport;
    // Read the archive here. Only the model/profile/session intent crosses windows.
    const monitorReport: NonNullable<VTSuiteWorkbench['monitoringReport']> = async (modelId, profileId, sessionId, automatic) => {
      const origin = library.windowContext();
      const check = () => {
        const now = library.windowContext();
        if (origin.backendInstanceId !== now.backendInstanceId || origin.modelRevision !== now.modelRevision ||
            !library.isPanelOwner(PANEL) || library.getSnapshot().selectedId !== modelId)
          throw new Error('报告窗口或型号已变化。');
        if (!automatic && reports.get().runs) throw new Error('请先完成当前报告编辑。');
      };
      check();
      if (automatic && reports.policy() !== 'auto') return;
      const monitoring = ctx.get('remote.vtsuiteMonitoring') as {request(operation:string, args:Json):Promise<unknown>} | undefined;
      if (!monitoring) throw new Error('判读服务尚未就绪。');
      const run = await readMonitorReport({
        getSnapshot: () => ({ modelId: library.getSnapshot().selectedId }),
        request: async (op, args) => {
          check();
          return getResult(await monitoring.request(op, rpcArgs({...args, modelId})));
        },
      }, modelId, profileId, sessionId);
      await library.checkWindowOwner(PANEL, modelId);
      check();
      reports.open([run], automatic);
    };
    if (!workbench.disabled?.has('vtsuite-monitoring')) workbench.monitoringReport = monitorReport;
    const actions = {
      addTelemetry: (definitions: Json[]) => { if (!c.addTelemetry(definitions)) return false; select(); return true; },
      addCommand: (payload: Json) => { if (c.addCommand(payload)) select(); },
      commandDestination: () => c.commandDestination(),
      addCommands: (payloads: Json[]) => {
        const result = c.addCommands(payloads);
        if (result.ok) select();
        return result;
      },
    };
    workbench.testing = actions;
    const warnUnsaved = (event: BeforeUnloadEvent) => { if (guard()) { event.preventDefault(); event.returnValue = ''; } };
    window.addEventListener('beforeunload', warnUnsaved);
    return () => {
      offPanel(); off(); unregister(); clearInterval(watchRun); style.remove(); window.removeEventListener('beforeunload', warnUnsaved);
      if (library.windows.recovery === reports.recoveryText) library.windows.recovery = undefined;
      reports.dispose();
      if (workbench.monitoringReport === monitorReport) workbench.monitoringReport = previousMonitorReport;
      if (workbench.report === reports) workbench.report = previousReports;
      if (workbench.testing === actions) workbench.testing = previous;
    };
  });

  const exportDelivery = (pub: Publication) => void c.exportDelivery(pub, () => {
    const desktop = (globalThis as unknown as { __DSH_DIRECTORY_PICKER__?: { pick(): Promise<string | null> } }).__DSH_DIRECTORY_PICKER__;
    return desktop ? desktop.pick() : ctx.uiWorkspace.pickDirectory();
  });

  function Explorer() {
    const state = useSyncExternalStore(c.subscribe, c.getSnapshot);
    const create = (folder?: string) => { c.newDraft(folder); select(); };
    const menu = useSpecMenu(c, state, create, exportDelivery);
    const [query, setQuery] = useState('');
    const [creatingFolder, setCreatingFolder] = useState(false);
    const [newFolderName, setNewFolderName] = useState('');
    const [queueFolderTarget, setQueueFolderTarget] = useState<string>();
    const [batchSendCommands, setBatchSendCommands] = useState(true);
    const [batchEndMode, setBatchEndMode] = useState<'SPEC' | 'IMMEDIATE' | 'FIXED_DURATION' | 'MANUAL'>('SPEC');
    const [batchEndSeconds, setBatchEndSeconds] = useState(60);
    useEffect(() => { setQuery(''); setCreatingFolder(false); }, [state.modelId]);
    const highlight = useSearchHighlight(query);
    const matches = createSearchMatcher(query);
    const drafts = state.listed.map(item => ({
      item, ...explorerVersion(item, state.catalogPublications, state.draft?.specification_id === item.specification_id && state.dirty),
    })).filter(({item, revision, status}) => matches([item.name || '未命名细则', item.specification_id, item.folder || '',
      revision ? '第' + revision + '版' : '', status, statusLabels[status]]));
    const released = Array.from(new Map(state.catalogPublications.slice().sort((a, b) => a.publication_revision - b.publication_revision)
      .filter(item => !state.listed.some(draft => draft.specification_id === item.specification_id)).map(item => [item.specification_id, item])).values())
      .filter(item => matches([item.name || '未命名细则', item.specification_id, '第' + item.publication_revision + '版', 'APPROVED', statusLabels.APPROVED]));
    const allFolders = Array.from(new Set([...state.folders, ...drafts.map(d => d.item.folder || '').filter(Boolean)])).sort((a, b) => a.localeCompare(b, 'zh-CN'));
    return <nav className="vt-test-explorer" aria-label="测试细则资源" onContextMenu={event => menu.open(event)}>
      <div className="vt-test-explorer-head">
        <strong>测试细则</strong>
        <span style={{ display: 'inline-flex', gap: 4 }}>
          <button className="vt-test-icon" title="新建分类" aria-label="新建分类" disabled={!state.modelId || state.busy}
            onClick={() => { setCreatingFolder(v => !v); setNewFolderName(''); }}>📁</button>
          <button className="vt-test-icon" title="新建细则" aria-label="新建细则" disabled={!state.modelId || state.busy}
            onClick={() => create()}>＋</button>
        </span>
      </div>
      {creatingFolder && <div style={{ display: 'flex', gap: 4, padding: '4px 6px' }}>
        <input value={newFolderName} placeholder="输入分类名称（支持 A/B）" style={{ flex: 1, minWidth: 0 }} autoFocus
          onChange={e => setNewFolderName(e.target.value)}
          onKeyDown={e => {
            if (e.key === 'Enter' && newFolderName.trim()) {
              const name = newFolderName.trim();
              setCreatingFolder(false);
              void c.createFolder(name);
            } else if (e.key === 'Escape') setCreatingFolder(false);
          }}/>
        <button type="button" disabled={!newFolderName.trim() || state.busy} onClick={() => {
          const name = newFolderName.trim();
          setCreatingFolder(false);
          void c.createFolder(name);
        }}>创建</button>
      </div>}
      <input className="vt-test-spec-search" type="search" aria-label="搜索测试细则" placeholder="搜索名称、分类、版本或状态" title="多个关键词用空格分隔"
        value={query} onChange={e => setQuery(e.target.value)}/>
      <SpecGroups key={JSON.stringify([state.modelId, query])} state={state} controller={c}
        drafts={drafts} folders={allFolders} released={released}
        openMenu={menu.open} highlight={highlight} create={create} queue={setQueueFolderTarget} activate={select}/>
      {!drafts.length && !released.length && !allFolders.length && <small className="vt-test-explorer-empty">{query.trim() ? '没有匹配的细则' : state.modelId ? '暂无已保存的细则' : '请先选择型号'}</small>}
      {queueFolderTarget !== undefined && <Dialog title={`整组加入队列 · ${queueFolderTarget}`} close={() => setQueueFolderTarget(undefined)} actions={<>
        <button disabled={state.busy} onClick={() => setQueueFolderTarget(undefined)}>取消</button><span className="vt-test-spacer"/>
        <button className="vt-test-primary" disabled={state.busy} onClick={() => {
          const target = queueFolderTarget;
          setQueueFolderTarget(undefined);
          void c.queueFolder(target, {
            sendCommands: batchSendCommands,
            endStrategy: batchEndMode === 'SPEC' ? undefined : batchEndMode === 'FIXED_DURATION' ? { mode: 'FIXED_DURATION', durationSeconds: batchEndSeconds } : { mode: batchEndMode },
          });
        }}>批量加入队列</button>
      </>}>
        <p>将分类「{queueFolderTarget}」下所有已发布细则按名称顺序加入测试队列：</p>
        <label className="vt-test-check">
          <input type="checkbox" checked={batchSendCommands} onChange={e => setBatchSendCommands(e.target.checked)}/>
          由本机发送指令{!batchSendCommands && <small style={{ marginLeft: 6, opacity: 0.75 }}>（零发令只判读）</small>}
        </label>
        <label className="vt-test-field" style={{ marginTop: 8 }}>
          <span>结束方式</span>
          <select value={batchEndMode} onChange={e => setBatchEndMode(e.target.value as typeof batchEndMode)}>
            <option value="SPEC">按各细则发布版设置</option>
            <option value="IMMEDIATE">步骤完成即结束</option>
            <option value="FIXED_DURATION">继续监视固定时长</option>
            <option value="MANUAL">保持监视直到人工结束</option>
          </select>
        </label>
        {batchEndMode === 'FIXED_DURATION' && <label className="vt-test-field" style={{ marginTop: 6 }}>
          <span>继续监视时长（秒）</span>
          <input type="number" min={1} value={batchEndSeconds} onChange={e => setBatchEndSeconds(Math.max(1, Number(e.target.value) || 60))}/>
        </label>}
      </Dialog>}
      {menu.popup}
    </nav>;
  }

  function Workspace(props: PanelProps) {
    const visible = usePanelVisible();
    const state = useSyncExternalStore(c.subscribe, c.getSnapshot);
    const pending = useSyncExternalStore(state.stops.subscribe, state.stops.getSnapshot);
    const shared = useSyncExternalStore(library.subscribe, library.getSnapshot);
    const [agentOpen, setAgentOpen] = useState(false);
    const [eventsCollapsed, setEventsCollapsed] = useState(true);
    const [modal, setModal] = useState<ModalState>();
    useEffect(() => {
      launchOpen = modal?.kind === 'launch';
      return () => { launchOpen = false; };
    }, [modal]);
    const [importGuard, setImportGuard] = useState(false);
    const modelId = state.modelId;
    const model = shared.models.find(item => item.id === modelId);
    const attachContext = useMemo(() => (sessionId: string) => bindTestingAgent(c, modelId, sessionId), [modelId]);
    const call = useMemo(() => c.call(modelId), [modelId]);
    const validateCriterion = useMemo<CriterionValidator>(() => criterion => call('test.spec.validateCriterion', { criterion }), [call]);
    const loadMonitoringProfiles = useMemo(() => async () => {
      const monitoring = ctx.get('remote.vtsuiteMonitoring') as { request(operation: string, args: Json): Promise<unknown> } | undefined;
      if (!monitoring) throw new Error('判读服务尚未就绪。');
      const result = getResult(await monitoring.request('list', { modelId }));
      return Array.isArray(result.profiles) ? result.profiles.map(asJson) : [];
    }, [modelId]);
    const readCommand = useMemo<TcRead>(() => async (method, args, signal) => {
      const tc = ctx.get('remote.vtsuiteTc') as { request(operation: string, args: Json, signal?: AbortSignal): Promise<unknown> } | undefined;
      if (!tc) throw new Error('遥控界面服务未启用。');
      if (method === 'parameter_table') return getResult(await tc.request('parameter_table', rpcArgs({ ...args, modelId, action: 'search' }), signal));
      return getResult(await tc.request('api', rpcArgs({ ...args, modelId, method }), signal));
    }, [modelId]);
    useEffect(() => { setModal(undefined); setImportGuard(false); }, [modelId]);
    const sources = shared.sources.filter(item => item.modelId === modelId && item.exists);
    const files = sources.filter(item => item.type === 'file');
    const choices = files.map(item => ({ id: uiResourceId(item.sourceId), label: item.displayName || item.absolutePath.split(/[\\/]/).at(-1) || item.absolutePath, item }));
    const editing = !!state.authorEntry && !!state.draft && state.phase === 'author';
    const browsing = !editing && state.phase !== 'review';
    const active = !!modelId && !!state.draft && !browsing;
    const owner = library.isPanelOwner('vtsuite-telecommand');
    const tc = owner ? workbench.telecommandSelection : undefined;
    const commandSource = useSyncExternalStore(tc?.subscribe ?? noSelection, () => activeCommandSource(tc, modelId));
    const workset = useSyncExternalStore(tc?.subscribe ?? noSelection, () => {
      const current = tc?.getSnapshot();
      return current?.modelId === modelId ? current.catalogRevision ?? commandSource : '';
    });
    const [remote, setRemote] = useState({ protocol: 0, bins: 0, routes: 0 });
    const activeId = commandSource && JSON.parse(commandSource)[0];
    useEffect(() => {
      if (!modelId) return;
      return watchCommandChanges(modelId, kind => {
        if (kind === 'firmware') return;
        // Closing a local protocol clears the UI before its saved selection is cleared.
        // Re-read once that write finishes. Local BIN edits already have a revision.
        if (!owner || kind === 'routes' || (kind === 'protocol' && !activeId)) setRemote(last => ({ ...last, [kind]: last[kind] + 1 }));
      });
    }, [modelId, owner, activeId]);
    const hasBinLinks=useMemo(()=>editing&&!!state.draft&&binReferences(state.draft.steps).length>0,[editing,state.draft]);
    const options = useCommandFiles(readCommand, active || modal?.kind==='import', shared.directoryRevision,
      JSON.stringify([owner, workset, remote.bins, shared.directoryRevision]));
    // A detached panel or a fresh session may not have mounted the TC UI.
    // Read only the saved selection. Never pick a historical file by list order.
    const [saved, setSaved] = useState<{ key: string; id: string }>();
    const selectionKey = JSON.stringify([modelId, owner, remote.protocol, commandSource, options.version, shared.directoryRevision]);
    useEffect(() => {
      if (!active || activeId || !library.isPanelOwner(PANEL)) return;
      const request = new AbortController();
      const service = ctx.get('remote.vtsuiteTc') as { request(operation: string, args: Json, signal?: AbortSignal): Promise<unknown> } | undefined;
      if (service) void service.request('protocol_selection', rpcArgs({ action: 'read', reader: PANEL,
        modelId, windowContext: library.windowContext() }), request.signal).then(result => {
          if (request.signal.aborted) return;
          const id = getResult(result).resourceId;
          setSaved({ key: selectionKey, id: typeof id === 'string' ? id : '' });
        }).catch(() => { if (!request.signal.aborted) setSaved({ key: selectionKey, id: '' }); });
      return () => request.abort();
    }, [active, activeId, modelId, selectionKey]);
    const source = activeId ? commandSource : saved?.key === selectionKey && saved.id ? JSON.stringify([saved.id]) : '';
    const loadedProtocols = useMemo(() => currentProtocols(source, options.protocols), [source, options.protocols]);
    const fileRevision = useMemo(() => [source, options.bins, options.version], [source, options.bins, options.version]);
    // A rule can override the route recommended by the node. Publish the two
    // lists together, and never use the previous model or revision during reload.
    const routeKey = JSON.stringify([modelId, options.version, remote.routes, shared.communicationRevisionByModel?.[modelId]]);
    const [assignments, setAssignments] = useState<{ key: string; rows?: Json[]; rules?: RouteRule[]; error?: string }>();
    useEffect(() => {
      if (!active) return;
      const request = new AbortController();
      void Promise.all([readCommand('tc.interface.list', {}, request.signal),
        library.call('communication.routeDefaults.get', { modelId })]).then(([result, defaults]) => {
        if (request.signal.aborted) return;
        if (!Array.isArray(result.interfaces) || !Array.isArray(defaults.rules)) throw new Error('接口或指令分组配置无效。');
        const rows = result.interfaces.map(row => asJson(asJson(row).configuration));
        setAssignments({ key: routeKey, rows, rules: defaults.rules as RouteRule[] });
      }).catch(error => {
        if (!request.signal.aborted) setAssignments({ key: routeKey, error: error instanceof Error ? error.message : String(error) });
      });
      return () => request.abort();
    }, [active, modelId, readCommand, routeKey]);
    const currentRoutes = assignments?.key === routeKey ? assignments : undefined;
    const binDiagnostics = useBinDiagnostics({
      draft: state.draft, publication: state.publication, preflight: state.preflight, readCommand,
      latestRevision: state.publications[0]?.publication_revision,
      revision: JSON.stringify([modelId, workset, remote.bins, shared.directoryRevision, options.version]),
      active: visible && !!modelId && !modal, bins: options.bins, loadingBins: options.loadingBins, call,
    });
    const shown = state.publication;
    useEffect(() => {
      if (!visible || editing || modal || !shown || !binDiagnostics.fileStamp || state.busy ||
          !publicationCommands(shown.frozen_steps ?? []).some(cmd => asJson(cmd.dependency).bin_resource_id)) return;
      let stopped = false;
      void call<{ publication: Publication }>('test.publish.get', { ...publicRef(shown), viewOnly: true }).then(({ publication }) => {
        if (!stopped && c.getSnapshot().publication === shown && (publication.snapshot_sha256 !== shown.snapshot_sha256 ||
            publication.source_error !== shown.source_error)) c.patch({ publication });
      }).catch(e => {
        if (!stopped && c.getSnapshot().publication === shown) c.patch({ error: '关联 BIN 同步失败。' + c.message(e) });
      });
      return () => { stopped = true; };
    }, [shown, visible, editing, modal, call, workset, remote.bins, binDiagnostics.fileStamp, state.busy]);
    const resources = {
      interfaces: currentRoutes?.rows, routeRules: currentRoutes?.rules,
      routeError: currentRoutes?.error, loadingRoutes: active && !currentRoutes,
      readCommand, validateCriterion, fileRevision,
      binDiagnostics,
      refreshFiles: () => { options.refreshFiles(); binDiagnostics.refresh(); },
      protocolRevision: JSON.stringify([source, remote.protocol, options.version]),
      fileError: loadedProtocols.length ? undefined : options.protocolError, loadingFiles: options.loadingProtocols,
      loadingBins: options.loadingBins, binError: options.binError, loadedProtocols,
      protocols: options.protocols, bins: options.bins,
      firmware: choices.filter(item => /\.(elf|out)$/i.test(item.item.absolutePath)),
      specifications: Array.from(new Map(state.catalogPublications.filter(item => item.specification_id !== state.draft?.specification_id)
        .map(item => [item.specification_id, { id: item.specification_id, label: String(item.name || '未命名细则') }])).values()),
    };
    const spreadsheets = choices.filter(item => /\.xlsx?$/i.test(item.item.absolutePath));
    const directories = sources.filter(item => item.type === 'directory').map(item => ({ id: item.sourceId, label: item.displayName }));
    const telemetry = links.telemetrySelection;
    const definitions = useSyncExternalStore(telemetry?.subscribe ?? noSelection, () => telemetry?.definitions(modelId)) ?? [];
    const browse = (complete: (rows: Json[]) => void, limit = 30, title = '正在选择遥测') => {
      if (!telemetry || (!telemetry.remote && !definitions.length)) {
        c.patch({ error: '请先在遥测显示中加载协议。' });
        return;
      }
      // Switching back to the current editor must preserve its phase, end condition and active row.
      const request = authoringSelection(state, c.getSnapshot, complete, select, limit, title);
      const error = telemetry.browse(request);
      if (error) c.patch({ error });
    };
    const close = () => setModal(undefined);
    const showImport = () => c.beforeImport(() => {
      const draft=state.draft;
      const blank=draft && !draft.revision && !draft.name && !draft.steps.length && !draft.phases?.length
        && !draft.monitoring_snapshot && !draft.end_strategy && draft.version==='1.0';
      if (state.dirty && !blank) setImportGuard(true); else setModal({ kind: 'import' });
    });
    const setPhase = (phase: Phase) => React.startTransition(() => {
      if (phase === 'author') void c.returnToAuthor();
      else c.patch({ phase });
    });
    const showLaunch = (mode: LaunchMode) => {
      if (state.publication) setModal({ kind: 'launch', mode, publication: state.publication });
    };
    const runStarted = (run: Run, meta?: LaunchMeta) => {
      if (c.getSnapshot().modelId === modelId) {
        if (meta) saveRunMeta(modelId, run.runId, meta);
        close(); c.started(run); selectMonitor();
      }
    };
    const startExecution = async (args: Json) => c.ui(modelId, 'startExecution', args) as Promise<{ run: Run }>;
    const eventLog = modelId && <EventLog active={visible} modelId={modelId} modelCode={model?.code} collapsed={eventsCollapsed} onCollapsedChange={setEventsCollapsed}/>;
    return <div className="vt-test-shell" data-testid="testing-workbench">
      <main className="vt-test-main vt-message-anchor">
        <WorkbenchHeader kind="testing" model={model?.name} context={!browsing &&
          <nav className="vt-test-phases" aria-label="测试细则工作步骤">
            {phases.map(([key,title],index)=><button key={key} aria-current={state.phase===key?'step':undefined}
              disabled={!modelId||state.busy||(key==='author'&&!state.draft)} onClick={()=>setPhase(key)}>
              <span>{index+1}</span>{title}</button>)}
          </nav>}>
          {hasBinLinks&&<button type="button" disabled={state.busy} title="核对本机指令库，批量重新关联外部 BIN 引用"
            onClick={()=>setModal({kind:'bins'})}>关联 BIN</button>}
          <button type="button" disabled={!modelId || state.busy} onClick={showImport}
            title="导入 .vtspec.json、Excel 或主控序列，也可粘贴 JSON">导入细则</button>
          <button className="vt-compact-tool" title="刷新细则" aria-label="刷新细则" disabled={!modelId||state.busy} onClick={()=>void c.act(async id=>c.list(id))}>
            <svg aria-hidden="true" width="16" height="16" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
              <path d="M16.5 8a7 7 0 1 0-.6 5M16.5 3v5h-5"/>
            </svg>
          </button>
          <button disabled={!modelId} aria-pressed={agentOpen} onClick={()=>setAgentOpen(value=>!value)}>DSH Agent</button>
        </WorkbenchHeader>
        <FloatingMessages>
          {!modal && <FloatingMessage text={state.error} tone="error" dismiss={() => c.patch({ error: '' })}/>}
          <FloatingMessage text={state.notice} timeout={state.commandUndo ? undefined : 3500} dismiss={() => c.patch({ notice: '' })}>
            {state.commandUndo && <button type="button" onClick={() => c.undoCommands()}>撤销本次转入</button>}
          </FloatingMessage>
        </FloatingMessages>
        {!modelId ? <Empty title="请先选择测试型号" actions={<button className="vt-test-primary" onClick={() => ctx.layout.selectPanel('vtsuite-library' as MainPanelId)}>打开型号库</button>}>细则、发布版本与历史记录按型号管理。</Empty>
          : !state.draft && !state.publication ? <Empty title="选择测试细则" actions={<>
            <button className="vt-test-primary" disabled={state.busy} onClick={() => c.newDraft()}>新建细则</button>
            <button disabled={state.busy} onClick={showImport}>导入细则…</button>
          </>}>从左侧列表选择草稿进行编制，或选择已发布的细则查看和执行。</Empty>
          : editing ? <TelemetrySearch.Provider value={telemetry?.search}>
            <Authoring templateCall={call} key={modelId + '/' + state.authorEntry} setListHidden={setListHidden} listCollapsed={shared.sidebarCollapsed} expandList={expandList}
            specification={state.draft} dirty={state.dirty} busy={state.busy}
            onUpdate={draft => c.update(draft)} onSave={() => void c.save()} onNew={() => c.newDraft()} onImport={showImport} onReview={() => state.draft && !state.dirty && isPublished(state.draft, state.catalogPublications) ? setPhase('review') : void c.sendReview()} onRemove={() => setModal({ kind: 'remove' })}
            definitions={definitions} resources={resources} browse={browse} loadMonitoringProfiles={loadMonitoringProfiles} browseRule={processRuleBrowser(state, c.getSnapshot, telemetry, select)}
            published={!!state.draft && isPublished(state.draft, state.catalogPublications)}
            target={state.reviewTarget} selection={state.authorStepId} select={authorStepId => c.patch({ authorStepId })}
            showMonitor={!!state.showMonitor} onShowMonitor={showMonitor => c.patch({ showMonitor })}/>
          </TelemetrySearch.Provider>
          : <ReviewDefinitions.Provider value={definitions}><Review browsing={browsing} onViewingRelease={browsing ? undefined : viewingRelease => c.patch({ viewingRelease })} resources={resources} specification={state.draft} dirty={state.dirty} preflight={state.preflight} diff={state.diff}
            publications={state.publications} publication={state.publication} busy={state.busy}
            onAuthor={() => setPhase('author')} onCheck={() => void c.check()}
            onLocate={browsing ? undefined : target => c.locate(target)} onApprove={() => void c.publish()}
            noteError={state.error} onDeleteVersion={row => c.deleteVersion(row)} onSaveNote={(row, note) => c.saveVersionNote(row, note)} onSelectPublication={rev => void c.selectPublication(rev)} onLaunch={showLaunch}
            onExportDelivery={exportDelivery}
            onRestorePublication={browsing ? undefined : pub => c.restoreFromPublication(pub)}/></ReviewDefinitions.Provider>}
        {eventLog}
      </main>
      {agentOpen && <NativeAgentPane attachContext={attachContext} controller={library} model={model} sessions={ctx.sessions as unknown as ISessions}
        Provider={props.SessionProvider} renderConversation={() => props.renderSlot('vtsuite.testing-agent', {})}
        openSession={sessionId => ctx.uiWorkspace.openSession(sessionId as never)} onClose={() => setAgentOpen(false)}
        onConfigureModel={() => { ctx.layout.selectPanel('vtsuite-library' as MainPanelId); if (model) library.patch({ dialog: { kind: 'root', model } }); }}/>}
      {state.pendingNavigation && <Dialog title="草稿有未保存的修改" close={() => c.patch({ pendingNavigation: undefined })} actions={<>
        <button onClick={() => c.patch({ pendingNavigation: undefined, phase: 'author' })}>继续编辑</button>
        <button onClick={() => { const next = state.pendingNavigation; c.patch({ pendingNavigation: undefined }); next?.(); }}>放弃修改并切换</button>
        <button className="vt-test-primary" disabled={state.busy || !state.draft?.name.trim()} onClick={async () => {
          await c.save();
          if (!c.getSnapshot().dirty && c.getSnapshot().modelId === modelId) {
            const next = state.pendingNavigation; c.patch({ pendingNavigation: undefined }); next?.();
          }
        }}>保存并切换</button></>}>
        <p>切换前可以将当前修改保存到草稿。</p>{state.error && <p role="alert" className="vt-test-inline-alert">{state.error}</p>}
      </Dialog>}
      {importGuard && <Dialog title="先处理当前草稿" close={() => setImportGuard(false)} actions={<>
        <button onClick={() => setImportGuard(false)}>取消</button>
        <button className="vt-test-primary" disabled={state.busy || !state.draft?.name.trim()} onClick={async () => {
          await c.save();
          if (!c.getSnapshot().dirty && c.getSnapshot().modelId === modelId) { setImportGuard(false); setModal({ kind: 'import' }); }
        }}>保存草稿并导入</button></>}><p>导入会打开一份新草稿。请先保存当前编辑。</p>
        {state.error && <p role="alert" className="vt-test-inline-alert">{state.error}</p>}
      </Dialog>}
      {modal?.kind === 'remove' && state.draft && <Dialog title="删除草稿" close={close} actions={<>
        <button disabled={state.busy} onClick={close}>取消</button><span className="vt-test-spacer"/>
        <button className="vt-test-danger" disabled={state.busy} onClick={() => void c.removeDraft(() => { if (c.getSnapshot().modelId === modelId) close(); })}>确认删除草稿</button>
      </>}><p>删除「{state.draft.name || '未命名细则'}」草稿？</p>
        {state.publications.length > 0 && <p>该细则的已发布版本仍可从资源管理器查看。</p>}
        {state.error && <p role="alert" className="vt-test-inline-alert">{state.error}</p>}
      </Dialog>}
      {modal?.kind==='bins' && state.draft && <BinLinks spec={state.draft} resources={resources} call={call} close={close}
        apply={draft=>{c.update(draft);close();c.patch({notice:'已更新 BIN 引用，请核对发送接口和封装后保存草稿。'});}}/>}
      {modal?.kind === 'import' && <ImportDialog key={modelId} modelId={modelId} call={call} importFiles={state.importFiles} close={close} spreadsheets={spreadsheets} directories={directories} definitions={definitions}
        executing={state.liveRuns.some(run => run.mode === 'EXECUTE' && isLive(run.status))}
        resources={resources} imported={specification => { if (c.getSnapshot().modelId === modelId) close(); void c.acceptImport(specification, modelId); }}/>}
      {modal?.kind === 'launch' && <LaunchDialog key={modelId} stopping={!!pending.size} mode={modal.mode} publication={modal.publication} item={modal.item}
        initialSelectedSteps={modal.selectedSteps} parentRunId={modal.parentRunId} runPurpose={modal.runPurpose}
        call={call} startExecution={startExecution} close={close} started={runStarted} queued={() => {
          if (c.getSnapshot().modelId === modelId) { close(); c.bumpMonitor(); c.patch({ notice: modal.item ? '已保存测试序列项设置。' : '已加入测试序列。' }); selectMonitor(); }
        }}/>}
    </div>;
  }
  function RunExplorerPane({ active }: PropsRuntime<'vtsuite.explorer'>) {
    const state = useSyncExternalStore(c.subscribe, c.getSnapshot);
    const modelId = state.modelId;
    const call = useMemo(() => c.call(modelId), [modelId]);
    const editQueue = (item: QueueItem) => {
      selectMonitor();
      setMonitorModal({ kind: 'launch', mode: 'queue', item,
        publication: { specification_id: item.specificationId, publication_revision: item.publicationRevision, name: item.name } });
    };
    const pending = useSyncExternalStore(state.stops.subscribe, state.stops.getSnapshot);
    return <RunExplorer key={modelId} active={active} stopping={!!pending.size}
      modelId={modelId}
      queue={state.queue}
      liveRuns={state.liveRuns}
      activeRunId={state.monitorTarget?.kind === 'live' ? state.monitorTarget.runId : state.initialRun?.runId}
      call={call}
      onRefresh={() => c.bumpMonitor()}
      onStartQueueItem={async (item, signal) => {
        if (item.endStrategy?.mode === 'UNTIL_CONDITION') {
          await validateEnd(item.endStrategy, call);
          if (signal.aborted || c.getSnapshot().modelId !== modelId) return;
        }
        let run: Run;
        if (item.sendCommands === false) {
          const latest = c.getSnapshot();
          if (signal.aborted || latest.modelId !== modelId || monitorModalState || latest.monitorTarget?.kind === 'record') return;
          const started = await call<{ run: Run }>('test.judge.start', { queueItemId: item.queueItemId });
          run = started.run;
        } else {
          run = await startQueuedItem(item, call, () => {
            const latest = c.getSnapshot();
            if (signal.aborted || latest.modelId !== modelId || monitorModalState || latest.monitorTarget?.kind === 'record'
              || latest.liveRuns.some(other => other.mode === 'EXECUTE' && isLive(other.status))) return;
            return latest.queue.find(row => row.queueItemId === item.queueItemId);
          }, args => c.ui(modelId, 'startExecution', args) as Promise<{ run: Run }>);
        }
        saveRunMeta(modelId, run.runId, { runPurpose: 'INITIAL' });
        if (c.getSnapshot().modelId === modelId) {
          c.started(run);
          // The launch may finish after the operator has switched to review.
          if (!signal.aborted) selectMonitor();
          return run;
        }
      }}
      onEditQueueItem={editQueue}
      monitorTarget={state.monitorTarget} refreshTick={state.monitorRefreshTick}
      onSelectRecord={(runId, previousRunId) => { c.patch({ monitorTarget: { kind: 'record', runId, previousRunId } }); selectMonitor(); }}
      onReport={reports.openRecords}
      onSelectRun={runId => { c.patch({ monitorTarget: { kind: 'live', runId } }); selectMonitor(); }}
      onOpenReview={() => { c.patch({ phase: 'review' }); select(); }}
      onQueueChanged={() => c.bumpMonitor()}
    />;
  }
  function MonitorWorkspace(props: MonitorPanelProps) {
    const visible = usePanelVisible();
    const state = useSyncExternalStore(c.subscribe, c.getSnapshot);
    const pending = useSyncExternalStore(state.stops.subscribe, state.stops.getSnapshot);
    const shared = useSyncExternalStore(library.subscribe, library.getSnapshot);
    const modal = useSyncExternalStore(subscribeMonitorModal, getMonitorModal);
    const report = useSyncExternalStore(reports.subscribe,reports.get);
    const [view, setView] = useState<'steps'|'process'|'library'>('steps');
    const watchRules = view === 'library';
    const archivePlot = useMemo(()=>({modelId:state.modelId,render:renderPlot}),[state.modelId]);
    const sampleCall = useMemo(() => async (method:string, args:Json, signal?:AbortSignal) => {
      const service = ctx.get('remote.vtsuiteTm') as {request(op:string, args:Json, signal?:AbortSignal):Promise<unknown>} | undefined;
      if (!service) throw Error('遥测服务尚未就绪。');
      return getResult(await service.request('api',rpcArgs({...args,modelId:state.modelId,method}),signal));
    },[state.modelId]);
    const judge = useMemo(() => new MonitorController(async (operation, args) => {
      const service = ctx.get('remote.vtsuiteMonitoring') as { request(op: string, params: Json): Promise<unknown> } | undefined;
      if (!service) throw new Error('判读服务尚未就绪。');
      return getResult(await service.request(operation, args));
    }, (id, runtime) => workbench.monitoring?.observe?.(id, runtime),
    workbench, () => library.getSnapshot().runtimeIdentity?.instanceId ?? ''), [state.modelId, shared.runtimeIdentity?.instanceId]);
    // Explorer navigation and newly launched runs must always reveal the selected test.
    useEffect(() => setView('steps'), [state.modelId]);
    useEffect(() => setView(previous => previous === 'library' ? 'steps' : previous), [state.monitorTarget]);
    const waiting = state.liveRuns.some(run => run.status === 'WAITING_CONFIRMATION');
    const runningCount = state.liveRuns.filter(run => isLive(run.status)).length;
    const indicator = runIndicator(state.liveRuns);
    const [agentOpen, setAgentOpen] = useState(false);
    const [eventsCollapsed, setEventsCollapsed] = useState(true);
    const modelId = state.modelId;
    const model = shared.models.find(item => item.id === modelId);
    const call = useMemo(() => c.call(modelId), [modelId]);
    const close = () => setMonitorModal(undefined);
    const startExecution = async (args: Json) => c.ui(modelId, 'startExecution', args) as Promise<{ run: Run }>;
    const runStarted = (run: Run, meta?: LaunchMeta) => {
      if (c.getSnapshot().modelId === modelId) {
        if (meta) saveRunMeta(modelId, run.runId, meta);
        close(); c.started(run);
      }
    };
    const reviseSpec = (specificationId: string, publicationRevision: number, archivedRunId?: string) =>
      void c.reviseRun(specificationId, publicationRevision, select, archivedRunId);
    return <div className="vt-test-shell" data-testid="testing-monitor-workbench">
      <main className="vt-test-main vt-message-anchor">
        <WorkbenchHeader kind="running" model={model?.name} statusTone={indicator.tone} statusLabel={indicator.label}>
            {modelId && <div className="vt-console-tabs" role="group" aria-label="运行台视图">
              <button type="button" aria-pressed={view === 'steps'} onClick={() => setView('steps')}>细则运行
                {waiting ? <strong>待确认</strong> : runningCount > 0 && <small>{runningCount}</small>}</button>
              <button type="button" aria-pressed={view === 'process'} onClick={() => setView('process')}>过程判读</button>
              {links.monitoring && <button type="button" aria-pressed={watchRules} onClick={() => setView('library')}>独立监视</button>}
            </div>}
            <button disabled={!modelId} aria-pressed={agentOpen} onClick={() => setAgentOpen(value => !value)}>DSH Agent</button></WorkbenchHeader>
        <FloatingMessages>
          {!modal && <FloatingMessage text={state.error} tone="error" dismiss={() => c.patch({ error: '' })}/>}
          <FloatingMessage text={state.notice} timeout={3500} dismiss={() => c.patch({ notice: '' })}/>
        </FloatingMessages>
        {!modelId ? <Empty title="请先选择测试型号" actions={<button className="vt-test-primary" onClick={() => ctx.layout.selectPanel('vtsuite-library' as MainPanelId)}>打开型号库</button>}>运行监视、测试序列与历史记录按型号管理。</Empty>
          : <div className="vt-console-tests" hidden={watchRules}>
            <ProcessArchive.Provider value={archivePlot}>
            <Running readSummary={reports.readSummary} stops={state.stops} processView={view === 'process'} onSteps={() => setView('steps')} sampleCall={sampleCall} activeView={!watchRules}
            onMetaChange={() => c.bumpMonitor()} reportPolicy={report.policy} onReportPolicy={reports.setPolicy} onReport={reports.openRecords} key={modelId} modelId={modelId} call={call} initialRun={state.initialRun}
            monitorTarget={state.monitorTarget}
            onExportRecord={(runId, format) => c.act(async (id, request) => {
              if (id !== modelId) return;
              await downloadRecord(request, runId, format);
              return { notice: '已导出历史记录（' + ({ Csv: 'CSV', Xlsx: 'XLSX', Docx: 'Word' })[format] + '）。' };
            })}
            refreshTick={state.monitorRefreshTick}
            onSyncRuntime={(liveRuns, queue) => { c.patch({ liveRuns, queue }, modelId); reports.observe(liveRuns); notifyFailures(modelId, liveRuns); }}
            onLaunchPublication={(mode, publication, opts) => setMonitorModal({
              kind: 'launch', mode, publication,
              selectedSteps: opts?.selectedSteps, parentRunId: opts?.parentRunId, runPurpose: opts?.runPurpose,
            })}
            onReviseSpec={reviseSpec} catalog={state.catalogReady ? state.catalogPublications : undefined}
            confirmStep={async args => c.ui(modelId, 'confirmStep', args) as Promise<{ run: Run }>}
            onHistory={links.history ? event => {
              links.history?.fromEvent({ ...event, modelId });
            } : undefined}/>
            </ProcessArchive.Provider>
          </div>}
        {modelId && watchRules && <IndependentMonitor key={modelId} controller={judge} modelId={modelId}
          active={visible} onAlert={alert => void library.call('system_alert', alert).catch(() => {})} openReport={run => { if (c.getSnapshot().modelId === modelId) reports.open([run]); }}
          openLibrary={library.windows.config ? undefined : () => {
            const id = 'vtsuite-monitoring' as MainPanelId;
            if (library.detachedWindow(id)) void library.openPluginWindow(id, '判读');
            else ctx.layout.selectPanel(id);
          }}/>}
        {modelId && <EventLog active={visible} modelId={modelId} modelCode={model?.code} collapsed={eventsCollapsed} onCollapsedChange={setEventsCollapsed}/>}
      </main>
      {report.runs && <ReportPreview key={report.serial} rememberDraft={reports.rememberDraft} runs={report.runs} locations={report.locations}
        telemetry={links.telemetrySelection} restore={() => {
          if (library.isPanelOwner(MONITOR_PANEL) && reports.get().serial === report.serial &&
              c.getSnapshot().modelId === modelId) selectMonitor();
        }}
        renderPlot={reports.renderPlot} onExport={reports.save} onClose={reports.close}
        onOpen={report.locations?.sources.length ? (target, folder) => {
          const normalized = target.replaceAll('\\','/');
          const source = report.locations?.sources.find(entry => normalized.toLowerCase().startsWith(entry.path.replaceAll('\\','/').replace(/\/$/,'').toLowerCase() + '/'));
          if (!source) { c.patch({error:'找不到报告所属数据目录。'},modelId); return; }
          const resourceId = uiResourceId(source.id,normalized.slice(source.path.replace(/[\\/]$/,'').length+1));
          void library.perform(folder ? 'resource_locate' : 'resource_open',{resourceId,...(folder ? {revealInExplorer:true} : {})},'');
        } : undefined}/>}
      {agentOpen && <NativeAgentPane controller={library} model={model} sessions={ctx.sessions as unknown as ISessions}
        Provider={props.SessionProvider} renderConversation={() => props.renderSlot('vtsuite.testing-run-agent', {})}
        openSession={sessionId => ctx.uiWorkspace.openSession(sessionId as never)} onClose={() => setAgentOpen(false)}
        onConfigureModel={() => { ctx.layout.selectPanel('vtsuite-library' as MainPanelId); if (model) library.patch({ dialog: { kind: 'root', model } }); }}/>}
      {modal?.kind === 'launch' && <LaunchDialog key={modelId} stopping={!!pending.size} mode={modal.mode} publication={modal.publication} item={modal.item}
        initialSelectedSteps={modal.selectedSteps} parentRunId={modal.parentRunId} runPurpose={modal.runPurpose}
        call={call} startExecution={startExecution} close={close} started={runStarted} queued={() => {
          if (c.getSnapshot().modelId === modelId) { close(); c.bumpMonitor(); c.patch({ notice: modal.item ? '已保存测试序列项设置。' : '已加入测试序列。' }); }
        }}/>}
    </div>;
  }
  function Agent(props: PropsRuntime<'vtsuite.testing-agent'> & PropsRenderFactories) {
    return <div className="vt-native-agent">{props.renderFactorySlot('conversation.content', { variant: 'embedded', phase: 'active', hero: false })}</div>;
  }
  function RunAgent(props: PropsRuntime<'vtsuite.testing-run-agent'> & PropsRenderFactories) {
    return <div className="vt-native-agent">{props.renderFactorySlot('conversation.content', { variant: 'embedded', phase: 'active', hero: false })}</div>;
  }
  function RunningRailMark({ size }: { size: number }) {
    const state = useSyncExternalStore(c.subscribe, c.getSnapshot);
    const indicator = runIndicator(state.liveRuns);
    return <FeatureMark kind="running" size={size} statusTone={indicator.tone} statusLabel={indicator.label}/>;
  }
  ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({ name: 'sidebar.panellist', id: PANEL, order: -86, label: '测试细则' }, ({ size }) => <FeatureMark kind="testing" size={size}/>));
  ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({ name: 'sidebar.panellist', id: MONITOR_PANEL, order: -85, label: '运行监视' }, ({ size }) => <RunningRailMark size={size}/>));
  ctx.slots.inject('vtsuite.explorer', () => ctx.slots.register({ name: 'vtsuite.explorer', id: PANEL }, Explorer));
  ctx.slots.inject('vtsuite.explorer', () => ctx.slots.register({ name: 'vtsuite.explorer', id: MONITOR_PANEL }, RunExplorerPane));
  const RunWorkspace = retainedPanel(ctx, library, MONITOR_PANEL, MonitorWorkspace);
  const MainWorkspace = retainedPanel(ctx, library, PANEL, Workspace);
  ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: PANEL, children: { 'vtsuite.testing-agent': { kind: 'single', scope: 'session' } } }, ownedPanel(library, PANEL, MainWorkspace)));
  ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: MONITOR_PANEL, children: { 'vtsuite.testing-run-agent': { kind: 'single', scope: 'session' } } }, ownedPanel(library, MONITOR_PANEL, RunWorkspace)));
  ctx.slots.inject('vtsuite.testing-agent', () => ctx.slots.register({ name: 'vtsuite.testing-agent' }, Agent));
  ctx.slots.inject('vtsuite.testing-run-agent', () => ctx.slots.register({ name: 'vtsuite.testing-run-agent' }, RunAgent));
}
