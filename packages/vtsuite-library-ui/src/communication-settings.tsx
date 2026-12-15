import React, { useEffect, useState } from 'react';
import type { UiModel, UiResult } from './remote.js';
import type { ControlNode, CommunicationEndpoint, CommunicationTarget, ModelCommunicationSettings, CommunicationRoute } from '../../vtsuite-library/src/catalog/communication-settings.js';

export type CommunicationSettingsCall = (operation: string, args: Record<string, unknown>) => Promise<UiResult>;
export interface CommunicationSettingsDialogProps {
  model: UiModel;
  call: CommunicationSettingsCall;
  onClose(): void;
  onChanged?(settings: ModelCommunicationSettings): void;
}
// The persisted mode is a compatibility detail. Use the target, never a second user choice.
export function modeForTarget(host: string): CommunicationEndpoint['mode'] {
  if (host === '::1' || host === '0:0:0:0:0:0:0:1') return 'simulation';
  const octets = host.split('.');
  return octets.length === 4 && octets[0] === '127' &&
    octets.every(part => /^(0|[1-9]\d{0,2})$/.test(part) && Number(part) <= 255) ? 'simulation' : 'real';
}
const defaults = (): ModelCommunicationSettings => ({
  schemaVersion: 1, revision: '',
  standard: { targetType: 'standard', host: '127.0.0.1', port: 50006, mode: 'simulation', enabled: true, wrapStandard: true, standardEnvelope: 'zlq_eb90', standardPrefixEncoding: 'hex', standardPrefix: 'EB65EB65' },
  dynamics: { targetType: 'dynamics', host: '127.0.0.1', port: 50007, mode: 'simulation', enabled: true, wrapStandard: false },
});
const envelopeNames = {
  raw: '直发（不加封装）',
  complete: '仅限完整报文（直发）',
  eb65: '标准前缀',
  zlq_eb90: 'ZLQ 主控 · EB90',
  sunwise_control: '主控专用封装 · VX',
  dms_eb90: 'DMS 注入 · EB90',
} as const;
const envelopeFor = (endpoint: CommunicationEndpoint) =>
  endpoint.completeDatagramOnly ? 'complete' : endpoint.targetType === 'standard' && endpoint.wrapStandard ? endpoint.standardEnvelope ?? 'eb65' : 'raw';
const resultMessage = (result: UiResult) => String(result.message ?? result.status ?? '接口操作失败。');


type Draft = CommunicationEndpoint & Partial<Pick<CommunicationRoute, 'interfaceId' | 'interfaceName'>>;
const label = (value: Draft) => value.interfaceName || (value.targetType === 'standard' ? '标准接口' : '动力学接口');
const nodes: readonly ControlNode[] = ['VXWORK', 'VXWORKB', 'VXWORKC', 'VXWORKBB'];
function changeEnvelope(draft: Draft, layout: keyof typeof envelopeNames): Draft {
  const { completeDatagramOnly, controlNode, controlDefaults, ...base } = draft;
  if (layout === 'complete') return { ...base, completeDatagramOnly: true, wrapStandard: false, standardEnvelope: 'eb65' };
  if (layout === 'sunwise_control')
    return { ...base, wrapStandard: true, standardEnvelope: layout, ...(controlNode && { controlNode }) };
  return { ...base, wrapStandard: layout !== 'raw', standardEnvelope: layout === 'raw' ? 'eb65' : layout };
}

// randomUUID is unavailable on non-secure LAN origins.
function newId() {
  if (crypto.randomUUID) return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 15) | 64;
  bytes[8] = (bytes[8] & 63) | 128;
  return [...bytes].map((b, i) => ([4, 6, 8, 10].includes(i) ? '-' : '') + b.toString(16).padStart(2, '0')).join('');
}
export function newInterface(interfaceId: string, targetType: CommunicationTarget = 'standard'): Draft {
  return { ...defaults()[targetType], interfaceId, interfaceName: '', enabled: true, host: '', port: 0,
    wrapStandard: false, ...(targetType === 'standard' ? { standardEnvelope: 'eb65' as const } : {}) };
}

// One explicit save submits exactly the settings in the form. Native validation and
// revision binding are part of that save, separate from authorizing any later send.
export async function saveInterface(call: CommunicationSettingsCall, modelId: string,
    draft: Draft, expectedRevision: string, restoring: boolean) {
  const mode = modeForTarget(draft.host);
  const args = { modelId, targetType: draft.targetType, expectedRevision,
    configuration: { ...draft, mode, ...(restoring ? { restoreDefault: true } : {}) } };
  if (mode !== 'real') return call('communication.update', args);
  const checked = await call('communication.review', args);
  if (checked.status !== 'REVIEW_REQUIRED' || typeof checked.bindingMessage !== 'string' || !checked.bindingMessage)
    throw Error(resultMessage(checked));
  return call('communication.update', { ...args, bindingMessage: checked.bindingMessage });
}
const activeRoutes = (settings: ModelCommunicationSettings): Draft[] =>
  [settings.standard, settings.dynamics, ...settings.routes ?? []].filter(r => !r.deleted);
const identifier = (value: Draft) => value.interfaceId || value.targetType;

export function CommunicationSettingsDialog(props: CommunicationSettingsDialogProps) {
  return <InterfaceEditor key={props.model.id} {...props}/>;
}

function InterfaceEditor({ model, call, onClose, onChanged }: CommunicationSettingsDialogProps) {
  const [settings, setSettings] = useState(defaults);
  const [draft, setDraft] = useState<Draft>(settings.standard);
  const [real, setReal] = useState(false);
  const [available, setAvailable] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [removing, setRemoving] = useState(false);
  const routes = activeRoutes(settings);
  const restoring = !draft.deleted && !draft.interfaceId && settings[draft.targetType].deleted;
  const empty = !!draft.deleted;
  const selectedButton = React.useRef<HTMLButtonElement>(null);
  const saved = routes.find(item => identifier(item) === identifier(draft));
  useEffect(() => { selectedButton.current?.scrollIntoView?.({ block: 'nearest' }); }, [saved]);
  const dirty = !empty && saved !== draft;
  const disabled = busy || !available || !model.rootPath || !settings.revision;
  const editing = disabled || removing;
  const accept = (result: UiResult, selected?: string) => {
    if (result.status !== 'OK' || !result.settings) throw Error(resultMessage(result));
    const next = result.settings as unknown as ModelCommunicationSettings;
    setSettings(next); setRemoving(false);
    const choices = activeRoutes(next);
    setDraft(choices.find(r => identifier(r) === selected) ?? choices[0] ?? next.standard);
    if (result.realSendingAllowed !== undefined) setReal(result.realSendingAllowed === true);
    if (result.runtimeAvailable !== undefined) setAvailable(result.runtimeAvailable === true);
    onChanged?.(next);
  };
  useEffect(() => {
    let active = true;
    setBusy(true);
    call('communication.get', { modelId: model.id }).then(result => {
      if (active) accept(result);
    }).catch(reason => { if (active) setError(resultMessage(reason)); }).finally(() => { if (active) setBusy(false); });
    return () => { active = false; };
  }, [model.id]);
  const discard = () => !dirty || window.confirm('放弃当前接口的未保存修改？');
  const select = (value: Draft) => {
    if (!discard()) return;
    setError(''); setNotice(''); setDraft(value);
  };
  const patch = (update: Partial<Draft>) => {
    setNotice(''); setError(''); setDraft(prev => ({ ...prev, ...update }));
  };
  const remove = async () => {
    if (!saved || !removing || busy) return;
    setBusy(true); setError(''); setNotice('');
    try {
      accept(await call('communication.remove', { modelId: model.id, interfaceId: identifier(saved), expectedRevision: settings.revision }));
      setNotice('已删除 ' + label(saved));
    } catch (reason) { setError(resultMessage(reason as UiResult)); }
    finally { setBusy(false); }
  };
  const mode = modeForTarget(draft.host);
  const save = async () => {
    if (disabled || !dirty || removing) return;
    if (!draft.interfaceName?.trim() && (!saved || draft.interfaceName !== undefined)) {
      setError('请输入接口名称。');
      return;
    }
    if (!draft.host || !Number.isInteger(draft.port) || draft.port < 1 || draft.port > 65535) {
      setError('请填写目标 IP 和 UDP 端口（1–65535）。');
      return;
    }
    if (draft.controlDefaults) {
      const { function_id, interface_id, unit_id } = draft.controlDefaults;
      const valid = (n: number, max = 65535) => Number.isInteger(n) && n >= 0 && n <= max;
      if (!valid(function_id) || !valid(interface_id) || !valid(unit_id, 255)) {
        setError('请填写功能号、接口号（0–65535）和部件号（0–255）。');
        return;
      }
    }
    setBusy(true); setError(''); setNotice('');
    try {
      const result = await saveInterface(call, model.id, draft, settings.revision, !!restoring);
      accept(result, identifier(draft));
      setNotice('已保存 ' + label(draft));
    } catch (reason) { setError(resultMessage(reason as UiResult)); }
    finally { setBusy(false); }
  };
  const envelope = envelopeFor(draft);
  const close = () => { if (!busy) onClose(); };
  return <div className="vt-modal-backdrop" onKeyDown={e => { if (e.key === 'Escape') close(); }}>
    <section className="vt-dialog vt-communication-dialog" role="dialog" aria-modal="true" aria-labelledby="vt-communication-title">
      <header><div><h2 id="vt-communication-title">接口设置 · {model.name}</h2></div>
        <button type="button" aria-label="关闭通信设置" disabled={busy} onClick={close}>×</button>
      </header>
      <div className="vt-communication-body">
        <div className="vt-route-editor">
          <nav aria-label="型号接口">
            <button type="button" className="vt-route-add" disabled={editing} onClick={() => select(newInterface(newId()))}>＋ 新增接口</button>
            <div className="vt-route-list">
            {routes.map(value => <button type="button" key={identifier(value)} disabled={editing} onClick={() => select(value)}
              ref={saved === value ? selectedButton : undefined} aria-pressed={saved === value} title={label(value) + ' · ' + value.host + ' · ' + value.port}>
              <span>{label(value)}</span><small>{value.enabled ? '' : '停用 · '}{value.host} · {value.port}</small>
            </button>)}
            </div>
          </nav>
          <div>
            {empty ? <p className="vt-form-help">暂无接口，请从左侧新增。</p> :
            !removing && <fieldset className="vt-route-fields" disabled={editing}>
              <div className="vt-comm-grid">
                <label>接口名称<input value={draft.interfaceName ?? label(draft)} maxLength={48} placeholder="输入接口名称"
                  onChange={e => patch({ interfaceName: e.target.value })}/></label>
                <label>指令类型<select value={draft.targetType} disabled={!!saved} onChange={e => {
                  const kind = e.target.value as CommunicationTarget;
                  setNotice(''); setError('');
                  setDraft({ ...newInterface(draft.interfaceId || newId(), kind), interfaceName: draft.interfaceName,
                    host: draft.host, port: draft.port, mode: draft.mode, enabled: draft.enabled });
                }}><option value="standard">标准</option><option value="dynamics">动力学</option></select></label>
                <label>目标 IP<input value={draft.host} spellCheck={false} onChange={e => patch({ host: e.target.value.trim() })}/></label>
                <label>UDP 端口<input type="number" min={1} max={65535} value={draft.port || ''} placeholder="1 – 65535" onChange={e => patch({ port: Number(e.target.value) })}/></label>
                <label>外层封装<select value={envelope} disabled={draft.targetType === 'dynamics'} onChange={e => {
                  setNotice(''); setError('');
                  setDraft(changeEnvelope(draft, e.target.value as keyof typeof envelopeNames));
                }}>{Object.entries(envelopeNames).filter(([id]) => {
                  if (draft.targetType === 'dynamics') return id === 'raw';
                  if (saved?.completeDatagramOnly) return true;
                  return id !== 'complete' && (id !== 'sunwise_control' || !!draft.interfaceId);
                }).map(([key, name]) => <option key={key} value={key}>{draft.targetType === 'dynamics' ? '直发（场景已预封装）' : name}</option>)}</select></label>
                {envelope === 'sunwise_control' && <label>主控终端<select value={draft.controlNode ?? ''} required
                  onChange={e => patch({ controlNode: e.target.value as ControlNode })}>
                  <option value="" disabled>选择终端</option>
                  {nodes.map(node => <option key={node} value={node}>{node}</option>)}
                </select></label>}
                <label className="vt-checkbox"><input type="checkbox" checked={draft.enabled} onChange={e => patch({ enabled: e.target.checked })}/>启用接口</label>
                {envelope === 'sunwise_control' && <label className="vt-checkbox"><input type="checkbox" checked={!!draft.controlDefaults}
                  onChange={e => {
                    if (e.target.checked) patch({ controlDefaults: { function_id: NaN, interface_id: NaN, unit_id: NaN, split_994: false } });
                    else {
                      const { controlDefaults, ...data } = draft;
                      setNotice(''); setError(''); setDraft(data);
                    }
                  }}/>
                  普通 BIN 默认参数</label>}
                {!saved && settings[draft.targetType].deleted && envelope !== 'sunwise_control' &&
                  <label className="vt-checkbox" title="恢复原来引用该默认接口的关联">
                    <input type="checkbox" checked={!!restoring} onChange={e => {
                      const { interfaceId, ...data } = draft;
                      setNotice(''); setError('');
                      setDraft(e.target.checked ? data : { ...data, interfaceId: newId() });
                    }}/>{draft.targetType === 'standard' ? '设为默认标准接口' : '设为默认动力学接口'}
                  </label>}
                {envelope === 'eb65' && <>
                  <label>前缀编码<select value={draft.standardPrefixEncoding} onChange={e => patch({ standardPrefixEncoding: e.target.value as 'hex' | 'ascii' })}><option value="hex">HEX</option><option value="ascii">ASCII</option></select></label>
                  <label>前缀<input value={draft.standardPrefix ?? ''} onChange={e => patch({ standardPrefix: e.target.value })}/></label>
                </>}
              </div>
              {envelope === 'sunwise_control' && draft.controlDefaults && <div className="vt-comm-grid vt-comm-defaults">
                  <label className="vt-checkbox"><input type="checkbox" checked={draft.controlDefaults.split_994}
                    onChange={e => patch({ controlDefaults: { ...draft.controlDefaults!, split_994: e.target.checked } })}/>按 994 字节分帧</label>
                  {([['function_id','功能号',65535], ['interface_id','接口号',65535], ['unit_id','部件号',255]] as const).map(([key,name,max]) => {
                    const current = draft.controlDefaults![key];
                    return <label key={key}>{name}<input type="number" min={0} max={max} placeholder={'0 – ' + max}
                      value={Number.isFinite(current) ? current : ''} required
                      onChange={e => patch({ controlDefaults: { ...draft.controlDefaults!, [key]: e.target.valueAsNumber } })}/></label>;
                  })}
              </div>}
            </fieldset>}
            {removing && saved && <div className="vt-comm-review" role="alert">
              <p>删除「{label(saved)}」？引用它的待发项和细则将无法继续使用此接口。</p>
              <div className="vt-comm-actions">
                <button disabled={busy} onClick={() => setRemoving(false)}>取消</button>
                <button className="vt-remove-route" disabled={busy} onClick={() => void remove()}>确认删除</button>
              </div>
            </div>}
          </div>
        </div>
        {!model.rootPath ? <p className="vt-form-error">请先设置型号主目录。</p> :
          !busy && !available && !error && <p className="vt-form-error">遥控运行服务未就绪，暂时无法保存。</p>}
        {error && <p className="vt-form-error" role="alert">{error}</p>}
      </div>
      <footer className="vt-comm-footer">
        {saved && !removing && <button type="button" className="vt-remove-route" disabled={disabled}
          onClick={() => setRemoving(true)}>删除接口</button>}
        <span role="status">{busy ? '正在处理…' : notice}</span>
        {draft.host && mode === 'real' && !real && <span>当前环境未开放对外发送</span>}
        <div className="vt-comm-actions">
          <button type="button" disabled={busy} onClick={close}>关闭</button>
          <button type="button" className="vt-primary" disabled={disabled || removing || !dirty || envelope === 'sunwise_control' && !draft.controlNode}
            onClick={() => void save()}>保存</button>
        </div>
      </footer>
    </section>
  </div>;
}
