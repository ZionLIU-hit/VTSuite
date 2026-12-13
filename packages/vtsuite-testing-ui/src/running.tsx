import type { ReportPolicy } from '../../vtsuite-library-ui/src/report-types.js';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  CommandBytes, Dialog, downloadRecord, Empty, evidenceRows, reasonText, Status, TextField, timestampFromNs,
} from './components.js';
import {
  asJson, evidenceIdentity, isLive, localTime, normalizeHistoryEvidence, statusLabels, statusTone, summarizeExpectation, textOf,
  type Abnormal, type Atom, type Call, type Json, type Publication, type QueueItem, type Run, type RunStep,
} from './model.js';
import { formatDuration, formatRelativeTime } from './duration.js';
import type { LaunchMode } from './review.js';
import {
  clearRunAttribution, compareRuns, failedStepIdsOf, readRunMetaStore, saveRunMeta, readableRunText as readable,
  type FailureAttributionKind, type ModelRunMetaStore, type RunComparison, type RunPurpose,
} from './run-meta.js';
import type { MonitorTarget } from './controller.js';

type RecordSummary = {
  runId: string; name: string; mode: string; status: string; publicationRevision?: number; startedAtUtc?: string;
  finishedAtUtc?: string; archivedAtUtc?: string; stepCount?: number; abnormalCount?: number;
};
type RecordPage = {
  summary: RecordSummary; run: Omit<Run, 'steps' | 'abnormals'>; steps: RunStep[];
  abnormalities?: Abnormal[]; acknowledgements?: Json[]; monitorEvents?: Json[]; nextOffset?: number | null; abnormalTotal?: number;
};
const runName = (run: Run) => readable(run.name) || '测试运行';
export const modeName = (mode?: string) => mode === 'JUDGE' ? '伴随判读' : mode === 'EXECUTE' ? '主动执行' : '—';
const terminalResponses = new Set(['PASS', 'FAIL', 'STOPPED', 'ABORTED', 'COMPLETED', 'TIMEOUT', 'ERROR']);
const interrupted = new Set(['STOPPED', 'ABORTED', 'TIMEOUT', 'FAIL', 'ERROR']);
const attributions: Record<FailureAttributionKind, string> = { SPEC_DEFECT: '细则误设', SW_DEFECT: '软件缺陷', PENDING: '待查' };

export function preferredRun(runs: Run[], selectedRunId: string) {
  return runs.find(run => run.runId === selectedRunId)
    ?? runs.find(run => run.mode === 'EXECUTE' && isLive(run.status))
    ?? runs.find(run => isLive(run.status))
    ?? runs[0];
}

export function Running({
  modelId, call, initialRun, monitorTarget, refreshTick = 0,
  onReport, reportPolicy, onReportPolicy, onSyncRuntime, onLaunchPublication, onReviseSpec, onHistory, confirmStep,
}: {
  modelId: string;
  call: Call;
  initialRun?: Run;
  monitorTarget?: MonitorTarget;
  refreshTick?: number;
  onReport?(ids: string[]): Promise<void>;
  reportPolicy?: ReportPolicy;
  onReportPolicy?(policy: ReportPolicy): void;
  onSyncRuntime?(runs: Run[], queue: QueueItem[]): void;
  onLaunchPublication?(mode: LaunchMode, publication: Publication, opts?: { selectedSteps?: string[]; parentRunId?: string; runPurpose?: RunPurpose }): void;
  onReviseSpec?(specificationId: string, publicationRevision: number): void;
  onHistory?(entry: Json): void;
  confirmStep(args: Json): Promise<{ run: Run }>;
}) {
  const [runs, setRuns] = useState<Run[]>(() => initialRun ? [initialRun] : []);
  const [selected, setSelected] = useState(initialRun?.runId ?? '');
  const selectedRef = useRef(selected);
  selectedRef.current = selected;
  const [details, setDetails] = useState(initialRun);
  const [checkedRuns, setCheckedRuns] = useState<string[]>([]);
  const [records, setRecords] = useState<RecordSummary[]>([]);
  const [recordOffset, setRecordOffset] = useState<number | null>(null);
  const [abnormalPage, setAbnormalPage] = useState<{ runId: string; items: Abnormal[]; nextOffset?: number | null }>();
  const [record, setRecord] = useState<RecordPage>();
  const [section, setSection] = useState<'live' | 'record'>('live');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [confirm, setConfirm] = useState(false);
  const [stopRun, setStopRun] = useState<Run>();
  const [ackTarget, setAckTarget] = useState<{ runId: string; section: 'live' | 'record'; ids: string[] }>();
  const [ackReason, setAckReason] = useState('');
  const [revision, revise] = useState(0);
  const [pinnedStep, pinStep] = useState('');
  const [viewMode, setViewMode] = useState<'layered' | 'track'>('layered');
  const [collapsedSteps, setCollapsedSteps] = useState<Record<string, boolean>>({});
  const [abnormalOpen, setAbnormalOpen] = useState(false);
  const [metaStore, setMetaStore] = useState<ModelRunMetaStore>(() => readRunMetaStore(modelId));
  const [attributionModal, setAttributionModal] = useState<{ runId: string; kind: FailureAttributionKind }>();
  const [attributionReason, setAttributionReason] = useState('');
  const [comparison, setComparison] = useState<{ baselineLabel: string; currentLabel: string; result: RunComparison }>();
  const errorSource = useRef('');

  useEffect(() => { setMetaStore(readRunMetaStore(modelId)); }, [modelId, refreshTick]);
  useEffect(() => {
    if (!monitorTarget) return;
    if (monitorTarget.kind === 'live') {
      selectedRef.current = monitorTarget.runId;
      setSelected(monitorTarget.runId);
      setSection('live');
      setRecord(undefined);
    } else {
      setSection('record');
      void openRecord(monitorTarget.runId);
    }
  }, [monitorTarget?.kind, monitorTarget?.runId]);

  const active = preferredRun(runs, selected);
  const archived = record ? ({ ...record.run, ...record.summary, steps: record.steps, abnormals: abnormalPage?.runId === record.summary.runId ? abnormalPage.items : (record.abnormalities ?? []) } as Run) : undefined;
  const displayed = section === 'live' ? (active && active.runId === details?.runId
    ? { ...details, status: active.status, confirmation: active.confirmation } : active) : archived;
  const focused = displayed?.steps?.find(step => step.stepId === (pinnedStep || displayed.stepId)) ?? displayed?.steps?.[displayed?.currentStepIndex ?? 0] ?? displayed?.steps?.[0];
  const confirmationKey = section === 'live' && active?.status === 'WAITING_CONFIRMATION' ? active.confirmation?.bindingMessage : undefined;
  const openAbnormalCount = (displayed?.abnormals ?? []).filter(item => !item.acknowledgements?.length).length;
  const monitorEvents = (section === 'record' ? record?.monitorEvents : displayed?.monitorEvents) as Json[] | undefined;
  const displayedMeta = displayed ? metaStore.runs[displayed.runId] : undefined;
  const displayedFailedSteps = useMemo(() => failedStepIdsOf(displayed?.steps), [displayed?.steps]);

  const showTriage = displayed && !isLive(displayed.status) && (interrupted.has(displayed.status) || displayedFailedSteps.length > 0);
  const canRevise = !!(displayed?.specificationId && displayed.publicationRevision != null && onReviseSpec);
  const canRerun = !!(displayed?.specificationId && displayed.publicationRevision != null && onLaunchPublication);
  const incomplete = section === 'record' && record?.nextOffset != null;
  useEffect(() => { setConfirm(!!confirmationKey); }, [confirmationKey]);
  useEffect(() => { pinStep(''); setCollapsedSteps({}); setNotice(''); setAttributionModal(undefined); }, [displayed?.runId]);
  const selectRun = (id: string) => { selectedRef.current = id; setSelected(id); pinStep(''); setSection('live'); setRecord(undefined); };
  const retainRun = (updated: Run) => {
    setRuns(items => [updated, ...items.filter(item => item.runId !== updated.runId)]);
    setDetails(updated);
  };
  useEffect(() => {
    if (!initialRun) return;
    retainRun(initialRun);
    if (!monitorTarget) selectRun(initialRun.runId);
  }, [initialRun?.runId]);
  useEffect(() => {
    let disposed = false;
    let polling = false;
    const poll = async () => {
      if (polling) return;
      polling = true;
      try {
        const [snapshot, queued] = await Promise.all([
          call<{ runs?: Run[]; run?: Run }>('test.run.snapshot'),
          call<{ queue: QueueItem[] }>('test.queue.list'),
        ]);
        if (disposed) return;
        const fetched = snapshot.runs ?? (snapshot.run ? [snapshot.run] : []);
        const nextQueue = queued.queue ?? [];
        setRuns(items => [...fetched, ...items.filter(item => !fetched.some(current => current.runId === item.runId) && terminalResponses.has(item.status))]);
        onSyncRuntime?.(fetched, nextQueue);
        const requestedRunId = selectedRef.current;
        const selectedRun = preferredRun(fetched, requestedRunId);
        if (selectedRun) {
          const detail = await call<{ run: Run }>('test.run.snapshot', { runId: selectedRun.runId });
          if (!disposed && selectedRef.current === requestedRunId) setDetails(detail.run);
        }
        if (errorSource.current === 'poll' && !disposed) { setError(''); errorSource.current = ''; }
      } catch (reason) {
        if (!disposed && !errorSource.current) { setError(reason instanceof Error ? reason.message : String(reason)); errorSource.current = 'poll'; }
      } finally { polling = false; }
    };
    void poll();
    const timer = setInterval(() => { if (!document.hidden) void poll(); }, 750);
    return () => { disposed = true; clearInterval(timer); };
  }, [call, revision, refreshTick]);
  useEffect(() => {
    if (section !== 'record') return;
    let disposed = false;
    void call<{ records: RecordSummary[]; nextOffset?: number | null }>('test.record.list').then(result => {
      if (!disposed) { setRecords(result.records ?? []); setRecordOffset(result.nextOffset ?? null); }
    }).catch(reason => {
      if (!disposed) { errorSource.current = 'action'; setError(reason instanceof Error ? reason.message : String(reason)); }
    });
    return () => { disposed = true; };
  }, [section, revision, call]);

  const act = async (action: () => Promise<void>) => {
    if (busy) return;
    setBusy(true); setError(''); setNotice(''); errorSource.current = '';
    try { await action(); }
    catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); errorSource.current = 'action'; }
    finally { setBusy(false); }
  };
  const operation = (name: 'pause' | 'resume' | 'stop', target = active) => target && void act(async () => {
    const { run } = await call<{ run: Run }>('test.' + (target.mode === 'JUDGE' ? 'judge' : 'execute') + '.' + name, { runId: target.runId });
    if (run) retainRun(run);
    setStopRun(undefined);
  });
  const getRecord = (runId: string, offset?: number) => call<RecordPage>('test.record.get', { runId, ...(offset != null ? { offset } : {}) });
  const openRecord = (runId: string) => void act(async () => { setRecord(await getRecord(runId)); setAbnormalPage(undefined); pinStep(''); });
  const readMoreRecords = () => recordOffset != null && void act(async () => {
    const result = await call<{ records: RecordSummary[]; nextOffset?: number | null }>('test.record.list', { offset: recordOffset });
    setRecords(items => [...items, ...(result.records ?? [])]);
    setRecordOffset(result.nextOffset ?? null);
  });
  const readMoreAbnormals = () => record && void act(async () => {
    const prior = abnormalPage?.runId === record.summary.runId ? abnormalPage : undefined;
    if (prior && prior.nextOffset == null) return;
    const result = await call<RecordPage>('test.record.get', { runId: record.summary.runId, section: 'abnormalities', offset: prior?.nextOffset ?? 0 });
    setAbnormalPage({ runId: record.summary.runId, items: [...(prior?.items ?? []), ...(result.abnormalities ?? [])], nextOffset: result.nextOffset });
  });
  const loadMore = () => record?.nextOffset != null && void act(async () => {
    const more = await getRecord(record.summary.runId, record.nextOffset ?? undefined);
    setRecord({ ...more, steps: [...record.steps, ...more.steps] });
  });
  const history = (stepOrAbnormal?: RunStep | Abnormal) => {
    if (!onHistory || !displayed) return;
    const isAbnormal = stepOrAbnormal && 'abnormalId' in stepOrAbnormal;
    const abnormal = isAbnormal ? stepOrAbnormal as Abnormal : undefined;
    const step = isAbnormal
      ? (abnormal?.stepId ? displayed.steps?.find(item => item.stepId === abnormal.stepId) : focused)
      : (stepOrAbnormal as RunStep | undefined) ?? focused;
    const date = (value: string | undefined) => {
      const ms = Date.parse(value ?? '');
      return Number.isFinite(ms) ? ms : undefined;
    };
    const start = date(step?.startedAtUtc ?? (typeof abnormal?.startedAtUtc === 'string' ? abnormal.startedAtUtc : undefined));
    const end = date(abnormal?.timestampUtc ?? step?.finishedAtUtc);
    const ns = (value: number) => (BigInt(value) * 1_000_000n).toString();
    onHistory({
      rule_name: readable(step?.name) || runName(displayed), occurred_at_utc: abnormal?.timestampUtc ?? step?.finishedAtUtc ?? step?.startedAtUtc,
      ...(start != null ? { beforeNs: ns(start - 5000) } : {}), ...(end != null ? { afterNs: ns(end + 5000) } : {}),
      beforeMs: 5000, afterMs: 5000, evidence: { predicates: normalizeHistoryEvidence(abnormal?.diagnostics ?? step?.diagnostics) },
      recordingContext: displayed.recordingContext ?? displayed.recording_context,
    });
  };
  const toggleStepCollapsed = (stepId: string) => {
    setCollapsedSteps(prev => ({ ...prev, [stepId]: !prev[stepId] }));
  };
  const launchRegression = (onlyFailed: boolean) => {
    if (!showTriage || !displayed?.specificationId || displayed.publicationRevision == null || !onLaunchPublication) return;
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
  const openRunCompare = () => {
    if (!displayed) return;
    const baselineId = displayedMeta?.parentRunId
      ?? records.find(item => item.runId !== displayed.runId && item.name === runName(displayed))?.runId;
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
    setAttributionModal(undefined);
    setAttributionReason('');
    setNotice('');
  };

  const editAttribution = (kind: FailureAttributionKind) => {
    if (!displayed || !showTriage) return;
    setAttributionReason(displayedMeta?.attribution?.kind === kind ? displayedMeta.attribution.reason : '');
    setAttributionModal({ runId: displayed.runId, kind });
  };
  return <section className="vt-test-stage vt-test-runtime" aria-label="运行监视" aria-busy={busy}>
    <div className="vt-test-toolbar vt-monitor-topbar">
      <div className="vt-test-segment">
        <button aria-pressed={section === 'live'} onClick={() => setSection('live')}>运行台</button>
        <button aria-pressed={section === 'record'} onClick={() => setSection('record')}>试验档案</button>
      </div>
      {section === 'record' && <button disabled={busy} onClick={() => revise(value => value + 1)}>刷新档案</button>}
      {section === 'record' && onReport && checkedRuns.length > 0 && <button disabled={busy}
        onClick={() => void act(() => onReport(checkedRuns))}>{checkedRuns.length > 1 ? '合并报告' : '查看报告'}（{checkedRuns.length}）</button>}
      <span className="vt-test-spacer"/>
      {onReportPolicy && <select aria-label="运行结束后的报告处理" value={reportPolicy}
        onChange={event => onReportPolicy(event.currentTarget.value as ReportPolicy)}>
        <option value="manual">仅归档</option><option value="preview">结束后可预览</option><option value="auto">自动导出 Word</option>
      </select>}
      {displayed && <div className="vt-test-segment" aria-label="监视视图">
        <button aria-pressed={viewMode === 'layered'} onClick={() => setViewMode('layered')}>步骤明细</button>
        <button aria-pressed={viewMode === 'track'} onClick={() => setViewMode('track')}>步骤流程</button>
      </div>}
      <div className="vt-monitor-drawer-toggles">
        <button aria-pressed={abnormalOpen} onClick={() => setAbnormalOpen(open => !open)}>
          异常与事件{openAbnormalCount > 0 && <span className="vt-monitor-count is-bad">{openAbnormalCount}</span>}
        </button>
      </div>
    </div>

    {error && <div role="alert" className="vt-test-inline-alert">{error}<button className="vt-test-icon" aria-label="关闭错误" onClick={() => { setError(''); errorSource.current = ''; }}>×</button></div>}
    {notice && <p role="status" className="vt-test-positive-note">{notice}</p>}

    <div className={'vt-monitor-workspace' + (abnormalOpen ? ' has-drawer' : '')}>
      <div className="vt-monitor-main">
        {section === 'live' && runs.length > 1 && <div className="vt-test-run-tabs" aria-label="运行会话">
          {runs.map(run => <button key={run.runId} aria-pressed={active?.runId === run.runId} onClick={() => selectRun(run.runId)}>
            <Status value={run.status}/><span>{runName(run)}</span><small>{modeName(run.mode)}</small>
          </button>)}
        </div>}

        {section === 'record' && <section className="vt-monitor-archive-strip">
          <div className="vt-monitor-archive-head">
            <h3>已归档试验 <small>{records.length} 项</small></h3>
            {recordOffset != null && <button disabled={busy} onClick={readMoreRecords}>加载更多</button>}
          </div>
          {!records.length ? <p className="vt-test-muted">没有已归档的运行记录。</p> :
            <div className="vt-test-table-scroll vt-monitor-archive-list"><table className="vt-test-table">
              <thead><tr>{onReport && <th>选取</th>}<th>细则</th><th>软件版本</th><th>模式</th><th>结果 / 归因</th><th>结束时间</th><th>异常</th></tr></thead>
              <tbody>{records.map(item => {
                const itemMeta = metaStore.runs[item.runId];
                const isInvalidated = itemMeta?.attribution?.kind === 'SPEC_DEFECT';
                return <tr key={item.runId} className={isInvalidated ? 'is-invalidated' : undefined} data-selected={record?.summary.runId === item.runId}>
                  {onReport && <td><input type="checkbox" aria-label={'选取报告 ' + (readable(item.name) || '测试运行')} checked={checkedRuns.includes(item.runId)}
                    onChange={e => setCheckedRuns(e.currentTarget.checked ? [...checkedRuns,item.runId] : checkedRuns.filter(id => id !== item.runId))}/></td>}
                  <td><button className="vt-test-cell-action" onClick={() => openRecord(item.runId)}>{readable(item.name) || '测试运行'}</button></td>
                  <td><span className="vt-monitor-meta">{itemMeta?.dutVersion || '—'}</span></td>
                  <td>{modeName(item.mode)}</td>
                  <td>
                    <Status value={item.status}/>
                    {itemMeta?.attribution?.kind === 'PENDING' && <span className="vt-attr-badge" title={itemMeta.attribution.reason}>待查</span>}
                    {itemMeta?.attribution?.kind === 'SPEC_DEFECT' && <span className="vt-attr-badge is-spec" title={itemMeta.attribution.reason}>细则误设·作废</span>}
                    {itemMeta?.attribution?.kind === 'SW_DEFECT' && <span className="vt-attr-badge is-sw" title={itemMeta.attribution.reason}>软件缺陷·待回归</span>}
                  </td>
                  <td>{localTime(item.finishedAtUtc ?? item.archivedAtUtc)}</td>
                  <td className="vt-test-number">{item.abnormalCount ?? 0}</td>
                </tr>;
              })}</tbody>
            </table></div>}
        </section>}

        {displayed ? <>
          <div className="vt-monitor-run-banner">
            <div className="vt-monitor-run-title">
              <h2>{runName(displayed)}</h2>
              <Status value={displayed.status}/>
              <span className="vt-monitor-mode-pill">{modeName(displayed.mode)}</span>
              {displayed.publicationRevision != null && <span className="vt-monitor-meta">细则第 {displayed.publicationRevision} 版</span>}
              {displayedMeta?.dutVersion && <span className="vt-dut-pill">软件 {displayedMeta.dutVersion}</span>}
              {displayedMeta?.runPurpose === 'SW_REGRESSION' && <span className="vt-attr-badge is-regression">软件回归</span>}
              {typeof displayed.elapsedMs === 'number' && <span className="vt-monitor-meta">运行 {formatDuration(displayed.elapsedMs)}</span>}
              {typeof displayed.t0ElapsedMs === 'number' && <span className="vt-monitor-meta">T0 {formatRelativeTime((displayed.elapsedMs ?? displayed.t0ElapsedMs) - displayed.t0ElapsedMs)}</span>}
            </div>
            <div className="vt-test-actions">
              {section === 'live' && displayed.mode === 'EXECUTE' && isLive(displayed.status) && <>
                <button disabled={busy || displayed.status === 'WAITING_CONFIRMATION'} onClick={() => operation(displayed.status === 'PAUSED' ? 'resume' : 'pause')}>
                  {displayed.status === 'PAUSED' ? '继续' : '暂停'}
                </button>
                {displayed.status === 'WAITING_CONFIRMATION' && displayed.confirmation?.stepId &&
                  <button className="vt-test-primary" onClick={() => setConfirm(true)}>核对当前指令…</button>}
              </>}
              {section === 'live' && isLive(displayed.status) && <button className="vt-test-danger" disabled={busy} onClick={() => setStopRun(displayed)}>停止…</button>}
              {onReport && !isLive(displayed.status) && (section === 'record' || reportPolicy !== 'manual') &&
                <button className="vt-test-primary" disabled={busy} onClick={() => void act(() => onReport([displayed.runId]))}>查看报告</button>}
              {!isLive(displayed.status) && (displayedMeta?.parentRunId || records.some(item => item.runId !== displayed.runId && item.name === runName(displayed))) &&
                <button disabled={busy} onClick={openRunCompare}>对比前次运行</button>}
              {section === 'record' && (['Csv', 'Xlsx', 'Docx'] as const).map(format =>
                <button key={format} disabled={busy} onClick={() => void act(async () => {
                  await downloadRecord(call, displayed.runId, format);
                  setNotice('已导出试验档案。');
                })}>{format === 'Docx' ? '导出 Word' : '导出 ' + format.toUpperCase()}</button>)}
            </div>
          </div>

          {showTriage && <div className="vt-monitor-triage-bar" role="group" aria-label="异常处置">
            <label className="vt-run-attribution">异常归因
              <select aria-label="异常归因" value={displayedMeta?.attribution?.kind ?? ''} disabled={busy}
                onChange={event => {
                  const choice = event.currentTarget.value;
                  if (choice === 'clear') setMetaStore(clearRunAttribution(modelId, displayed.runId));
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
                  case 'revise': onReviseSpec?.(displayed.specificationId!, displayed.publicationRevision!); break;
                  case 'full': launchRegression(false); break;
                  case 'failed': launchRegression(true); break;
                }
              }}>
              <option value="" disabled>后续操作</option>
              {canRevise && <option value="revise">修订细则</option>}
              {canRerun && <option value="full">同版本全量回归</option>}
              {canRerun && <option value="failed" disabled={incomplete || !displayedFailedSteps.length}>
                仅复测失败步骤{incomplete ? '（请先加载全部步骤）' : displayedFailedSteps.length ? '（' + displayedFailedSteps.length + ' 步）' : '（无失败步骤）'}
              </option>}
            </select>}
            {displayedMeta?.attribution && <span className="vt-triage-note" title={displayedMeta.attribution.reason}>{displayedMeta.attribution.reason}</span>}
          </div>}

          {viewMode === 'layered' ? <div className="vt-monitor-layered">
            {(displayed.steps ?? []).map((step, index) => {
              const collapsed = Boolean(collapsedSteps[step.stepId]);
              const status = stepState(displayed, step);
              const tone = statusTone(status);
              const stamp = step.finishedAtUtc ?? step.startedAtUtc;
              const isCurrent = isLive(displayed.status) && displayed.stepId === step.stepId;
              const hasDetail = Boolean(step.message || evidenceRows(step.diagnostics).length);
              return <section key={step.stepId} className={'vt-step-group' + (isCurrent ? ' is-current' : '')} data-tone={tone}>
                <header className="vt-step-group-head">
                  <button type="button" className="vt-run-toggle" aria-expanded={hasDetail ? !collapsed : undefined}
                    disabled={!hasDetail} onClick={() => toggleStepCollapsed(step.stepId)}>
                    <span className="vt-step-chevron" aria-hidden="true">{hasDetail && (collapsed ? '▸' : '▾')}</span>
                    <span className="vt-step-code">第 {index + 1} 步</span>
                    <strong className="vt-step-name">{readable(step.name) || '未命名步骤'}</strong>
                    <span className="vt-step-dot" data-tone={tone}/>
                    <span className="vt-step-verdict" data-tone={tone}>{stepLabel(displayed, step)}</span>
                    {stamp && <span className="vt-step-time">{localTime(stamp)}</span>}
                  </button>
                  {onHistory && step.startedAtUtc && <button type="button" className="vt-step-history-btn" title="查看历史曲线"
                    onClick={() => history(step)}>曲线</button>}
                </header>
                {hasDetail && !collapsed && <div className="vt-step-group-body"><RunEvidence run={displayed} step={step}/></div>}
              </section>;
            })}
            {record?.nextOffset != null && section === 'record' && <div className="vt-monitor-load-more">
              <button disabled={busy} onClick={loadMore}>加载后续步骤</button>
            </div>}
          </div> : <div className="vt-monitor-track-view">
            {((displayed.steps?.length ?? 0) > 1 || incomplete) && <section className="vt-test-run-section">
              {pinnedStep && isLive(displayed.status) && <button onClick={() => pinStep('')}>定位当前步骤</button>}
              <ol className="vt-test-track">{(displayed.steps ?? []).map((step, index) => <li key={step.stepId}>
                <button aria-pressed={focused?.stepId === step.stepId} aria-current={isLive(displayed.status) && displayed.stepId === step.stepId ? 'step' : undefined} onClick={() => pinStep(step.stepId)}>
                  <span className="vt-test-track-point">{index + 1}</span><strong>{readable(step.name) || '未命名步骤'}</strong>
                  <span className="vt-step-verdict" data-tone={statusTone(stepState(displayed, step))}>{stepLabel(displayed, step)}</span>
                </button></li>)}</ol>
              {incomplete && <button disabled={busy} onClick={loadMore}>加载后续步骤</button>}
            </section>}
            {focused && <section className="vt-test-run-section vt-test-evidence">
              <div className="vt-test-toolbar vt-test-runtime-split-head">
                <h3>第 {displayed.steps.indexOf(focused) + 1} 步　{readable(focused.name) || '未命名步骤'}</h3>
                <span className="vt-step-verdict" data-tone={statusTone(stepState(displayed, focused))}>{stepLabel(displayed, focused)}</span>
                {focused.startedAtUtc && <span className="vt-monitor-meta">{localTime(focused.startedAtUtc)}{focused.finishedAtUtc && ' 至 ' + localTime(focused.finishedAtUtc)}</span>}
                <span className="vt-test-spacer"/>{onHistory && focused.startedAtUtc && <button onClick={() => history(focused)}>查看历史曲线</button>}
              </div>
              <RunEvidence run={displayed} step={focused} detailed/>
            </section>}
          </div>}
        </> : section === 'live' && <Empty title="暂无运行中的测试">
          可启动左侧测试序列中的任务，或在「审核固化」中选择已发布版本。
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
              <AbnormalList key={displayed.runId} items={displayed.abnormals ?? []} openHistory={onHistory ? history : undefined}
                acknowledge={ids => { setAckTarget({ runId: displayed.runId, section, ids }); setAckReason(''); }}
                more={section === 'record' && (record?.abnormalTotal ?? 0) > (displayed.abnormals?.length ?? 0) ? readMoreAbnormals : undefined}/>
              {Array.isArray(monitorEvents) && monitorEvents.length > 0 && <ProcessEvents events={monitorEvents}/>}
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
      <p className="vt-test-muted" style={{ marginBottom: 8 }}>
        {attributionModal.kind === 'SPEC_DEFECT' ? '本次结果将标为作废，保留原始记录。'
          : attributionModal.kind === 'SW_DEFECT' ? '记录软件问题，修复后可用同一版细则回归。' : '暂不确定原因，记录现象以便复查。'}
      </p>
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

    {confirm && active?.status === 'WAITING_CONFIRMATION' && active.confirmation?.stepId && <StepConfirmation key={active.confirmation.bindingMessage} run={active} busy={busy} close={() => setConfirm(false)} allow={() => void act(async () => {
      const gate = active.confirmation!;
      const { run } = await confirmStep({ runId: active.runId, stepId: gate.stepId, bindingMessage: gate.bindingMessage });
      retainRun(run); setConfirm(false);
    })} error={error}/>}
    {stopRun && <Dialog title="停止运行" close={() => setStopRun(undefined)} actions={<><button onClick={() => setStopRun(undefined)}>取消</button>
      <button className="vt-test-danger" disabled={busy} onClick={() => operation('stop', stopRun)}>确认停止</button></>}>
      <p>停止「{runName(stopRun)}」的{modeName(stopRun.mode)}。</p>
    </Dialog>}
    {!!ackTarget?.ids.length && <Dialog title="确认异常解除" close={() => setAckTarget(undefined)} actions={<><button onClick={() => setAckTarget(undefined)}>取消</button>
      <button className="vt-test-primary" disabled={busy || !ackReason.trim()} onClick={() => void act(async () => {
        const args = { runId: ackTarget.runId, abnormalIds: ackTarget.ids, reason: ackReason.trim() };
        if (ackTarget.section === 'record') { await call('test.record.ackAbnormal', args); setRecord(await getRecord(ackTarget.runId)); setAbnormalPage(undefined); }
        else { const { run } = await call<{ run: Run }>('test.run.ackAbnormal', args); retainRun(run); }
        setAckTarget(undefined);
      })}>记录解除</button></>}>
      <div>{ackTarget.ids.length} 条异常</div><TextField label="解除原因" multiline value={ackReason} onChange={setAckReason}/>
      {error && <p role="alert" className="vt-test-inline-alert">{error}</p>}
    </Dialog>}
  </section>;
}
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

function RunEvidence({ run, step, detailed = false }: { run: Run; step: RunStep; detailed?: boolean }) {
  const rows = evidenceRows(step.diagnostics);
  const ended = !isLive(run.status) || !!step.finishedAtUtc;
  const message = readable(step.message);
  const criteria = asJson(asJson(step.judgement).criteria).atoms;
  return <>
    {message && <div className="vt-run-message">{message}</div>}
    {rows.map((entry, index) => {
      const sample = asJson(entry.referenced_sample ?? entry.sample ?? entry.frame);
      const missing = entry.reason === 'NOT_RECEIVED';
      const stamp = entry.timestampUtc ?? entry.receiveTimeUtc ?? sample.timestampUtc ?? timestampFromNs(sample.receive_time_ns ?? entry.receive_time_ns);
      const seq = readable(sample.frame_sequence ?? entry.frameSequence ?? entry.frame_sequence ?? entry.frameSeq ?? entry.sequence ?? entry.seq ?? sample.sequence ?? sample.seq);
      const age = sample.age_ms ?? entry.ageMs ?? entry.age_ms ?? sample.ageMs;
      const fallback = Array.isArray(criteria) && typeof entry.criterionIndex === 'number' ? criteria[entry.criterionIndex] : undefined;
      const criterion = asJson(entry.criterion ?? fallback);
      const name = shortReference(entry.name) || shortReference(entry.reference) || shortReference(evidenceIdentity(entry).telemetryId)
        || shortReference(entry.telemetry_ref);
      const raw = textOf(sample.raw ?? entry.raw);
      const engineering = textOf(sample.value ?? entry.value ?? entry.actual ?? entry.currentValue);
      const useRaw = criterion.value_source === 'RAW';
      const value = useRaw ? raw : engineering;
      const expression = readable(criterion.expression ?? entry.expression);
      const target = readable(entry.target ?? entry.expected ?? entry.targetValue);
      const rule = criterion.op ? readable(summarizeExpectation({ atoms: [{ ...criterion, telemetry_ref: name || criterion.telemetry_ref } as Atom] }))
        : expression || [name, target && '目标 ' + target].filter(Boolean).join('　');
      const reason = missing ? (ended ? '结束前未收到遥测' : '尚未收到遥测')
        : entry.reason === 'READY' && entry.criterionState === 'TRUE' ? '已满足'
        : entry.reason === 'READY' && entry.criterionState === 'FALSE' ? '未满足' : readable(reasonText(entry));
      const data = !missing && [
        typeof stamp === 'string' && localTime(stamp), seq && seq !== '0' && '第 ' + seq + ' 帧',
        typeof age === 'number' && '样本时龄 ' + formatDuration(age), !useRaw && raw && '原码 ' + raw,
      ].filter(Boolean).join('　');
      return <div key={index} className="vt-run-evidence">
        {rule && <strong>{rule}</strong>}
        {!missing && value && <span>{expression && name ? name : useRaw ? '当前原码' : '当前值'} <b>{value}</b></span>}
        {reason && reason !== '—' && <span className="vt-run-result" data-match={entry.criterionState === 'TRUE'}>{expression && missing && name ? name + ' ' : ''}{reason}</span>}
        {data && detailed && <small>{data}</small>}
      </div>;
    })}
  </>;
}

function phaseText(phase?: string) {
  return ({ WAITING_TRIGGER: '等待触发', WAITING_COMMAND: '等待指令', WAITING_EXPECTATION: '等待预期判据',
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
export function ProcessEvents({ events }: { events: Json[] }) {
  if (!events.length) return null;
  return <section className="vt-test-run-section"><h3>过程监视事件</h3>
    <div className="vt-test-table-scroll"><table className="vt-test-table"><thead><tr><th>时间</th><th>范围</th><th>规则</th><th>事件</th></tr></thead>
      <tbody>{events.map((event, index) => {
        const ts = event.occurred_at_utc ?? event.recorded_at_utc ?? event.timestampUtc;
        return <tr key={index}><td>{localTime(typeof ts === 'string' ? ts : undefined)}</td>
          <td title={event.test_monitor_scope === 'PHASE'
            ? [event.phase_start_step_id, event.phase_end_step_id].map(readable).filter(Boolean).join(' → ') : undefined}>
            {event.test_monitor_scope === 'PHASE' ? '阶段' : event.test_monitor_scope === 'GLOBAL' ? '全局' : '未标注'}
          </td>
          <td>{readable(event.ruleName ?? event.rule_name ?? event.ruleId ?? event.rule_id) || '监视规则'}</td>
          <td>{readable(event.message ?? event.reason ?? event.status ?? event.kind) || '监视事件'}</td></tr>;
      })}</tbody>
    </table></div>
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
        return <div className={'vt-abnormal-card' + (acknowledgements.length ? ' is-acked' : '')} key={item.abnormalId}>
          <div className="vt-abnormal-card-head">
            <input type="checkbox" aria-label={'选择异常 ' + (readable(item.message || item.code) || localTime(item.timestampUtc))} checked={active.includes(item.abnormalId)}
              disabled={!!acknowledgements.length} onChange={event => setChecked(event.target.checked ? [...active, item.abnormalId] : active.filter(id => id !== item.abnormalId))}/>
            <strong>{readable(item.message || item.code) || '异常事件'}</strong>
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
