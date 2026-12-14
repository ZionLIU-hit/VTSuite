import { useDismissibleDetails } from './figure-tools.js';
import { watchHistoryPaint } from './history-paint.js';
import React, { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { Context } from '@deepseek-ai/cordis';
import type { MainPanelId } from '@deepseek-ai/dsh-client-ui-layout/client';
import type { ISessions } from '@deepseek-ai/dsh-api-session-controller/client';
import type { PropsRuntime, PropsRenderFactories, PropsRenderSlots } from '@deepseek-ai/dsh-client-ui-slots';
import type {} from '@deepseek-ai/dsh-client-ui-workspace/client';
import type {} from '@deepseek-ai/dsh-api-remotes/client';
import type { VTSuiteWorkbench } from '../../vtsuite-library-ui/src/workbench.js';
import { NativeAgentPane } from '../../vtsuite-library-ui/src/agent.js';
import { FeatureMark } from '../../vtsuite-library-ui/src/icons.js';
import { FloatingMessage, FloatingMessages } from '../../vtsuite-library-ui/src/floating-messages.js';
import { captureHistoryFigures, HistoryFigures } from './history-figures.js';
import historyPlotStyles from './history-plot.css';
import styles from './styles.css';
import vtmButtons from '../../vtsuite-library-ui/src/vtm-buttons.css';
import { downloadHistoryDiagnostics, HistoryDialog } from './history-dialog.js';
import { TelemetryChipList } from './telemetry-chip-list.js';
import { HistoryReplayDialog } from './history-replay-dialog.js';
import { HistoryResultTabs } from './history-result-tabs.js';
import { captureHistoryPlotPng } from './history-plot.js';
import { borrowedFigureVariableIds, HistoryController, historyTabKey, historyVariableKey, MAX_HISTORY_VARIABLES, monitoringTemplateReferences, queryTemplateDocument, nsToLocalInput, formatReceiveTime, type HistoryState, type HistoryQueryTab, type HistoryReplayAgentCommand, type HistorySampling, type HistoryValueMode, type HistoryVariable, type Json } from './controller.js';
import { selectionToTsv, updateClipboardSelection, type ClipboardCell, type ClipboardMatrix } from './history-copy.js';
import { defaultReportTemplate, reportSectionNames, reportSections, type HistoryReportTemplate } from './report-template.js';
import type { HistoryCall } from './remote.js';
import { historyRemote } from './remote.js';
import { createReportPlot } from './report-plot.js';

const PANEL = 'vtsuite-history' as MainPanelId;
const useHistory = (controller: HistoryController) => useSyncExternalStore(controller.subscribe, controller.getSnapshot);
const icon = <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true"><path d="M4 4h16v16H4zM7 8h10M7 12h10M7 16h6"/></svg>;

type AgentFigureReceipt = { pointCount: number; seriesCount: number; axisKey: string; axes: Json; pngBase64?: string };

function pngAsBase64(bytes: Uint8Array) {
  const signature = [137, 80, 78, 71, 13, 10, 26, 10];
  if (bytes.length < 24 || !signature.every((byte, index) => bytes[index] === byte)
      || bytes[12] !== 73 || bytes[13] !== 72 || bytes[14] !== 68 || bytes[15] !== 82) {
    throw new Error('历史绘图窗口未生成有效 PNG。');
  }
  let binary = '';
  for (let start = 0; start < bytes.length; start += 8192)
    binary += String.fromCharCode(...bytes.subarray(start, start + 8192));
  return btoa(binary);
}

function expectedAgentAxes(request: Json) {
  const plotType = String(request.plotType ?? '');
  if (plotType === 'xy') return {
    variableIds: borrowedFigureVariableIds(request), xId: String(request.xTelemetryId ?? ''),
    yIds: Array.isArray(request.yTelemetryIds) ? request.yTelemetryIds.map(String) : [], zId: '', trajectories: [] as Json[],
  };
  if (plotType === 'xyz') {
    const trajectories = Array.isArray(request.trajectories) ? request.trajectories.map((item: Json, index: number) => ({
      id: String(item.id ?? `trajectory-${index + 1}`), xId: String(item.xTelemetryId ?? ''),
      yId: String(item.yTelemetryId ?? ''), zId: String(item.zTelemetryId ?? ''),
    })) : [];
    return { variableIds: borrowedFigureVariableIds(request), xId: trajectories[0]?.xId ?? '', yIds: [] as string[],
      zId: trajectories[0]?.zId ?? '', trajectories };
  }
  return { variableIds: borrowedFigureVariableIds(request), xId: '', yIds: [] as string[], zId: '', trajectories: [] as Json[] };
}

function waitForAgentFigureRender(request: Json, signal: AbortSignal, timeoutMs = 41_000): Promise<AgentFigureReceipt> {
  const requestId = String(request.requestId ?? '');
  const queryId = String(request.queryId ?? '');
  const fromNs = String(request.fromNs ?? '');
  const toNs = String(request.toNs ?? '');
  const plotType = String(request.plotType ?? '');
  const capturePng = request.capturePng === true;
  const expected = expectedAgentAxes(request);
  return new Promise((resolve, reject) => {
    let timeout: ReturnType<typeof setTimeout> | undefined;
    let sawRoot = false;
    let settled = false;
    let frame = 0;
    let capturing = false;
    let stopPaintProbe: (() => void) | undefined;
    const cleanup = () => {
      stopPaintProbe?.();
      observer.disconnect();
      cancelAnimationFrame(frame);
      if (timeout) clearTimeout(timeout);
      signal.removeEventListener('abort', onAbort);
    };
    const finish = (error?: Error, value?: AgentFigureReceipt) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (error) reject(error); else resolve(value!);
    };
    const onAbort = () => finish(new Error('等待历史图窗渲染时已取消。'));
    const equalArray = (value: string | null, expectedValues: unknown[]) => {
      try { return JSON.stringify(JSON.parse(value ?? '')) === JSON.stringify(expectedValues); } catch { return false; }
    };
    const observer = new MutationObserver(check);
    function check() {
      if (signal.aborted) { onAbort(); return; }
      const roots = [...document.querySelectorAll<HTMLElement>('[data-history-agent-request-id]')];
      const root = roots.find(element => element.dataset.historyAgentRequestId === requestId
        && element.dataset.historyQueryId === queryId);
      if (!root) {
        if (sawRoot) finish(new Error('Agent 历史图窗在绘制确认前已关闭或离开工作区。'));
        return;
      }
      sawRoot = true;
      const matchesPlot = (element: HTMLElement) => {
        const trajectories = expected.trajectories.map(item => ({
          id: item.id, xId: item.xId, yId: item.yId, zId: item.zId,
        }));
        return element.dataset.renderedQueryId === queryId
          && element.dataset.renderedPlotType === plotType
          && element.dataset.renderedFromNs === fromNs && element.dataset.renderedToNs === toNs
          && element.getAttribute('aria-busy') === 'false'
          && equalArray(element.dataset.renderedVariableIds ?? null, expected.variableIds)
          && (plotType !== 'xy' || (element.dataset.renderedXId === expected.xId
            && equalArray(element.dataset.renderedYIds ?? null, expected.yIds)))
          && (plotType !== 'xyz' || (element.dataset.renderedZId === expected.zId
            && equalArray(element.dataset.renderedTrajectories ?? null, trajectories)));
      };
      const plot = [...root.querySelectorAll<HTMLElement>('[data-history-plot-state="true"]')].find(matchesPlot);
      const error = root.querySelector<HTMLElement>('[data-history-plot-state="true"] [role="alert"]');
      if (!plot && error) { finish(new Error(error.textContent?.trim() || '历史绘图请求失败。')); return; }
      if (!plot) return;
      const pointCount = Number(plot.dataset.renderedPointCount);
      const seriesCount = Number(plot.dataset.renderedSeriesCount);
      if (!Number.isSafeInteger(pointCount) || pointCount < 0 || !Number.isSafeInteger(seriesCount) || seriesCount < 0) return;
      const axes = { plotType, variableIds: expected.variableIds, xId: expected.xId, yIds: expected.yIds,
        zId: expected.zId, trajectories: expected.trajectories };
      const svg = plot.querySelector<SVGSVGElement>('svg.vh-plot-svg');
      if (!svg || svg.getBoundingClientRect().width === 0 || frame || capturing) return;
      // Wait through a paint of this exact result. A tab switch or cancellation
      // between the data commit and the paint must not acknowledge the old tab.
      frame = requestAnimationFrame(() => {
        frame = requestAnimationFrame(async () => {
          frame = 0;
          if (signal.aborted) { onAbort(); return; }
          if (!root.isConnected || !plot.isConnected || !svg.getBoundingClientRect().width
              || plot.getAttribute('aria-busy') === 'true') { check(); return; }
          let pngBase64: string | undefined;
          if (capturePng) {
            capturing = true;
            try {
              pngBase64 = pngAsBase64(await captureHistoryPlotPng(svg));
            } catch (error) {
              capturing = false;
              finish(error instanceof Error ? error : new Error(String(error)));
              return;
            }
            capturing = false;
            if (signal.aborted) { onAbort(); return; }
            if (!root.isConnected || !plot.isConnected || !svg.getBoundingClientRect().width || !matchesPlot(plot)) {
              finish(new Error('历史图窗在图像捕获期间已变化，请重新打开图形。'));
              return;
            }
          }
          finish(undefined, { pointCount, seriesCount, axisKey: plot.dataset.renderedAxisKey ?? '', axes,
            ...(pngBase64 ? { pngBase64 } : {}) });
        });
      });
    }
    observer.observe(document.documentElement, { childList: true, subtree: true, attributes: true,
      attributeFilter: ['aria-busy', 'data-history-agent-request-id', 'data-history-query-id', 'data-rendered-from-ns',
        'data-rendered-to-ns', 'data-rendered-plot-type', 'data-rendered-point-count', 'data-rendered-series-count',
        'data-rendered-variable-ids', 'data-rendered-x-id', 'data-rendered-y-ids', 'data-rendered-z-id', 'data-rendered-trajectories'] });
    stopPaintProbe = watchHistoryPaint(window, finish);
    timeout = setTimeout(() => finish(new Error('等待历史图窗渲染超时。')), timeoutMs);
    signal.addEventListener('abort', onAbort, { once: true });
    check();
  });
}

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface SlotMap { 'vtsuite.history-agent': { kind: 'single'; scope: 'session' } }
}

type ModelLibrary = VTSuiteWorkbench['library'];
type MonitoringTemplateRemote = {
  request(operation: 'templates', args: { modelId: string }): Promise<{ ok: boolean; value?: Json; error?: { message?: string } }>;
};

export const inject = ['slots', 'layout', 'remote', 'sessions', 'uiWorkspace', 'vtsuiteWorkbench'];
type PanelProps = PropsRuntime<'main'> & PropsRenderSlots<'vtsuite.history-agent'>;

export async function apply(root: Context) {
  await root.remote.$mount(historyRemote);
  root.inject(['remote.vtsuiteHistory', 'vtsuiteWorkbench'], mount);
}

function mount(root: Context) {
  const ctx = root as Context & {
    vtsuiteWorkbench: VTSuiteWorkbench;
    uiWorkspace: Context['uiWorkspace'] & { pickDirectory(): Promise<string | null> };
    remote: Context['remote'] & {
      vtsuiteHistory: { request(operation: string, args: Json, signal?: AbortSignal): Promise<{ ok: boolean; value?: Json; error?: { message?: string } }> };
    };
    layout: Context['layout'] & { selectPanel(id: MainPanelId | null): void };
  };
  const library: ModelLibrary = ctx.vtsuiteWorkbench.library;
  // The history workspace is available even when the monitoring plugin is disabled.
  const monitoringTemplatesRemote = () => ctx.get('remote.vtsuiteMonitoring') as MonitoringTemplateRemote | undefined;
  const call: HistoryCall = async (operation, args, signal) => {
    const response = await ctx.remote.vtsuiteHistory.request(operation, args, signal);
    if (!response.ok) throw new Error(response.error?.message ?? '历史查询 Host 请求失败。');
    return (response.value ?? { status: 'ERROR', message: '历史查询没有返回结果。' }) as import('./remote.js').HistoryResult;
  };
  const requestInModel = async (operation: string, args: Json, modelId: string, signal?: AbortSignal) => {
    const response = await ctx.remote.vtsuiteHistory.request(operation, { ...args, modelId }, signal);
    if (!response.ok) throw new Error(response.error?.message ?? `历史图窗 Host 请求失败：${operation}`);
    const result = (response.value ?? { status: 'ERROR', message: `历史图窗 Host 请求没有返回结果：${operation}` }) as import('./remote.js').HistoryResult;
    if (!['OK', 'PARTIAL_RESULT', 'REVIEW_REQUIRED'].includes(result.status))
      throw new Error(result.message ?? `历史图窗 Host 请求失败：${result.status}`);
    return result;
  };
  const controller = new HistoryController(call, library.getSnapshot().selectedId);
  const openReplay = (queryId: string, temporary = false) => controller.startReplay(queryId, temporary);
  const appendLiveSelection = (references: Record<string, any>[]) => {
    controller.appendPending(references.map(reference => {
      const telemetryId = String(reference.telemetryId ?? reference.id ?? '');
      const referenceSourceId = String(reference.sourceId ?? reference.source_id ?? '');
      const packetId = String(reference.packetId ?? reference.packet_id ?? '');
      return { id: telemetryId, telemetryId, recordingId: '', name: String(reference.name ?? reference.variableName ?? telemetryId),
        unit: reference.unit ? String(reference.unit) : undefined,
        sourceId: '', referenceSourceId, packetId };
    }).filter(variable => variable.id));
  };
  const appendEventSelection = (event: Record<string, unknown>) => {
    const payload = event as Json;
    const references = new Map<string, { telemetryId: string; name?: string; unit?: string; referenceSourceId: string; packetId: string }>();
    const collect = (value: unknown, inheritedSourceId = '', inheritedPacketId = '') => {
      if (Array.isArray(value)) { value.forEach(item => collect(item, inheritedSourceId, inheritedPacketId)); return; }
      if (!value || typeof value !== 'object') return;
      const evidence = value as Json;
      const referenceSourceId = String(evidence.sourceId ?? evidence.source_id ?? inheritedSourceId);
      const packetId = String(evidence.packetId ?? evidence.packet_id ?? inheritedPacketId);
      const id = evidence.telemetryId ?? evidence.telemetry_id ?? evidence.variableId;
      if (typeof id === 'string' && id) references.set(JSON.stringify([referenceSourceId, packetId, id]), {
        telemetryId: id, name: evidence.name, unit: evidence.unit, referenceSourceId, packetId,
      });
      Object.values(evidence).forEach(child => collect(child, referenceSourceId, packetId));
    };
    collect(payload.evidence ?? payload);
    const evidence = payload.evidence ?? {};
    const recordingContext = (payload.recording_context ?? payload.recordingContext ?? {}) as Json;
    const sourceIds = [...new Set([
      recordingContext.recordingId, recordingContext.recording_id,
      recordingContext.sessionId, recordingContext.session_id,
      recordingContext.databasePath, recordingContext.database_path,
      recordingContext.databaseRoot, recordingContext.database_root,
      payload.recording_session_id, payload.recordingSessionId,
    ].filter((value): value is string => typeof value === 'string' && value.trim().length > 0).map(value => value.trim()))];
    const evidenceTime = payload.receiveNs ?? payload.timeNs ?? evidence.receiveNs ?? evidence.receive_ns ?? evidence.timeNs ?? evidence.time_ns;
    const eventTime = Date.parse(String(payload.occurred_at_utc ?? payload.recorded_at_utc ?? ''));
    const eventNs = typeof evidenceTime === 'string' && /^-?\d+$/.test(evidenceTime) ? evidenceTime
      : Number.isFinite(eventTime) ? String(BigInt(eventTime) * 1_000_000n) : undefined;
    const beforeNs = payload.beforeNs ?? (eventNs ? (BigInt(eventNs) - BigInt(Number(payload.beforeMs ?? 10_000)) * 1_000_000n).toString() : undefined);
    const afterNs = payload.afterNs ?? (eventNs ? (BigInt(eventNs) + BigInt(Number(payload.afterMs ?? 30_000)) * 1_000_000n).toString() : undefined);
    controller.appendPending([...references.values()].map(reference => {
      const telemetryId = String(reference.telemetryId ?? '');
      return { id: telemetryId, telemetryId, recordingId: '', name: String(reference.name ?? telemetryId),
        unit: reference.unit ? String(reference.unit) : undefined, sourceId: '',
        referenceSourceId: reference.referenceSourceId, packetId: reference.packetId };
    }).filter((variable: HistoryVariable) => variable.id), {
      ...(beforeNs ? { fromNs: String(beforeNs) } : {}), ...(afterNs ? { toNs: String(afterNs) } : {}),
      ...(sourceIds.length ? { sourceIds } : {}),
      label: String(payload.rule_name ?? payload.event_class ?? '监视事件'),
    });
  };
  ctx.effect(() => {
    const style = document.createElement('style');
    style.dataset.pluginCss = '@vtsuite/history';
    style.textContent = styles + historyPlotStyles + vtmButtons;
    document.head.append(style);
    const previousHistory = ctx.vtsuiteWorkbench.history;
    const previousReportPlot = ctx.vtsuiteWorkbench.renderReportPlot;
    const renderReportPlot = createReportPlot(call);
    ctx.vtsuiteWorkbench.renderReportPlot = renderReportPlot;
    const historyCallbacks: NonNullable<VTSuiteWorkbench['history']> = {
      append: appendLiveSelection,
      fromEvent: appendEventSelection,
    };
    ctx.vtsuiteWorkbench.history = historyCallbacks;
    const syncModel = () => {
      const modelId = library.getSnapshot().selectedId;
      if (modelId !== controller.getSnapshot().modelId) {
        controller.selectModel(modelId);
      }
      controller.restoreTemplates();
      void controller.loadSources();
    };
    const off = library.subscribe(() => {
      const modelId = library.getSnapshot().selectedId;
      if (modelId !== controller.getSnapshot().modelId) syncModel();
    });
    syncModel();
    return () => {
      off();
      style.remove();
      controller.cancelAll();
      if (ctx.vtsuiteWorkbench.history === historyCallbacks) ctx.vtsuiteWorkbench.history = previousHistory;
      if (ctx.vtsuiteWorkbench.renderReportPlot === renderReportPlot) ctx.vtsuiteWorkbench.renderReportPlot = previousReportPlot;
      controller.dispose();
    };
  });

  function Mark() { return <span className="vh-mark">{icon}</span>; }
  function PendingSelectionOverlay() {
    const state = useHistory(controller);
    const [selectedRecordingId, setSelectedRecordingId] = useState('');
    const [pendingDirectory, setPendingDirectory] = useState(state.sourceDirectory);
    const [position, setPosition] = useState(() => ({
      left: Math.max(8, (typeof window === 'undefined' ? 1024 : window.innerWidth) - 428),
      top: 48,
    }));
    const drag = useRef<{ x: number; y: number; left: number; top: number }>();
    const panel = useRef<HTMLElement>(null);
    const contextSourceIds = state.pendingContext?.sourceIds ?? [];
    useEffect(() => setPendingDirectory(state.sourceDirectory), [state.sourceDirectory]);
    const sourceMatchesContext = (source: Json) => {
      const identities = [source.id, source.recordingId, source.sessionId, source.databasePath]
        .filter((value): value is string => typeof value === 'string' && value.length > 0);
      return contextSourceIds.some(identity => identities.includes(identity));
    };
    const matchingSources = state.sources.filter(sourceMatchesContext);
    const defaultRecordingId = state.pendingContext?.selectedSourceId
      ?? (matchingSources.length === 1 ? String(matchingSources[0]!.id ?? matchingSources[0]!.recordingId ?? '') : '');
    useEffect(() => setSelectedRecordingId(defaultRecordingId), [state.pendingContext?.sourceIds?.join('|'), defaultRecordingId]);
    useEffect(() => {
      if (!state.pendingVariables.length) return;
      const clampToViewport = () => {
        const rect = panel.current?.getBoundingClientRect();
        if (!rect) return;
        const maxLeft = Math.max(8, window.innerWidth - rect.width - 8);
        const maxTop = Math.max(8, window.innerHeight - rect.height - 8);
        setPosition(current => {
          const next = { left: Math.max(8, Math.min(maxLeft, current.left)), top: Math.max(8, Math.min(maxTop, current.top)) };
          return next.left === current.left && next.top === current.top ? current : next;
        });
      };
      clampToViewport();
      window.addEventListener('resize', clampToViewport);
      return () => window.removeEventListener('resize', clampToViewport);
    }, [state.pendingVariables.length]);
    if (!state.pendingVariables.length) return null;
    const discard = () => controller.patch({ pendingVariables: [], pendingContext: undefined, pendingError: '' });
    return <aside ref={panel} className="vh-pending" style={{ left: position.left, top: position.top }}
      aria-label="待确认历史查询变量">
      <header onPointerDown={event => {
        if (!(event.target instanceof Element) || event.target.closest('button')) return;
        drag.current = { x: event.clientX, y: event.clientY, left: position.left, top: position.top };
        event.currentTarget.setPointerCapture(event.pointerId);
      }} onPointerMove={event => {
        const origin = drag.current; if (!origin) return;
        const rect = panel.current?.getBoundingClientRect();
        const width = rect?.width ?? 420;
        const height = rect?.height ?? 240;
        const maxLeft = Math.max(8, window.innerWidth - width - 8);
        const maxTop = Math.max(8, window.innerHeight - height - 8);
        setPosition({
          left: Math.max(8, Math.min(maxLeft, origin.left + event.clientX - origin.x)),
          top: Math.max(8, Math.min(maxTop, origin.top + event.clientY - origin.y)),
        });
      }} onPointerUp={() => { drag.current = undefined; }}>
        <strong>待加入历史查询 · {state.pendingVariables.length} 项</strong>
        <button className="vh-btn small" aria-label="关闭待加入历史查询" onClick={discard}>×</button>
      </header>
      <TelemetryChipList
        ariaLabel="待加入历史查询遥测"
        items={state.pendingVariables.map(variable => ({
          key: historyVariableKey(variable),
          name: variable.name || '未命名遥测',
          telemetryId: variable.telemetryId,
        }))}
        onRemove={key => {
          const variable = state.pendingVariables.find(item => historyVariableKey(item) === key);
          if (variable) controller.removePending(variable);
        }}/>
      {contextSourceIds.length > 0 && <div className="vh-pending-source">
        <label>事件录制<select aria-label="事件关联的本地录制" value={selectedRecordingId}
          onChange={event => setSelectedRecordingId(event.target.value)}>
          <option value="">请选择本地录制…</option>
          {state.sources.map(source => {
            const id = String(source.id ?? source.recordingId ?? source.sessionId ?? '');
            return <option key={id} value={id}>{String(source.displayName ?? source.name ?? id)}</option>;
          })}
        </select></label>
        <input aria-label="事件录制目录" value={pendingDirectory} onChange={event => setPendingDirectory(event.target.value)}
          placeholder="录制目录"/>
        <button className="vh-btn small" onClick={async () => {
          const directory = await ctx.uiWorkspace.pickDirectory();
          if (directory) { setPendingDirectory(directory); await controller.loadSources(directory); }
          else if (pendingDirectory.trim()) await controller.loadSources(pendingDirectory.trim());
        }}>扫描</button>
      </div>}
      {state.pendingError && <p role="alert" className="vh-error vh-pending-error">{state.pendingError}</p>}
      <footer><button className="vh-btn" onClick={discard}>关闭</button>
        <button className="vh-btn vtm-confirm-action" disabled={state.pendingVariables.length === 0} onClick={async () => {
          const result = await controller.confirmPending(selectedRecordingId || undefined);
          if (result.remaining === 0) ctx.layout.selectPanel(PANEL);
        }}>确认</button></footer>
    </aside>;
  }

  function ReplayOverlay() {
    const state = useHistory(controller);
    const queryId = state.replayQueryId;
    const command = state.replayAgentCommand;
    const consumerId = useRef(`history-replay-ui-${Math.random().toString(36).slice(2)}`);
    useEffect(() => {
      if (!state.modelId || command) return;
      const lifetime = new AbortController();
      const delayRetry = () => new Promise<void>(resolve => {
        if (lifetime.signal.aborted) { resolve(); return; }
        const timeout = setTimeout(done, 1_200);
        function done() { lifetime.signal.removeEventListener('abort', abort); resolve(); }
        function abort() { clearTimeout(timeout); done(); }
        lifetime.signal.addEventListener('abort', abort, { once: true });
      });
      const acknowledge = async (agentCommand: HistoryReplayAgentCommand, status: 'completed' | 'failed',
        result: Record<string, unknown>, message?: string) => {
        await requestInModel('query.replay.command.ack', {
          requestId: agentCommand.requestId, consumerId: consumerId.current,
          status, queryId: agentCommand.queryId, command: agentCommand.command, result,
          ...(message ? { message } : {}),
        }, state.modelId);
      };
      const poll = async () => {
        while (!lifetime.signal.aborted) {
          try {
            const pending = await requestInModel('query.replay.command.pending', {
              consumerId: consumerId.current,
            }, state.modelId, lifetime.signal);
            if (lifetime.signal.aborted) return;
            const raw = pending.command;
            if (!raw || typeof raw !== 'object') continue;
            const item = raw as Json;
            const agentCommand = {
              requestId: String(item.requestId ?? ''), command: String(item.command ?? ''),
              queryId: String(item.queryId ?? ''), ...(item.replayId ? { replayId: String(item.replayId) } : {}),
              ...(item.targetNs !== undefined ? { targetNs: String(item.targetNs) } : {}),
              ...(item.timelineId !== undefined ? { timelineId: String(item.timelineId) } : {}),
              ...(item.mode === 'forward' || item.mode === 'backward' || item.mode === 'jump' ? { mode: item.mode } : {}),
              ...(item.consumerId ? { consumerId: String(item.consumerId) } : {}),
            } as HistoryReplayAgentCommand;
            if (!agentCommand.requestId || !agentCommand.queryId
                || !['open', 'seek', 'close'].includes(agentCommand.command)) {
              continue;
            }
            if (agentCommand.consumerId && agentCommand.consumerId !== consumerId.current) {
              await acknowledge(agentCommand, 'failed', {
                queryId: agentCommand.queryId, uiReady: false, displayLinked: false, liveRestored: false,
              }, 'Agent 回放请求已由另一个遥测工作区窗口领取。');
              continue;
            }
            const current = controller.getSnapshot();
            if (agentCommand.command === 'open') {
              if (controller.startReplay(agentCommand.queryId, false, true, agentCommand)) return;
              await acknowledge(agentCommand, 'failed', {
                queryId: agentCommand.queryId, uiReady: false, displayLinked: false, liveRestored: false,
              }, current.replayQueryId ? '已有其他查询的回放 dock 正在显示。' : '无法在当前工作区启动历史回放。');
              continue;
            }
            if (current.replayQueryId !== agentCommand.queryId || current.replayAgentCommand) {
              await acknowledge(agentCommand, 'failed', {
                queryId: agentCommand.queryId, ...(current.replayQueryId ? { replayId: current.replayQueryId } : {}),
                uiReady: false, displayLinked: false, liveRestored: false,
              }, 'Agent 回放命令没有对应的活动 dock。');
              continue;
            }
            controller.setReplayAgentCommand(agentCommand);
            return;
          } catch (error) {
            if (lifetime.signal.aborted) return;
            await delayRetry();
          }
        }
      };
      void poll();
      return () => lifetime.abort();
    }, [state.modelId, state.replayQueryId, command?.requestId]);
    if (!queryId) return null;
    const acknowledge = async (agentCommand: HistoryReplayAgentCommand, status: 'completed' | 'failed',
      result: Record<string, unknown>, message?: string) => {
      let failure = '';
      for (let attempt = 0; attempt < 5; attempt++) {
        try {
          const acknowledgment = await requestInModel('query.replay.command.ack', {
            requestId: agentCommand.requestId, consumerId: consumerId.current,
            status, queryId: agentCommand.queryId, command: agentCommand.command, result,
            ...(message ? { message } : {}),
          }, state.modelId);
          if (acknowledgment.accepted === false) {
            controller.clearReplayAgentCommand(agentCommand.requestId);
            if (controller.getSnapshot().modelId === state.modelId)
              controller.patch({ error: 'Host 已关闭或拒绝此历史回放命令确认。' });
            return;
          }
          controller.clearReplayAgentCommand(agentCommand.requestId);
          return;
        } catch (error) {
          failure = error instanceof Error ? error.message : String(error);
          if (attempt < 4) await new Promise(resolve => setTimeout(resolve, 250 * (attempt + 1)));
        }
      }
      controller.clearReplayAgentCommand(agentCommand.requestId);
      if (controller.getSnapshot().modelId === state.modelId)
        controller.patch({ error: '历史回放命令未能确认 Host：' + failure });
    };
    return <HistoryReplayDialog queryId={queryId} initialTargetNs={state.replayStartNs} request={(operation, args, signal) => controller.request(operation, args, signal)}
      beginDisplay={() => ctx.vtsuiteWorkbench.telemetrySelection?.beginHistoryReplay?.()}
      command={command}
      onAgentCommandFinished={acknowledge}
      onClose={async outcome => {
        await controller.closeReplay(queryId);
        if (outcome?.error || outcome?.restore && !outcome.restore.liveRestored)
          controller.patch({ error: '回放已退出，但最新实时遥测未能确认：' + (outcome.error || '当前协议或数据范围已变化。') });
      }}/>
  }

  function AgentFigureOverlay() {
    const state = useHistory(controller);
    const consumerId = useRef(`history-ui-${Math.random().toString(36).slice(2)}`);
    useEffect(() => {
      const modelId = state.modelId;
      if (!modelId) return;
      const lifetime = new AbortController();
      let current: { request: Json; modelId: string; tabRef?: string; acknowledging?: boolean; finishing?: boolean } | undefined;
      const acknowledgeFailed = async (item: NonNullable<typeof current>, message: string) => {
        if (item.finishing || item.acknowledging) return;
        item.finishing = true;
        try {
          await requestInModel('query.figure.ack', { requestId: item.request.requestId, consumerId: consumerId.current,
            status: 'failed', message }, item.modelId);
        } catch { /* the Host may already have timed out or released this request */ }
        if (item.tabRef && controller.getSnapshot().tabs.some(tab => historyTabKey(tab) === item.tabRef))
          await controller.closeTab(item.tabRef);
        if (current === item) current = undefined;
      };
      const waitBeforeRetry = () => new Promise<void>(resolve => {
        if (lifetime.signal.aborted) { resolve(); return; }
        const timeout = setTimeout(done, 1_200);
        function done() { lifetime.signal.removeEventListener('abort', abort); resolve(); }
        function abort() { clearTimeout(timeout); done(); }
        lifetime.signal.addEventListener('abort', abort, { once: true });
      });
      const run = async () => {
        while (!lifetime.signal.aborted) {
          try {
            const pendingResult = await requestInModel('query.figure.pending', { consumerId: consumerId.current }, modelId, lifetime.signal);
            const request = pendingResult.request as Json | null | undefined;
            if (!request) continue;
            current = { request, modelId };
            try {
              if (request.consumerId && request.consumerId !== consumerId.current)
                throw new Error('Agent 图形请求由另一个工作区窗口领取。');
              const tabRef = controller.attachBorrowedFigure({ ...request, modelId: request.modelId ?? modelId });
              current.tabRef = tabRef;
              ctx.layout.selectPanel(PANEL);
              const receipt = await waitForAgentFigureRender(request, lifetime.signal);
              if (lifetime.signal.aborted) throw new Error('型号工作区已切换。');
              current.acknowledging = true;
              try {
                const acknowledgment = await requestInModel('query.figure.ack', {
                  requestId: request.requestId, consumerId: consumerId.current, status: 'rendered',
                  queryId: request.queryId, plotType: request.plotType, fromNs: request.fromNs, toNs: request.toNs,
                  variableIds: request.variableIds, pointCount: receipt.pointCount, seriesCount: receipt.seriesCount,
                  axisKey: receipt.axisKey, axes: receipt.axes, empty: receipt.pointCount === 0,
                  ...(receipt.pngBase64 ? { pngBase64: receipt.pngBase64 } : {}),
                }, modelId);
                if (acknowledgment.accepted !== true) throw new Error('Host 未接受历史图窗的渲染确认。');
              } catch (error) { current.acknowledging = false; throw error; }
              current = undefined;
            } catch (error) {
              await acknowledgeFailed(current!, error instanceof Error ? error.message : String(error));
              if (lifetime.signal.aborted) return;
            }
          } catch (error) {
            if (lifetime.signal.aborted) return;
            await waitBeforeRetry();
          }
        }
      };
      void run();
      return () => {
        lifetime.abort();
        const item = current;
        if (item) void acknowledgeFailed(item, '型号工作区已切换或关闭，无法继续显示图形。');
      };
    }, [state.modelId]);
    return null;
  }

  function SourceDialog({ onClose }: { onClose(): void }) {
    const state = useHistory(controller);
    const [query, setQuery] = useState('');
    const [directoryInput, setDirectoryInput] = useState(state.sourceDirectory);
    useEffect(() => setDirectoryInput(state.sourceDirectory), [state.sourceDirectory]);
    const visibleSources = state.sources.filter(source => {
      const text = [source.displayName, source.name, source.id, source.recordingId, source.sessionId,
        source.startedNs, source.endedNs, source.databasePath].join(' ').toLocaleLowerCase();
      return query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean).every(word => text.includes(word));
    });
    const toggle = (sourceId: string) => {
      controller.setSelectedSources(state.selectedSourceIds.includes(sourceId)
        ? state.selectedSourceIds.filter(id => id !== sourceId) : [...state.selectedSourceIds, sourceId]);
    };
    const chooseDirectory = async () => {
      try {
        const directory = await ctx.uiWorkspace.pickDirectory();
        if (directory) await controller.loadSources(directory);
      } catch (error) { controller.patch({ error: error instanceof Error ? error.message : String(error) }); }
    };
    const scanDirectory = async () => {
      if (!directoryInput.trim()) {
        controller.patch({ error: '请输入或选择包含本地录制文件的目录。' });
        return;
      }
      await controller.loadSources(directoryInput.trim());
    };
    const confirm = async (sourceIds = state.selectedSourceIds) => {
      if (sourceIds.length) {
        if (sourceIds.length !== state.selectedSourceIds.length
            || sourceIds.some((id, index) => id !== state.selectedSourceIds[index])) await controller.setSelectedSources(sourceIds);
        const latest = controller.getSnapshot();
        const selected = latest.sources.filter(item => sourceIds.includes(String(item.id ?? item.recordingId)));
        const starts = selected.map(item => String(item.fromNs ?? item.minReceiveNs ?? item.min_receive_ns ?? '')).filter(value => /^\d+$/.test(value)).map(BigInt);
        const ends = selected.map(item => String(item.toExclusiveNs ?? item.to_exclusive_ns ?? '')).filter(value => /^\d+$/.test(value)).map(BigInt);
        const lastReceives = selected.map(item => String(item.maxReceiveNs ?? item.max_receive_ns ?? '')).filter(value => /^\d+$/.test(value)).map(value => BigInt(value) + 1n);
        ends.push(...lastReceives);
        if (starts.length && ends.length) {
          const fromNs = starts.reduce((minimum, value) => value < minimum ? value : minimum);
          const toNs = ends.reduce((maximum, value) => value > maximum ? value : maximum);
          controller.patch({ queryFrom: nsToLocalInput(fromNs.toString()), exactFromNs: fromNs.toString(),
            queryTo: nsToLocalInput(toNs.toString()), exactToNs: toNs.toString() });
        } else controller.patch({ notice: '所选录制暂无接收样本，时间草稿保持不变。' });
      }
      onClose();
    };
    return <HistoryDialog title="选择本地 SQLite 录制" onClose={onClose}>
        <header><strong>选择本地 SQLite 录制</strong><button className="vh-btn small" aria-label="关闭" onClick={onClose}>×</button></header>
        <div className="vh-dialog-body">
          <div className="vh-input-row vh-space"><input aria-label="本地录制目录" value={directoryInput}
              onKeyDown={event => { if (event.key === 'Enter' && !event.nativeEvent.isComposing) { event.preventDefault(); if (!state.loading) void scanDirectory(); } }}
              onChange={event => setDirectoryInput(event.target.value)} placeholder="输入或粘贴本地录制目录"/>
            <button className="vh-btn" disabled={!!state.loading} onClick={() => void scanDirectory()}>扫描目录</button>
            <button className="vh-btn" disabled={!!state.loading} onClick={() => void chooseDirectory()}>浏览…</button>
            <button className="vh-btn" disabled={!!state.loading} onClick={() => void controller.loadSources()}>刷新</button></div>
          <p className="vh-info vh-space">每条录制由 `.sqlite` 与同 ID 的 `.protocol.json` 组成。来源按目录中的本地录制文件列出。</p>
          <div className="vh-input-row vh-space"><input aria-label="筛选来源" value={query} onChange={event => setQuery(event.target.value)} placeholder="按名称、标识或时间搜索"/></div>
          <div className="vh-source-list" role="listbox" aria-multiselectable="true">
            {visibleSources.map(source => {
              const id = String(source.id ?? source.recordingId ?? source.sessionId ?? '');
              const selected = state.selectedSourceIds.includes(id);
              const shortId = id.length > 20 ? `${id.slice(0, 8)}…${id.slice(-4)}` : id;
              const rangeStart = source.fromNs ?? source.minReceiveNs;
              const name = String(source.displayName ?? source.name ?? shortId);
              return <div className="vh-source-item" role="option" aria-selected={selected} tabIndex={0} key={id}
                title={id} onClick={() => toggle(id)} onDoubleClick={() => { void confirm([id]); }}
                onKeyDown={event => {
                  if (event.key === 'Enter') { event.preventDefault(); void confirm([id]); }
                  else if (event.key === ' ') { event.preventDefault(); toggle(id); }
                }}>
                <input type="checkbox" checked={selected} readOnly aria-label={'选择 ' + name}/>
                <strong>{name}</strong>
                <small>{[source.recordingState,
                  rangeStart ? nsToLocalInput(String(rangeStart)) : '',
                  source.toExclusiveNs ? nsToLocalInput(String(source.toExclusiveNs)) : ''].filter(Boolean).join(' · ')}</small>
              </div>;
            })}
            {!visibleSources.length && <div className="vh-empty"><strong>{state.loading ? '正在读取录制…' : '未找到本地录制'}</strong></div>}
          </div>
          {state.error && <p role="alert" className="vh-error">{state.error}</p>}
        </div>
        <footer><span className="vh-info" style={{ marginRight: 'auto' }}>{state.selectedSourceIds.length ? `已限定 ${state.selectedSourceIds.length} 个录制` : '默认按时间范围自动跨录制查询'}</span>
        {state.selectedSourceIds.length > 0 && <button className="vh-btn" onClick={() => { void controller.setSelectedSources([]); onClose(); }}>按时间自动匹配</button>}
        <button className="vh-btn" onClick={onClose}>取消</button>
        <button className="vh-btn vtm-confirm-action" disabled={!state.selectedSourceIds.length} onClick={() => void confirm()}>确定</button>
        </footer>
    </HistoryDialog>;
  }

  function VariableSelection({ state }: { state: HistoryState }) {
    const terms = state.variableQuery.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
    const filtered = state.variables.filter(variable => {
      const text = [variable.telemetryId ?? variable.id, variable.id, variable.name, variable.variableName,
        variable.sourceSymbol, variable.unit, variable.group, variable.sourceId].join(' ').toLocaleLowerCase();
      return terms.every(term => text.includes(term));
    });
    const sourceLabel = (sourceId: string) => String(state.sources.find(item => String(item.id) === sourceId)?.name ?? sourceId);
    return <>
      <div className="vh-input-row vh-variable-search"><input aria-label="搜索历史参数" value={state.variableQuery}
        onChange={event => controller.patch({ variableQuery: event.target.value })} placeholder="ID / 名称 / 变量名"/>
        <span className="vh-muted">{filtered.length}</span></div>
      <div className="vh-variables" role="listbox" aria-label="历史参数目录" aria-multiselectable="true">
        {filtered.map(variable => {
          const checked = state.selectedVariables.some(item => historyVariableKey(item) === historyVariableKey(variable));
          return <label className="vh-variable-row" key={historyVariableKey(variable)} title={variable.id}>
            <input type="checkbox" checked={checked} onChange={() => controller.toggleVariable(variable)}/>
            <span className="vh-variable-main"><strong>{variable.name || variable.id}{variable.unit ? ' (' + variable.unit + ')' : ''}</strong>
            <small>{variable.telemetryId ?? variable.id}{variable.variableName ? ' · ' + variable.variableName : ''}{state.selectedSourceIds.length > 1 && variable.sourceId ? ' · ' + sourceLabel(variable.sourceId) : ''}</small></span>
          </label>;
        })}
        {!state.variables.length && <div className="vh-empty"><strong>请先加载遥测协议或选择录制目录以读取参数目录</strong></div>}
        {state.variables.length > 0 && !filtered.length && <div className="vh-empty"><strong>没有匹配参数</strong></div>}
      </div>
    </>;
  }

  function ExportDialog({ tab, kind, close }: { tab: HistoryQueryTab; kind: 'export' | 'report'; close(): void }) {
    const state = useHistory(controller);
    const [filename, setFilename] = useState(kind === 'report' ? '历史查询报告.docx' : '历史查询.xlsx');
    const [format, setFormat] = useState<'csv' | 'xlsx'>('xlsx');
    const [mode, setMode] = useState<HistoryValueMode>(kind === 'report' ? tab.valueMode : 'engineering');
    const [viewport, setViewport] = useState(false);
    const [templates, setTemplates] = useState<HistoryReportTemplate[]>([]);
    const [templateId, setTemplateId] = useState('');
    const [draft, setDraft] = useState<HistoryReportTemplate>();
    const [removing, setRemoving] = useState(false);
    const [templateError, setTemplateError] = useState('');
    const [outputError, setOutputError] = useState('');
    const [writing, setWriting] = useState(false);
    const outputRequest = useRef<AbortController>();
    useEffect(() => () => outputRequest.current?.abort(), []);
    const chosen = templates.find(template => template.id === templateId);
    useEffect(() => {
      if (kind !== 'report') return;
      const request = new AbortController();
      void controller.request('report.templates.list', {}, request.signal)
        .then(result => {if (!request.signal.aborted) setTemplates(result.templates);})
        .catch(error => {if (!request.signal.aborted) setTemplateError(error.message);});
      return () => request.abort();
    }, [kind, state.modelId]);
    const saveTemplate = async () => {
      if (!draft) return;
      try {
        const result = await controller.request('report.templates.save', { template: draft });
        setTemplates(result.templates);
        setTemplateId(draft.id || result.templates.at(-1)?.id || '');
        setDraft(undefined); setTemplateError('');
      } catch (error) { setTemplateError(error instanceof Error ? error.message : String(error)); }
    };
    const removeTemplate = async () => {
      try {
        const result = await controller.request('report.templates.remove', { templateId });
        setTemplates(result.templates); setTemplateId(''); setRemoving(false); setTemplateError('');
      } catch (error) { setTemplateError(error instanceof Error ? error.message : String(error)); }
    };
    const doExport = async () => {
      if (outputRequest.current) return;
      const request = new AbortController();
      outputRequest.current = request;
      setWriting(true);
      setOutputError('');
      try {
        const plotImages = kind === 'report' && (chosen ?? defaultReportTemplate).sections.includes('figures') ? await captureHistoryFigures() : [];
        request.signal.throwIfAborted();
        const result = await controller.request(kind === 'report' ? 'query.report' : 'query.export', {
          queryId: tab.queryId, filename, format, valueMode: mode,
          ...(viewport ? { fromNs: tab.plotFromNs ?? tab.fromNs, toNs: tab.plotToNs ?? tab.toNs } : {}),
          ...(plotImages.length ? { plotImages } : {}),
          ...(templateId ? { templateId } : {}),
        }, request.signal);
        if (request.signal.aborted) return;
        controller.patch({ notice: `已保存 ${result.rows ?? 0} 行：${result.path}` });
        close();
      } catch (error) {
        if (!request.signal.aborted) setOutputError(error instanceof Error ? error.message : String(error));
      } finally {
        if (outputRequest.current === request) { outputRequest.current = undefined; setWriting(false); }
      }
    };
    const cancelOutput = () => {
      if (!outputRequest.current) { close(); return; }
      outputRequest.current.abort();
      setOutputError('已取消导出。');
    };
    return <Modal title={kind === 'report' ? '生成查询报告' : '导出历史数据'} onClose={cancelOutput}
      footer={<><button className="vh-btn" onClick={cancelOutput}>{writing ? '取消导出' : '取消'}</button>
        <button className="vh-btn vtm-confirm-action" disabled={!filename.trim() || writing || !!state.loading || !!draft || removing}
          onClick={() => void doExport()}>{kind === 'report' ? '生成报告' : '导出'}</button></>}>
      {kind === 'report' && <>
        <div className="vh-result-toolbar"><label>报告模板<select aria-label="报告模板" value={templateId} onChange={event => {setTemplateId(event.target.value);setRemoving(false);setDraft(undefined);}}>
          <option value="">默认模板</option>{templates.map(template => <option key={template.id} value={template.id}>{template.name}</option>)}</select></label>
          <button className="vh-btn" onClick={() => {setRemoving(false);setDraft({...defaultReportTemplate,name:''});}}>新建…</button>
          <button className="vh-btn" disabled={!chosen} onClick={() => {setRemoving(false);setDraft(chosen);}}>编辑…</button>
          <button className="vh-btn" disabled={!chosen} onClick={() => setRemoving(true)}>删除…</button>
        </div>
        {removing && <p>删除模板「{chosen?.name}」？ <button className="vh-btn" onClick={() => void removeTemplate()}>确认删除</button> <button className="vh-btn" onClick={() => setRemoving(false)}>保留</button></p>}
        {draft && <fieldset className="vh-form-grid"><legend>报告模板</legend>
          <label>模板名称<input value={draft.name} onChange={event => setDraft({...draft,name:event.target.value})}/></label>
          <label>报告标题<input value={draft.title} onChange={event => setDraft({...draft,title:event.target.value})}/></label>
          <label>预览行数<input type="number" min="1" max="100" value={draft.previewRows} onChange={event => setDraft({...draft,previewRows:Number(event.target.value)})}/></label>
          <label className="vh-wide">说明<textarea value={draft.notes} onChange={event => setDraft({...draft,notes:event.target.value})}/></label>
          <div className="vh-wide">{[...draft.sections,...reportSections.filter(section=>!draft.sections.includes(section))].map(section => {
            const index = draft.sections.indexOf(section);
            return <div className="vh-result-toolbar" key={section}><label><input type="checkbox" checked={index>=0} onChange={event => setDraft({...draft,sections:event.target.checked?[...draft.sections,section]:draft.sections.filter(item=>item!==section)})}/>{reportSectionNames[section]}</label>
              <button className="vh-btn" disabled={index<=0} onClick={() => {const sections=[...draft.sections];[sections[index-1],sections[index]]=[sections[index]!,sections[index-1]!];setDraft({...draft,sections});}}>上移</button></div>;
          })}</div>
          <button className="vh-btn vtm-confirm-action" onClick={() => void saveTemplate()}>保存模板</button><button className="vh-btn" onClick={() => setDraft(undefined)}>取消编辑</button>
        </fieldset>}
        {templateError && <p className="vh-error" role="alert">{templateError}</p>}
      </>}
      {kind === 'export' && <label className="vh-field">格式<select disabled={writing} value={format} onChange={event => {const next=event.target.value as 'csv'|'xlsx';setFormat(next);setFilename(value=>value.trim() ? value.replace(/\.[^.\\/]*$/,'')+'.'+next : '');}}><option value="xlsx">XLSX</option><option value="csv">CSV</option></select></label>}
      <label className="vh-field">文件名<input disabled={writing} value={filename} onChange={event => setFilename(event.target.value)}/></label>
      <label className="vh-field">导出内容<select disabled={writing} value={mode} onChange={event => setMode(event.target.value as HistoryValueMode)}><option value="engineering">工程值</option><option value="raw">源码</option><option value="both">源码与工程值</option></select></label>
      {(tab.plotFromNs || tab.plotToNs) && <label><input type="checkbox" checked={viewport} onChange={event => setViewport(event.target.checked)}/>仅使用当前绘图视窗</label>}
      <p className="vh-info">导出整个已冻结查询范围，不受当前表页、采样显示或滚动位置影响。文件写入当前型号「历史查询」目录；无型号时写入当前 DSH Profile 的历史导出目录。</p>
      {outputError && <p className="vh-error" role="alert">{outputError}</p>}
    </Modal>;
  }

  function Modal({ title, onClose, footer, children, wide = false }: { title: string; onClose(): void; footer: React.ReactNode; children: React.ReactNode; wide?: boolean }) {
    return <HistoryDialog title={title} onClose={onClose} className={wide ? 'wide' : ''}>
        <header><strong>{title}</strong><button className="vh-btn small" aria-label="关闭" onClick={onClose}>×</button></header>
        <div className="vh-dialog-body">{children}</div><footer>{footer}</footer>
    </HistoryDialog>;
  }

  type OutputTarget = { id: string; kind: 'export' | 'report' };
  function QueryDetails({ tab, sourceName }: { tab: HistoryQueryTab; sourceName(id: string): string }) {
    return <div className="vh-diagnostics">
      <button className="vh-btn" onClick={() => downloadHistoryDiagnostics('history-query-diagnostics.json', {
        queryId: tab.queryId, sourceIds: tab.sourceIds, fromNs: tab.fromNs, toNs: tab.toNs,
        sampling: tab.sampling, totalRows: tab.totalRows, warnings: tab.warnings, diagnostics: tab.diagnostics,
      })}>导出诊断…</button>
      {[['查询 ID',tab.queryId],['数据来源',tab.sourceIds.map(sourceName).join('、')],['接收时间下界（含）',tab.fromNs],
        ['接收时间上界（不含）',tab.toNs],['参数数量',tab.columns.length],['读取模式',tab.sampling === 'raw' ? '原始采样' : '每秒末次'],
        ['已读取行数',tab.pages.reduce((count,page)=>count+page.length,0)],['总行数',tab.totalRows ?? '读取到最后一页后显示'],
        ['部分覆盖',tab.warnings.length ? '有诊断，请核对下方信息' : 'Native 未报告部分覆盖']].map(([label,value]) =>
        <dl className="vh-diagnostic" key={label}><dt>{String(label)}</dt><dd>{String(value)}</dd></dl>)}
      {tab.warnings.map((warning,index)=><p key={index} className="vh-error">{warning}</p>)}
      {tab.diagnostics.map((diagnostic,index)=><pre key={index}>{JSON.stringify(diagnostic,null,2)}</pre>)}
    </div>;
  }

  function HistoryResultContent({ tab, sourceName, copy, onOutput, onSample }: {
    tab: HistoryQueryTab; sourceName(id: string): string; copy(matrix: ClipboardMatrix): void;
    onOutput(target: OutputTarget): void; onSample(sample: Json): void;
  }) {
    const tableMoreRef = useRef<HTMLDetailsElement>(null);
    const dismissMore = useDismissibleDetails(tableMoreRef);
    return <>
      {tab.view !== 'plot' && <div className="vh-result-toolbar">
        <label>显示<select aria-label="历史值模式" value={tab.valueMode} onChange={event => void controller.setValueMode(historyTabKey(tab), event.target.value as HistoryValueMode)}>
          <option value="engineering">解码值</option><option value="raw">源码</option><option value="both">源码 + 解码值</option>
        </select></label>
        <label>采样方式<select aria-label="历史采样" value={tab.sampling} onChange={event => void controller.setSampling(historyTabKey(tab), event.target.value as HistorySampling)}>
          <option value="raw">原始采样</option><option value="second">每秒末次</option>
        </select></label>
        <span className="vh-result-toolbar-spacer" aria-hidden="true"/>
        {tab.view === 'table'
          ? <button className="vh-btn" onClick={() => controller.setTabView(historyTabKey(tab), 'plot')}>绘图</button>
          : <button className="vh-btn" onClick={() => controller.setTabView(historyTabKey(tab), 'table')}>数据表</button>}
        <button className="vh-btn" onClick={() => onOutput({ id: historyTabKey(tab), kind: 'export' })}>导出…</button>
        <details ref={tableMoreRef} className="vh-table-more"
          {...dismissMore}><summary>更多</summary><div>
          <button className="vh-btn" onClick={event => {
            event.currentTarget.closest('details')?.removeAttribute('open');
            controller.setTabView(historyTabKey(tab), 'diagnostics');
          }}>查询诊断</button>
        </div></details>
        <button className="vh-btn" onClick={() => onOutput({ id: historyTabKey(tab), kind: 'report' })}>生成报告…</button>
        <button className="vh-btn" onClick={() => openReplay(tab.queryId)}>全遥测回放…</button>
      </div>}
      {tab.view === 'plot' ? <HistoryFigures tab={tab} controller={controller} onSample={onSample}
        onExport={() => onOutput({ id: historyTabKey(tab), kind: 'export' })} onReport={() => onOutput({ id: historyTabKey(tab), kind: 'report' })}
        onReplay={fromNs => controller.startReplay(tab.queryId, false, false, undefined, fromNs)}/>
        : tab.view === 'diagnostics' ? <QueryDetails tab={tab} sourceName={sourceName}/>
        : <div className="vh-result-body"><ResultTable tab={tab} onCopy={copy}/></div>}
    </>;
  }

  function Workspace(props: PanelProps) {
    const state = useHistory(controller);
    const modelLibrary = useSyncExternalStore(library.subscribe, library.getSnapshot);
    const model = modelLibrary.models.find(item => item.id === state.modelId);
    const activeTab = state.tabs.find(tab => historyTabKey(tab) === state.activeTabId);
    const [conditionsCollapsed, setConditionsCollapsed] = useState(() => {
      try { return localStorage.getItem('vtsuite.history.conditionsCollapsed') === 'true'; } catch { return false; }
    });
    const [conditionsWidth, setConditionsWidth] = useState(() => {
      try { return Math.max(280, Math.min(520, Number(localStorage.getItem('vtsuite.history.conditionsWidth')) || 300)); } catch { return 300; }
    });
    const layoutRef = useRef<HTMLDivElement>(null);
    const resultsRef = useRef<HTMLElement>(null);
    const [variableBrowserOpen, setVariableBrowserOpen] = useState(false);
    const [sourceOpen, setSourceOpen] = useState(false);
    const [templateOpen, setTemplateOpen] = useState(false);
    const [templateName, setTemplateName] = useState('');
    const [templateMenuOpen, setTemplateMenuOpen] = useState(false);
    const [templateManagerOpen, setTemplateManagerOpen] = useState(false);
    const [templateFileError, setTemplateFileError] = useState('');
    const [monitorPicker, setMonitorPicker] = useState<{ templates: Json[]; selectedId: string; query: string; loading: boolean; error: string }>();
    const templateMenuRef = useRef<HTMLDivElement>(null);
    const templateFileRef = useRef<HTMLInputElement>(null);
    const [variablePickerOpen, setVariablePickerOpen] = useState(false);
    const [variablePickerLimit, setVariablePickerLimit] = useState(60);
    const [variablePickerActiveIndex, setVariablePickerActiveIndex] = useState(-1);
    const [variablePickerStyle, setVariablePickerStyle] = useState<React.CSSProperties>();
    const variablePickerRef = useRef<HTMLDivElement>(null);
    const variableSearchInputRef = useRef<HTMLInputElement>(null);
    const [selectedDraftKeys, setSelectedDraftKeys] = useState<string[]>([]);
    const draftAnchor = useRef('');
    const draftList = useRef<HTMLDivElement>(null);
    const [draftMenu, setDraftMenu] = useState<{ x: number; y: number; keys: string[]; label: string }>();
    const draftMenuRef = useRef<HTMLDivElement>(null);
    useEffect(() => {
      if (!draftMenu) return;
      draftMenuRef.current?.querySelector<HTMLButtonElement>('button')?.focus();
      const dismiss = (event: PointerEvent) => {
        if (!draftMenuRef.current?.contains(event.target as Node)) setDraftMenu(undefined);
      };
      window.addEventListener('pointerdown', dismiss);
      return () => window.removeEventListener('pointerdown', dismiss);
    }, [draftMenu]);
    const [collapsedSelectedGroups, setCollapsedSelectedGroups] = useState<Set<string>>(() => new Set());
    const [outputModal, setOutputModal] = useState<OutputTarget>();
    const outputTab = state.tabs.find(tab => historyTabKey(tab) === outputModal?.id);
    const [paneSelection, setPaneSelection] = useState<Partial<Record<'left' | 'right', string>>>({});
    const [splitPercent, setSplitPercent] = useState(50);
    const [renameTab, setRenameTab] = useState<{ id: string; title: string }>();
    const [detailsTabId, setDetailsTabId] = useState<string>();
    const panesRef = useRef<HTMLDivElement>(null);
    const detailsTab = state.tabs.find(tab => historyTabKey(tab) === detailsTabId);
    const leftTabs = state.tabs.filter(tab => !tab.historyPane || tab.historyPane === 'left');
    const rightTabs = state.tabs.filter(tab => tab.historyPane === 'right');
    const floatingTabs = state.tabs.filter(tab => tab.historyPane === 'float-left' || tab.historyPane === 'float-right');
    const activePane = activeTab?.historyPane ?? 'left';
    useEffect(() => {
      if (!activeTab || (activePane !== 'left' && activePane !== 'right')) return;
      setPaneSelection(selection => selection[activePane] === state.activeTabId ? selection : { ...selection, [activePane]: state.activeTabId });
    }, [activePane, state.activeTabId, !!activeTab]);
    const activateResult = (id: string) => {
      if (controller.getSnapshot().activeTabId !== id) controller.activateTab(id);
    };
    const moveTab = (id: string, pane: HistoryQueryTab['historyPane']) => {
      controller.updateTab(id, { historyPane: pane });
      activateResult(id);
    };
    const setSplit = (percent: number) => setSplitPercent(Math.min(75, Math.max(25, percent)));
    const saveTabName = () => {
      const title = renameTab?.title.trim();
      if (!title || !renameTab) return;
      controller.updateTab(renameTab.id, { title });
      setRenameTab(undefined);
    };
    const [sampleModal, setSampleModal] = useState<Json>(), [agentOpen, setAgentOpen] = useState(false);
    const [queryStartLoading, setQueryStartLoading] = useState(false);
    const [queryStartKind, setQueryStartKind] = useState<'table' | 'plot' | 'replay'>('table');
    const [queryElapsedMs, setQueryElapsedMs] = useState(0);
    useEffect(() => {
      if (!queryStartLoading) { setQueryElapsedMs(0); return; }
      const started = Date.now();
      setQueryElapsedMs(0);
      const timer = window.setInterval(() => setQueryElapsedMs(Date.now() - started), 100);
      return () => window.clearInterval(timer);
    }, [queryStartLoading]);
    const defaultRecordingDir = useMemo(() => {
      const dirs = modelLibrary.sources.filter(source => source.type === 'directory' && source.exists !== false);
      const preferred = dirs.find(source => source.category === '试验数据' || source.displayName === '数据') ?? dirs[0];
      return preferred?.absolutePath ?? '';
    }, [modelLibrary.sources]);
    useEffect(() => {
      controller.restoreTemplates();
      const snapshot = controller.getSnapshot();
      const hasCached = snapshot.variables.length > 0 || snapshot.sources.length > 0;
      void controller.loadSources(undefined, defaultRecordingDir, { preserve: hasCached });
    }, [controller, state.modelId, defaultRecordingDir]);
    useEffect(() => {
      try { localStorage.setItem('vtsuite.history.conditionsCollapsed', String(conditionsCollapsed)); } catch { /* layout preference is optional */ }
    }, [conditionsCollapsed]);
    useEffect(() => {
      try { localStorage.setItem('vtsuite.history.conditionsWidth', String(conditionsWidth)); } catch { /* layout preference is optional */ }
    }, [conditionsWidth]);
    useEffect(() => {
      if (!templateMenuOpen) return;
      const dismiss = (event: PointerEvent) => {
        if (!templateMenuRef.current?.contains(event.target as Node)) setTemplateMenuOpen(false);
      };
      const escape = (event: KeyboardEvent) => { if (event.key === 'Escape') setTemplateMenuOpen(false); };
      const onBlur = () => setTemplateMenuOpen(false);
      document.addEventListener('pointerdown', dismiss, true);
      document.addEventListener('keydown', escape);
      window.addEventListener('blur', onBlur);
      return () => {
        document.removeEventListener('pointerdown', dismiss, true);
        document.removeEventListener('keydown', escape);
        window.removeEventListener('blur', onBlur);
      };
    }, [templateMenuOpen]);
    useEffect(() => {
      if (!variablePickerOpen) return;
      const dismiss = (event: PointerEvent) => {
        if (!variablePickerRef.current?.contains(event.target as Node)) setVariablePickerOpen(false);
      };
      const escape = (event: KeyboardEvent) => { if (event.key === 'Escape') setVariablePickerOpen(false); };
      const onBlur = () => setVariablePickerOpen(false);
      document.addEventListener('pointerdown', dismiss, true);
      document.addEventListener('keydown', escape);
      window.addEventListener('blur', onBlur);
      return () => {
        document.removeEventListener('pointerdown', dismiss, true);
        document.removeEventListener('keydown', escape);
        window.removeEventListener('blur', onBlur);
      };
    }, [variablePickerOpen]);
    useEffect(() => {
      const availableKeys = new Set(state.selectedVariables.map(historyVariableKey));
      setSelectedDraftKeys(current => {
        const next = current.filter(key => availableKeys.has(key));
        return next.length === current.length ? current : next;
      });
    }, [state.selectedVariables]);
    const sourceName = (id: string) => {
      const source = state.sources.find(item => String(item.id ?? item.recordingId) === id);
      const display = String(source?.displayName ?? source?.name ?? '');
      if (!display || display === id || display === source?.databasePath || display.toLocaleLowerCase().endsWith('.sqlite'))
        return `录制 ${id.slice(0,8)}…`;
      return display.length > 32 ? `${display.slice(0,24)}…` : display;
    };
    const sourceSummary = state.selectedSourceIds.length
      ? `${sourceName(state.selectedSourceIds[0]!)}${state.selectedSourceIds.length > 1 ? ` 等 ${state.selectedSourceIds.length} 个录制` : ''}`
      : state.sourceDirectory ? '按时间跨录制（自动）' : '尚未选择录制目录';
    const chosenRows = useMemo(() => new Set(activeTab?.selectedCells.map(cell => cell.row) ?? []), [activeTab?.selectedCells]);
    const openSourceChooser = () => {
      setSourceOpen(true);
      if (!state.sources.length && state.loading !== '本地录制') void controller.loadSources(undefined, defaultRecordingDir);
    };
    const queryDisabled = queryStartLoading || !!state.loading || !!state.variableResolutionIssues.length ||
      !state.selectedVariables.length;
    const executeQuery = async (view: 'table' | 'plot' | 'replay') => {
      setQueryStartKind(view);
      setQueryStartLoading(true);
      try {
        const pixelWidth = Math.max(240, Math.round((resultsRef.current?.getBoundingClientRect().width ?? window.innerWidth) - 18));
        const queryId = await controller.openQuery(view, pixelWidth);
        if (queryId && view === 'replay') openReplay(queryId,true);
      } finally { setQueryStartLoading(false); }
    };
    const saveQueryTemplateFile = () => {
      const document = queryTemplateDocument(state.selectedVariables, state.draftValueMode, state.sampling);
      const url = URL.createObjectURL(new Blob([JSON.stringify(document, null, 2)], { type: 'application/json' }));
      const anchor = window.document.createElement('a');
      anchor.href = url;
      anchor.download = '历史查询模板.json';
      anchor.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      controller.patch({ notice: '查询模板已保存。' });
      setTemplateMenuOpen(false);
    };
    const loadQueryTemplateFile = async (file?: File) => {
      if (!file) return;
      setTemplateFileError('');
      try {
        const document = JSON.parse(await file.text()) as Json;
        controller.applyQueryTemplate(document);
        setTemplateFileError('');
      } catch (error) {
        setTemplateFileError(error instanceof Error ? error.message : String(error));
      } finally {
        if (templateFileRef.current) templateFileRef.current.value = '';
        setTemplateMenuOpen(false);
      }
    };
    const openMonitoringTemplates = async () => {
      setTemplateMenuOpen(false);
      setMonitorPicker({ templates: [], selectedId: '', query: '', loading: true, error: '' });
      if (!state.modelId) {
        setMonitorPicker({ templates: [], selectedId: '', query: '', loading: false, error: '请先选择型号。' });
        return;
      }
      const remote = monitoringTemplatesRemote();
      if (!remote) {
        setMonitorPicker({ templates: [], selectedId: '', query: '', loading: false, error: '请先启用状态监视插件。' });
        return;
      }
      try {
        const response = await remote.request('templates', { modelId: state.modelId });
        if (!response.ok) throw new Error(response.error?.message ?? '读取监视模板失败。');
        const templates = (response.value?.templates ?? []) as Json[];
        setMonitorPicker({ templates, selectedId: String(templates[0]?.templateId ?? ''), query: '', loading: false,
          error: templates.length ? '' : '当前型号没有监视模板。' });
      } catch (error) {
        setMonitorPicker({ templates: [], selectedId: '', query: '', loading: false,
          error: error instanceof Error ? error.message : String(error) });
      }
    };
    const addMonitoringTemplate = () => {
      const template = monitorPicker?.templates.find(item => String(item.templateId) === monitorPicker.selectedId);
      if (!template) return;
      controller.appendTemplateVariables(monitoringTemplateReferences(template));
      setMonitorPicker(undefined);
    };
    const monitorTemplates = (monitorPicker?.templates ?? []).filter(template =>
      `${template.name ?? ''} ${template.folder ?? ''}`.toLocaleLowerCase().includes((monitorPicker?.query ?? '').trim().toLocaleLowerCase()));
    const selectedMonitorTemplate = monitorPicker?.templates.find(template => String(template.templateId) === monitorPicker.selectedId);
    const selectedMonitorReferences = selectedMonitorTemplate ? monitoringTemplateReferences(selectedMonitorTemplate) : [];
    const variableRows = state.selectedVariables;
    const variableGroups = [...variableRows.reduce((groups, variable) => {
      const key = variable.group || variable.packetId || '未分类';
      groups.set(key, [...(groups.get(key) ?? []), variable]);
      return groups;
    }, new Map<string, HistoryVariable[]>())];
    const toggleSelectedGroup = (group: string) => setCollapsedSelectedGroups(current => {
      const next = new Set(current);
      if (next.has(group)) next.delete(group); else next.add(group);
      return next;
    });
    const liveDraftKeys = new Set(variableRows.map(historyVariableKey));
    const selectedDraftKeySet = new Set(selectedDraftKeys.filter(key => liveDraftKeys.has(key)));
    const visibleDraftKeys = variableGroups.flatMap(([group, variables]) =>
      collapsedSelectedGroups.has(group) ? [] : variables.map(historyVariableKey));
    const selectDraft = (key: string, extend: boolean, toggle: boolean) => {
      const anchor = visibleDraftKeys.indexOf(draftAnchor.current);
      if (extend && anchor >= 0) {
        const current = visibleDraftKeys.indexOf(key);
        const range = visibleDraftKeys.slice(Math.min(anchor, current), Math.max(anchor, current) + 1);
        setSelectedDraftKeys(toggle ? [...new Set([...selectedDraftKeySet, ...range])] : range);
      } else {
        draftAnchor.current = key;
        setSelectedDraftKeys(toggle
          ? selectedDraftKeySet.has(key) ? [...selectedDraftKeySet].filter(item => item !== key) : [...selectedDraftKeySet, key]
          : [key]);
      }
    };
    const removeDraftKeys = (keys: Set<string>) => {
      controller.removeVariables(variableRows.filter(variable => keys.has(historyVariableKey(variable))));
      setSelectedDraftKeys([]);
      draftAnchor.current = '';
    };
    const openDraftMenu = (event: { clientX: number; clientY: number; preventDefault(): void; stopPropagation(): void },
      keys: string[], label: string) => {
      event.preventDefault();
      event.stopPropagation();
      if (!keys.length) return;
      setDraftMenu({ x: Math.min(event.clientX, window.innerWidth - 188), y: Math.min(event.clientY, window.innerHeight - 48), keys, label });
    };
    const allFiltered = state.variableQuery ? state.variables.filter(variable => {
      const words = state.variableQuery.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
      const search = [variable.telemetryId ?? variable.id, variable.id, variable.name, variable.variableName, variable.sourceSymbol, variable.unit, variable.group].join(' ').toLocaleLowerCase();
      return words.every(word => search.includes(word));
    }) : state.variables;
    const visibleVariableMatches = allFiltered.slice(0, variablePickerLimit);
    useLayoutEffect(() => {
      if (!variablePickerOpen) { setVariablePickerStyle(undefined); return; }
      const updatePosition = () => {
        const anchor = variablePickerRef.current?.querySelector<HTMLElement>('.vh-variable-search') ?? variablePickerRef.current;
        if (!anchor) return;
        const rect = anchor.getBoundingClientRect();
        const width = Math.min(Math.max(rect.width, 300), Math.max(220, window.innerWidth - 16));
        const left = Math.max(8, Math.min(rect.left, window.innerWidth - width - 8));
        const spaceBelow = Math.max(0, window.innerHeight - rect.bottom - 12);
        const spaceAbove = Math.max(0, rect.top - 48);
        const openAbove = spaceBelow < 180 && spaceAbove > spaceBelow;
        const maxHeight = Math.max(140, Math.min(340, openAbove ? spaceAbove : spaceBelow));
        setVariablePickerStyle(openAbove
          ? { position: 'fixed', left, bottom: Math.max(8, window.innerHeight - rect.top + 4), width, maxHeight }
          : { position: 'fixed', left, top: Math.min(window.innerHeight - 140, rect.bottom + 4), width, maxHeight });
      };
      updatePosition();
      window.addEventListener('resize', updatePosition);
      window.addEventListener('scroll', updatePosition, true);
      return () => {
        window.removeEventListener('resize', updatePosition);
        window.removeEventListener('scroll', updatePosition, true);
      };
    }, [variablePickerOpen, conditionsWidth, conditionsCollapsed]);
    const resizeConditions = (event: React.PointerEvent<HTMLDivElement>) => {
      if (conditionsCollapsed || !layoutRef.current) return;
      const rect = layoutRef.current.getBoundingClientRect();
      setConditionsWidth(Math.max(280, Math.min(520, event.clientX - rect.left)));
    };
    const copy = async (matrix: ClipboardMatrix) => {
      const text = selectionToTsv(matrix);
      if (text === undefined) return;
      try { await navigator.clipboard.writeText(text); controller.patch({ notice: '已复制选中的表格单元格。', error: '' }); }
      catch { controller.patch({ error: '系统剪贴板不可用。' }); }
    };
    const renderResult = (tab: HistoryQueryTab) => <HistoryResultContent key={historyTabKey(tab)} tab={tab}
      sourceName={sourceName} copy={copy} onOutput={setOutputModal} onSample={setSampleModal}/>;
    const renderPane = (pane: 'left' | 'right', tabs: HistoryQueryTab[]) => {
      const selected = activePane === pane ? state.activeTabId : paneSelection[pane];
      const tab = tabs.find(item => historyTabKey(item) === selected) ?? tabs.at(-1);
      return <section className="vh-result-pane" key={pane} aria-label={pane === 'left' ? '左侧查询结果' : '右侧查询结果'}
        style={pane === 'left' && rightTabs.length ? { flex: '0 0 ' + splitPercent + '%' } : undefined}>
        <HistoryResultTabs tabs={tabs} pane={pane} activeTabId={tab ? historyTabKey(tab) : ''} onActivate={activateResult}
          onClose={id => controller.closeTab(id)} onMove={id => moveTab(id, pane === 'left' ? 'right' : 'left')}
          onFloat={id => moveTab(id, pane === 'left' ? 'float-left' : 'float-right')}
          onRename={item => setRenameTab({ id: historyTabKey(item), title: item.title })} onDetails={setDetailsTabId}/>
        {tab ? renderResult(tab) : <div className="vh-empty"><strong>暂无查询结果</strong></div>}
      </section>;
    };
    return <div className={'vh-shell' + (conditionsCollapsed ? ' conditions-collapsed' : '')}>
      <div className="vh-layout" ref={layoutRef}>
        <aside className="vh-conditions" style={{ flexBasis: conditionsCollapsed ? 22 : conditionsWidth }}>
          <div className="vh-conditions-head"><Mark/><h2>查询条件</h2><button className="vh-btn small" aria-label={conditionsCollapsed ? '展开查询条件' : '折叠查询条件'} onClick={() => setConditionsCollapsed(value => !value)}>{conditionsCollapsed ? '›' : '‹'}</button></div>
          <div className="vh-conditions-body">
            <section className="vh-section">
              <div className="vh-form-grid vh-time-grid">
                <label>开始时间<input aria-label="开始时间" type="datetime-local" step="1" value={state.queryFrom} onChange={event => controller.patch({ queryFrom: event.target.value, exactFromNs: undefined })}/></label>
                <label>结束时间<input aria-label="结束时间" type="datetime-local" step="1" value={state.queryTo} onChange={event => controller.patch({ queryTo: event.target.value, exactToNs: undefined })}/></label>
              </div>
            </section>
            <section className="vh-section">
              <div className="vh-section-title"><span>查询变量 · {state.selectedVariables.length} / {MAX_HISTORY_VARIABLES}</span><span className="vh-flex"/>
                <button className="vh-btn small" onClick={() => { setVariableBrowserOpen(true); if (!state.variables.length && !state.loading) void controller.loadVariables(state.selectedSourceIds, { silent: true }); }}>浏览选取…</button>
              </div>
              <div className="vh-variable-picker" ref={variablePickerRef}
                onBlur={event => {
                  const related = event.relatedTarget as Node | null;
                  if (related && !event.currentTarget.contains(related)) setVariablePickerOpen(false);
                }}>
                <div className="vh-input-row vh-variable-search">
                  <input ref={variableSearchInputRef} aria-label="搜索遥测变量" value={state.variableQuery}
                    aria-expanded={variablePickerOpen} aria-haspopup="listbox"
                    onFocus={() => {
                      setVariablePickerOpen(true);
                      if (!state.variables.length && !state.loading) void controller.loadVariables(state.selectedSourceIds, { silent: true });
                    }}
                    onClick={() => setVariablePickerOpen(true)}
                    onChange={event => {
                      controller.patch({ variableQuery: event.target.value });
                      setVariablePickerOpen(true);
                      setVariablePickerLimit(60);
                      setVariablePickerActiveIndex(-1);
                    }}
                    onKeyDown={event => {
                      if (event.key === 'ArrowDown') {
                        event.preventDefault();
                        setVariablePickerOpen(true);
                        setVariablePickerActiveIndex(index => visibleVariableMatches.length ? Math.min(visibleVariableMatches.length - 1, index + 1) : -1);
                      } else if (event.key === 'ArrowUp') {
                        event.preventDefault();
                        setVariablePickerActiveIndex(index => Math.max(0, index - 1));
                      } else if (event.key === 'Enter' && variablePickerOpen && variablePickerActiveIndex >= 0) {
                        const target = visibleVariableMatches[variablePickerActiveIndex];
                        if (target) {
                          event.preventDefault();
                          controller.toggleVariable(target);
                        }
                      } else if (event.key === 'Escape' && variablePickerOpen) {
                        event.preventDefault();
                        setVariablePickerOpen(false);
                      }
                    }}
                    placeholder="搜索 ID、名称或变量名"/>
                  <button type="button" className="vh-btn small vh-search-clear" aria-label="清空搜索"
                    onMouseDown={event => event.preventDefault()}
                    onClick={() => {
                      controller.patch({ variableQuery: '' });
                      setVariablePickerLimit(60);
                      setVariablePickerActiveIndex(-1);
                      variableSearchInputRef.current?.focus();
                    }}>清空</button>
                </div>
                {variablePickerOpen && <div className="vh-variable-matches" style={variablePickerStyle}
                  role="listbox" aria-label="匹配的遥测变量">
                  <div className="vh-variable-matches-list">
                    {visibleVariableMatches.map((variable, index) => {
                      const key = historyVariableKey(variable);
                      const selected = state.selectedVariables.some(item => historyVariableKey(item) === key);
                      const active = index === variablePickerActiveIndex;
                      const subParts = [variable.telemetryId ?? variable.id, variable.variableName, state.selectedSourceIds.length > 1 ? sourceName(variable.sourceId ?? '') : ''].filter(Boolean);
                      return <label className={'vh-variable-row' + (active ? ' is-active' : '') + (selected ? ' is-selected' : '')} key={key}
                        onMouseEnter={() => setVariablePickerActiveIndex(index)}>
                        <input type="checkbox" checked={selected} onChange={() => controller.toggleVariable(variable)}/>
                        <span className="vh-variable-main">
                          <strong>{variable.name || variable.id}{variable.unit ? ` (${variable.unit})` : ''}</strong>
                          <small>{subParts.join(' · ')}</small>
                        </span>
                      </label>;
                    })}
                    {!state.variables.length && <div className="vh-empty">
                      <strong>{state.loading === '参数目录' || state.loading === '本地录制' ? '正在读取参数目录…' : '尚未读取参数目录'}</strong>
                      {state.loading !== '参数目录' && state.loading !== '本地录制' && <button type="button" className="vh-btn small" onClick={() => { void controller.loadVariables([], { silent: false }); }}>刷新参数目录</button>}
                    </div>}
                    {state.variables.length > 0 && !allFiltered.length && <div className="vh-empty"><strong>没有匹配参数</strong></div>}
                  </div>
                  {state.variables.length > 0 && <div className="vh-variable-matches-footer">
                    <span>{allFiltered.length > visibleVariableMatches.length
                      ? `显示 ${visibleVariableMatches.length} / ${allFiltered.length} 项`
                      : `共 ${allFiltered.length} 项（已选 ${state.selectedVariables.length}）`}</span>
                    {allFiltered.length > visibleVariableMatches.length && <button type="button" className="vh-btn small"
                      onClick={() => setVariablePickerLimit(limit => limit + 60)}>显示更多</button>}
                  </div>}
                </div>}
              </div>
              {state.loading === '参数目录' && <p className="vh-info" role="status">正在读取参数目录…</p>}
              {state.variableResolutionIssues.length > 0 && <div className="vh-resolution-issues" role="alert">
                {state.variableResolutionIssues.map((issue, index) => <p key={index}>{issue}</p>)}
              </div>}
            </section>
            <section className="vh-section">
              <div className="vh-template-menu-anchor" ref={templateMenuRef}>
                <button className="vh-btn small" aria-haspopup="menu" aria-expanded={templateMenuOpen}
                  onClick={() => setTemplateMenuOpen(open => !open)}>从模板添加…</button>
                {templateMenuOpen && <div className="vh-template-menu" role="menu" aria-label="查询模板操作">
                  <button role="menuitem" onClick={saveQueryTemplateFile}>保存当前查询模板…</button>
                  <button role="menuitem" onClick={() => templateFileRef.current?.click()}>载入查询模板…</button>
                  <button role="menuitem" disabled={!monitoringTemplatesRemote()}
                    onClick={() => void openMonitoringTemplates()}>从监视模板导入变量…</button>
                  <hr/>
                  <button role="menuitem" onClick={() => { setTemplateMenuOpen(false); setTemplateManagerOpen(true); }}>管理本机模板…</button>
                </div>}
                <input ref={templateFileRef} hidden type="file" accept=".json,application/json"
                  aria-label="载入查询模板文件" onChange={event => void loadQueryTemplateFile(event.currentTarget.files?.[0])}/>
              </div>
              {templateFileError && <p className="vh-error" role="alert">{templateFileError}</p>}
            </section>
            <section className="vh-section vh-draft-variables">
              <div className="vh-section-title">已选变量 <span className="vh-flex"/><small>{variableRows.length}</small></div>
              <div className="vh-selected-list" ref={draftList} role="listbox" tabIndex={0} aria-multiselectable="true" aria-label="已选查询变量"
                onKeyDown={event => { if (event.key === 'Delete' && selectedDraftKeySet.size) { event.preventDefault(); removeDraftKeys(selectedDraftKeySet); } }}
                onContextMenu={event => openDraftMenu(event, [...liveDraftKeys], '清空已选变量')}>{variableGroups.map(([group, variables]) => {
                const collapsed = collapsedSelectedGroups.has(group);
                const groupId = `vh-selected-group-${encodeURIComponent(group)}`;
                return <div role="group" aria-label={group} data-selected-group={group} key={group}>
                  <button type="button" className="vh-selected-group" aria-expanded={!collapsed} aria-controls={groupId}
                    aria-label={`${group}，${variables.length} 项`} onClick={() => toggleSelectedGroup(group)}
                    onContextMenu={event => openDraftMenu(event, variables.map(historyVariableKey), '移除此分组变量')}>
                    <span className="vh-group-chevron" aria-hidden="true">{collapsed ? '▸' : '▾'}</span>
                    <span className="vh-group-name">{group}</span><small>{variables.length}</small>
                  </button>
                  <div id={groupId} className="vh-selected-group-items" hidden={collapsed}>
                    {variables.map(variable => {
                      const key = historyVariableKey(variable);
                      const selected = selectedDraftKeySet.has(key);
                      return <div className="vh-selected-row" role="option" aria-selected={selected} tabIndex={0} key={key}
                        onClick={event => selectDraft(key, event.shiftKey, event.ctrlKey || event.metaKey)}
                        onKeyDown={event => {
                          if (event.target !== event.currentTarget || ![' ', 'Enter'].includes(event.key)) return;
                          event.preventDefault(); selectDraft(key, event.shiftKey, event.key === ' ' || event.ctrlKey || event.metaKey);
                        }}
                        onContextMenu={event => {
                          const keys = selected ? [...selectedDraftKeySet] : [key];
                          if (!selected) selectDraft(key, false, false);
                          openDraftMenu(event, keys, keys.length > 1 ? `移除选中 ${keys.length} 项` : '移除');
                        }}>
                        <strong title={variable.name}>{variable.name || '未命名遥测'}</strong>
                        <small title={variable.telemetryId ?? variable.id}>{variable.telemetryId ?? variable.id}</small>
                        <button className="vh-btn small" aria-label={'移除 ' + variable.id} onClick={event => { event.preventDefault(); event.stopPropagation(); controller.removeVariable(variable); }}>×</button>
                      </div>;
                    })}
                  </div>
                </div>;
              })}</div>
              {draftMenu && <div className="vh-copy-menu" role="menu" aria-label="已选变量操作" ref={draftMenuRef}
                style={{ left: draftMenu.x, top: draftMenu.y }}
                onKeyDown={event => { if (event.key === 'Escape') { setDraftMenu(undefined); draftList.current?.focus(); } }}>
                <button role="menuitem" onClick={() => { removeDraftKeys(new Set(draftMenu.keys)); setDraftMenu(undefined); draftList.current?.focus(); }}>{draftMenu.label}</button>
              </div>}
            </section>
            <div className="vh-selection-actions">
              <button className="vh-btn" disabled={!selectedDraftKeySet.size} onClick={() => removeDraftKeys(selectedDraftKeySet)}>移除选中</button>
              <button className="vh-btn" disabled={!state.selectedVariables.length} onClick={() => { controller.clearVariables(); setSelectedDraftKeys([]); draftAnchor.current = ''; }}>清空</button>
            </div>
            <div className="vh-query-actions">
              <button className="vh-btn vh-query-command vtm-emphasis-action" onClick={() => void executeQuery('table')} disabled={queryDisabled}>数据查询</button>
              <button className="vh-btn vh-query-command vtm-emphasis-action" onClick={() => void executeQuery('plot')} disabled={queryDisabled}>图像查询</button>
              <button className="vh-btn vh-query-command" onClick={() => void executeQuery('replay')} disabled={queryDisabled}>历史回放</button>
            </div>
          </div>
        </aside>
        <div className="vh-splitter" role="separator" aria-orientation="vertical" aria-label="调整查询条件宽度"
          aria-valuemin={280} aria-valuemax={520} aria-valuenow={conditionsWidth} tabIndex={0}
          onPointerDown={event => { if (conditionsCollapsed) return; event.currentTarget.setPointerCapture(event.pointerId); resizeConditions(event); }}
          onPointerMove={event => { if (event.currentTarget.hasPointerCapture(event.pointerId)) resizeConditions(event); }}
          onPointerUp={event => {
            if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
            try { localStorage.setItem('vtsuite.history.conditionsWidth', String(conditionsWidth)); } catch { /* layout preference is optional */ }
          }}
          onKeyDown={event => {
            if (event.key === 'ArrowLeft') setConditionsWidth(width => Math.max(280, width - 16));
            if (event.key === 'ArrowRight') setConditionsWidth(width => Math.min(520, width + 16));
          }}/>
        <main className="vh-results" ref={resultsRef}>
          <header className="vh-toolbar"><h1>历史查询</h1><span className="vh-muted">{model?.name ?? '独立工作区'}</span>
            <span className="vh-flex"/>
            <button className="vh-btn vtm-toggle-action" aria-pressed={agentOpen} onClick={() => setAgentOpen(value => !value)}>DSH Agent</button>
          </header>
          <div className="vh-result-panes" ref={panesRef}>
            {(leftTabs.length > 0 || !rightTabs.length) && renderPane('left', leftTabs)}
            {leftTabs.length > 0 && rightTabs.length > 0 && <div className="vh-result-splitter" role="separator" tabIndex={0}
              aria-label="调整历史查询左右工作区宽度" aria-orientation="vertical" aria-valuemin={25} aria-valuemax={75}
              aria-valuenow={Math.round(splitPercent)} onPointerDown={event => {
                if (event.button !== 0) return;
                event.currentTarget.setPointerCapture(event.pointerId);
                event.preventDefault();
              }} onPointerMove={event => {
                if (!event.currentTarget.hasPointerCapture(event.pointerId) || !panesRef.current) return;
                const rect = panesRef.current.getBoundingClientRect();
                setSplit((event.clientX - rect.left) * 100 / rect.width);
              }} onKeyDown={event => {
                if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
                event.preventDefault();
                setSplit(splitPercent + (event.key === 'ArrowLeft' ? -3 : 3));
              }}/>}
            {rightTabs.length > 0 && renderPane('right', rightTabs)}
          </div>
          <footer className="vh-status"><span title={state.sourceDirectory} onClick={openSourceChooser} style={{ cursor: 'pointer' }}>{state.sourceDirectory || '按时间自动匹配录制'}</span><span className="vh-flex"/><span>共 {state.tabs.length} 个结果页</span></footer>
        </main>
      </div>
      {agentOpen && <NativeAgentPane controller={library} model={model} sessions={ctx.sessions as unknown as ISessions}
        Provider={props.SessionProvider} renderConversation={() => props.renderSlot('vtsuite.history-agent', {})}
        openSession={sessionId => ctx.uiWorkspace.openSession(sessionId as never)} onClose={() => setAgentOpen(false)}
        onConfigureModel={() => { ctx.layout.selectPanel('vtsuite-library' as MainPanelId); if (model) library.patch({ dialog: { kind: 'root', model } }); }}/>}
      {sourceOpen && <SourceDialog onClose={() => setSourceOpen(false)}/>}
      {variableBrowserOpen && <Modal title={`浏览选取 · ${state.selectedVariables.length} / ${MAX_HISTORY_VARIABLES}`} wide
        onClose={() => setVariableBrowserOpen(false)} footer={<>
          <button className="vh-btn" disabled={!state.selectedVariables.length} onClick={() => controller.clearVariables()}>清空已选</button>
          <span className="vh-flex"/><button className="vh-btn vtm-confirm-action" onClick={() => setVariableBrowserOpen(false)}>完成</button>
        </>}>
        {!state.variables.length ? <div className="vh-empty"><strong>{state.loading === '参数目录' || state.loading === '本地录制' ? '正在读取参数目录…' : '尚未读取参数目录，请先加载遥测协议'}</strong><button className="vh-btn" onClick={() => { void controller.loadVariables([], { silent: false }); }}>刷新参数目录</button></div>
            : <VariableSelection state={state}/>}
        {state.error && <p role="alert" className="vh-error">{state.error}</p>}
      </Modal>}
      {floatingTabs.map(tab => {
        const id = historyTabKey(tab);
        const returnToPane = () => moveTab(id, tab.historyPane === 'float-left' ? 'left' : 'right');
        return <HistoryDialog key={id} title={tab.title} modal={false} onClose={returnToPane}
          className={'vh-floating-result' + (state.activeTabId === id ? ' is-active' : '')} onActivate={() => activateResult(id)}>
          <header><strong>{tab.title}</strong><button className="vh-btn" onClick={returnToPane}>移回标签</button>
            <button className="vh-btn" onClick={() => void controller.closeTab(id)}>关闭页面</button></header>
          {renderResult(tab)}
        </HistoryDialog>;
      })}
      {renameTab && <Modal title="重命名查询标签" onClose={() => setRenameTab(undefined)} footer={<>
        <button className="vh-btn" onClick={() => setRenameTab(undefined)}>取消</button>
        <button className="vh-btn vtm-confirm-action" disabled={!renameTab.title.trim()} onClick={saveTabName}>确定</button>
      </>}>
        <label className="vh-field">标签名称<input autoFocus value={renameTab.title} maxLength={120}
          onChange={event => setRenameTab({ ...renameTab, title: event.target.value })}
          onKeyDown={event => { if (event.key === 'Enter' && !event.nativeEvent.isComposing) saveTabName(); }}/></label>
      </Modal>}
      {detailsTab && <Modal title={'查询详情 · ' + detailsTab.title} onClose={() => setDetailsTabId(undefined)} wide
        footer={<button className="vh-btn" onClick={() => setDetailsTabId(undefined)}>关闭</button>}>
        <QueryDetails tab={detailsTab} sourceName={sourceName}/>
      </Modal>}
      {outputTab && outputModal && <ExportDialog tab={outputTab} kind={outputModal.kind} close={() => setOutputModal(undefined)}/>}
      {templateManagerOpen && <Modal title={`本机查询模板 · ${state.templates.length}`} onClose={() => setTemplateManagerOpen(false)} footer={<>
        <button className="vh-btn" onClick={() => { setTemplateManagerOpen(false); setTemplateOpen(true); }}>保存当前变量为本机模板…</button>
        <span className="vh-flex"/><button className="vh-btn" onClick={() => setTemplateManagerOpen(false)}>关闭</button>
      </>}>
        {state.templates.length ? <div className="vh-template-manager" aria-label="本机查询模板">
          {state.templates.map((template, index) => <div className="vh-template-manager-row" key={`${template.name}:${index}`}>
            <span className="vh-template-manager-summary"><strong title={template.name}>{template.name}</strong><small>{template.variables.length} 项 · {template.sampling === 'second' ? '每秒末次' : '原始采样'}</small></span>
            <button className="vh-btn small" onClick={() => { void controller.loadTemplate(index); setTemplateManagerOpen(false); }}>载入</button>
            <button className="vh-btn small" aria-label={`删除模板 ${template.name}`} onClick={() => controller.removeTemplate(index)}>删除</button>
          </div>)}
        </div> : <div className="vh-empty"><strong>还没有本机模板</strong></div>}
      </Modal>}
      {templateOpen && <Modal title="保存本机查询模板" onClose={() => setTemplateOpen(false)} footer={<><button className="vh-btn" onClick={() => setTemplateOpen(false)}>取消</button>
        <button className="vh-btn vtm-confirm-action" disabled={!templateName.trim()} onClick={() => { controller.saveTemplate(templateName.trim()); setTemplateName(''); setTemplateOpen(false); }}>保存</button></>}>
        <label className="vh-field">模板名称<input autoFocus value={templateName} onChange={event => setTemplateName(event.target.value)}/></label>
        <p className="vh-info">本机保存所选变量及采样方式，打开模板后请重新选择来源和时间范围。</p>
      </Modal>}
      {monitorPicker && <Modal title="从监视模板导入变量" onClose={() => setMonitorPicker(undefined)} footer={<>
        <span className="vh-muted">{selectedMonitorReferences.length} 项遥测</span><span className="vh-flex"/>
        <button className="vh-btn" onClick={() => setMonitorPicker(undefined)}>取消</button>
        <button className="vh-btn vtm-confirm-action" disabled={!selectedMonitorTemplate || monitorPicker.loading}
          onClick={addMonitoringTemplate}>添加到查询</button>
      </>}>
        {monitorPicker.loading && <p className="vh-info" role="status">正在读取监视模板…</p>}
        {monitorPicker.error && <p className={monitorPicker.loading ? 'vh-info' : 'vh-error'} role={monitorPicker.loading ? 'status' : 'alert'}>{monitorPicker.error}</p>}
        {!monitorPicker.error && <label className="vh-field">搜索模板<input aria-label="搜索监视模板" value={monitorPicker.query}
          onChange={event => setMonitorPicker(current => current ? { ...current, query: event.target.value } : current)} placeholder="模板名称或文件夹"/></label>}
        {!monitorPicker.error && <div className="vh-monitor-template-picker">
          <div className="vh-monitor-template-list" role="listbox" aria-label="监视模板列表">
            {monitorTemplates.map(template => {
              const id = String(template.templateId ?? '');
              const count = monitoringTemplateReferences(template).length;
              return <button key={id} role="option" aria-selected={monitorPicker.selectedId === id}
                className={monitorPicker.selectedId === id ? 'selected' : ''}
                onClick={() => setMonitorPicker(current => current ? { ...current, selectedId: id } : current)}>
                <strong>{template.name ?? id}</strong><small>{template.folder ? `${template.folder} · ` : ''}{count} 项</small>
              </button>;
            })}
          </div>
          <div className="vh-monitor-template-preview" aria-label="监视模板遥测预览">
            {selectedMonitorReferences.length ? selectedMonitorReferences.map(reference => <div key={reference.id}>
              <strong title={reference.name}>{reference.name || reference.id}</strong><small>{reference.id}</small>
            </div>) : <p className="vh-muted">此模板不包含遥测变量。</p>}
          </div>
        </div>}
      </Modal>}
      {sampleModal && <Modal title="历史样本详情" onClose={() => setSampleModal(undefined)} footer={<button className="vh-btn" onClick={() => setSampleModal(undefined)}>关闭</button>} wide>
        <pre className="vh-packet">{JSON.stringify(sampleModal, null, 2)}</pre>
      </Modal>}
      {activeTab?.rawPacket && <Modal title="原始报文" onClose={() => controller.updateTab(historyTabKey(activeTab), { rawPacket: undefined })} footer={<button className="vh-btn" onClick={() => controller.updateTab(historyTabKey(activeTab), { rawPacket: undefined })}>关闭</button>} wide>
        <p className="vh-info">{activeTab.rawPacket.byteCount ?? ''} bytes · {activeTab.rawPacket.session ?? ''} · {activeTab.rawPacket.sequence ?? ''}</p>
        <pre className="vh-packet">{String(activeTab.rawPacket.packet?.datagram_hex ?? activeTab.rawPacket.packet?.datagramHex ?? JSON.stringify(activeTab.rawPacket.packet, null, 2))}</pre>
      </Modal>}
      {queryStartLoading && <HistoryDialog title="正在执行历史查询" className="vh-query-progress-dialog" onClose={() => controller.cancelOpeningQuery()}>
        <header><strong>正在执行历史查询</strong></header>
        <div className="vh-dialog-body">
          <div className="vh-progress-header-row">
            <span role="status">正在读取并准备{queryStartKind === 'plot' ? '图像查询' : queryStartKind === 'replay' ? '历史回放' : '数据查询'}（{state.selectedVariables.length} 项遥测）…</span>
            <small className="vh-muted">已用时 {(queryElapsedMs / 1000).toFixed(1)} s</small>
          </div>
          <div className="vh-progress-track" role="progressbar" aria-label="历史查询进度">
            <div className="vh-progress-bar-indeterminate"/>
          </div>
        </div>
        <footer>
          <button className="vh-btn" onClick={() => controller.cancelOpeningQuery()}>取消查询</button>
        </footer>
      </HistoryDialog>}
      <FloatingMessages>
        <FloatingMessage text={state.notice} tone="info" timeout={3200} dismiss={() => controller.patch({ notice: '' })}/>
        <FloatingMessage
          text={!sourceOpen && !variableBrowserOpen && !outputModal && !templateOpen && !monitorPicker && !templateManagerOpen
            ? (activeTab?.error || state.error) : ''}
          tone="error"
          dismiss={() => {
            controller.patch({ error: '' });
            if (activeTab?.error) controller.updateTab(historyTabKey(activeTab), { error: '' });
          }}/>
      </FloatingMessages>
    </div>;

  }

  function ResultTable({ tab, onCopy }: { tab: HistoryQueryTab; onCopy(matrix: ClipboardMatrix): void }) {
    const state = useHistory(controller);
    type ValueColumn = { key: string; variableId: string; field: 'raw' | 'decoded'; label: string; title: string };
    const valueColumns: ValueColumn[] = tab.columns.flatMap(column => {
      const values = tab.valueMode === 'raw' ? [['raw', '源码']]
        : tab.valueMode === 'engineering' ? [['decoded', '解码值']] : [['raw', '源码'], ['decoded', '解码值']];
      return values.map(([field, label]) => ({ key: `${column.id}:${field}`, variableId: column.id,
        field: field as ValueColumn['field'], label, title: `${column.name}${column.unit ? ` (${column.unit})` : ''} · ${column.telemetryId ?? column.id} · ${label}` }));
    });
    const tableRef = useRef<HTMLDivElement>(null);
    const copySelectionRef = useRef<ClipboardCell[]>([]);
    const selectionAnchorRef = useRef<ClipboardCell | undefined>(undefined);
    const draggingSelectionRef = useRef(false);
    const dragMovedRef = useRef(false);
    const copyMenuRef = useRef<HTMLDivElement>(null);
    const [copySelection, setCopySelection] = useState<ClipboardCell[]>([]);
    const [copyMenu, setCopyMenu] = useState<{ left: number; top: number; rowIndex: number }>();
    useEffect(() => {
      if (!copyMenu) return;
      const dismiss = (event: PointerEvent) => {
        if (!copyMenuRef.current?.contains(event.target as Node)) setCopyMenu(undefined);
      };
      const onBlur = () => setCopyMenu(undefined);
      window.addEventListener('pointerdown', dismiss);
      window.addEventListener('blur', onBlur);
      return () => { window.removeEventListener('pointerdown', dismiss); window.removeEventListener('blur', onBlur); };
    }, [copyMenu]);
    const commitCopySelection = (selection: ClipboardCell[]) => {
      copySelectionRef.current = selection;
      setCopySelection(selection);
    };
    const sameCell = (left: ClipboardCell, right: ClipboardCell) => left.row === right.row && left.column === right.column;
    const cellSelected = (cell: ClipboardCell) => copySelection.some(selected => sameCell(selected, cell));
    const selectCopyCell = (cell: ClipboardCell, modifiers: { toggle?: boolean; extend?: boolean } = {}) => {
      const next = updateClipboardSelection(copySelectionRef.current, selectionAnchorRef.current, cell, modifiers);
      selectionAnchorRef.current = next.anchor;
      commitCopySelection(next.selection);
    };
    const copyMatrix = (includeHeaders = false): ClipboardMatrix => ({
      headers: ['时间', ...valueColumns.map(column => column.title)],
      rows: tab.rows.map(row => [formatReceiveTime(row.timeNs),
        ...valueColumns.map(column => formatValue(row.values[column.variableId], column.field))]),
      selection: copySelectionRef.current,
      includeHeaders,
      fieldFormat: 'replace',
      lineEnding: '\n',
    });
    const showCopyMenu = (cell: ClipboardCell, clientX: number, clientY: number) => {
      if (!copySelectionRef.current.some(selected => sameCell(selected, cell))) {
        selectionAnchorRef.current = cell;
        commitCopySelection([cell]);
      }
      setCopyMenu({ left: Math.max(8, Math.min(clientX, window.innerWidth - 220)),
        top: Math.max(8, Math.min(clientY, window.innerHeight - 280)), rowIndex: cell.row });
    };
    const handleCellClick = (event: React.MouseEvent<HTMLElement>, cell: ClipboardCell) => {
      if (dragMovedRef.current) { dragMovedRef.current = false; draggingSelectionRef.current = false; return; }
      if (draggingSelectionRef.current) draggingSelectionRef.current = false;
      selectCopyCell(cell, { toggle: event.ctrlKey || event.metaKey, extend: event.shiftKey });
    };
    const handleCellMouseDown = (event: React.MouseEvent<HTMLElement>, cell: ClipboardCell) => {
      if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey) return;
      draggingSelectionRef.current = true;
      dragMovedRef.current = false;
      selectionAnchorRef.current = cell;
      commitCopySelection([cell]);
      event.currentTarget.focus();
    };
    const handleCellMouseEnter = (event: React.MouseEvent<HTMLElement>, cell: ClipboardCell) => {
      if (!draggingSelectionRef.current || event.buttons === 0) return;
      if (!sameCell(selectionAnchorRef.current ?? cell, cell)) dragMovedRef.current = true;
      selectCopyCell(cell, { extend: true });
    };
    const handleCellContextMenu = (event: React.MouseEvent<HTMLElement>, cell: ClipboardCell) => {
      event.preventDefault();
      showCopyMenu(cell, event.clientX, event.clientY);
    };
    const parseCopyCell = (target: EventTarget | null): ClipboardCell | undefined => {
      const element = (target as HTMLElement | null)?.closest<HTMLElement>('[data-copy-row][data-copy-column]');
      if (!element) return undefined;
      const row = Number(element.dataset.copyRow), column = Number(element.dataset.copyColumn);
      return Number.isInteger(row) && Number.isInteger(column) ? { row, column } : undefined;
    };
    const handleTableKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'c') {
        event.preventDefault();
        onCopy(copyMatrix());
        return;
      }
      if (event.key === 'Escape' && copyMenu) { event.preventDefault(); setCopyMenu(undefined); return; }
      const current = parseCopyCell(event.target);
      if ((event.key === 'ContextMenu' || event.shiftKey && event.key === 'F10') && current) {
        event.preventDefault();
        const element = (event.target as HTMLElement).closest<HTMLElement>('[data-copy-row][data-copy-column]');
        const rect = element?.getBoundingClientRect();
        if (rect) showCopyMenu(current, rect.left + Math.min(rect.width / 2, 80), rect.bottom);
        return;
      }
      if (!current || !['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(event.key)) return;
      event.preventDefault();
      const row = Math.max(0, Math.min(tab.rows.length - 1, current.row + (event.key === 'ArrowUp' ? -1 : event.key === 'ArrowDown' ? 1 : 0)));
      const column = Math.max(0, Math.min(valueColumns.length, current.column + (event.key === 'ArrowLeft' ? -1 : event.key === 'ArrowRight' ? 1 : 0)));
      const next = { row, column };
      const cell = tableRef.current?.querySelector<HTMLElement>(`[data-copy-row="${row}"][data-copy-column="${column}"]`);
      cell?.focus();
      selectCopyCell(next, { extend: event.shiftKey });
    };
    useEffect(() => {
      copySelectionRef.current = [];
      selectionAnchorRef.current = undefined;
      draggingSelectionRef.current = false;
      dragMovedRef.current = false;
      setCopySelection([]);
      setCopyMenu(undefined);
    }, [tab.queryId, tab.pageIndex, tab.pageSize, tab.valueMode]);
    useEffect(() => {
      const stopDragging = () => { draggingSelectionRef.current = false; };
      window.addEventListener('mouseup', stopDragging);
      return () => window.removeEventListener('mouseup', stopDragging);
    }, []);
    const [viewportWidth, setViewportWidth] = useState(0);
    const [columnWidths, setColumnWidths] = useState<Record<string, number>>(() => {
      try { return JSON.parse(localStorage.getItem(`vtsuite.history.tableWidths.${state.modelId || 'workstation'}`) ?? '{}'); }
      catch { return {}; }
    });
    const columnWidthsRef = useRef(columnWidths);
    const resizing = useRef<{ key: string; startX: number; width: number }>();
    useEffect(() => {
      const element = tableRef.current;
      if (!element || typeof ResizeObserver === 'undefined') return;
      const observer = new ResizeObserver(entries => setViewportWidth(Math.round(entries[0]?.contentRect.width ?? 0)));
      observer.observe(element);
      return () => observer.disconnect();
    }, []);
    const minimumTimeWidth = 280;
    const rowNumberWidth = 42;
    const minimumValueWidth = 110;
    const fittedValueWidth = Math.max(minimumValueWidth,
      Math.floor((viewportWidth - minimumTimeWidth - rowNumberWidth) / Math.max(1, valueColumns.length)));
    const widthOf = (key: string) => columnWidths[key] ?? (key === 'index' ? rowNumberWidth : key === 'time' ? minimumTimeWidth : fittedValueWidth);
    const resizeColumn = (event: React.PointerEvent<HTMLDivElement>) => {
      const start = resizing.current;
      if (!start || !event.currentTarget.hasPointerCapture(event.pointerId)) return;
      const nextWidth = Math.max(90, Math.min(1000, start.width + event.clientX - start.startX));
      setColumnWidths(current => {
        const next = { ...current, [start.key]: nextWidth };
        columnWidthsRef.current = next;
        return next;
      });
    };
    const finishResize = (event: React.PointerEvent<HTMLDivElement>) => {
      if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
      resizing.current = undefined;
      try { localStorage.setItem(`vtsuite.history.tableWidths.${state.modelId || 'workstation'}`, JSON.stringify(columnWidthsRef.current)); }
      catch { /* column widths are a local layout preference */ }
    };
    const beginResize = (key: string, event: React.PointerEvent<HTMLDivElement>) => {
      if (event.button !== 0) return;
      event.stopPropagation();
      resizing.current = { key, startX: event.clientX, width: widthOf(key) };
      event.currentTarget.setPointerCapture(event.pointerId);
    };
    const formatValue = (cell: Json | undefined, field: ValueColumn['field']) => {
      if (!cell) return '';
      const value = field === 'raw' ? cell.raw ?? cell.rawHex ?? cell.raw_value
        : cell.engineering ?? cell.display ?? cell.engineering_value ?? cell.display_value;
      return value == null ? '' : String(value);
    };
    const groupHeader = tab.columns.map(column => <th key={column.id} colSpan={tab.valueMode === 'both' ? 2 : 1}
      title={column.telemetryId ?? column.id} className="vh-table-group-header">
      <span>{column.name}{column.unit ? ` (${column.unit})` : ''}</span><small>{column.telemetryId ?? column.id}</small>
    </th>);
    const resizer = (key: string) => <div className="vh-table-resizer" role="separator" aria-orientation="vertical"
      aria-label="调整列宽" onPointerDown={event => beginResize(key, event)} onPointerMove={resizeColumn}
      onPointerUp={finishResize} onPointerCancel={finishResize}/>;
    const copyFromMenu = (includeHeaders = false) => {
      onCopy(copyMatrix(includeHeaders));
      setCopyMenu(undefined);
    };
    const selectCurrentPage = () => {
      const all = tab.rows.flatMap((_, rowIndex) =>
        Array.from({ length: valueColumns.length + 1 }, (__, column) => ({ row: rowIndex, column })));
      selectionAnchorRef.current = all[0];
      commitCopySelection(all);
      setCopyMenu(undefined);
    };
    const openPlotPreset = (plotType: 'time' | 'step' | 'xy' | 'xyz') => {
      const ids = tab.columns.map(column => column.id);
      const tabKey = historyTabKey(tab);
      controller.updateTab(tabKey, {
        plotType,
        figure: {
          layout: '1×1',
          panels: [{
            id: 'panel-1',
            type: plotType,
            ids,
            ...(plotType === 'xy' ? { xId: ids[0] } : {}),
            ...(plotType === 'xyz' ? { xId: ids[0], yId: ids[1], zId: ids[2] } : {}),
          }],
        },
        view: 'plot',
      });
      setCopyMenu(undefined);
    };
    const menuRow = copyMenu ? tab.rows[copyMenu.rowIndex] : undefined;
    const canInspectMenuRow = !!(menuRow && (menuRow.recordingId ?? menuRow.sessionId ?? menuRow.session) && menuRow.sequence);
    return <>
      <div ref={tableRef} className="vh-table-wrap" onKeyDown={handleTableKeyDown}
        onMouseUp={() => {draggingSelectionRef.current = false;}}>
        <table className="vh-table" data-target-row-height="30">
          <colgroup><col style={{ width: widthOf('index') }}/><col style={{ width: widthOf('time') }}/>{valueColumns.map(column=><col key={column.key} style={{ width: widthOf(column.key) }}/>)}</colgroup>
          <thead><tr><th rowSpan={2} className="vh-table-index-header"></th><th rowSpan={2} className="vh-table-time-header">时间{resizer('time')}</th>{groupHeader}</tr>
            <tr>{valueColumns.map(column=><th key={column.key} className="vh-table-value-header">{column.label}{resizer(column.key)}</th>)}</tr></thead>
          <tbody>{tab.rows.map((row,rowIndex)=><tr key={row.rowId??JSON.stringify([row.timeNs,row.session,row.sequence,row.frame,rowIndex])}
            title={[row.source, row.channel, row.session, row.sequence, row.frameId ?? row.frame, row.timeSegment].filter(Boolean).join(' · ')}
            aria-selected={rowSelected(state,tab,rowIndex)}
            onDoubleClick={event => {
              const cell = (event.target as Element).closest('[data-variable-id]')?.getAttribute('data-variable-id');
              if (!cell || !(row.recordingId ?? row.sessionId ?? row.session) || !row.sequence) return;
              controller.activateTab(historyTabKey(tab));
              void controller.loadPacket(historyTabKey(tab), row);
            }}
            onClick={event=>{
              const target=(event.target as Element).closest('[data-variable-id]'), variableId=target?.getAttribute('data-variable-id');
              controller.updateTab(historyTabKey(tab),{selectedCells:variableId?[...tab.selectedCells,{row:rowIndex,variableId}]:[{row:rowIndex,variableId:''}]});
            }}>
            <td className="vh-table-row-number">{rowIndex + 1}</td>
            <td title={row.timeNs} data-variable-id="" data-copy-row={rowIndex} data-copy-column={0} tabIndex={0}
              aria-selected={cellSelected({ row: rowIndex, column: 0 })}
              className={cellSelected({ row: rowIndex, column: 0 }) ? 'vh-copy-selected' : undefined}
              onMouseDown={event => handleCellMouseDown(event, { row: rowIndex, column: 0})}
              onMouseEnter={event => handleCellMouseEnter(event, { row: rowIndex, column: 0})}
              onClick={event => handleCellClick(event, { row: rowIndex, column: 0})}
              onContextMenu={event => handleCellContextMenu(event, { row: rowIndex, column: 0})}>
              {formatReceiveTime(row.timeNs)}
            </td>
            {valueColumns.map((column,valueIndex)=>{
              const cell=row.values[column.variableId],quality=String(cell?.quality_text??cell?.quality??'');
              const value=formatValue(cell,column.field),centered=value.length<=20;
              const copyCell = { row: rowIndex, column: valueIndex + 1 };
              const selectedForCopy = cellSelected(copyCell);
              return <td key={column.key} data-variable-id={column.variableId}
                data-copy-row={copyCell.row} data-copy-column={copyCell.column} tabIndex={0} aria-selected={selectedForCopy}
                data-value-alignment={centered?'center':'left'} title={quality}
                className={[quality&&quality.toUpperCase()!=='VALID'?'vh-muted':'',centered?'vh-table-value-centered':'',selectedForCopy?'vh-copy-selected':''].filter(Boolean).join(' ')}
                onMouseDown={event => handleCellMouseDown(event, copyCell)}
                onMouseEnter={event => handleCellMouseEnter(event, copyCell)}
                onClick={event => handleCellClick(event, copyCell)}
                onContextMenu={event => handleCellContextMenu(event, copyCell)}>{value}</td>;
            })}
          </tr>)}</tbody>
        </table>
        {!tab.rows.length&&<div className="vh-empty"><strong>该页没有有效样本</strong></div>}
      </div>
      {copyMenu && <div ref={copyMenuRef} className="vh-copy-menu" role="menu" aria-label="结果表操作菜单"
        style={{ left: copyMenu.left, top: copyMenu.top }} onKeyDown={event => {
          if (event.key === 'Escape') {event.preventDefault();setCopyMenu(undefined);}
        }}>
        <button type="button" role="menuitem" onClick={() => copyFromMenu(false)}>复制选中内容</button>
        <button type="button" role="menuitem" onClick={() => copyFromMenu(true)}>复制选中内容（含表头）</button>
        <button type="button" role="menuitem" disabled={!tab.rows.length} onClick={selectCurrentPage}>全选当前页</button>
        <hr/>
        <button type="button" role="menuitem" disabled={!tab.columns.length} onClick={() => openPlotPreset('time')}>绘制时间曲线</button>
        <button type="button" role="menuitem" disabled={!tab.columns.length} onClick={() => openPlotPreset('step')}>绘制状态阶梯图</button>
        <button type="button" role="menuitem" disabled={tab.columns.length < 2} onClick={() => openPlotPreset('xy')}>绘制 XY 曲线</button>
        <button type="button" role="menuitem" disabled={tab.columns.length < 3} onClick={() => openPlotPreset('xyz')}>绘制 XYZ 三维曲线</button>
        <hr/>
        <button type="button" role="menuitem" disabled={!canInspectMenuRow} onClick={() => {
          if (menuRow) {
            controller.activateTab(historyTabKey(tab));
            void controller.loadPacket(historyTabKey(tab), menuRow);
          }
          setCopyMenu(undefined);
        }}>查看原始报文…</button>
      </div>}
      <div className="vh-table-footer">
        <span>{tab.totalRows ? `共 ${tab.totalRows} 行` : `已读取 ${tab.pages.reduce((count,page)=>count+page.length,0)} 行`}
          {' · 第 '}{tab.pageIndex+1}{tab.totalRows ? ` / ${Math.max(1,Math.ceil(Number(tab.totalRows)/tab.pageSize))} 页` : ' 页'}</span><span className="vh-flex"/>
        <label>每页<select aria-label="每页行数" value={tab.pageSize} disabled={tab.loading}
          onChange={event=>void controller.setPageSize(historyTabKey(tab),Number(event.target.value))}>
          {[100,250,500,1000].map(size=><option key={size} value={size}>{size}</option>)}
        </select></label>
        <button className="vh-btn" disabled={tab.pageIndex===0||tab.loading} onClick={()=>controller.loadPrevious(historyTabKey(tab))}>上一页</button>
        <button className="vh-btn" disabled={(!tab.hasMore&&tab.pageIndex+1>=tab.pages.length)||tab.loading}
          onClick={()=>void controller.loadMore(historyTabKey(tab))}>{tab.loading?'正在读取…':'下一页'}</button>
      </div>
    </>;
  }
  function rowSelected(state: HistoryState, tab: HistoryQueryTab, row: number) { return tab.selectedCells.some(cell=>cell.row===row); }
  function Agent(props: PropsRuntime<'vtsuite.history-agent'> & PropsRenderFactories) {
    return <div className="vt-native-agent">{props.renderFactorySlot('conversation.content', { variant: 'embedded', phase: 'active', hero: false })}</div>;
  }
    function register() {
    ctx.slots.inject('sidebar.panellist',()=>ctx.slots.register({name:'sidebar.panellist',id:PANEL,order:-87,label:'历史查询'},({ size }) => <FeatureMark kind="history" size={size}/>));
    ctx.slots.inject('main',()=>ctx.slots.register({name:'main',key:PANEL,
      children:{'vtsuite.history-agent':{kind:'single',scope:'session'}}},Workspace));
    ctx.slots.inject('shell.overlay',()=>ctx.slots.register({name:'shell.overlay',id:'vtsuite-history-pending'},PendingSelectionOverlay));
    ctx.slots.inject('shell.overlay',()=>ctx.slots.register({name:'shell.overlay',id:'vtsuite-history-replay'},ReplayOverlay));
    ctx.slots.inject('shell.overlay',()=>ctx.slots.register({name:'shell.overlay',id:'vtsuite-history-agent-figures'},AgentFigureOverlay));
    ctx.slots.inject('vtsuite.history-agent',()=>ctx.slots.register({name:'vtsuite.history-agent'},Agent));
  }
  register();
}
