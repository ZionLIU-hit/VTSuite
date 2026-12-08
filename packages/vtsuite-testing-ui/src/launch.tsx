import React, { useState } from 'react';
import { CommandBytes, Dialog, NumberField, SelectField, TextField } from './components.js';
import { publicRef, stepKinds, type Call, type FrozenCommand, type Json, type Publication, type QueueItem, type Run } from './model.js';
import type { LaunchMode } from './review.js';

export type ExecutionGrant = { grantId: string; bindingMessage: string; commands: FrozenCommand[]; expiresUtcMs?: number; item?: QueueItem };
export type StartExecution = (args: Json) => Promise<{ run: Run }>;

export function LaunchDialog({ publication, mode, item, call, startExecution, close, queued, started }: {
  publication: Publication; mode: LaunchMode; item?: QueueItem; call: Call; startExecution: StartExecution;
  close(): void; queued(): void; started(run: Run): void;
}) {
  const steps = publication.specification?.steps ?? [];
  const [selected, setSelected] = useState(() => new Set(item?.selectedSteps ?? steps.map(step => step.step_id)));
  const [startStepId, setStartStepId] = useState(steps[0]?.step_id ?? '');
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
  const submit = async () => {
    if (busy) return;
    setError(''); setBusy(true);
    try {
      const presets = { ...(t0PresetSeconds !== undefined ? { t0PresetSeconds } : {}), ...(f0OffsetSeconds !== undefined ? { f0OffsetSeconds } : {}) };
      const ref = publicRef(publication);
      if (mode === 'judge') {
        const { run } = await call<{ run: Run }>('test.judge.start', { ...ref, ...presets, ...(startStepId ? { startStepId } : {}),
          ...(mirror ? { mirror: { address: address.trim(), port, ...(interfaceAddress.trim() ? { interfaceAddress: interfaceAddress.trim() } : {}) } } : {}) });
        started(run);
      } else {
        const selectedSteps = steps.filter(step => selected.has(step.step_id)).map(step => step.step_id);
        if (mode === 'queue') {
          if (item) await call('test.queue.updateSelection', { queueItemId: item.queueItemId, selectedSteps, t0PresetSeconds: t0PresetSeconds ?? null, f0OffsetSeconds: f0OffsetSeconds ?? null });
          else await call('test.queue.add', { ...ref, selectedSteps, ...presets });
          queued();
        } else if (grant) {
          const { run } = await startExecution({ grantId: grant.grantId, bindingMessage: grant.bindingMessage });
          started(run);
        } else {
          setGrant(await call<ExecutionGrant>('test.execute.reviewGrant', { ...ref, selectedSteps, ...presets }));
        }
      }
    } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); }
    finally { setBusy(false); }
  };
  const title = mode === 'judge' ? '启动伴随判读' : mode === 'queue' ? (item ? '编辑队列项' : '加入测试队列') : grant ? '核对发令授权' : '设置本次执行';
  const canSubmit = mode === 'judge' ? (!mirror || !!address.trim() && !!port && port <= 65535)
    : grant ? acknowledged : selected.size > 0;
  return <Dialog wide title={title} close={safeClose} actions={<>
    <button disabled={busy} onClick={safeClose}>取消</button><span className="vt-test-spacer"/>
    {grant && <button disabled={busy} onClick={() => { setGrant(undefined); setAcknowledged(false); }}>重新选择步骤</button>}
    <button className="vt-test-primary" disabled={busy || !canSubmit} onClick={() => void submit()}>
      {mode === 'judge' ? '启动判读' : mode === 'queue' ? (item ? '保存设置' : '加入队列') : grant ? '授权并启动执行' : '核对发令清单'}</button>
  </>}>
    {error && <p className="vt-test-inline-alert" role="alert">{error}</p>}
    <div className="vt-test-summary-line"><strong>{publication.specification?.name ?? publication.specification_id}</strong><span>Rev #{publication.publication_revision}</span></div>
    {grant ? <>
      <CommandBytes commands={grant.commands ?? []}/>
      <label className="vt-test-check vt-test-confirm"><input type="checkbox" checked={acknowledged} onChange={event => setAcknowledged(event.target.checked)}/>我已核对本次指令、发送字节和目标接口</label>
    </> : <fieldset disabled={busy}>
      {mode === 'judge' ? <div className="vt-test-form-grid">
        <SelectField label="起始步骤" value={startStepId} options={steps.map(step => [step.step_id, step.sequence + '. ' + (step.step_name || stepKinds[step.step_kind])])}
          onChange={setStartStepId}/>
        <label className="vt-test-check"><input type="checkbox" checked={mirror} onChange={event => useMirror(event.target.checked)}/>接收 UDP 指令镜像</label>
        {mirror && <>
          <TextField label="监听地址" value={address} onChange={setAddress} placeholder="组播地址或本机绑定地址"/>
          <NumberField label="端口" value={port} minimum={1} optional onChange={setPort}/>
          <TextField label="组播接收网卡地址（可选）" value={interfaceAddress} onChange={setInterface}/>
        </>}
      </div> : <>
        <div className="vt-test-toolbar"><strong>本次执行步骤</strong><span>{selected.size} / {steps.length}</span><span className="vt-test-spacer"/>
          <button onClick={() => setSelected(new Set(steps.map(step => step.step_id)))}>全选</button>
          <button onClick={() => setSelected(new Set())}>清空</button></div>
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
        <NumberField label="T0 预置偏移（秒）" value={t0PresetSeconds} optional step={0.001} onChange={setT0}/>
        <NumberField label="F0 预置偏移（秒）" value={f0OffsetSeconds} optional step={0.001} onChange={setF0}/>
      </div>
    </fieldset>}
  </Dialog>;
}

export function QueueStartDialog({ item, call, startExecution, close, started }: {
  item: QueueItem; call: Call; startExecution: StartExecution; close(): void; started(run: Run): void;
}) {
  const [grant, setGrant] = useState<ExecutionGrant>();
  const [acknowledged, setAcknowledged] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const next = async () => {
    if (busy || (grant && !acknowledged)) return;
    setBusy(true); setError('');
    try {
      if (!grant) { setGrant(await call<ExecutionGrant>('test.execute.reviewGrant', { queueItemId: item.queueItemId })); return; }
      const { run } = await startExecution({ grantId: grant.grantId, bindingMessage: grant.bindingMessage });
      started(run);
    } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); }
    finally { setBusy(false); }
  };
  return <Dialog wide title="启动队列项" close={() => { if (!busy) close(); }} actions={<>
    <button disabled={busy} onClick={close}>取消</button><span className="vt-test-spacer"/>
    <button className="vt-test-primary" disabled={busy || (!!grant && !acknowledged)} onClick={() => void next()}>
      {grant ? '授权并启动执行' : '核对发令清单'}</button>
  </>}>
    <div className="vt-test-summary-line"><strong>{item.name}</strong><span>Rev #{item.publicationRevision}</span><span>{item.selectedSteps.length} 个步骤</span></div>
    {error && <p className="vt-test-inline-alert" role="alert">{error}</p>}
    {grant && <><CommandBytes commands={grant.commands ?? []}/>
      <label className="vt-test-check vt-test-confirm"><input type="checkbox" checked={acknowledged} onChange={event => setAcknowledged(event.target.checked)}/>我已核对本次指令、发送字节和目标接口</label></>}
  </Dialog>;
}
