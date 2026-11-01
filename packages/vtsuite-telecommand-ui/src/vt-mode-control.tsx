import React, { useEffect, useState, useSyncExternalStore } from 'react';
import type { TcCall } from './remote.js';
export function createVtModeControl(request: TcCall) {
  let mode = 'ask'; const listeners = new Set<() => void>();
  const update = (value: string) => { if (value !== 'ask' && value !== 'infer') throw new Error('VT 设置返回无效模式'); if (value !== mode) { mode = value; for (const listener of listeners) listener(); } };
  return function VtModeControl({ modelId, sessionId }: { modelId?: string; sessionId?: string }) {
    const value = useSyncExternalStore(listener => { listeners.add(listener); return () => { listeners.delete(listener); }; }, () => mode);
    const [available, setAvailable] = useState(!!modelId), [busy, setBusy] = useState(false), [error, setError] = useState('');
    useEffect(() => { let live = true; void request('vt_policy_get', { ...(modelId ? { modelId } : {}), ...(sessionId ? { sessionId } : {}) }).then(result => { if (!live) return; if (result.status !== 'OK') throw new Error(result.message ?? 'VT 设置读取失败'); setAvailable(result.available === true); update(result.mode); }).catch(reason => { if (live) setError(String(reason)); }); return () => { live = false; }; }, [modelId, sessionId]);
    const change = async (selected: string) => { setBusy(true); setError(''); try { const result = await request('vt_policy_set', { mode: selected }); if (result.status !== 'OK') throw new Error(result.message ?? 'VT 设置保存失败'); update(result.mode); } catch (reason) { setError(String(reason)); } finally { setBusy(false); } };
    if (!available) return null;
    return <label className="vtc-vt-mode" title={error || '仅控制 VTSuite 缺失信息的询问或推理，不改变 DSH 访问模式和发令审核。'}><select aria-label="VT 权限" value={value} disabled={busy} onChange={event => void change(event.target.value)}><option value="ask">VT：询问</option><option value="infer">VT：自动推理</option></select>{error && <span role="alert">VT 设置失败</span>}</label>;
  };
}
