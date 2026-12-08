import React, { useEffect, useState, useSyncExternalStore } from 'react';
import { RiskConfirmation } from '@deepseek-ai/dsh-client-ui-primitives';
import type { TcCall } from './remote.js';
export function createVtModeControl(request: TcCall) {
  let mode = 'ask'; const listeners = new Set<() => void>();
  const update = (value: string) => { if (value !== 'ask' && value !== 'infer') throw new Error('VT 设置返回无效模式'); if (value !== mode) { mode = value; for (const listener of listeners) listener(); } };
  return function VtModeControl({ modelId, sessionId }: { modelId?: string; sessionId?: string }) {
    const value = useSyncExternalStore(listener => { listeners.add(listener); return () => { listeners.delete(listener); }; }, () => mode);
    const [available, setAvailable] = useState(!!modelId), [busy, setBusy] = useState(false), [error, setError] = useState('');
    const [confirming, setConfirming] = useState(false), [acknowledged, setAcknowledged] = useState(false);
    useEffect(() => { let live = true; void request('vt_policy_get', { ...(modelId ? { modelId } : {}), ...(sessionId ? { sessionId } : {}) }).then(result => { if (!live) return; if (result.status !== 'OK') throw new Error(result.message ?? 'VT 设置读取失败'); setAvailable(result.available === true); update(result.mode); }).catch(reason => { if (live) setError(String(reason)); }); return () => { live = false; }; }, [modelId, sessionId]);
    const change = async (selected: string) => { setBusy(true); setError(''); try { const result = await request('vt_policy_set', { mode: selected }); if (result.status !== 'OK') throw new Error(result.message ?? 'VT 设置保存失败'); update(result.mode); } catch (reason) { setError(String(reason)); } finally { setBusy(false); } };
    const cancel = () => { if (!busy) { setConfirming(false); setAcknowledged(false); } };
    const choose = (selected: string) => {
      if (selected === value) return;
      if (selected === 'infer') { setAcknowledged(false); setConfirming(true); }
      else void change('ask');
    };
    const confirm = async () => {
      if (!acknowledged || busy) return;
      await change('infer');
      setConfirming(false); setAcknowledged(false);
    };
    if (!available) return null;
    return <><label className={'vtc-vt-mode' + (value === 'infer' ? ' is-infer' : '')} title={error || (value === 'infer' ? '自动推理已启用：AI 可自动补齐缺失字段并在末尾汇总推断清单，可直接应用已校验的遥控/遥测协议草稿。' : '缺项时以提问形式先向设计师确认，不自行补齐；协议写入需人工确认。') + ' VT 模式独立于 DSH 访问模式，真实发令审核保持原流程。'}>
      {value === 'infer' && <svg className="vtc-vt-warning" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" role="img" aria-label="警告：自动推理已启用"><path d="M12 3 22 21H2L12 3Z" strokeLinejoin="round"/><path d="M12 9v5" strokeLinecap="round"/><circle cx="12" cy="17.5" r=".8" fill="currentColor" stroke="none"/></svg>}
      <select aria-label="VT 模式" value={value} disabled={busy} onChange={event => choose(event.target.value)}><option value="ask">VT：询问</option><option value="infer">VT：自动推理</option></select>{error && <span role="alert">VT 设置失败</span>}
    </label><RiskConfirmation open={confirming} title="启用 VT 自动推理？" description="启用后，AI 可在当前型号任务中自动推理补齐缺失字段与细节（并在结果中列出推断清单供核对），且可直接应用已校验的遥控/遥测协议草稿。推断可能不准确，请核对推断依据和结果。此设置不会改变 DSH 访问权限或真实发令审核。" acknowledgeLabel="我了解自动推理可能产生错误，并会核对推断结果" cancelLabel="取消" closeLabel="关闭" confirmLabel={busy ? '正在启用…' : '启用自动推理'} acknowledged={acknowledged} disabled={busy} onAcknowledgedChange={setAcknowledged} onCancel={cancel} onConfirm={() => void confirm()}/></>;
  };
}
