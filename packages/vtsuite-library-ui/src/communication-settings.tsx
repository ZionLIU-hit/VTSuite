import type { VtcInterfacePreview } from './vtc-interface-preview.js';
import React, { useEffect, useState } from 'react';
import type { UiModel, UiResult } from './remote.js';
import type { CommunicationEndpoint, CommunicationTarget, ModelCommunicationSettings, CommunicationRoute } from '../../vtsuite-library/src/catalog/communication-settings.js';

export type CommunicationSettingsCall = (operation: string, args: Record<string, unknown>) => Promise<UiResult>;
export interface CommunicationSettingsDialogProps {
  model: UiModel;
  call: CommunicationSettingsCall;
  onClose(): void;
  onChanged?(settings: ModelCommunicationSettings): void;
}
type Review = { targetType: CommunicationTarget; bindingMessage: string; configuration: CommunicationEndpoint; expectedRevision: string };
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
  dms_eb90: 'DMS 注入 · EB90',
} as const;
const envelopeFor = (endpoint: CommunicationEndpoint) =>
  endpoint.completeDatagramOnly ? 'complete' : endpoint.targetType === 'standard' && endpoint.wrapStandard ? endpoint.standardEnvelope ?? 'eb65' : 'raw';
function EnvelopeSummary({ endpoint }: { endpoint: CommunicationEndpoint }) {
  const format = envelopeFor(endpoint);
  return <>{endpoint.targetType === 'dynamics' ? '直发（无主控动力学封装）' : envelopeNames[format]}{format === 'eb65' && <> · {endpoint.standardPrefixEncoding?.toUpperCase()} <code>{endpoint.standardPrefix}</code></>}</>;
}
const resultMessage = (result: UiResult) => String(result.message ?? result.status ?? '接口操作失败。');


type Draft = CommunicationEndpoint & Partial<Pick<CommunicationRoute, 'interfaceId' | 'interfaceName'>>;
const label = (value: Draft) => value.interfaceName || (value.targetType === 'standard' ? '标准接口' : '动力学接口');
export const routeTemplates = [
  { id: 'custom', name: '自定义 UDP 接口' },
  { id: 'standard', name: '星上标准接口' },
  { id: 'dynamics', name: '动力学接口' },
  { id: 'main_control', name: 'ZLQ 主控接口' },
  { id: 'VXWORKBB', name: '系统管理单元' },
  { id: 'VXWORK', name: '前置站 VX' },
  { id: 'VXWORKB', name: '综1模拟器' },
  { id: 'VXWORKC', name: '高通模拟器' },
] as const;
// randomUUID is unavailable on non-secure LAN origins.
function newId() {
  if (crypto.randomUUID) return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 15) | 64;
  bytes[8] = (bytes[8] & 63) | 128;
  return [...bytes].map((b, i) => ([4, 6, 8, 10].includes(i) ? '-' : '') + b.toString(16).padStart(2, '0')).join('');
}
export function newInterface(id: string, interfaceId: string): Draft {
  const template = routeTemplates.find(t => t.id === id);
  if (!template) throw Error('未找到接口模板。');
  const isDynamics = id === 'dynamics';
  const base = defaults()[isDynamics ? 'dynamics' : 'standard'];
  const complete = id.startsWith('VXWORK');
  const interfaceName = id === 'custom' ? '' : isDynamics ? '动力学接口 B' : template.name;
  const preset = id === 'standard' || isDynamics;
  return { ...base, interfaceId, interfaceName, enabled: false, port: preset ? base.port : 0,
    ...(complete ? { completeDatagramOnly: true as const } : {}),
    ...(isDynamics ? {} : { wrapStandard: preset || id === 'main_control', standardEnvelope: id === 'main_control' ? 'zlq_eb90' as const : 'eb65' as const }) };
}
const activeRoutes = (settings: ModelCommunicationSettings): Draft[] =>
  [settings.standard, settings.dynamics, ...settings.routes ?? []].filter(r => !r.deleted);
const identifier = (value: Draft) => value.interfaceId || value.targetType;

export function VtcComparison({ endpoints, routes }: { endpoints: VtcInterfacePreview[]; routes: Draft[] }) {
  const formats = { ...envelopeNames, sunwise_control: '旧主控专用', sunwise_dynamics: '动力学专用' };
  return <div className="vt-vtc-compare">
    <table><thead><tr><th>环境</th><th>VTC 接口</th><th>目标 IP · 端口</th><th>VTC 封装</th><th>本型号已保存配置</th></tr></thead>
      <tbody>{endpoints.map(row => {
        const name = routeTemplates.find(t => t.id === row.id)?.name;
        const ready = !!row.host && !!row.port;
        const target = row.id === 'dynamics' ? 'dynamics' : 'standard';
        const matches = routes.filter(r => r.targetType === target && r.host === row.host && r.port === row.port);
        const equal = (r: Draft) => row.format === envelopeFor(r) &&
          (row.format !== 'eb65' || row.prefix === r.standardPrefix && row.encoding === r.standardPrefixEncoding);
        const match = matches.find(r => equal(r) && r.enabled) ?? matches.find(equal) ?? matches[0];
        return <tr key={row.platform + row.id}>
          <td>{row.platform}</td><td>{name}</td>
          <td>{ready ? row.host + ' · ' + row.port : '未设置'}</td>
          <td>{formats[row.format]}{row.prefix && <small>{row.encoding} · {row.prefix}</small>}</td>
          <td>{row.format === 'sunwise_control' ? '仅完整报文' : row.format === 'sunwise_dynamics' ? '不支持此封装'
            : !ready ? '—' : !match ? '无同址接口' : equal(match) ? '地址与封装一致' : '封装不同'}
            {match && <small>{label(match)} · <EnvelopeSummary endpoint={match}/>{!match.enabled && ' · 停用'}</small>}</td>
        </tr>;
      })}</tbody>
    </table>
  </div>;
}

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
  const [comparison, setComparison] = useState<VtcInterfacePreview[]>();
  const compare = async () => {
    setBusy(true); setError('');
    try {
      const result = await call('pick_file', { purpose: 'vtc-compare' });
      if (result.status !== 'OK') throw result;
      if (Array.isArray(result.endpoints)) setComparison(result.endpoints as VtcInterfacePreview[]);
    } catch (reason) { setError(resultMessage(reason as UiResult)); }
    finally { setBusy(false); }
  };
  const [review, setReview] = useState<Review>();
  const [confirmed, setConfirmed] = useState(false);
  const [removing, setRemoving] = useState(false);
  const routes = activeRoutes(settings);
  const restoring = !draft.deleted && !draft.interfaceId && settings[draft.targetType].deleted;
  const missing = [settings.standard, settings.dynamics].filter(r => r.deleted);
  const empty = !!draft.deleted;
  const selectedButton = React.useRef<HTMLButtonElement>(null);
  const saved = routes.find(item => identifier(item) === identifier(draft));
  useEffect(() => { selectedButton.current?.scrollIntoView?.({ block: 'nearest' }); }, [saved]);
  const dirty = !empty && saved !== draft;
  const disabled = busy || !available || !model.rootPath || !settings.revision;
  const editing = disabled || !!review || removing;
  const accept = (result: UiResult, selected?: string) => {
    if (result.status !== 'OK' || !result.settings) throw Error(resultMessage(result));
    const next = result.settings as unknown as ModelCommunicationSettings;
    setSettings(next); setReview(undefined); setConfirmed(false); setRemoving(false);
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
  const add = (id: string) => {
    const next = newInterface(id, newId());
    const base = next.interfaceName;
    let number = 2;
    while (base && routes.some(row => label(row) === next.interfaceName)) next.interfaceName = base + ' ' + number++;
    select(next);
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
    if (disabled || !dirty || removing || review && !confirmed) return;
    setBusy(true); setError(''); setNotice('');
    try {
      const targetType = draft.targetType;
      const args = { modelId: model.id, targetType,
        configuration: { ...(review?.configuration ?? draft), mode, ...(restoring ? { restoreDefault: true } : {}) },
        expectedRevision: settings.revision };
      if (mode === 'real') {
        if (!review) {
          const checked = await call('communication.review', args);
          if (checked.status !== 'REVIEW_REQUIRED' || typeof checked.bindingMessage !== 'string') throw Error(resultMessage(checked));
          setReview({ targetType, bindingMessage: checked.bindingMessage, configuration: checked.configuration as CommunicationEndpoint, expectedRevision: settings.revision });
          setConfirmed(false);
          return;
        }
      }
      accept(await call('communication.update', { ...args, ...(review && { bindingMessage: review.bindingMessage }) }), identifier(draft));
      setNotice('已保存 ' + label(draft) + (mode === 'real' && !real ? ' · 当前环境未启用对外发送' : ''));
    } catch (reason) { setError(resultMessage(reason as UiResult)); }
    finally { setBusy(false); }
  };
  const envelope = envelopeFor(draft);
  const close = () => { if (comparison) setComparison(undefined); else if (!busy && discard()) onClose(); };
  return <div className="vt-modal-backdrop" onKeyDown={e => { if (e.key === 'Escape') close(); }}>
    <section className="vt-dialog vt-communication-dialog" style={{ width: 'min(820px,100%)' }} role="dialog" aria-modal="true" aria-labelledby="vt-communication-title">
      <header><div><h2 id="vt-communication-title">{comparison ? '对照 VTC' : '通信接口'} · {model.name}</h2></div>
        <button type="button" aria-label="关闭通信设置" disabled={busy} onClick={close}>×</button>
      </header>
      <div className="vt-communication-body">
        {comparison ? <VtcComparison endpoints={comparison} routes={routes}/> : <div className="vt-route-editor">
          <nav aria-label="型号接口">
            <select aria-label="新增接口" className="vt-route-add" disabled={editing} value="" onChange={e => add(e.currentTarget.value)}>
              <option value="" disabled>＋ 新增接口</option>
              {routeTemplates.map(t => <option key={t.id} value={t.id}>{t.name}{t.id.startsWith('VXWORK') ? ' · ' + t.id : ''}</option>)}
            </select>
            <div className="vt-route-list">
            {routes.map(value => <button type="button" key={identifier(value)} disabled={editing} onClick={() => select(value)}
              ref={saved === value ? selectedButton : undefined} aria-pressed={saved === value} title={label(value) + ' · ' + value.host + ' · ' + value.port}>
              <span>{label(value)}</span><small>{value.enabled ? '' : '停用 · '}{value.host} · {value.port}</small>
            </button>)}
            {missing.map(r => <button key={'restore-' + r.targetType} disabled={editing} className="vt-restore-route"
              onClick={() => select({ ...defaults()[r.targetType], enabled: false })}>恢复{label(r)}</button>)}
            </div>
          </nav>
          <div>
            {empty ? <p className="vt-form-help">暂无接口，请从左侧新增或恢复。</p> :
            <fieldset className="vt-route-fields" disabled={editing}>
              {restoring && <p className="vt-form-help">恢复后，原来引用此默认接口的指令会重新关联。</p>}
              <div className="vt-comm-grid">
                <label>接口名称<input value={draft.interfaceName ?? label(draft)} maxLength={48} placeholder="例如 主控 A"
                  onChange={e => patch({ interfaceName: e.target.value })}/></label>
                <label>指令类型<select value={draft.targetType} disabled={!!saved || !!draft.completeDatagramOnly || !!restoring} onChange={e => {
                  const kind = e.target.value as CommunicationTarget;
                  setDraft({ ...defaults()[kind], interfaceId: draft.interfaceId, interfaceName: draft.interfaceName,
                    host: draft.host, port: draft.port, mode: draft.mode, enabled: draft.enabled });
                }}><option value="standard">标准</option><option value="dynamics">动力学</option></select></label>
                <label>目标 IP<input value={draft.host} spellCheck={false} onChange={e => patch({ host: e.target.value.trim() })}/></label>
                <label>UDP 端口<input type="number" min={1} max={65535} value={draft.port || ''} placeholder="1 – 65535" onChange={e => patch({ port: Number(e.target.value) })}/></label>
                <label>外层封装<select value={envelope} disabled={draft.targetType === 'dynamics' || !!draft.completeDatagramOnly} onChange={e => {
                  const layout = e.target.value as keyof typeof envelopeNames;
                  if (layout === 'complete') return;
                  patch(layout === 'raw' ? { wrapStandard: false } : { wrapStandard: true, standardEnvelope: layout });
                }}>{Object.entries(envelopeNames).filter(([id]) => draft.completeDatagramOnly
                  ? id === 'complete' : draft.targetType === 'dynamics' ? id === 'raw' : id !== 'complete').map(([key, name]) => <option key={key} value={key}>{draft.targetType === 'dynamics' ? '直发（无主控动力学封装）' : name}</option>)}</select></label>
                <label className="vt-checkbox"><input type="checkbox" checked={draft.enabled} onChange={e => patch({ enabled: e.target.checked })}/>启用接口</label>
                {envelope === 'eb65' && <>
                  <label>前缀编码<select value={draft.standardPrefixEncoding} onChange={e => patch({ standardPrefixEncoding: e.target.value as 'hex' | 'ascii' })}><option value="hex">HEX</option><option value="ascii">ASCII</option></select></label>
                  <label>前缀<input value={draft.standardPrefix ?? ''} onChange={e => patch({ standardPrefix: e.target.value })}/></label>
                </>}
              </div>
              <div className="vt-comm-save">
                {saved && <button type="button" className="vt-remove-route" onClick={() => setRemoving(true)}>删除接口</button>}
                {dirty && <button type="button" onClick={() => { setDraft(saved ?? routes[0] ?? settings.standard); setError(''); }}>取消修改</button>}
              </div>
              {draft.completeDatagramOnly && <p className="vt-form-help">请选择已完成主控封装的完整报文 BIN。此接口不生成原主控封装。</p>}
            </fieldset>}
            {removing && saved && <div className="vt-comm-review" role="alert">
              <p>删除「{label(saved)}」？引用它的待发项和细则将无法继续使用此接口。</p>
              <div className="vt-comm-actions">
                <button disabled={busy} onClick={() => setRemoving(false)}>取消</button>
                <button className="vt-remove-route" disabled={busy} onClick={() => void remove()}>确认删除</button>
              </div>
            </div>}
            {review && <section className="vt-comm-review" aria-label="目标接口设置审核">
              <h3>核对目标接口 · {label(review.configuration)}</h3>
              <p>{review.configuration.enabled ? '启用' : '停用'} · {review.configuration.host} · UDP {review.configuration.port}</p>
              <p><EnvelopeSummary endpoint={review.configuration}/></p>
              <label className="vt-checkbox"><input type="checkbox" checked={confirmed} onChange={e => setConfirmed(e.target.checked)}/>已核对目标、端口及封装</label>
            </section>}
          </div>
        </div>}
        {!model.rootPath ? <p className="vt-form-error">请先设置型号主目录。</p> :
          !busy && !available && !error && <p className="vt-form-error">遥控运行服务未就绪，暂时无法保存。</p>}
        {error && <p className="vt-form-error" role="alert">{error}</p>}
      </div>
      <footer className="vt-comm-footer">
        {comparison ? <><span>按指令类型、地址和端口对照，未修改配置。</span><button onClick={close}>返回</button></> :
        <><button type="button" disabled={busy || !!review || removing} onClick={() => void compare()}>对照 VTC…</button>
        <span role="status">{busy ? '正在处理…' : notice || (mode === 'real' && !real ? '当前环境可保存配置，未启用对外发送' : '')}</span>
        <div className="vt-comm-actions">
          <button type="button" disabled={busy} onClick={review ? () => setReview(undefined) : close}>{review ? '返回' : '关闭'}</button>
          <button type="button" className="vt-primary" disabled={disabled || removing || !dirty || !!review && !confirmed} onClick={() => void save()}>
            {review ? '确认保存' : mode === 'real' ? '核对并保存…' : '保存'}
          </button>
        </div></>}
      </footer>
    </section>
  </div>;
}
