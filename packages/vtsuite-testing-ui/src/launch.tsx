import React, { useEffect, useState } from 'react';
import { PresetSecondsField } from './seconds-field.js';
import { CommandBytes, Dialog, NumberField, SelectField, TextField } from './components.js';
import { publicRef, stepKinds, type Call, type FrozenCommand, type Json, type Publication, type QueueItem, type Run } from './model.js';
import type { LaunchMode } from './review.js';
import type { RunPurpose } from './run-meta.js';

export type ExecutionGrant = { grantId: string; bindingMessage: string; commands: FrozenCommand[]; expiresUtcMs?: number; item?: QueueItem };
export type StartExecution = (args: Json) => Promise<{ run: Run }>;
export type LaunchMeta = { dutVersion?: string; parentRunId?: string; runPurpose?: RunPurpose };

type LaunchDialogProps = {
  publication: Publication;
  mode: LaunchMode;
  item?: QueueItem;
  initialSelectedSteps?: string[];
  defaultDutVersion?: string;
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

  if (result && 'publication' in result && result.publication.specification.steps.length) {
    return <LaunchSetup {...props} publication={result.publication}/>;
  }
  const error = result && 'error' in result ? result.error : '';
  return <Dialog wide title="读取固化版本" close={close} actions={<>
    <button onClick={close}>关闭</button>
    {error && <button onClick={() => { setResult(undefined); setAttempt(value => value + 1); }}>重试</button>}
  </>}>
    <div className="vt-test-summary-line"><strong>{reference.specification?.name || String(reference.name || '测试细则')}</strong>
      <span>第 {reference.publication_revision} 版</span></div>
    {error ? <p className="vt-test-inline-alert" role="alert">{error}</p>
      : <p role="status">{result ? '此固化版本没有可运行的步骤。' : '正在读取固化版本的步骤…'}</p>}
  </Dialog>;
}

function LaunchSetup({
  publication, mode, item, initialSelectedSteps, defaultDutVersion = '', parentRunId, runPurpose = 'INITIAL',
  call, startExecution, close, queued, started,
}: Omit<LaunchDialogProps, 'publication'> & { publication: Awaited<ReturnType<typeof loadLaunchPublication>> }) {
  const steps = publication.specification.steps;
  const [selected, setSelected] = useState(() => {
    const preset = item?.selectedSteps ?? initialSelectedSteps;
    const requested = preset ? new Set(preset) : undefined;
    return new Set(steps.map(step => step.step_id).filter(id => !requested || requested.has(id)));
  });
  const judgeSubset = mode === 'judge' && initialSelectedSteps !== undefined;
  const [startStepId, setStartStepId] = useState(steps[0]?.step_id ?? '');
  const [dutVersion, setDutVersion] = useState(defaultDutVersion);
  const [t0PresetSeconds, setT0] = useState<number | undefined>(item?.t0PresetSeconds);
  const [f0OffsetSeconds, setF0] = useState<number | undefined>(item?.f0OffsetSeconds);
  const [mirror, useMirror] = useState(false);
  const [address, setAddress] = useState('');
  const [port, setPort] = useState<number>();
  const [interfaceAddress, setInterface] = useState('');
  const [grant, setGrant] = useState<ExecutionGrant>();
  const [acknowledged, setAcknowledged] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const safeClose = () => { if (!busy) close(); };
  const launchMeta = (): LaunchMeta => ({
    ...(dutVersion.trim() ? { dutVersion: dutVersion.trim() } : {}),
    ...(parentRunId ? { parentRunId } : {}),
    runPurpose,
  });
  const submit = async () => {
    if (busy || !canSubmit) return;
    setError(''); setBusy(true);
    try {
      const presets = { ...(t0PresetSeconds !== undefined ? { t0PresetSeconds } : {}), ...(f0OffsetSeconds !== undefined ? { f0OffsetSeconds } : {}) };
      const ref = publicRef(publication);
      if (mode === 'judge') {
        const { run } = await call<{ run: Run }>('test.judge.start', { ...ref, ...presets,
          ...(judgeSubset ? { selectedSteps: [...selected] } : { startStepId }),
          ...(mirror ? { mirror: { address: address.trim(), port, ...(interfaceAddress.trim() ? { interfaceAddress: interfaceAddress.trim() } : {}) } } : {}) });
        started(run, launchMeta());
      } else {
        const selectedSteps = steps.filter(step => selected.has(step.step_id)).map(step => step.step_id);
        if (mode === 'queue') {
          if (item) await call('test.queue.updateSelection', { queueItemId: item.queueItemId, selectedSteps, t0PresetSeconds: t0PresetSeconds ?? null, f0OffsetSeconds: f0OffsetSeconds ?? null });
          else await call('test.queue.add', { ...ref, selectedSteps, ...presets });
          queued();
        } else if (grant) {
          const { run } = await startExecution({ grantId: grant.grantId, bindingMessage: grant.bindingMessage });
          started(run, launchMeta());
        } else {
          setGrant(await call<ExecutionGrant>('test.execute.reviewGrant', { ...ref, selectedSteps, ...presets }));
        }
      }
    } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); }
    finally { setBusy(false); }
  };
  const purposeLabel = runPurpose === 'SW_REGRESSION' ? '软件回归测试' : runPurpose === 'SPEC_FIX_RERUN' ? '细则修订重跑' : '';
  const title = mode === 'judge' ? (purposeLabel ? `${purposeLabel} · 伴随判读` : '启动伴随判读')
    : mode === 'queue' ? (item ? '编辑测试序列项' : '加入测试序列')
    : grant ? '核对发令授权' : (purposeLabel ? `${purposeLabel} · 设置执行` : '设置本次执行');
  const canSubmit = mode === 'judge' ? (!judgeSubset || selected.size > 0) && (!mirror || !!address.trim() && !!port && port <= 65535)
    : grant ? acknowledged : selected.size > 0;
  return <Dialog wide title={title} close={safeClose} actions={<>
    <button disabled={busy} onClick={safeClose}>取消</button><span className="vt-test-spacer"/>
    {grant && <button disabled={busy} onClick={() => { setGrant(undefined); setAcknowledged(false); }}>重新选择步骤</button>}
    <button className="vt-test-primary" disabled={busy || !canSubmit} onClick={() => void submit()}>
      {mode === 'judge' ? '启动判读' : mode === 'queue' ? (item ? '保存设置' : '加入测试序列') : grant ? '授权并启动执行' : '核对发令清单'}</button>
  </>}>
    {error && <p className="vt-test-inline-alert" role="alert">{error}</p>}
    <div className="vt-test-summary-line">
      <strong>{publication.specification?.name || '测试细则'}</strong>
      <span>细则第 {publication.publication_revision} 版</span>
      {purposeLabel && <span className="vt-monitor-mode-pill">{purposeLabel}</span>}
    </div>
    {grant ? <>
      <CommandBytes commands={grant.commands ?? []}/>
      <label className="vt-test-check vt-test-confirm"><input type="checkbox" checked={acknowledged} onChange={event => setAcknowledged(event.target.checked)}/>我已核对本次指令、发送字节和目标接口</label>
    </> : <fieldset disabled={busy}>
      {mode !== 'queue' && <div className="vt-test-form-grid" style={{ marginBottom: 8 }}>
        <TextField label="被测软件 / 构型版本（用于回归追踪）" value={dutVersion} onChange={setDutVersion}
          placeholder="例如 OBC_V2.3.2（可选，自动记忆）"/>
      </div>}
      {mode === 'judge' ? <div className="vt-test-form-grid">
        {judgeSubset ? <div><strong>仅复测失败步骤</strong>
          {steps.filter(step => selected.has(step.step_id)).map(step =>
            <div key={step.step_id}>{step.sequence}. {step.step_name || stepKinds[step.step_kind]}</div>)}
          {!selected.size && <p role="alert">此版本未找到对应的失败步骤。</p>}
        </div> : <SelectField label="起始步骤" value={startStepId} options={steps.map(step => [step.step_id, step.sequence + '. ' + (step.step_name || stepKinds[step.step_kind])])}
          onChange={setStartStepId}/>}
        <label className="vt-test-check"><input type="checkbox" checked={mirror} onChange={event => useMirror(event.target.checked)}/>接收 UDP 指令镜像</label>
        {mirror && <>
          <TextField label="监听地址" value={address} onChange={setAddress} placeholder="组播地址或本机绑定地址"/>
          <NumberField label="端口" value={port} minimum={1} optional onChange={setPort}/>
          <TextField label="组播接收网卡地址（可选）" value={interfaceAddress} onChange={setInterface}/>
        </>}
      </div> : <>
        <div className="vt-test-toolbar"><strong>本次执行步骤</strong><span>{selected.size} / {steps.length}</span><span className="vt-test-spacer"/>
          <button type="button" onClick={() => setSelected(new Set(steps.map(step => step.step_id)))}>全选</button>
          <button type="button" onClick={() => setSelected(new Set())}>清空</button></div>
        <div className="vt-test-step-checks">{steps.map(step => <label key={step.step_id} className="vt-test-check">
          <input type="checkbox" checked={selected.has(step.step_id)} onChange={event => {
            const next = new Set(selected);
            if (event.target.checked) next.add(step.step_id); else next.delete(step.step_id);
            setSelected(next);
          }}/><span className="vt-test-step-index">{step.sequence}</span><span>{step.step_name || stepKinds[step.step_kind]}</span>
          {step.establishes_anchor === 'T0' && <span className="vt-test-flag">T0</span>}
          {step.require_manual_confirm && <span className="vt-test-flag">人工确认</span>}
        </label>)}</div>
      </>}
      <div className="vt-test-form-grid vt-test-presets">
        <PresetSecondsField label="T0 预置偏移" value={t0PresetSeconds} onChange={setT0}/>
        <PresetSecondsField label="F0 预置偏移" value={f0OffsetSeconds} onChange={setF0}/>
      </div>
    </fieldset>}
  </Dialog>;
}

export function QueueStartDialog({ item, defaultDutVersion = '', call, startExecution, close, started }: {
  item: QueueItem;
  defaultDutVersion?: string;
  call: Call;
  startExecution: StartExecution;
  close(): void;
  started(run: Run, meta: LaunchMeta): void;
}) {
  const [grant, setGrant] = useState<ExecutionGrant>();
  const [dutVersion, setDutVersion] = useState(defaultDutVersion);
  const [acknowledged, setAcknowledged] = useState(false);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError('');
    void call<ExecutionGrant>('test.execute.reviewGrant', { queueItemId: item.queueItemId })
      .then(result => { if (!cancelled) { setGrant(result); setLoading(false); } })
      .catch(reason => { if (!cancelled) { setError(reason instanceof Error ? reason.message : String(reason)); setLoading(false); } });
    return () => { cancelled = true; };
  }, [call, item.queueItemId]);

  const confirmStart = async () => {
    if (busy || !grant || !acknowledged) return;
    setBusy(true); setError('');
    try {
      const { run } = await startExecution({ grantId: grant.grantId, bindingMessage: grant.bindingMessage });
      started(run, { ...(dutVersion.trim() ? { dutVersion: dutVersion.trim() } : {}), runPurpose: 'INITIAL' });
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setBusy(false);
    }
  };

  return <Dialog wide title="核对并启动测试序列" close={() => { if (!busy) close(); }} actions={<>
    <button disabled={busy} onClick={close}>取消</button><span className="vt-test-spacer"/>
    <button className="vt-test-primary" disabled={busy || loading || !grant || !acknowledged} onClick={() => void confirmStart()}>
      {busy ? '正在启动…' : '授权并启动执行'}
    </button>
  </>}>
    <div className="vt-test-summary-line">
      <strong>{item.name}</strong>
      <span>Rev #{item.publicationRevision}</span>
      <span>{item.selectedSteps.length} 个步骤</span>
    </div>
    {error && <p className="vt-test-inline-alert" role="alert">{error}</p>}
    {loading ? <p className="vt-test-muted">正在加载发令清单与授权信息…</p> : grant && <>
      <div className="vt-test-form-grid" style={{ marginBottom: 8 }}>
        <TextField label="被测软件 / 构型版本（可选）" value={dutVersion} onChange={setDutVersion} placeholder="例如 OBC_V2.3.2"/>
      </div>
      <CommandBytes commands={grant.commands ?? []}/>
      <label className="vt-test-check vt-test-confirm">
        <input type="checkbox" checked={acknowledged} onChange={event => setAcknowledged(event.target.checked)}/>
        我已核对本次指令、发送字节和目标接口
      </label>
    </>}
  </Dialog>;
}
