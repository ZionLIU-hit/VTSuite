import { isTerminal, needsStopReview, readRunSnapshot, RunStops } from './run-control.js';
import { runFailureMessage } from './verdict-alert.js';
import { describeEnd } from './end-strategy.js';
import { ProcessMonitor, type SampleCall } from './process-monitor.js';
import type { ProcessRow } from './process-runtime.js';
import { abnormalHistory, eventHistory, readingVariable, stepHistory, stepTimes } from './run-history.js';
import { planReader, RunPlan } from './run-plan.js';
import { RunColumns, ReadingTable } from './run-columns.js';
import { displayCommandCode } from '../../vtsuite-telecommand-ui/src/bin-identity.js';
import { eventStatus } from '../../vtsuite-events/src/presentation.js';
import type { ReportPolicy } from '../../vtsuite-library-ui/src/report-types.js';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  CommandBytes, Dialog, Empty, evidenceRows, reasonText, Status, TextField, timestampFromNs,
} from './components.js';
import {
  asJson, phaseDisplayName, type TestPhase, evidenceIdentity, isLive, localTime, statusLabels, statusTone, stepKinds, summarizeExpectation, textOf,
  type Abnormal, type Atom, type Call, type Json, type Publication, type QueueItem, type Run, type RunStep,
} from './model.js';
import { formatDuration } from './duration.js';
import { usePanelVisible } from '../../vtsuite-library-ui/src/retained-panel.js';
import { useRunClock, seconds, relativeSeconds } from './run-clock.js';
import type { LaunchMode } from './review.js';
import {
  clearRunAttribution, compareRuns, failedStepIdsOf, readRunMetaStore, saveRunMeta, readableRunText as readable,
  type FailureAttributionKind, type ModelRunMetaStore, type RunComparison, type RunPurpose,
} from './run-meta.js';
import type { MonitorTarget } from './controller.js';

import { attributions, recordTime, type RecordSummary } from './record-explorer.js';
type RecordPage = {
  phasePlan?: TestPhase[]; summary: RecordSummary; run: Omit<Run, 'steps' | 'abnormals'>; steps: RunStep[];
  abnormalities?: Abnormal[]; acknowledgements?: Json[]; monitorEvents?: Json[]; nextOffset?: number | null; abnormalTotal?: number;
};
const runName = (run: Run) => readable(run.name) || '测试运行';
export const modeName = (mode?: string) => mode === 'JUDGE' ? '伴随判读' : mode === 'EXECUTE' ? '主动执行' : '—';
const interrupted = new Set(['INCOMPLETE', 'STOPPED', 'ABORTED', 'TIMEOUT', 'FAIL', 'ERROR']);
export function preferredRun(runs: Run[], selectedRunId: string) {
  return runs.find(run => run.runId === selectedRunId)
    ?? runs.find(run => run.mode === 'EXECUTE' && isLive(run.status))
    ?? runs.find(run => isLive(run.status))
    ?? runs[0];
}

// Key this control by the run. Completion, navigation or a change of run
// discards a pending confirmation without acting on another session.
function FinishMonitoringAction({ run, disabled, finish }: { run: Run; disabled: boolean; finish(): void }) {
  const [confirming, setConfirming] = useState(false);
  const mode = run.endStrategy?.mode;
  const early = mode === 'UNTIL_CONDITION' || mode === 'FIXED_DURATION';
  const label = early ? '提前结束监视' : '结束监视';
  const close = () => setConfirming(false);
  return <>
    <button type="button" disabled={disabled} onClick={() => setConfirming(true)}>{label}…</button>
    {confirming && <Dialog title={label} close={close} actions={<>
      <button type="button" onClick={close}>取消</button>
      <button type="button" className="vt-test-primary" disabled={disabled}
        onClick={() => { close(); finish(); }}>确认结束</button>
    </>}>
      <p>结束「{runName(run)}」的过程监视，并按已有判读结果完成本次运行？</p>
      {early && <p className="vt-test-muted">{mode === 'UNTIL_CONDITION'
        ? '确认后将不再等待结束条件满足。' : '确认后将不再等待剩余监视时长。'}</p>}
    </Dialog>}
  </>;
}

export function Running({
  modelId, call, readSummary, initialRun, stops: sharedStops, monitorTarget, refreshTick = 0, onMetaChange, catalog, processView, onSteps, sampleCall, activeView = true,
  onExportRecord, onReport, reportPolicy, onReportPolicy, onSyncRuntime, onLaunchPublication, onReviseSpec, onHistory, confirmStep,
}: {
  modelId: string;
  call: Call;
  initialRun?: Run;
  readSummary?(modelId: string): Promise<{runs?: Run[]; run?: Run}>;
  stops?: RunStops;
  processView?: boolean;
  onSteps?(): void;
  sampleCall?: SampleCall;
  activeView?: boolean;
  monitorTarget?: MonitorTarget;
  refreshTick?: number;
  onMetaChange?(): void;
  onExportRecord?(id: string, format: 'Csv' | 'Xlsx' | 'Docx'): Promise<void>;
  onReport?(ids: string[]): Promise<void>;
  reportPolicy?: ReportPolicy;
  onReportPolicy?(policy: ReportPolicy): void;
  onSyncRuntime?(runs: Run[], queue: QueueItem[]): void;
  onLaunchPublication?(mode: LaunchMode, publication: Publication, opts?: { selectedSteps?: string[]; parentRunId?: string; runPurpose?: RunPurpose }): void;
  catalog?: Publication[];
  onReviseSpec?(specificationId: string, publicationRevision: number, archivedRunId?: string): void;
  onHistory?(entry: Json): void;
  confirmStep(args: Json): Promise<{ run: Run }>;
}) {
  const stops = useMemo(() => sharedStops ?? new RunStops(), [modelId, sharedStops]);
  const pending = React.useSyncExternalStore(stops.subscribe, stops.getSnapshot, stops.getSnapshot);
  const [runs, setRuns] = useState<Run[]>(() => initialRun ? [initialRun] : []);
  const [selected, setSelected] = useState(initialRun?.runId ?? '');
  const selectedRef = useRef(selected);
  selectedRef.current = selected;
  const [details, setDetails] = useState(initialRun);
  const [abnormalPage, setAbnormalPage] = useState<{ runId: string; items: Abnormal[]; nextOffset?: number | null }>();
  const [record, setRecord] = useState<RecordPage>();
  const section = monitorTarget?.kind ?? 'live';
  const recordId = monitorTarget?.kind === 'record' ? monitorTarget.runId : '';
  const [failedRecordId, setFailedRecordId] = useState('');
  const [retry, setRetry] = useState(0);
  const currentRecord = useRef(recordId);
  currentRecord.current = recordId;
  const stepsArea = useRef<HTMLDivElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [confirm, setConfirm] = useState(false);
  const [stopRun, setStopRun] = useState<Run>();
  const [reviewId, setReviewId] = useState('');
  const reviews = [...pending.values()].filter(needsStopReview);
  const review = reviews.find(stop => stop.target.runId === reviewId);
  useEffect(() => { if (!review) setReviewId(''); }, [review]);
  const [ackTarget, setAckTarget] = useState<{ runId: string; section: 'live' | 'record'; ids: string[] }>();
  const [ackReason, setAckReason] = useState('');
  const [collapsedSteps, setCollapsedSteps] = useState<Record<string, boolean>>({});
  const [abnormalOpen, setAbnormalOpen] = useState(false);
  const historyRows = useRef<ProcessRow[]>([]);
  const [metaStore, setMetaStore] = useState<ModelRunMetaStore>(() => readRunMetaStore(modelId));
  const [attributionModal, setAttributionModal] = useState<{ runId: string; kind: FailureAttributionKind }>();
  const [attributionReason, setAttributionReason] = useState('');
  const [comparison, setComparison] = useState<{ baselineLabel: string; currentLabel: string; result: RunComparison }>();
  const errorSource = useRef('');

  useEffect(() => { setMetaStore(readRunMetaStore(modelId)); }, [modelId, refreshTick]);
  useEffect(() => {
    if (monitorTarget?.kind === 'live') {
      selectedRef.current = monitorTarget.runId;
      setSelected(monitorTarget.runId);
    }
  }, [monitorTarget?.kind, monitorTarget?.runId]);

  useEffect(() => {
    setRecord(undefined);
    setAbnormalPage(undefined);
    setFailedRecordId('');
    if (!recordId) return;
    let cancelled = false;
    setError('');
    void call<RecordPage>('test.record.get', { runId: recordId, includeStepPlans: true }).then(page => {
      if (cancelled) return;
      if (page.summary.runId !== recordId) throw Error('返回的运行记录与所选试验不一致。');
      setRecord(page);
    }).catch(reason => {
      if (cancelled) return;
      setFailedRecordId(recordId);
      setError(reason instanceof Error ? reason.message : String(reason));
    });
    return () => { cancelled = true; };
  }, [call, recordId, retry]);

  const active = preferredRun(runs, selected);
  const archived = record && recordId === record.summary.runId ? ({ ...record.run, ...record.summary, steps: record.steps, abnormals: abnormalPage?.runId === record.summary.runId ? abnormalPage.items : (record.abnormalities ?? []) } as Run) : undefined;
  const displayed = section === 'live' ? (active && active.runId === details?.runId
    ? details : active) : archived;
  // Reuse the frozen publication already read for process monitoring. Never
  // infer group membership from the active draft or an unrelated run.
  const [stepGroups,setStepGroups] = useState<{runId:string; names:Map<string,string>}>();
  const onGroups = React.useCallback((runId:string,groups:Record<string,string>)=>{
    setStepGroups({runId,names:new Map(Object.entries(groups))});
  },[]);
  const groupNames = section === 'live' && stepGroups?.runId === displayed?.runId ? stepGroups?.names : undefined;
  const readPlan = useMemo(() => section === 'live' && displayed?.runId
    ? planReader(call, displayed.runId) : undefined, [call, section, displayed?.runId]);
  const focused = displayed?.steps?.find(step => step.stepId === displayed.stepId) ?? displayed?.steps?.[displayed?.currentStepIndex ?? 0] ?? displayed?.steps?.[0];
  const visible = usePanelVisible();
  const postMonitor = section === 'live' && visible && displayed?.activePhase === 'POST_MONITOR' &&
    (displayed.status === 'RUNNING' || displayed.status === 'PAUSED') ? displayed : undefined;
  // A retained detail belongs to the previous visit. Its elapsedMs can be
  // seconds behind even when runId and status have not changed. Only start
  // a new display clock after a fresh snapshot from this visit.
  const [waitingForDetail, setWaitingForDetail] = useState(false);
  const syncing = typeof window !== 'undefined' && section === 'live' &&
    !!displayed && (displayed === initialRun || waitingForDetail) && isLive(displayed.status);
  const waiting = evidenceRows(focused?.diagnostics).find(row => row.reason === 'WAITING_DELAY');
  const deadline = typeof waiting?.deadlineElapsedMs === 'number' ? waiting.deadlineElapsedMs : undefined;
  const clock = useRunClock(displayed, visible && section === 'live' && !syncing && !!displayed && isLive(displayed.status), deadline);
  const controlEpoch = useRef(0);
  const refreshRun = useRef<() => void>();
  const stopping = section === 'live' && displayed ? pending.get(displayed.runId) : undefined;
  const confirmationKey = section === 'live' && !stopping && active?.status === 'WAITING_CONFIRMATION' ? active.confirmation?.bindingMessage : undefined;
  const openAbnormalCount = (displayed?.abnormals ?? []).filter(item => !item.acknowledgements?.length).length;
  const monitorEvents = (section === 'record' ? record?.monitorEvents : displayed?.monitorEvents) as Json[] | undefined;
  const displayedMeta = displayed ? metaStore.runs[displayed.runId] : undefined;
  const displayedFailedSteps = useMemo(() => failedStepIdsOf(displayed?.steps), [displayed?.steps]);

  const showTriage = displayed && !isLive(displayed.status) && (interrupted.has(displayed.status) || displayedFailedSteps.length > 0);
  const canRevise = !!(displayed?.specificationId && displayed.publicationRevision != null && onReviseSpec);
  const canRerun = !!(displayed?.specificationId && displayed.publicationRevision != null && onLaunchPublication);
  const archivedOnly = !!(catalog && displayed?.specificationId && displayed.publicationRevision != null &&
    !isLive(displayed.status) && !catalog.some(item => item.specification_id === displayed.specificationId &&
      item.publication_revision === displayed.publicationRevision));
  const revise = () => {
    if (displayed?.specificationId && displayed.publicationRevision != null)
      onReviseSpec?.(displayed.specificationId, displayed.publicationRevision, archivedOnly ? displayed.runId : undefined);
  };
  const incomplete = section === 'record' && record?.nextOffset != null;
  useEffect(() => { setConfirm(!!confirmationKey); }, [confirmationKey]);
  useEffect(() => { setStopRun(undefined); }, [section, displayed?.runId, visible, activeView]);
  useEffect(() => {
    setCollapsedSteps({}); setAttributionModal(undefined);
    setAbnormalOpen(false);
    if (stepsArea.current) stepsArea.current.scrollTop = 0;
  }, [displayed?.runId]);
  const retainRun = (updated: Run) => {
    ++controlEpoch.current;
    setRuns(items => [updated, ...items.filter(item => item.runId !== updated.runId)]);
    setDetails(updated);
  };
  useEffect(() => {
    if (!initialRun) return;
    retainRun(initialRun);
    if (!monitorTarget) setSelected(initialRun.runId);
  }, [initialRun?.runId]);
  useEffect(() => {
    if (!visible && !pending.size) {
      setWaitingForDetail(true);
      return;
    }
    let disposed = false;
    let polling = false;
    const poll = async () => {
      if (polling) return;
      polling = true;
      const epoch = controlEpoch.current;
      const observed = stops.getSnapshot();
      try {
        const [snapshot, queued] = await Promise.all([
          readSummary ? readSummary(modelId) : call<{ runs?: Run[]; run?: Run }>('test.run.snapshot'),
          call<{ queue: QueueItem[] }>('test.queue.list'),
        ]);
        if (disposed || epoch !== controlEpoch.current || clock.hold.current) return;
        const { runs: rows, complete } = readRunSnapshot(snapshot);
        let fetched = rows;
        const nextQueue = queued.queue ?? [];
        const requestedRunId = selectedRef.current;
        const selectedRun = preferredRun(fetched, requestedRunId);
        if (selectedRun) {
          const detail = await call<{ run: Run }>('test.run.snapshot', { runId: selectedRun.runId });
          if (disposed || epoch !== controlEpoch.current || clock.hold.current || selectedRef.current !== requestedRunId) return;
          if (detail.run.runId !== selectedRun.runId) throw Error('运行详情与所选任务不一致。');
          if (stops.getSnapshot().has(selectedRun.runId) && !isTerminal(detail.run.status) && !isLive(detail.run.status))
            throw Error('尚未取得明确的运行状态，正在核实停止结果。');
          setDetails(detail.run);
          setWaitingForDetail(false);
          if (isTerminal(detail.run.status) && !isTerminal(selectedRun.status))
            fetched = fetched.map(row => row.runId === detail.run.runId ? detail.run : row);
        }
        if (stops.getSnapshot() !== observed) return;
        const reconciled = stops.reconcile(fetched, complete);
        setRuns(items => [...reconciled, ...items.filter(item => !reconciled.some(current => current.runId === item.runId) && isTerminal(item.status))]);
        onSyncRuntime?.(reconciled, nextQueue);
        if (errorSource.current === 'poll' && !disposed) { setError(''); errorSource.current = ''; }
      } catch (reason) {
        if (!disposed && !errorSource.current) { setError(reason instanceof Error ? reason.message : String(reason)); errorSource.current = 'poll'; }
      } finally { polling = false; }
    };
    const refresh = () => { if (!document.hidden || stops.getSnapshot().size) void poll(); };
    refreshRun.current = refresh;
    refresh();
    document.addEventListener('visibilitychange', refresh);
    const timer = setInterval(refresh, 750);
    return () => {
      disposed = true;
      clearInterval(timer);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [call, modelId, readSummary, refreshTick, visible, stops, pending.size]);
  useEffect(() => {
    if (!visible || syncing || section !== 'live' || displayed?.status !== 'RUNNING' || displayed.elapsedMs == null) return;
    const remaining = deadline != null ? deadline - displayed.elapsedMs : displayed.postMonitorRemainingMs;
    if (remaining == null || remaining > 800) return;
    const timer = setTimeout(() => refreshRun.current?.(), Math.max(25, remaining));
    return () => clearTimeout(timer);
  }, [visible, syncing, section, displayed, deadline]);
  const act = async (action: () => Promise<void>) => {
    if (busy) return;
    setBusy(true); setError(''); errorSource.current = '';
    try { await action(); }
    catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); errorSource.current = 'action'; }
    finally { setBusy(false); }
  };
  const requestStop = async (target: Run) => {
    if (busy || target.runId !== active?.runId || !stops.canRequest(target)) return;
    setStopRun(undefined);
    setError(''); errorSource.current = '';
    ++controlEpoch.current;
    try {
      const run = await stops.request(target, call);
      if (!run) return;
      ++controlEpoch.current;
      setRuns(items => items.map(item => item.runId === run.runId ? run : item));
      setDetails(previous => previous?.runId === run.runId ? run : previous);
    } catch (reason) {
      errorSource.current = 'action';
      setError('「' + runName(target) + '」停止结果未确认，请核对运行状态。' + (reason instanceof Error ? reason.message : String(reason)));
    }
  };
  const operation = (name: 'pause' | 'resume', target = active) => target && void act(async () => {
    ++controlEpoch.current;
    clock.hold.current = true;
    try {
      const { run } = await call<{ run: Run }>('test.' + (target.mode === 'JUDGE' ? 'judge' : 'execute') + '.' + name, { runId: target.runId });
      if (run) retainRun(run);
    } finally { clock.hold.current = false; }
  });
  const finishMonitoring = () => postMonitor && void act(async () => {
    ++controlEpoch.current;
    clock.hold.current = true;
    try {
      const { run } = await call<{ run: Run }>('test.run.finishMonitoring', { runId: postMonitor.runId });
      if (run) retainRun(run);
    } finally { clock.hold.current = false; }
  });
  const getRecord = (runId: string, offset?: number) => call<RecordPage>('test.record.get', { runId, includeStepPlans: true, ...(offset != null ? { offset } : {}) });
  const readMoreAbnormals = () => record && void act(async () => {
    const prior = abnormalPage?.runId === record.summary.runId ? abnormalPage : undefined;
    if (prior && prior.nextOffset == null) return;
    const result = await call<RecordPage>('test.record.get', { runId: record.summary.runId, section: 'abnormalities', offset: prior?.nextOffset ?? 0 });
    if (currentRecord.current !== record.summary.runId) return;
    setAbnormalPage({ runId: record.summary.runId, items: [...(prior?.items ?? []), ...(result.abnormalities ?? [])], nextOffset: result.nextOffset });
  });
  const loadMore = () => record?.nextOffset != null && void act(async () => {
    const more = await getRecord(record.summary.runId, record.nextOffset ?? undefined);
    if (currentRecord.current !== record.summary.runId) return;
    setRecord({ ...more, steps: [...record.steps, ...more.steps] });
  });
  const history = (entry?:Json) => {
    if (entry) onHistory?.(entry);
    else setError('记录缺少有效时间，无法定位历史数据。');
  };
  const toggleStepCollapsed = (stepId: string, collapsed: boolean) => {
    setCollapsedSteps(prev => ({ ...prev, [stepId]: !collapsed }));
  };
  const launchRegression = (onlyFailed: boolean) => {
    if (archivedOnly || !showTriage || !displayed?.specificationId || displayed.publicationRevision == null || !onLaunchPublication) return;
    if (onlyFailed && (incomplete || !displayedFailedSteps.length)) return;
    onLaunchPublication(displayed.mode === 'JUDGE' ? 'judge' : 'direct', {
      specification_id: displayed.specificationId,
      publication_revision: displayed.publicationRevision,
      name: runName(displayed),
    }, {
      ...(onlyFailed ? { selectedSteps: displayedFailedSteps } : {}),
      parentRunId: displayed.runId,
      runPurpose: 'SW_REGRESSION',
    });
  };
  const baselineId = displayedMeta?.parentRunId ?? (monitorTarget?.kind === 'record' ? monitorTarget.previousRunId : undefined);
  const openRunCompare = () => {
    if (!displayed) return;
    if (!baselineId) { setError('未找到可对比的前次运行记录。'); return; }
    void act(async () => {
      const base = await getRecord(baselineId);
      const baseMeta = metaStore.runs[baselineId];
      const baseLabel = `${readable(base.summary.name) || '前次运行'}${baseMeta?.dutVersion ? ` (${baseMeta.dutVersion})` : ''} · ${localTime(base.summary.finishedAtUtc ?? base.summary.startedAtUtc)}`;
      const currLabel = `${runName(displayed)}${displayedMeta?.dutVersion ? ` (${displayedMeta.dutVersion})` : ''} · 本次`;
      setComparison({ baselineLabel: baseLabel, currentLabel: currLabel, result: compareRuns({ steps: base.steps }, displayed) });
    });
  };
  const saveAttribution = () => {
    if (!attributionModal || !attributionReason.trim()) return;
    const next = saveRunMeta(modelId, attributionModal.runId, {
      attribution: { kind: attributionModal.kind, reason: attributionReason.trim(), updatedAtUtc: new Date().toISOString() },
    });
    setMetaStore(next);
    onMetaChange?.();
    setAttributionModal(undefined);
    setAttributionReason('');
  };

  const editAttribution = (kind: FailureAttributionKind) => {
    if (!displayed || !showTriage) return;
    setAttributionReason(displayedMeta?.attribution?.kind === kind ? displayedMeta.attribution.reason : '');
    setAttributionModal({ runId: displayed.runId, kind });
  };
  const policy = section === 'live' && onReportPolicy && <select aria-label="运行结束后的报告处理" value={reportPolicy}
    onChange={event => onReportPolicy(event.currentTarget.value as ReportPolicy)}>
    <option value="manual">仅归档</option><option value="preview">结束后可预览</option><option value="auto">自动导出 Word</option>
  </select>;
  const start = instant(displayed?.startedAtUtc);
  const end = instant(displayed?.finishedAtUtc);
  const day = start?.day ?? instant(displayed?.steps?.find(step => step.startedAtUtc)?.startedAtUtc)?.day;
  const commandLabel = displayed?.mode === 'JUDGE' ? '指令观测' : '本机发令';
  const locateStep = (index: number) => {
    const row = stepsArea.current?.querySelector<HTMLElement>(`[data-run-step="${index}"]`);
    const step = displayed?.steps?.[index];
    if (!row || !step) return;
    setCollapsedSteps(prev => ({ ...prev, [step.stepId]: false }));
    if (processView && onSteps) {
      onSteps();
      requestAnimationFrame(() => { row.scrollIntoView({block:'center'}); row.focus({preventScroll:true}); });
      return;
    }
    row.scrollIntoView({ block: 'center', inline: 'nearest' });
    row.focus({ preventScroll: true });
  };
  const failure = showTriage && displayed ? failureSummary(displayed) : undefined;
  const phaseList = Array.isArray(displayed?.phases) ? displayed.phases as TestPhase[] : section === 'record' ? record?.phasePlan ?? [] : [];
  const phaseNames = new Map(phaseList.map(p=>[p.phase_id, phaseDisplayName(phaseList,p.phase_id)]));
  const phaseNumbers = new Map<string,string>();
  const siblings = new Map<string,number>();
  for (const phase of phaseList) {
    const parent = phase.parent_phase_id ?? '';
    const number = (siblings.get(parent) ?? 0) + 1;
    siblings.set(parent, number);
    phaseNumbers.set(phase.phase_id, parent ? phaseNumbers.get(parent) + '.' + number : String(number));
  }
  const phaseOf = (step: RunStep) => String(step.phaseId ?? asJson(step.stepPlan).phase_id ?? '');
  const runHint = displayed && [runName(displayed), readable(displayed.message), modeName(displayed.mode),
    displayed.publicationRevision != null && '细则第 ' + displayed.publicationRevision + ' 版',
    section === 'record' && record && recordTime(record.summary),
    displayedMeta?.dutVersion && '软件 ' + displayedMeta.dutVersion,
    displayedMeta?.runPurpose === 'SW_REGRESSION' && '软件回归'].filter(Boolean).join(' · ');
  const triageControls = showTriage && displayed && <div className="vt-run-triage-controls">
    <label className="vt-run-attribution" title={displayedMeta?.attribution?.reason || "异常归因"}><span>异常归因</span>
      <select aria-label="异常归因" value={displayedMeta?.attribution?.kind ?? ''} disabled={busy}
        onChange={event => {
          const choice = event.currentTarget.value;
          if (choice === 'clear') { setMetaStore(clearRunAttribution(modelId, displayed.runId)); onMetaChange?.(); }
          else if (choice === 'edit' && displayedMeta?.attribution) editAttribution(displayedMeta.attribution.kind);
          else if (Object.hasOwn(attributions, choice)) editAttribution(choice as FailureAttributionKind);
        }}>
        <option value="" disabled>未标记</option>
        <option value="SPEC_DEFECT">细则误设（作废）</option>
        <option value="SW_DEFECT">软件缺陷</option>
        <option value="PENDING">待查</option>
        {displayedMeta?.attribution && <optgroup label="当前标记">
          <option value="edit">修改说明</option>
          <option value="clear">撤销标记</option>
        </optgroup>}
      </select>
    </label>
    {(canRevise || canRerun) && <select aria-label="后续操作" className="vt-run-next" value="" disabled={busy}
      onChange={event => {
        switch (event.currentTarget.value) {
          case 'revise': revise(); break;
          case 'full': launchRegression(false); break;
          case 'failed': launchRegression(true); break;
        }
      }}>
      <option value="" disabled>后续操作</option>
      {canRevise && <option value="revise">修订细则</option>}
      {canRerun && <option value="full" disabled={archivedOnly}>同版本全量回归</option>}
      {canRerun && <option value="failed" disabled={archivedOnly || incomplete || !displayedFailedSteps.length}>
        仅复测失败步骤{incomplete ? '（请先加载全部步骤）' : displayedFailedSteps.length ? '（' + displayedFailedSteps.length + ' 步）' : '（无失败步骤）'}
      </option>}
    </select>}
  </div>;
  return <section className="vt-test-stage vt-test-runtime" aria-label="运行监视" aria-busy={busy}>
    {error && <div role="alert" className="vt-test-inline-alert">{error}<button className="vt-test-icon" aria-label="关闭错误" onClick={() => { setError(''); errorSource.current = ''; }}>×</button></div>}

    {reviews.map(({ target }) => <div key={target.runId} className="vt-test-inline-alert" role="alert">
      「{runName(target)}」连续三次未出现在运行列表中，服务可能已重启，停止结果未知。
      <button type="button" disabled={busy} onClick={() => setReviewId(target.runId)}>核实停止状态</button>
    </div>)}
    <div className={'vt-monitor-workspace' + (abnormalOpen ? ' has-drawer' : '')}>
      <div className="vt-monitor-main">
        {displayed ? <>
          <div className="vt-monitor-run-banner">
            <div className="vt-monitor-run-title" title={runHint}>
              <h2>{runName(displayed)}</h2>
              <Status value={displayed.status}/>
              {displayed.archiveStatus && displayed.archiveStatus !== 'ARCHIVED' &&
                <span className="vt-test-status" data-tone="warn" role="alert" title={displayed.archiveMessage}>
                  {displayed.archiveStatus === 'UNPERSISTED' ? '证据未保存，请勿退出' : '证据待归档'}
                </span>}
              {stopping && <span className="vt-test-status" data-tone="warn" role="status">{stopping.message}</span>}
              {section === 'record' && record && <span className="vt-monitor-meta vt-run-date">{recordTime(record.summary)}</span>}
              {syncing && <span className="vt-monitor-meta">同步计时…</span>}
              {!syncing && typeof displayed.elapsedMs === 'number' && <span className="vt-monitor-meta" ref={clock.elapsed}>{'运行 ' + seconds(displayed.elapsedMs)}</span>}
              {!syncing && typeof displayed.t0ElapsedMs === 'number' && <span className="vt-monitor-meta" ref={clock.t0}>{'T0 ' + relativeSeconds((displayed.elapsedMs ?? displayed.t0ElapsedMs) - displayed.t0ElapsedMs)}</span>}
              {postMonitor && <span className="vt-monitor-meta" title={postMonitor.endStrategy && describeEnd(postMonitor.endStrategy)}>
                {postMonitor.postMonitorPhase === 'AFTER_CONDITION_DELAY' ? '结束条件已触发，延时监视'
                  : postMonitor.postMonitorPhase === 'START_DELAY' ? '等待开始判断'
                  : postMonitor.postMonitorPhase === 'STABILIZING' ? '条件连续满足中'
                  : postMonitor.endStrategy?.mode === 'UNTIL_CONDITION' ? '等待结束条件'
                  : postMonitor.endStrategy?.mode === 'FIXED_DURATION' ? '定时监视' : '持续监视'}
                {!syncing && <span ref={clock.post}>{typeof postMonitor.postMonitorRemainingMs === 'number'
                  ? '（剩余 ' + seconds(postMonitor.postMonitorRemainingMs) + '）'
                  : typeof postMonitor.postMonitorElapsedMs === 'number'
                    ? '（已持续 ' + seconds(postMonitor.postMonitorElapsedMs) + '）' : ''}</span>}
              </span>}
            </div>
            <div className="vt-test-actions">
              {policy}
              {triageControls}
              <button aria-pressed={abnormalOpen} onClick={() => setAbnormalOpen(open => !open)}>
                异常与事件{openAbnormalCount > 0 && <span className="vt-monitor-count is-bad">{openAbnormalCount}</span>}
              </button>
              {section === 'live' && displayed.mode === 'EXECUTE' && isLive(displayed.status) && <>
                <button disabled={busy || !!stopping || displayed.status === 'WAITING_CONFIRMATION'} onClick={() => operation(displayed.status === 'PAUSED' ? 'resume' : 'pause')}>
                  {displayed.status === 'PAUSED' ? '继续' : '暂停'}
                </button>
                {!stopping && displayed.status === 'WAITING_CONFIRMATION' && displayed.confirmation?.stepId &&
                  <button className="vt-test-primary" onClick={() => setConfirm(true)}>核对当前指令…</button>}
              </>}
              {postMonitor && <FinishMonitoringAction key={modelId + '/' + postMonitor.runId} run={postMonitor}
                disabled={busy || !!stopping || syncing} finish={finishMonitoring}/>}
              {section === 'live' && isLive(displayed.status) && <button className="vt-test-danger" disabled={busy || !stops.canRequest(displayed)} onClick={() => setStopRun(displayed)}>{stopping?.retryable ? '重试停止…' : '停止…'}</button>}
              {onReport && !isLive(displayed.status) && (section === 'record' || reportPolicy !== 'manual') &&
                <button className="vt-test-primary" disabled={busy} onClick={() => void act(() => onReport([displayed.runId]))}>查看报告</button>}
              {!isLive(displayed.status) && baselineId &&
                <button disabled={busy} onClick={openRunCompare}>对比前次运行</button>}
              {section === 'record' && onExportRecord && <select aria-label="导出记录" value="" disabled={busy} onChange={event => {
                const format = event.currentTarget.value;
                if (format !== 'Csv' && format !== 'Xlsx' && format !== 'Docx') return;
                void act(() => onExportRecord(displayed.runId, format));
              }}>
                <option value="" disabled>导出记录</option>
                <option value="Csv">CSV</option><option value="Xlsx">XLSX</option><option value="Docx">Word</option>
              </select>}
            </div>
          </div>
          {Array.isArray(displayed.phases)&&displayed.phases.length>0&&<div className="vt-phase-strip" aria-label="阶段进度">
            {displayed.phases.map((p:Json)=><span key={String(p.phase_id)} data-state={String(p.status)} title={String(p.failureReason??phaseNames.get(String(p.phase_id))??p.name)}>
              {phaseNumbers.get(String(p.phase_id))}. {String(p.name)}　{({ACTIVE:'进行中',WAITING_ENTER:'等待进入',COMPLETED:'已结束',PENDING:'待进入',SKIPPED:'已跳过',FAILED:'失败',NOT_RUN:'未进入',STOPPED:'已停止',INCOMPLETE:'未完成'} as Record<string,string>)[String(p.status)]??String(p.status)}
              {typeof p.durationMs==='number'?' '+(p.durationMs/1000).toFixed(2)+' s':''}</span>)}</div>}
          {archivedOnly && <div className="vt-test-inline-alert" role="status">
            该发布版本已不存在，无法按原版回归或复测。可从运行档案修订细则，重新送审后再执行。
            {!showTriage && canRevise && <button type="button" disabled={busy} onClick={revise}>修订细则</button>}
          </div>}

          {failure && <div className="vt-monitor-triage-bar" role="group" aria-label="异常处置">
            {failure.index >= 0
              ? <button className="vt-run-failure" title={failure.text} onClick={() => locateStep(failure.index)}>{failure.text}</button>
              : <strong className="vt-run-failure" title={failure.text}>{failure.text}</strong>}
          </div>}

          <div ref={stepsArea} className="vt-scope vt-monitor-layered vt-run-timeline"
            style={processView || !displayed.steps?.length ? {display:'none'} : undefined}>
            {!!displayed.steps?.length && <RunColumns history={!!onHistory}/>}
            {(displayed.steps ?? []).map((step, index) => {
              const tone = statusTone(stepState(displayed, step));
              const kind = step.kind === 'BRANCH' ? '分支发令'
                : typeof step.kind === 'string' && Object.hasOwn(stepKinds, step.kind) ? stepKinds[step.kind as keyof typeof stepKinds] : '';
              const isCurrent = displayed.activePhase !== 'POST_MONITOR' && isLive(displayed.status) && focused === step;
              const rows = evidenceRows(step.diagnostics);
              const triggerRows = evidenceRows(step.triggerDiagnostics);
              const from = instant(step.startedAtUtc);
              const to = instant(step.finishedAtUtc);
              const judgement = asJson(step.judgement);
              const ongoing = isCurrent && !!from && !to;
              const observed = displayed.mode === 'JUDGE';
              const commands = observed ? step.observedCommands : step.sentCommands;
              const count = Array.isArray(commands) ? commands.length : 0;
              const judgeFrom = instant(timestampFromNs(judgement.startNs));
              const judgeTo = instant(timestampFromNs(judgement.endNs));
              const evidence = Boolean(rows.length || triggerRows.length || from || to || count || judgeFrom || judgeTo);
              const hasDetail = evidence || !!step.stepId;
              const collapsed = collapsedSteps[step.stepId] ?? (!evidence || (displayed.steps.length > 1 && tone !== 'bad' && !isCurrent));
              const summary = readingSummary(step, rows, !isLive(displayed.status) || !!to);
              const brief = summary === '—' ? '' : summary;
              const unstarted = !from && ['NOT_RUN', 'SKIPPED_BY_SELECTION', 'SKIPPED_BY_FLOW', 'SKIPPED'].includes(step.status);
              // Legacy archives have only UTC timestamps. New ones record the
              // pause-adjusted times separately from the wall-clock evidence.
              const begin = typeof step.startedElapsedMs === 'number' ? step.startedElapsedMs : undefined;
              const duration = begin != null && typeof step.finishedElapsedMs === 'number'
                ? step.finishedElapsedMs - begin : from && to && to.ms >= from.ms ? to.ms - from.ms : undefined;
              const offset = begin ?? (start && from && from.ms >= start.ms && (!end || from.ms <= end.ms)
                && (!to || to.ms >= from.ms) ? from.ms - start.ms : undefined);
              const durationText = duration != null ? (duration < 1000 ? duration + ' ms' : seconds(duration)) : '';
              const offsetText = offset == null ? '' : 'T+' + (offset / 1000).toFixed(3) + 's';
              const timingHint = [
                offsetText && '相对用例启动 ' + offsetText,
                from && from.day + ' ' + from.clock + (to ? ' 至 ' + (to.day === from.day ? '' : to.day + ' ') + to.clock : ''),
              ].filter(Boolean).join(' · ');
              const label = stepLabel(displayed, step);
              const phaseId = phaseOf(step);
              const groupName = !phaseId && (groupNames?.get(step.stepId) || readable(asJson(asJson(step.stepPlan).step_group).name));
              const heading = phaseNames.size && (!index || phaseId !== phaseOf(displayed.steps[index-1]))
                ? phaseNames.get(phaseId) || (phaseId ? '未命名阶段' : '未分阶段的步骤') : '';
              return <React.Fragment key={step.stepId}>
                {heading && <div className="vt-run-phase-heading">{heading}</div>}
                <section tabIndex={-1} data-run-step={index} data-unstarted={unstarted || undefined}
                className={'vt-run-row' + (isCurrent ? ' is-current' : '')} data-tone={tone} aria-label={`第 ${index + 1} 步 ${kind}`}>
                <header className="vt-run-summary">
                  <button type="button" className="vt-run-toggle" aria-expanded={hasDetail ? !collapsed : undefined}
                    disabled={!hasDetail} onClick={() => toggleStepCollapsed(step.stepId, collapsed)}>
                    <span className="vt-step-chevron" aria-hidden="true">{hasDetail && (collapsed ? '▸' : '▾')}</span>
                    <span className="vt-step-code vt-num">{index + 1}</span>
                    <span className="vt-run-kind" data-kind={step.kind}>{kind}</span>
                    <span className="vt-run-title">
                      {groupName && <span className="vt-run-step-group" title={groupName}>{groupName}</span>}
                      <strong className="vt-step-name" title={step.name}>{readable(step.name) || '未命名步骤'}</strong>
                    </span>
                  </button>
                  <div className="vt-run-description">
                    {isCurrent && section === 'live' && rows.length === 1
                      && rows[0].reason === 'WAITING_DELAY' && typeof rows[0].remainingMs === 'number'
                      ? !syncing && <span className="vt-run-brief vt-num" ref={clock.delay}>{'等待延时，剩余 ' + seconds(rows[0].remainingMs)}</span>
                      : brief && brief !== label && <span className="vt-run-brief" title={brief}>{brief}</span>}
                    {count > 1 && <span className="vt-run-sent-count vt-num">{count} 条{observed ? '观测' : '发令'}</span>}
                  </div>
                  <span className="vt-run-duration vt-num" title={timingHint || undefined}>{durationText}</span>
                  <span className="vt-run-offset vt-num" title={timingHint || undefined}>{offsetText}</span>
                  <span className="vt-run-state">
                    <span className="vt-step-verdict vt-badge" title={label} data-tone={tone}>{label}</span>
                    {onHistory && stepTimes(displayed,step) &&
                      <button type="button" className="vt-link-btn vt-step-history-btn" title="查询整步相关遥测，起止前后各扩展 5 秒"
                        aria-label={'查历史 · ' + (step.name || '第 ' + (index + 1) + ' 步')} onClick={() => history(stepHistory(displayed,step))}>查历史</button>}
                  </span>
                </header>
                {hasDetail && !collapsed && <div className="vt-step-group-body vt-grid-expand">
                  <StepTiming
                    step={step}
                    from={from}
                    to={to}
                    day={day}
                    ongoing={ongoing}
                    count={count}
                    observed={observed}
                    commandLabel={commandLabel}
                    judgeFrom={judgeFrom}
                    judgeTo={judgeTo}
                  />
                  {collapsedSteps[step.stepId] === false && <details className="vt-run-more" open={!evidence}>
                    <summary>步骤设定</summary><RunPlan key={section + '/' + displayed.runId + '/' + step.stepId}
                      step={step} steps={displayed.steps} read={readPlan}/></details>}
                  <RunEvidence run={displayed} step={step} rows={rows} brief={brief}
                      hideDelayMessage={isCurrent && section === 'live' && rows.length === 1 && rows[0].reason === 'WAITING_DELAY'}
                      history={onHistory && stepTimes(displayed,step) ? history : undefined}/>
                </div>}
              </section></React.Fragment>;
            })}
            {record?.nextOffset != null && section === 'record' && <div className="vt-monitor-load-more">
              <button disabled={busy} onClick={loadMore}>加载后续步骤</button>
            </div>}
          </div>
          <ProcessMonitor key={section + '/' + displayed.runId} onGroups={section === 'live' ? onGroups : undefined} run={displayed} archived={section === 'record'}
            expanded={!!processView || !displayed.steps?.length} active={visible && activeView}
            call={call} sampleCall={sampleCall} onHistory={onHistory ? history : undefined} historyRows={onHistory && abnormalOpen ? historyRows : undefined}/>
        </> : section === 'live' ? <Empty title="暂无运行中的测试" actions={policy}>
          可启动左侧队列中的任务，或在「历史记录」中查看已结束的试验。
        </Empty> : recordId && failedRecordId === recordId ? <Empty title="暂时无法读取试验详情" actions={
          <button onClick={() => setRetry(n => n + 1)}>重新读取</button>
        }>请重试或在左侧选择其他试验。</Empty> : <Empty title={recordId ? '正在读取试验详情…' : '选择历史记录'}>
          从左侧选择一次试验查看步骤与结果。
        </Empty>}
      </div>

      {abnormalOpen && <aside className="vt-monitor-drawer" aria-label="异常与事件">
        <header className="vt-monitor-drawer-head">
          <strong>异常与过程事件</strong>
          <button className="vt-test-icon" aria-label="收起侧栏" onClick={() => setAbnormalOpen(false)}>×</button>
        </header>
        <div className="vt-monitor-drawer-body">
          <div className="vt-abnormal-panel">
            {displayed ? <>
              <AbnormalList key={displayed.runId} items={displayed.abnormals ?? []} openHistory={onHistory ? item=>history(abnormalHistory(displayed,item,monitorEvents,historyRows.current)) : undefined}
                acknowledge={ids => { setAckTarget({ runId: displayed.runId, section, ids }); setAckReason(''); }}
                more={section === 'record' && (record?.abnormalTotal ?? 0) > (displayed.abnormals?.length ?? 0) ? readMoreAbnormals : undefined}/>
              {Array.isArray(monitorEvents) && monitorEvents.length > 0 && <ProcessEvents events={monitorEvents}
                openHistory={onHistory ? event=>history(eventHistory(displayed,event,monitorEvents,historyRows.current)) : undefined}/>}
            </> : <p className="vt-test-muted">当前无运行会话。</p>}
          </div>
        </div>
      </aside>}
    </div>

    {attributionModal && <Dialog title={'异常归因 · ' + attributions[attributionModal.kind]}
      close={() => setAttributionModal(undefined)} actions={<>
        <button onClick={() => setAttributionModal(undefined)}>取消</button>
        <button className="vt-test-primary" disabled={!attributionReason.trim()} onClick={saveAttribution}>确认保存</button>
      </>}>
      {attributionModal.kind !== 'PENDING' && <p className="vt-test-muted" style={{ marginBottom: 8 }}>
        {attributionModal.kind === 'SPEC_DEFECT' ? '本次结果将标为作废，保留原始记录。'
          : '记录软件问题，修复后可用同一版细则回归。'}
      </p>}
      <TextField label="归因说明" multiline value={attributionReason} onChange={setAttributionReason}
        placeholder={attributionModal.kind === 'PENDING' ? '记录异常现象和待确认项' : '记录判断依据'}/>
    </Dialog>}

    {comparison && <Dialog wide title="同细则运行结果对比（回归验证）" close={() => setComparison(undefined)}
      actions={<button className="vt-test-primary" onClick={() => setComparison(undefined)}>关闭</button>}>
      <div className="vt-test-check-pills" style={{ marginBottom: 10 }}>
        <span data-tone="good"><b>{comparison.result.fixedCount}</b> 步修复通过</span>
        <span data-tone={comparison.result.regressedCount ? 'bad' : 'neutral'}><b>{comparison.result.regressedCount}</b> 步新增失败</span>
        <span data-tone={comparison.result.stillFailedCount ? 'warn' : 'neutral'}><b>{comparison.result.stillFailedCount}</b> 步仍失败</span>
        <span><b>{comparison.result.passedCount}</b> 步持续通过</span>
      </div>
      <div className="vt-test-table-scroll"><table className="vt-test-table">
        <thead><tr><th>步骤</th><th>前次：{comparison.baselineLabel}</th><th>本次：{comparison.currentLabel}</th><th>变化</th></tr></thead>
        <tbody>{comparison.result.rows.map((row, idx) => <tr key={row.stepId}>
          <td><strong>第 {idx + 1} 步　{readable(row.name)}</strong></td>
          <td><Status value={row.baselineStatus === '—' ? undefined : row.baselineStatus}/></td>
          <td><Status value={row.currentStatus === '—' ? undefined : row.currentStatus}/></td>
          <td>{row.change === 'fixed' ? <span className="vt-attr-badge is-fixed">已修复</span>
            : row.change === 'regressed' ? <span className="vt-attr-badge is-sw">回归退化</span>
            : row.change === 'still_failed' ? <span className="vt-attr-badge is-spec">仍失败</span>
            : <span className="vt-test-muted">无变化</span>}</td>
        </tr>)}</tbody>
      </table></div>
    </Dialog>}

    {confirm && !stopping && active?.status === 'WAITING_CONFIRMATION' && active.confirmation?.stepId && <StepConfirmation key={active.confirmation.bindingMessage} run={active} busy={busy} close={() => setConfirm(false)} allow={() => void act(async () => {
      const gate = active.confirmation!;
      const { run } = await confirmStep({ runId: active.runId, stepId: gate.stepId, bindingMessage: gate.bindingMessage });
      retainRun(run); setConfirm(false);
    })} error={error}/>}
    {review && <Dialog title="核实停止状态" close={() => setReviewId('')} actions={<>
      <button onClick={() => setReviewId('')}>继续等待</button>
      <button className="vt-test-danger" disabled={busy} onClick={() => void act(async () => {
        ++controlEpoch.current;
        const current = await stops.confirmMissing(review.target.runId, call);
        ++controlEpoch.current;
        setReviewId('');
        setRuns(current);
        setDetails(undefined);
      })}>已核对记录，重新查询并解除等待</button>
    </>}>
      <p>「{runName(review.target)}」{modeName(review.target.mode)}，运行编号 {review.target.runId}。</p>
      <p>请先核对发令记录和执行端状态，确认可以安全继续。再次查询仍无此任务或已确认结束时才会解除等待。解除等待不会重发指令或自动启动队列。</p>
      {error && <p role="alert">{error}</p>}
    </Dialog>}
    {stopRun && section === 'live' && active?.runId === stopRun.runId && stops.canRequest(active) && <Dialog title="停止运行" close={() => setStopRun(undefined)} actions={<><button onClick={() => setStopRun(undefined)}>取消</button>
      <button className="vt-test-danger" disabled={busy} onClick={() => void requestStop(stopRun)}>确认停止</button></>}>
      <p>停止「{runName(stopRun)}」的{modeName(stopRun.mode)}。</p>
    </Dialog>}
    {!!ackTarget?.ids.length && <Dialog title="确认异常解除" close={() => setAckTarget(undefined)} actions={<><button onClick={() => setAckTarget(undefined)}>取消</button>
      <button className="vt-test-primary" disabled={busy || !ackReason.trim()} onClick={() => void act(async () => {
        const args = { runId: ackTarget.runId, abnormalIds: ackTarget.ids, reason: ackReason.trim() };
        if (ackTarget.section === 'record') {
          await call('test.record.ackAbnormal', args);
          const updated = await getRecord(ackTarget.runId);
          if (currentRecord.current === ackTarget.runId) { setRecord(updated); setAbnormalPage(undefined); }
        }
        else { const { run } = await call<{ run: Run }>('test.run.ackAbnormal', args); retainRun(run); }
        setAckTarget(undefined);
      })}>记录解除</button></>}>
      <div>{ackTarget.ids.length} 条异常</div><TextField label="解除原因" multiline value={ackReason} onChange={setAckReason}/>
      {error && <p role="alert" className="vt-test-inline-alert">{error}</p>}
    </Dialog>}
  </section>;
}
// Only animate this label between snapshots. Expiry cannot advance a step or
// predict a result, and a stalled poll must not keep a synthetic clock running.
function shortReference(value: unknown) {
  return readable(value).replace(/^[^/\s]*\/[^/\s]*\/(?=.)/, '');
}
function stepState(run: Run, step: RunStep) {
  if (['STOPPED', 'ABORTED'].includes(run.status) && step.startedAtUtc && ['WAITING', 'NOT_RUN'].includes(step.status)) return run.status;
  return step.status;
}
function stepLabel(run: Run, step: RunStep) {
  const status = stepState(run, step);
  if (['STOPPED', 'ABORTED'].includes(status) && step.phase) {
    const end = status === 'STOPPED' ? '停止' : '中止';
    if (['DISPATCH', 'WAITING_TRIGGER'].includes(step.phase)) return '触发前' + end;
    if (['EXPECTATION', 'WAITING_EXPECTATION'].includes(step.phase)) return '判读中' + end;
    if (step.phase === 'MANUAL_CONFIRMATION') return '确认前' + end;
  }
  if (status === 'WAITING' && step.phase && step.phase !== 'QUEUED') return phaseText(step.phase);
  return statusLabels[status] ?? status;
}

const timeFormat = new Intl.DateTimeFormat('zh-CN', {
  hourCycle: 'h23', hour: '2-digit', minute: '2-digit', second: '2-digit', fractionalSecondDigits: 3,
});
function instant(value: unknown) {
  if (typeof value !== 'string' || !value) return;
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return;
  const day = [date.getFullYear(), date.getMonth() + 1, date.getDate()].map(n => String(n).padStart(2, '0')).join('-');
  return { iso: value, day, clock: timeFormat.format(date), ms: date.getTime() };
}
type Instant = ReturnType<typeof instant>;

function Clock({ value, day }: { value: Instant; day?: string }) {
  if (!value) return null;
  return <time dateTime={value.iso} title={value.day + ' ' + value.clock}>
    {day !== value.day && <span>{value.day} </span>}{value.clock}
  </time>;
}

function Interval({ from, to, day, ongoing }: { from: Instant; to: Instant; day?: string; ongoing?: boolean }) {
  const same = from && to && from.ms === to.ms;
  return <span className="vt-run-range">
    {!from && to && <small>结束于</small>}
    <Clock value={from} day={day}/>
    {same ? <small>同毫秒</small> : <>
      {from && (to || ongoing) && <span className="vt-run-to">–</span>}
      {ongoing && !to ? <small>进行中</small> : <Clock value={to} day={day}/>}
    </>}
  </span>;
}

function CommandTime({ step, day, observed, label }: { step: RunStep; day?: string; observed: boolean; label: string }) {
  const items = observed ? step.observedCommands : step.sentCommands;
  if (!Array.isArray(items)) return null;
  const times = items.map(item => instant(timestampFromNs(asJson(item)[observed ? 'receiveTimeNs' : 'sentAtNs']))).filter(Boolean);
  if (!times.length) return null;
  return <div><dt>{label}</dt><dd className="vt-run-batch">
    <small>{items.length} 条</small>
    {times.map((time, index) => <Clock key={index} value={time} day={day}/>)}
  </dd></div>;
}

function reading(step: RunStep, entry: Json) {
  const criteria = asJson(asJson(step.judgement).criteria).atoms;
  const sample = asJson(entry.referenced_sample ?? entry.sample ?? entry.frame);
  const fallback = Array.isArray(criteria) && typeof entry.criterionIndex === 'number' ? criteria[entry.criterionIndex] : undefined;
  const criterion = asJson(entry.criterion ?? fallback);
  const id = shortReference(evidenceIdentity(entry).telemetryId) || shortReference(entry.reference)
    || shortReference(entry.telemetry_ref) || shortReference(typeof criterion.telemetry_ref === 'string'
      ? criterion.telemetry_ref : asJson(criterion.telemetry_ref).telemetryId);
  const name = [entry.telemetryName, criterion.telemetry_name, entry.telemetry_name, entry.name]
    .map(x=>readable(x)).find(x=>x && x !== id && x !== entry.reference) || id;
  const raw = textOf(sample.raw ?? entry.raw);
  const engineering = textOf(sample.value ?? entry.value ?? entry.actual ?? entry.currentValue);
  const useRaw = criterion.value_source === 'RAW';
  const stored = useRaw ? raw : engineering;
  // Old archives only retained the requested enum label. It describes the
  // measured code only on an exact match. Never assume a binary complement.
  const sameCode = criterion.op === 'enum_equal' && criterion.enum_label && stored !== ''
    && String(criterion.value) === stored;
  const value = textOf(entry.actualDisplay) || (sameCode ? String(criterion.enum_label) + '（' + stored + '）' : stored);
  return { criterion, name, id, raw, value, useRaw };
}

function failureSummary(run: Run) {
  const index = run.steps?.findIndex(step => ['FAIL', 'TIMEOUT', 'ERROR'].includes(step.status)) ?? -1;
  if (index < 0 && !['FAIL', 'TIMEOUT', 'ERROR'].includes(run.status)) return;
  const step = run.steps?.[index];
  const reason = runFailureMessage(run.failureCode) || readable(step?.message) || readable(run.message) ||
    readable(run.abnormals?.find(item => step && item.stepId === step.stepId)?.message);
  const label = run.mode === 'JUDGE' ? '判读失败' : '执行失败';
  const where = step ? '第 ' + (index + 1) + ' 步「' + (readable(step.name) || '未命名步骤') + '」' : '';
  return { index, text: [label, where + reason].filter(Boolean).join(' · ') };
}

function unavailableSample(entry: Json, ended: boolean) {
  if (entry.reason === 'NOT_RECEIVED') return ended ? '结束前未收到遥测' : '尚未收到遥测';
  if (entry.reason === 'BEFORE_WATERLINE' && ended) return '结束前未收到发令后的新样本';
  if (['STALE', 'INVALID_QUALITY', 'BEFORE_WATERLINE', 'HISTORY_MISSING', 'RAW_UNAVAILABLE', 'UNBOUND'].includes(String(entry.reason)))
    return readable(reasonText(entry));
}

function readingSummary(step: RunStep, rows: Json[], ended: boolean) {
  const message = readable(step.message);
  if (!rows.length || (message && statusTone(step.status) === 'bad')) return message;
  const entry = rows.find(row => row.criterionState === 'FALSE') ?? rows[0];
  const { name, value, useRaw } = reading(step, entry);
  const suffix = rows.length > 1 ? '　+' + (rows.length - 1) : '';
  const unavailable = unavailableSample(entry, ended);
  if (entry.reason === 'NOT_RECEIVED' && unavailable) return unavailable + suffix;
  if (entry.reason && entry.reason !== 'READY') return [name, unavailable || readable(reasonText(entry))].filter(Boolean).join(' · ') + suffix;
  if (!value) return message || readable(reasonText(entry));
  return (name || '当前值') + (useRaw ? ' 原码' : '') + ' = ' + value + suffix;
}

function summarizeSamples(
  samples: { at: Instant; frame: string; age?: number }[],
  rows: Json[],
  day?: string,
) {
  // Criterion order need not be chronological, and frame IDs can exceed Number.MAX_SAFE_INTEGER.
  let first: Instant, last: Instant;
  let firstFrame: bigint | undefined, lastFrame: bigint | undefined;
  let youngest = Infinity, oldest = -Infinity;
  const frameSet = new Set<bigint>();
  let hasAgeAnomaly = rows.some(entry => entry.reason === 'STALE');
  for (const {at, frame, age} of samples) {
    if (at && (!first || at.ms < first.ms)) first = at;
    if (at && (!last || at.ms > last.ms)) last = at;
    if (/^\d+$/.test(frame)) {
      const n = BigInt(frame);
      frameSet.add(n);
      if (firstFrame == null || n < firstFrame) firstFrame = n;
      if (lastFrame == null || n > lastFrame) lastFrame = n;
    }
    if (age != null) {
      youngest = Math.min(youngest, age);
      oldest = Math.max(oldest, age);
      if (age < 0 || age >= 1000) hasAgeAnomaly = true;
    }
  }
  const sortedFrames = Array.from(frameSet).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  let hasFrameGap = false;
  for (let i = 1; i < sortedFrames.length; i++) {
    if (sortedFrames[i] - sortedFrames[i - 1] > 1n) {
      hasFrameGap = true;
      break;
    }
  }
  const range = (a: number | bigint, b: number | bigint) => a === b ? String(a) : a + '–' + b;
  const parts: string[] = [String(samples.length)];
  const hasFrame = firstFrame != null && lastFrame != null;
  const hasAge = youngest <= oldest;
  if (hasFrame) parts.push('帧 ' + range(firstFrame!, lastFrame!));
  if (hasAge) parts.push('时龄 ' + range(youngest, oldest) + ' ms');
  if (!hasFrame && !hasAge && first && last) {
    const start = first.day === day ? first.clock : first.day + ' ' + first.clock;
    const end = last.day !== first.day ? last.day + ' ' + last.clock
      : Math.floor(first.ms / 1000) === Math.floor(last.ms / 1000) ? last.clock.slice(-4) : last.clock;
    parts.push(first.ms === last.ms ? start : start + '–' + end);
  }
  const anomaly = hasFrameGap || hasAgeAnomaly;
  const anomalyHint = hasFrameGap && hasAgeAnomaly ? '存在跳帧与时龄异常，建议展开排查'
    : hasFrameGap ? '存在跳帧，建议展开排查'
    : hasAgeAnomaly ? '存在时龄异常，建议展开排查'
    : '';
  return { summary: parts.join(' · '), anomaly, anomalyHint };
}

function StepTiming({
  step, from, to, day, ongoing, count, observed, commandLabel, judgeFrom, judgeTo,
}: {
  step: RunStep; from: Instant; to: Instant; day?: string; ongoing: boolean;
  count: number; observed: boolean; commandLabel: string; judgeFrom: Instant; judgeTo: Instant;
}) {
  const commandTime = count > 0 ? <CommandTime step={step} day={day} observed={observed} label={commandLabel}/> : null;
  const hasDelay = typeof step.delayWaitMs === 'number';
  const hasStepRange = Boolean(from || to);
  const hasJudgeRange = Boolean(judgeFrom || judgeTo);
  const hasTimes = hasDelay || hasStepRange || Boolean(commandTime) || hasJudgeRange;
  if (!hasTimes) return null;
  return <div className="vt-run-timing">
      <dl className="vt-run-times">
        {typeof step.delayWaitMs === 'number' && <div className="vt-kv" title="从相对延时开始到执行器检测到期的有效时间，不含暂停、后续发令和判读">
          <dt className="vt-kv-k">延时实测</dt><dd className="vt-kv-v vt-num">{seconds(step.delayWaitMs)}</dd></div>}
        {hasStepRange && <div className="vt-kv"><dt className="vt-kv-k">步骤起止</dt>
          <dd className="vt-kv-v vt-num"><Interval from={from} to={to} day={day} ongoing={ongoing}/></dd></div>}
        {commandTime}
        {hasJudgeRange && <div className="vt-kv"><dt className="vt-kv-k">判读起止</dt>
          <dd className="vt-kv-v vt-num"><Interval from={judgeFrom} to={judgeTo} day={day} ongoing={ongoing && step.phase === 'EXPECTATION'}/></dd></div>}
      </dl>
  </div>;
}

function RunEvidence({ run, step, rows, brief, hideDelayMessage, history }: {
  run: Run; step: RunStep; rows: Json[]; brief: string; hideDelayMessage?: boolean; history?(entry?:Json):void;
}) {
  const phase = ['DISPATCH', 'WAITING_TRIGGER', 'TRIGGER'].includes(step.phase ?? '') ? '触发'
    : ['EXPECTATION', 'WAITING_EXPECTATION', 'EXPECT'].includes(step.phase ?? '') ? '判读' : '判据';
  const ended = !isLive(run.status) || !!step.finishedAtUtc;
  const message = readable(step.message);
  const observed = run.mode === 'JUDGE';
  const commands = observed ? step.observedCommands : step.sentCommands;
  const hasCommands = Array.isArray(commands) && commands.length > 0;
  const isCriterion = (e: Json) => Boolean(e.criterion != null || e.criterionIndex != null || e.reference
    || e.telemetry_id || e.telemetryId || e.telemetry_ref || e.name || e.expression || e.target != null || e.actual != null
    || e.variableId || evidenceIdentity(e).telemetryId);
  const criteria = rows.filter(isCriterion);
  const triggerCriteria = evidenceRows(step.triggerDiagnostics).filter(isCriterion);
  const [onlyIssues,setOnlyIssues] = useState(false);
  const showTrigger = triggerCriteria.length > 0 && (phase !== '触发' || criteria.length > 0);
  const renderReadingBlock = (heading: string, list: Json[], logic: unknown, keyPrefix: string, allowFilter: boolean, forceTitle = false) => {
    const matched = (entry: Json) => entry.criterionState === 'TRUE' && !unavailableSample(entry, ended);
    const unresolved = list.filter(e => !matched(e));
    const filtered = allowFilter && onlyIssues && unresolved.length > 0;
    const indices = new Set(list.map((e,i)=>e.criterionIndex ?? i));
    const matchedCount = new Set(list.flatMap((e,i) => matched(e) ? [e.criterionIndex ?? i] : [])).size;
    const visible = list
      .map((entry, index) => ({ entry, index }))
      .filter(({ entry }) => !(filtered && matched(entry)));
    const renderRows = (items: { entry: Json; index: number }[]) => items.map(({ entry, index }) => {
      const { criterion, name, id, raw, value, useRaw } = reading(step, entry);
      const variable = history && readingVariable(entry, criterion);
      const unavailable = unavailableSample(entry, ended);
      const expression = readable(criterion.expression ?? entry.expression);
      const target = readable(entry.target ?? entry.expected ?? entry.targetValue);
      const rule = expression || (criterion.op ? readable(summarizeExpectation({ atoms: [{ ...criterion, telemetry_ref: '变量' } as Atom] })).replace(/^变量\s*/, '') : target);
      const reason = unavailable ? unavailable
        : entry.criterionState === 'TRUE' ? '已满足'
        : entry.criterionState === 'FALSE' && (entry.reason === 'READY' || entry.reason === 'CONDITION_UNMET' || !entry.reason)
          ? '未满足' : readable(reasonText(entry));
      const state = unavailable ? undefined : entry.criterionState;
      const delta = entry.delta != null && criterion.op === 'counter_increment';
      const label = name || (expression ? '公式' : '');
      const nameTitle = [label, id && id !== label ? id : ''].filter(Boolean).join(' · ') || undefined;
      return <tr key={keyPrefix + '-' + index} data-match={state} aria-label={[name, rule].filter(Boolean).join(' ')}>
        <td className="vt-reading-index vt-num">{typeof entry.criterionIndex === 'number' ? entry.criterionIndex + 1 : index + 1}</td>
        <td className="vt-reading-name" title={nameTitle}>
          <span>{label}</span>
          {id && id !== label && <small className="vt-criterion-id">{id}</small>}
        </td>
        <td className="vt-reading-expected" title={rule || undefined}>{rule || ''}</td>
        <td className="vt-reading-actual vt-num">{unavailable || (!value && !delta) ? '' : <>
          {delta && <b>实测增量 {textOf(entry.delta)}</b>}
          {value && <span className={delta ? 'vt-reading-secondary' : undefined}>
            <span className={delta || useRaw ? undefined : 'vt-reading-sr'}>{useRaw ? '当前原码' : '当前值'} </span><b>{value}</b></span>}
          {!useRaw && raw && !expression && raw !== value && !entry.actualDisplay && <small>原码 {raw}</small>}
        </>}</td>
        <td className="vt-reading-status"><span className="vt-run-result" data-match={state}>{reason || '待确认'}</span></td>
        {history && <td className="vt-reading-history">{variable && <button type="button" className="vt-lookup-history"
          aria-label={'单项查历史 · ' + (variable.name || variable.telemetryId)}
          title="仅查询此项遥测，步骤起止前后各扩展 5 秒"
          onClick={() => history(stepHistory(run, step, variable))}>历史</button>}</td>}
      </tr>;
    });
    const split = visible.length > 1 ? Math.ceil(visible.length / 2) : visible.length;
    const groups = visible.length > 1 ? [visible.slice(0, split), visible.slice(split)] : [visible];
    return <div className="vt-reading" key={keyPrefix}>
      {(forceTitle || indices.size > 1) && <div className="vt-reading-tools">
        <strong>{heading}</strong>
        <span>已满足 {matchedCount} / {indices.size}</span>
        {logic === 'OR' && <span>任一满足</span>}
        {allowFilter && !!unresolved.length && <label><input type="checkbox" checked={filtered} onChange={e => setOnlyIssues(e.target.checked)}/>只看未满足和待确认</label>}
      </div>}
      <div className="vt-reading-grid" data-columns={groups.length}>
        {groups.map((items, groupIndex) => <ReadingTable key={groupIndex} label={heading + (groups.length > 1 ? ' ' + (groupIndex + 1) : '')}
          history={!!history}>{renderRows(items)}</ReadingTable>)}
      </div>
    </div>;
  };
  return <>
    {message && message !== '—' && message !== brief && <div className="vt-run-message">{message}</div>}
    {hasCommands && commands.map((item, index) => {
      const command = asJson(item);
      // A timed write already appears in CommandTime above the readings.
      if (!observed && criteria.length && timestampFromNs(command.sentAtNs)) return null;
      const code = displayCommandCode(readable(command.commandId ?? command.command_id), command.vtcNode || command.vtcControl);
      const name = readable(command.commandName ?? command.command_name);
      const recorded = observed ? command.receiveTimeNs : command.sentAtNs ?? command.bytesWritten;
      return <div key={'cmd-' + index} className="vt-run-evidence">
        <span className="vt-run-criterion" data-command="true">{observed ? '观测' : '发令'} {index + 1}</span>
        {code && <strong>{code}</strong>}
        {name && name !== step.name && name !== code && <span>{name}</span>}
        {recorded != null && <span className="vt-run-result">{observed ? '已观测' : '本机已写入'}</span>}
      </div>;
    })}
    {rows.filter(entry => !isCriterion(entry) && !(hideDelayMessage && entry.reason === 'WAITING_DELAY')).map((entry,i)=>{
      const text = readable(reasonText(entry));
      return text && text !== brief && text !== '—' && <div key={i} className="vt-run-message">{text}</div>;
    })}
    {showTrigger && renderReadingBlock('触发结果（判发）', triggerCriteria, step.triggerLogic, 'trigger', false, true)}
    {!!criteria.length && renderReadingBlock(phase + '结果', criteria, asJson(asJson(step.judgement).criteria).logic, 'expect', true, showTrigger)}
  </>;
}

function phaseText(phase?: string) {
  return ({ WAIT_PHASE: '等待进入阶段', WAITING_TRIGGER: '等待触发', WAITING_COMMAND: '等待指令', WAITING_EXPECTATION: '等待预期判据',
    EXPECTATION: '正在判读', TRIGGER: '触发', COMMAND: '发令', CONFIRMATION: '人工确认',
    EXPECT: '预期判据', DONE: '已结束', DELAY: '计时中', DISPATCH: '等待触发', QUEUED: '排队中',
    WAIT_COMMAND: '等待指令', MANUAL_CONFIRMATION: '人工确认', SENDING: '发送中' } as Record<string, string>)[phase ?? ''] ?? phase ?? '—';
}
function StepConfirmation({ run, busy, error, close, allow }: { run: Run; busy: boolean; error?: string; close(): void; allow(): void }) {
  const [acknowledged, setAcknowledged] = useState(false);
  return <Dialog wide title="当前步骤等待人工确认" close={close} actions={<><button disabled={busy} onClick={close}>暂不放行</button><span className="vt-test-spacer"/>
    <button className="vt-test-primary" disabled={busy || !acknowledged} onClick={allow}>确认并放行当前步骤</button></>}>
    {error && <p role="alert" className="vt-test-inline-alert">{error}</p>}
    <CommandBytes commands={run.confirmation?.commands ?? []}/>
    <label className="vt-test-check vt-test-confirm"><input type="checkbox" checked={acknowledged} onChange={event => setAcknowledged(event.target.checked)}/>我已核对本步骤的指令和发送目标</label>
  </Dialog>;
}
const lifecycleEventKinds = new Set(['SESSION_STARTED', 'SESSION_STOPPED', 'SESSION_PAUSED', 'SESSION_RESUMED', 'SESSION_COMPLETED']);
export function ProcessEvents({ events, openHistory }: { events: Json[]; openHistory?(event:Json):void }) {
  if (!events.length) return null;
  return <section className="vt-test-run-section"><h3>过程监视事件</h3>
    <ul className="vt-pe-list">{events.map((event, index) => {
      const ts = event.occurred_at_utc ?? event.recorded_at_utc ?? event.timestampUtc;
      const time = localTime(typeof ts === 'string' ? ts : undefined);
      const kind = typeof event.kind === 'string' ? event.kind : '';
      const kindLabel = kind ? eventStatus(kind, event) : '';
      const ruleName = readable(event.ruleName ?? event.rule_name ?? event.ruleId ?? event.rule_id);
      const isLifecycle = lifecycleEventKinds.has(kind) && !ruleName;
      const message = readable(event.message ?? event.reason) || kindLabel || readable(event.status) || '监视事件';
      const scopeLabel = event.test_monitor_scope === 'PHASE' ? '阶段' : event.test_monitor_scope === 'GLOBAL' ? '全局' : '';
      const scopeTitle = event.test_monitor_scope === 'PHASE'
        ? [event.phase_start_step_id, event.phase_end_step_id].map(readable).filter(Boolean).join(' → ') : undefined;
      if (isLifecycle) {
        return <li key={index} className="vt-pe-item is-lifecycle">
          <span className="vt-pe-lifecycle-label">{kindLabel || message}</span>
          <time className="vt-pe-time vt-num">{time}</time>
          {openHistory && <button type="button" className="vt-link-btn vt-lookup-history" onClick={()=>openHistory(event)}>查历史</button>}
        </li>;
      }
      return <li key={index} className="vt-pe-item">
        <div className="vt-pe-head">
          <strong className="vt-pe-rule" title={ruleName || undefined}>{ruleName || '监视规则'}</strong>
          {scopeLabel && <span className="vt-pe-scope" title={scopeTitle || undefined}>{scopeLabel}</span>}
          <time className="vt-pe-time vt-num">{time}</time>
        </div>
        <div className="vt-pe-body">
          <span className="vt-pe-msg">{message}</span>
          {openHistory && <button type="button" className="vt-link-btn vt-lookup-history" onClick={()=>openHistory(event)}>查历史</button>}
        </div>
      </li>;
    })}</ul>
  </section>;
}
function AbnormalList({ items, acknowledge, openHistory, more }: { items: Abnormal[]; acknowledge(ids: string[]): void; openHistory?(item: Abnormal): void; more?(): void }) {
  const [checked, setChecked] = useState<string[]>([]);
  const open = items.filter(item => !item.acknowledgements?.length);
  const active = checked.filter(id => open.some(item => item.abnormalId === id));
  return <section className="vt-test-run-section">
    <div className="vt-test-toolbar vt-test-runtime-split-head"><h3>异常处置</h3><span>{open.length} 条待解除</span><span className="vt-test-spacer"/>
      <button disabled={!active.length} onClick={() => acknowledge(active)}>批量解除…</button></div>
    {!items.length ? <p className="vt-test-muted">暂无异常。</p> : <div className="vt-abnormal-list">
      {items.map(item => {
        const acknowledgements = item.acknowledgements ?? [];
        const message = readable(item.message) || runFailureMessage(item.code) || readable(item.code);
        return <div className={'vt-abnormal-card' + (acknowledgements.length ? ' is-acked' : '')} key={item.abnormalId}>
          <div className="vt-abnormal-card-head">
            <input type="checkbox" aria-label={'选择异常 ' + (message || localTime(item.timestampUtc))} checked={active.includes(item.abnormalId)}
              disabled={!!acknowledgements.length} onChange={event => setChecked(event.target.checked ? [...active, item.abnormalId] : active.filter(id => id !== item.abnormalId))}/>
            <strong>{message || '异常事件'}</strong>
            <small>{localTime(item.timestampUtc)}</small>
          </div>
          {acknowledgements.length > 0 && <div className="vt-abnormal-ack">
            已解除：{acknowledgements.map((ack, index) => <span key={index}>{[ack.actor ?? ack.operator, ack.reason, ack.timestampUtc].map(readable).filter(Boolean).join(' / ')}</span>)}
          </div>}
          <div className="vt-test-actions">
            {openHistory && <button onClick={() => openHistory(item)}>查看历史</button>}
            {!acknowledgements.length && <button onClick={() => acknowledge([item.abnormalId])}>确认解除…</button>}
          </div>
        </div>;
      })}
    </div>}
    {more && <button onClick={more}>加载更多异常</button>}
  </section>;
}
