import React, { useEffect, useState } from 'react';
import type { UiModel, UiResult } from './remote.js';
import type { CommunicationEndpoint, CommunicationTarget, ModelCommunicationSettings } from '../../vtsuite-library/src/catalog/communication-settings.js';

export type CommunicationSettingsCall = (operation: string, args: Record<string, unknown>) => Promise<UiResult>;
export interface CommunicationSettingsDialogProps {
  model: UiModel;
  call: CommunicationSettingsCall;
  onClose(): void;
  onChanged?(settings: ModelCommunicationSettings): void;
}
type Review = { targetType: CommunicationTarget; bindingMessage: string; configuration: CommunicationEndpoint; expectedRevision: string };
const defaults = (): ModelCommunicationSettings => ({
  schemaVersion: 1, revision: '',
  standard: { targetType: 'standard', host: '127.0.0.1', port: 50006, mode: 'simulation', enabled: true, wrapStandard: false, standardPrefixEncoding: 'hex', standardPrefix: 'EB65EB65' },
  dynamics: { targetType: 'dynamics', host: '127.0.0.1', port: 50007, mode: 'simulation', enabled: true, wrapStandard: false },
});
const envelopeNames = {
  raw: '直发（不加封装）',
  eb65: '标准 · EB65 / 自定义前缀',
  zlq_eb90: 'ZLQ 主控 · EB90',
  dms_eb90: 'DMS 注入 · EB90',
} as const;
const envelopeFor = (endpoint: CommunicationEndpoint) =>
  endpoint.targetType === 'standard' && endpoint.wrapStandard ? endpoint.standardEnvelope ?? 'eb65' : 'raw';
const resultMessage = (result: UiResult) => String(result.message ?? result.status ?? '接口操作失败。');

export function CommunicationSettingsDialog({ model, call, onClose, onChanged }: CommunicationSettingsDialogProps) {
  const [settings, setSettings] = useState(defaults);
  const [realSendingAllowed, setRealSendingAllowed] = useState(false);
  const [runtimeAvailable, setRuntimeAvailable] = useState(false);
  const [persisted, setPersisted] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(''), 3000);
    return () => clearTimeout(timer);
  }, [notice]);
  const [review, setReview] = useState<Review>();
  const [confirmed, setConfirmed] = useState(false);
  const reload = async () => {
    setBusy(true); setError(''); setNotice(''); setReview(undefined); setConfirmed(false);
    try {
      const result = await call('communication.get', { modelId: model.id });
      if (result.status !== 'OK' || !result.settings) throw new Error(resultMessage(result));
      setSettings(result.settings as unknown as ModelCommunicationSettings);
      onChanged?.(result.settings as unknown as ModelCommunicationSettings);
      setRealSendingAllowed(result.realSendingAllowed === true);
      setRuntimeAvailable(result.runtimeAvailable === true);
      setPersisted(result.persisted === true);
    } catch (reason) { setError(resultMessage(reason as UiResult)); }
    finally { setBusy(false); }
  };
  useEffect(() => { void reload(); }, [model.id]);

  const patch = (target: CommunicationTarget, update: Partial<CommunicationEndpoint>) =>
    setSettings(current => ({ ...current, [target]: { ...current[target], ...update } }));
  const save = async (targetType: CommunicationTarget) => {
    setBusy(true); setError(''); setNotice('');
    try {
      const configuration = settings[targetType];
      if (configuration.mode === 'real') {
        if (!realSendingAllowed) throw new Error('当前运行环境未启用真实发送，无法保存真实目标设置。');
        const checked = await call('communication.review', { modelId: model.id, targetType, configuration, expectedRevision: settings.revision });
        if (checked.status !== 'REVIEW_REQUIRED' || typeof checked.bindingMessage !== 'string') throw new Error(resultMessage(checked));
        setReview({ targetType, bindingMessage: checked.bindingMessage, configuration: checked.configuration as CommunicationEndpoint, expectedRevision: settings.revision });
        setConfirmed(false);
        return;
      }
      const result = await call('communication.update', { modelId: model.id, targetType, configuration, expectedRevision: settings.revision });
      if (result.status !== 'OK' || !result.settings) throw new Error(resultMessage(result));
      const next = result.settings as unknown as ModelCommunicationSettings;
      setSettings(next); setPersisted(result.persisted === true); onChanged?.(next);
      setRuntimeAvailable(result.runtimeAvailable === true);
      setNotice('此接口设置已保存在当前型号主目录。');
    } catch (reason) { setError(resultMessage(reason as UiResult)); }
    finally { setBusy(false); }
  };
  const confirmReal = async () => {
    if (!review || !confirmed) return;
    setBusy(true); setError('');
    try {
      const result = await call('communication.update', {
        modelId: model.id, targetType: review.targetType, configuration: review.configuration,
        expectedRevision: review.expectedRevision, bindingMessage: review.bindingMessage,
      });
      if (result.status !== 'OK' || !result.settings) throw new Error(resultMessage(result));
      const next = result.settings as unknown as ModelCommunicationSettings;
      setSettings(next); setPersisted(true); setReview(undefined); setConfirmed(false); onChanged?.(next);
      setNotice('此型号的真实接口设置已保存；发令仍逐次经过 Runtime 审核。');
    } catch (reason) { setError(resultMessage(reason as UiResult)); }
    finally { setBusy(false); }
  };

  const endpointEditor = (targetType: CommunicationTarget, title: string) => {
    const value = settings[targetType];
    const envelope = envelopeFor(value);
    return <fieldset disabled={!model.rootPath || busy || !!review || persisted && !runtimeAvailable} className="vt-comm-endpoint" style={{ border: '1px solid var(--vt-border)', borderRadius: 8, padding: '14px 16px', margin: '0 0 14px' }} key={targetType}>
      <legend>{title}</legend>
      <div className="vt-comm-grid">
        <label>目标 IP<input aria-label={`${title}目标 IP`} value={value.host} onChange={e => patch(targetType, { host: e.target.value })}/></label>
        <label>UDP 端口<input aria-label={`${title}UDP 端口`} type="number" min={1} max={65535} value={value.port} onChange={e => patch(targetType, { port: Number(e.target.value) })}/></label>
        <label>接口类型<select aria-label={`${title}接口类型`} value={value.mode} onChange={e => patch(targetType, { mode: e.target.value as CommunicationEndpoint['mode'] })}>
          <option value="simulation">仿真（仅 loopback）</option>
          <option value="real" disabled={!realSendingAllowed}>真实设备{realSendingAllowed ? '' : '（当前环境未开放）'}</option>
        </select></label>
      </div>
      {targetType === 'standard' && <div className="vt-comm-grid">
        <label>外层封装<select aria-label="标准接口外层封装" value={envelope} onChange={e => {
          const next = e.target.value as keyof typeof envelopeNames;
          patch(targetType, next === 'raw' ? { wrapStandard: false } : { wrapStandard: true, standardEnvelope: next });
        }}>
          {Object.entries(envelopeNames).map(([id, name]) => <option value={id} key={id}>{name}</option>)}
        </select></label>
        {envelope === 'eb65' && <>
          <label>前缀编码<select aria-label="标准接口前缀编码" value={value.standardPrefixEncoding ?? 'hex'} onChange={e => patch(targetType, { standardPrefixEncoding: e.target.value as 'hex' | 'ascii' })}><option value="hex">Hex</option><option value="ascii">ASCII</option></select></label>
          <label className="vt-comm-prefix">前缀内容<input aria-label="标准接口自定义前缀" value={value.standardPrefix ?? 'EB65EB65'} placeholder={value.standardPrefixEncoding === 'ascii' ? '例如 ABK9999' : '例如 EB65EB65'} onChange={e => patch(targetType, { standardPrefix: e.target.value })}/></label>
        </>}
      </div>}
      <div className="vt-comm-save">
        <label className="vt-checkbox"><input type="checkbox" checked={value.enabled} onChange={e => patch(targetType, { enabled: e.target.checked })}/>启用此接口</label>
        <button type="button" onClick={() => void save(targetType)}>{value.mode === 'real' ? '检查并申请保存…' : '保存此接口'}</button>
      </div>
    </fieldset>;
  };

  return <div className="vt-modal-backdrop" onKeyDown={event => { if (event.key === 'Escape' && !busy) onClose(); }}>
    <section className="vt-dialog vt-communication-dialog" style={{ width: 'min(760px,100%)' }} role="dialog" aria-modal="true" aria-labelledby="vt-communication-title">
      <header><div><h2 id="vt-communication-title">型号通信接口</h2><p>{model.name}{model.rootPath ? ` · ${model.rootPath}` : ''}</p></div><button type="button" aria-label="关闭通信设置" disabled={busy} onClick={onClose}>×</button></header>
      <div className="vt-communication-body">
        {!persisted && model.rootPath && <p className="vt-form-help">首次保存前将从旧 Runtime 配置迁移一次；之后以本型号主目录中的配置为准。</p>}
        {!model.rootPath && <p className="vt-form-error" role="alert">此型号尚无主文件夹。请先设置型号主文件夹，再将通信配置保存到型号。</p>}
        {settings && <>{endpointEditor('standard', '标准接口')}{endpointEditor('dynamics', '动力学接口')}</>}
        {review && <section className="vt-comm-review" aria-label="真实接口设置审核">
          <h3>审核本次真实接口配置</h3>
          <p>{review.targetType === 'standard' ? '标准接口' : '动力学接口'} · {review.configuration.enabled ? '启用' : '停用'} · {review.configuration.host} · UDP {review.configuration.port}</p>
          <p>{envelopeNames[envelopeFor(review.configuration)]}{envelopeFor(review.configuration) === 'eb65' && <> · {review.configuration.standardPrefixEncoding?.toUpperCase()} <code>{review.configuration.standardPrefix}</code></>}</p>
          <p>保存设置不会发令，每次发送仍需单独确认。</p>
          <label className="vt-checkbox"><input aria-label="已核对真实接口设置" type="checkbox" checked={confirmed} onChange={e => setConfirmed(e.target.checked)}/>我已核对当前型号的接口类型、目标和外层封装</label>
          <div className="vt-comm-actions"><button type="button" disabled={busy} onClick={() => { setReview(undefined); setConfirmed(false); }}>取消</button><button type="button" className="vt-primary" disabled={busy || !confirmed} onClick={() => void confirmReal()}>{busy ? '正在确认…' : '确认并保存此接口'}</button></div>
        </section>}
        {error && <p className="vt-form-error" role="alert">{error}<button type="button" onClick={() => setError('')}>关闭</button></p>}
        {notice && <p className="vt-notice" role="status">{notice}</p>}
      </div>
      <footer className="vt-comm-footer"><span>{busy ? '正在读取或保存…' : realSendingAllowed ? 'Runtime 允许逐次审核真实发送' : '当前运行环境的真实发送未启用'}</span><button type="button" disabled={busy} onClick={onClose}>关闭</button></footer>
    </section>
  </div>;
}
