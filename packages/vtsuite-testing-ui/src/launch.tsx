import { describeEnd, validateEnd, EndStrategyField, specificationEnd, hasEnabledMonitoring, durationSeconds } from './end-strategy.js';
import { needsReception, startError, TelemetryStartAlert } from './start-alert.js';
import React, { useEffect, useMemo, useState } from 'react';
import { PresetSecondsField } from './seconds-field.js';
import {stepGroups} from './step-groups.js';
import { selectionIssue } from './launch-selection.js';
import { CommandBytes, Dialog, NumberField, SelectField, TextField } from './components.js';
import { publicRef, stepKinds, type Call, type EndStrategy, type FrozenCommand, type Json, type Publication, type QueueItem, type Run } from './model.js';
import type { LaunchMode } from './review.js';
import type { RunPurpose } from './run-meta.js';

export type ExecutionGrant = { grantId: string; bindingMessage: string; commands: FrozenCommand[]; expiresUtcMs?: number; item?: QueueItem };
export type StartExecution = (args: Json) => Promise<{ run: Run }>;
export type LaunchMeta = { parentRunId?: string; runPurpose?: RunPurpose };

type LaunchDialogProps = {
  publication: Publication;
  mode: LaunchMode;
  stopping?: boolean;
  item?: QueueItem;
  initialSelectedSteps?: string[];
  parentRunId?: string;
  runPurpose?: RunPurpose;
  call: Call;
  startExecution: StartExecution;
  close(): void;
  queued(): void;
  started(run: Run, meta: LaunchMeta): void;
};

export async function loadLaunchPublication(call: Call, reference: Publication) {
  const { specificationId, publicationRevision } = publicRef(reference);
  const { publication } = await call<{ publication?: Publication }>('test.publish.get', { specificationId, publicationRevision });
  if (publication?.specification_id !== specificationId || publication?.publication_revision !== publicationRevision
    || !publication.specification || !Array.isArray(publication.specification.steps)) {
    throw new Error('固化版本详情不完整或与所选版本不一致。');
  }
  return { ...publication, specification: publication.specification };
}

export function LaunchDialog(props: LaunchDialogProps) {
  const { publication, mode, item } = props;
  const key = JSON.stringify([publication.specification_id, publication.publication_revision, mode, item?.queueItemId]);
  return <LaunchPublication key={key} {...props}/>;
}

function LaunchPublication(props: LaunchDialogProps) {
  const { publication: reference, call, close } = props;
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState<{ publication: Awaited<ReturnType<typeof loadLaunchPublication>> } | { error: string }>();
  useEffect(() => {
    let disposed = false;
    void loadLaunchPublication(call, reference)
      .then(publication => { if (!disposed) setResult({ publication }); })
      .catch(reason => { if (!disposed) setResult({ error: reason instanceof Error ? reason.message : String(reason) }); });
    return () => { disposed = true; };
  }, [call, reference.specification_id, reference.publication_revision, attempt]);

  const hasEnabledMonitors = result && 'publication' in result &&
    hasEnabledMonitoring(result.publication.monitoring_snapshot ?? result.publication.specification.monitoring_snapshot);
  if (result && 'publication' in result && (result.publication.specification.steps.length || hasEnabledMonitors)) {
    return <LaunchSetup {...props} publication={result.publication}/>;
  }
  const error = result && 'error' in result ? result.error : '';
  return <Dialog className="vt-launch" title="读取固化版本" close={close} actions={<>
    <button onClick={close}>关闭</button>
    {error && <button onClick={() => { setResult(undefined); setAttempt(value => value + 1); }}>重试</button>}
  </>}>
    <div className="vt-test-summary-line"><strong>{reference.specification?.name || String(reference.name || '测试细则')}</strong>
      <span>第 {reference.publication_revision} 版</span></div>
    {error ? <p className="vt-test-inline-alert" role="alert">{error}</p>
      : <p role="status">{result ? '此固化版本没有可运行的步骤。' : '正在读取固化版本的步骤…'}</p>}
  </Dialog>;
}

// Only the current selection can enable the start action. An older response must
// never re-enable it while the operator is changing steps or timing.
export function validateLaunchGrant(grant: ExecutionGrant, expected: Partial<QueueItem>) {
  const item = grant.item;
  if (!grant.grantId || !grant.bindingMessage || !Array.isArray(grant.commands) ||
      !item || item.specificationId !== expected.specificationId ||
      item.publicationRevision !== expected.publicationRevision ||
      (expected.queueItemId && expected.queueItemId !== item.queueItemId) ||
      item.t0PresetSeconds !== expected.t0PresetSeconds || item.f0OffsetSeconds !== expected.f0OffsetSeconds ||
      !expected.selectedSteps?.length || !Array.isArray(item.selectedSteps) ||
      expected.selectedSteps.length !== item.selectedSteps.length ||
      expected.selectedSteps.some((step, index) => step !== item.selectedSteps[index]))
    throw new Error('执行内容已变化，请重新选择。');
  return grant;
}

// This path runs only from the queue row's explicit start action. Check the
// clicked snapshot and the live queue again after the async request completes.
export async function startQueuedItem(item: QueueItem, call: Call, currentItem: () => QueueItem | undefined,
    startExecution: StartExecution) {
  if (!item.queueItemId) throw new Error('队列项缺失，请刷新队列。');
  const grant = validateLaunchGrant(await call<ExecutionGrant>('test.execute.reviewGrant', {
    queueItemId: item.queueItemId,
  }), item);
  const current = currentItem();
  if (!current || current.queueItemId !== item.queueItemId) throw new Error('队列项已切换或移除，本次启动已取消。');
  validateLaunchGrant(grant, current);
  if (!Number.isFinite(grant.expiresUtcMs) || grant.expiresUtcMs! <= Date.now())
    throw new Error('启动授权已过期，请重新启动。');
  const { run } = await startExecution({ grantId: grant.grantId, bindingMessage: grant.bindingMessage });
  return run;
}

function useLaunchGrant(call: Call, expected?: Partial<QueueItem>) {
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState<{ expected: Partial<QueueItem>; attempt: number; grant?: ExecutionGrant; error?: string }>();
  const current = result && result.expected === expected && result.attempt === attempt ? result : undefined;
  const immediate = React.useRef(true);
  useEffect(() => {
    if (!expected) return;
    let cancelled = false;
    const delay = immediate.current ? 0 : 180;
    immediate.current = false;
    const run = async () => {
      try {
        const grant = validateLaunchGrant(await call<ExecutionGrant>('test.execute.reviewGrant', expected), expected);
        if (!cancelled) setResult({ expected, attempt, grant });
      } catch (reason) {
        if (!cancelled) setResult({ expected, attempt, error: (reason instanceof Error ? reason.message : String(reason)) || '启动校验失败。' });
      }
    };
    const timer = delay ? window.setTimeout(() => void run(), delay) : (void run(), undefined);
    return () => { cancelled = true; if (timer !== undefined) window.clearTimeout(timer); };
  }, [call, expected, attempt]);
  const retry = () => { immediate.current = true; setAttempt(value => value + 1); };
  return { grant: current?.grant, error: current?.error, pending: !!expected && !current, retry };
}

function LaunchSetup({
  publication, mode, item, stopping, initialSelectedSteps, parentRunId, runPurpose = 'INITIAL',
  call, startExecution, close, queued, started,
}: Omit<LaunchDialogProps, 'publication'> & { publication: Awaited<ReturnType<typeof loadLaunchPublication>> }) {
  const steps = publication.specification.steps;
  const headings = useMemo(()=>new Map(stepGroups(steps).map(g=>[g.start,g.name])),[steps]);
  const [selected, setSelected] = useState(() => {
    const preset = item?.selectedSteps ?? initialSelectedSteps;
    const requested = preset ? new Set(preset) : undefined;
    return new Set(steps.map(step => step.step_id).filter(id => !requested || requested.has(id)));
  });
  const judgeSubset = mode === 'judge' && initialSelectedSteps !== undefined;
  const [startStepId, setStartStepId] = useState(steps[0]?.step_id ?? '');
  const [t0PresetSeconds, setT0] = useState<number | undefined>(item?.t0PresetSeconds);
  const [f0OffsetSeconds, setF0] = useState<number | undefined>(item?.f0OffsetSeconds);
  const [sendCommands, setSendCommands] = useState<boolean>(mode === 'judge' || !steps.length ? false : (item?.sendCommands ?? true));
  const [initialEnd] = useState(() => specificationEnd(publication.specification, publication.monitoring_snapshot, item));
  const [endStrategy, setEndStrategy] = useState<EndStrategy>(initialEnd);
  const [mirror, useMirror] = useState(false);
  const [address, setAddress] = useState('');
  const [port, setPort] = useState<number>();
  const [interfaceAddress, setInterface] = useState('');
  const selectedSteps = useMemo(() => steps.filter(step => selected.has(step.step_id)).map(step => step.step_id), [steps, selected]);
  const monitorOnly = steps.length === 0;
  const issue = useMemo(() => mode === 'judge' || monitorOnly ? undefined : selectionIssue(publication, selected, t0PresetSeconds),
    [mode, monitorOnly, publication, selected, t0PresetSeconds]);
  const marked = React.useRef<HTMLInputElement>(null);
  const waitingForStop = stopping && mode !== 'queue';
  const needsGrant = !waitingForStop && mode === 'direct' && sendCommands;
  const authorization = useLaunchGrant(call, useMemo(() => needsGrant && !issue && (selectedSteps.length || monitorOnly) ? {
    ...publicRef(publication), selectedSteps, t0PresetSeconds, f0OffsetSeconds, sendCommands: true, endStrategy,
  } : undefined, [needsGrant, issue, publication, selectedSteps, monitorOnly, t0PresetSeconds, f0OffsetSeconds, endStrategy]));
  const { grant } = authorization;
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const safeClose = () => { if (!busy) close(); };
  const launchMeta = (): LaunchMeta => ({
    ...(parentRunId ? { parentRunId } : {}),
    runPurpose,
  });
  const submit = async () => {
    if (busy || !canSubmit) return;
    setError(''); setBusy(true);
    try {
      await validateEnd(endStrategy, call);
      const presets = {
        ...(t0PresetSeconds !== undefined ? { t0PresetSeconds } : {}),
        ...(f0OffsetSeconds !== undefined ? { f0OffsetSeconds } : {}),
        sendCommands,
        endStrategy,
      };
      const ref = publicRef(publication);
      if (mode === 'judge' || (mode === 'direct' && !sendCommands)) {
        const { run } = await call<{ run: Run }>('test.judge.start', { ...ref, ...presets,
          ...(mode === 'direct' || judgeSubset ? { selectedSteps: [...selected] } : { startStepId }),
          ...(mirror ? { mirror: { address: address.trim(), port, ...(interfaceAddress.trim() ? { interfaceAddress: interfaceAddress.trim() } : {}) } } : {}) });
        started(run, launchMeta());
      } else {
        if (mode === 'queue') {
          if (item) await call('test.queue.updateSelection', {
            queueItemId: item.queueItemId, selectedSteps,
            t0PresetSeconds: t0PresetSeconds ?? null, f0OffsetSeconds: f0OffsetSeconds ?? null,
            sendCommands, endStrategy,
          });
          else await call('test.queue.add', { ...ref, selectedSteps, ...presets });
          queued();
        } else if (grant) {
          const { run } = await startExecution({ grantId: grant.grantId, bindingMessage: grant.bindingMessage });
          started(run, launchMeta());
        }
      }
    } catch (reason) {
      setError(startError(reason));
      if (grant) authorization.retry();
    }
    finally { setBusy(false); }
  };
  const purposeLabel = runPurpose === 'SW_REGRESSION' ? '软件回归测试' : runPurpose === 'SPEC_FIX_RERUN' ? '细则修订重跑' : '';
  const title = mode === 'judge' ? (purposeLabel ? `${purposeLabel} · 伴随判读` : '启动测试（只判读）')
    : mode === 'queue' ? (item ? '编辑队列项设置' : '加入测试队列')
    : purposeLabel || '启动测试';
  const durationValid = endStrategy.mode !== 'FIXED_DURATION' || (durationSeconds(endStrategy) >= 0.001 && durationSeconds(endStrategy) <= 604800);
  const canSubmit = !durationValid || waitingForStop ? false
    : mode === 'judge' ? (!judgeSubset || selected.size > 0 || monitorOnly) && (!mirror || !!address.trim() && !!port && port <= 65535)
    : !issue && (mode === 'queue' ? (selected.size > 0 || monitorOnly) : (!sendCommands ? (selected.size > 0 || monitorOnly) : !!grant));
  return <Dialog className="vt-launch" title={title} close={safeClose} actions={<>
    <button disabled={busy} onClick={safeClose}>取消</button><span className="vt-test-spacer"/>
    <button className="vt-test-primary" disabled={busy || !canSubmit} onClick={() => void submit()}>
      {busy ? '处理中…' : mode === 'queue' ? (item ? '保存设置' : '加入队列') : !sendCommands ? '启动判读' : authorization.pending ? '校验中…' : '启动执行'}</button>
  </>}>
    {waitingForStop && <p className="vt-test-inline-alert vt-launch-alert" role="status">停止请求尚未完成，请等待运行结束后再启动。</p>}
    {error && (needsReception(error)
      ? <TelemetryStartAlert dismiss={() => setError('')}/>
      : <p className="vt-test-inline-alert vt-launch-alert" role="alert">{error}</p>)}
    {!!publication.linked_bin_updates?.length && <p className="vt-test-inline-alert vt-launch-alert">已按当前登记 BIN 更新 {publication.linked_bin_updates.length} 条指令，请核对本次内容。</p>}
    <div className="vt-launch-heading">
      <strong>{publication.specification.name || '测试细则'}</strong>
      <span className="vt-launch-version">第 {publication.publication_revision} 版</span>
      {mode !== 'judge' && <span className="vt-launch-count">已选 {selected.size} / {steps.length} 步</span>}
      {mode !== 'judge' && steps.length > 1 && <div className="vt-launch-selection">
        <button type="button" disabled={busy || selected.size === steps.length} onClick={() => setSelected(new Set(steps.map(step => step.step_id)))}>全选</button>
        <button type="button" disabled={busy || !selected.size} onClick={() => setSelected(new Set())}>清空</button>
      </div>}
    </div>
    <fieldset className="vt-launch-fieldset" disabled={busy}>
      {mode === 'judge' ? <div className="vt-launch-steps-card vt-launch-judge-card">
        <div className="vt-test-form-grid">
          {monitorOnly ? <strong>仅过程判读</strong> : judgeSubset ? <div><strong>仅复测失败步骤</strong>
            {steps.filter(step => selected.has(step.step_id)).map(step =>
              <div key={step.step_id}>{step.sequence}. {step.step_name || stepKinds[step.step_kind]}
                {step.step_group?.name && <small> · {step.step_group.name}</small>}</div>)}
            {!selected.size && <p role="alert">此版本未找到对应的失败步骤。</p>}
          </div> : <SelectField label="起始步骤" value={startStepId} options={steps.map(step => [step.step_id, step.sequence + '. ' + (step.step_name || stepKinds[step.step_kind])
            + (step.step_group?.name ? ' · '+step.step_group.name : '')])}
            onChange={setStartStepId}/>}
          <label className="vt-test-check"><input type="checkbox" checked={mirror} onChange={event => useMirror(event.target.checked)}/>接收 UDP 指令镜像</label>
          {mirror && <>
            <TextField label="监听地址" value={address} onChange={setAddress} placeholder="组播地址或本机绑定地址"/>
            <NumberField label="端口" value={port} minimum={1} optional onChange={setPort}/>
            <TextField label="组播接收网卡地址（可选）" value={interfaceAddress} onChange={setInterface}/>
          </>}
        </div>
      </div> : <div className="vt-launch-steps-card">
        {issue && <div className="vt-test-inline-alert vt-launch-issue" role="alert">
          <span>{issue.message}</span>
          {issue.index != null && <button type="button" onClick={() => marked.current?.focus()}>定位</button>}
        </div>}
        <div className="vt-test-step-checks">{steps.map((step, index) => <React.Fragment key={step.step_id}>
          {headings.has(index) && <div className="vt-launch-group">{headings.get(index)}</div>}
          <label className="vt-test-check" data-grouped={!!step.step_group || undefined}>
          <input type="checkbox" ref={issue?.index === index ? marked : undefined}
            aria-invalid={issue?.index === index || undefined} checked={selected.has(step.step_id)} onChange={event => {
            const next = new Set(selected);
            if (event.target.checked) next.add(step.step_id); else next.delete(step.step_id);
            setError('');
            setSelected(next);
          }}/><span className="vt-test-step-index">{step.sequence}</span><span>{step.step_name || stepKinds[step.step_kind]}</span>
          {step.establishes_anchor === 'T0' && <span className="vt-test-flag">T0</span>}
          {step.require_manual_confirm && <span className="vt-test-flag">人工确认</span>}
        </label></React.Fragment>)}</div>
      </div>}
      <div className="vt-launch-options">
        {!monitorOnly && mode !== 'judge' && <div className="vt-launch-option-row">
          <label className="vt-test-check">
            <input type="checkbox" checked={sendCommands} onChange={event => { setError(''); setSendCommands(event.target.checked); }}/>
            由本机发送指令{!sendCommands && <small className="vt-launch-option-hint">零发令只判读，跳过纯发令步骤</small>}
          </label>
        </div>}
        <details className="vt-launch-end">
          <summary>结束步 <span>{describeEnd(endStrategy)}</span></summary>
          <div className="vt-launch-detail-body">
            <EndStrategyField value={endStrategy} pure={monitorOnly} condition={initialEnd} onChange={setEndStrategy}/>
            {endStrategy.mode !== 'IMMEDIATE' && <small>出图需提前开启遥测历史记录。</small>}
          </div>
        </details>
        <details className="vt-launch-timing" open={item?.t0PresetSeconds != null || item?.f0OffsetSeconds != null}>
          <summary>时间预置{t0PresetSeconds != null && <span>T0 {t0PresetSeconds} s</span>}{f0OffsetSeconds != null && <span>F0 {f0OffsetSeconds} s</span>}</summary>
          <div className="vt-launch-detail-body">
            <div className="vt-test-form-grid">
              <PresetSecondsField label="T0 预置偏移" value={t0PresetSeconds} onChange={value => { setError(''); setT0(value); }}/>
              <PresetSecondsField label="F0 预置偏移" value={f0OffsetSeconds} onChange={setF0}/>
            </div>
          </div>
        </details>
      </div>
    </fieldset>
    {!!publication.linked_bin_updates?.length && !!grant?.commands.length &&
      <details className="vt-launch-commands-fold"><summary>核对本次发令内容（{grant.commands.length} 条）</summary><CommandBytes commands={grant.commands}/></details>}
    {authorization.error && <div className="vt-test-inline-alert vt-launch-alert vt-launch-auth-error" role="alert">
      <span>{authorization.error}</span><button type="button" onClick={authorization.retry}>重试</button>
    </div>}
  </Dialog>;
}
