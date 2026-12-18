import { controlRouteLabel, prefixAction, presetLabels } from './control-labels.js';
import { controlHex, controlHexKeys, controlImportLimit, controlProfileKey, validControlDefaults } from '../../vtsuite-library/src/catalog/control-envelope.js';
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
  zlq_eb90: '闭环注入（补 00 11 04）· ZLQ EB90',
  sunwise_control: '主控 EB90（下方选前缀）',
  dms_eb90: 'DMS 注入 · EB90',
} as const;
const envelopeFor = (endpoint: CommunicationEndpoint) =>
  endpoint.completeDatagramOnly ? 'complete' : endpoint.targetType === 'standard' && endpoint.wrapStandard ? endpoint.standardEnvelope ?? 'eb65' : 'raw';
const resultMessage = (result: UiResult) => String(result.message ?? result.status ?? '接口操作失败。');


type Draft = CommunicationEndpoint & Partial<Pick<CommunicationRoute, 'interfaceId' | 'interfaceName'>>;
const label = (value: Draft) => value.interfaceName || (value.targetType === 'standard' ? '标准接口' : '动力学接口');
const nodes: readonly ControlNode[] = ['VXWORK', 'VXWORKB', 'VXWORKC', 'VXWORKBB'];
function changeEnvelope(draft: Draft, layout: keyof typeof envelopeNames): Draft {
  const { completeDatagramOnly, controlNode, controlDefaults, controlSplit994, controlPrefixHex, controlSuffixHex, ...base } = draft;
  if (layout === 'complete') return { ...base, completeDatagramOnly: true, wrapStandard: false, standardEnvelope: 'eb65' };
  if (layout === 'sunwise_control')
    return { ...base, wrapStandard: true, standardEnvelope: layout, controlSplit994: true, ...(controlNode && { controlNode }) };
  return { ...base, wrapStandard: layout !== 'raw', standardEnvelope: layout === 'raw' ? 'eb65' : layout };
}

const closedLoop = {
  controlNode: 'VXWORKBB', controlSplit994: false, controlPrefixHex: '001104',
  controlDefaults: { function_id: 5459, interface_id: 32, unit_id: 0 },
} as const;

const presets = {
  closedLoop, bCommand: { ...closedLoop, controlPrefixHex: '001101' },
  dustMotor: { ...closedLoop, controlPrefixHex: '000301' },
};
type Preset = keyof typeof presets | 'custom';
function currentPreset(draft: Draft): Preset {
  const key = controlProfileKey(draft);
  return (Object.keys(presets) as (keyof typeof presets)[]).find(k => controlProfileKey(presets[k]) === key) ?? 'custom';
}

export function controlPreset(draft: Draft, preset: Preset): Draft {
  const base = changeEnvelope(draft, 'sunwise_control');
  return preset === 'custom' ? base : { ...base, ...presets[preset] };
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
async function prepareInterface(call: CommunicationSettingsCall, modelId: string,
    draft: Draft, expectedRevision: string, restoring: boolean) {
  const mode = modeForTarget(draft.host);
  if (draft.standardEnvelope === 'sunwise_control') {
    draft = { ...draft };
    for (const key of controlHexKeys) {
      if (!(key in draft)) continue;
      const hex = controlHex(draft[key], key);
      if (hex) draft[key] = hex;
      else delete draft[key];
    }
  }
  const args = { modelId, targetType: draft.targetType, expectedRevision,
    configuration: { ...draft, mode, ...(restoring ? { restoreDefault: true } : {}) } };
  if (mode !== 'real') return { ...args, bindingMessage: undefined };
  const checked = await call('communication.review', args);
  if (checked.status !== 'REVIEW_REQUIRED' || typeof checked.bindingMessage !== 'string' || !checked.bindingMessage)
    throw Error(resultMessage(checked));
  return { ...args, bindingMessage: checked.bindingMessage };
}

export async function saveInterface(call: CommunicationSettingsCall, modelId: string,
    draft: Draft, expectedRevision: string, restoring: boolean) {
  return call('communication.update', await prepareInterface(call, modelId, draft, expectedRevision, restoring));
}

type ControlImport = { route: CommunicationRoute; status: string; selected: boolean };
function readProfile(value: unknown): CommunicationRoute {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('主控接口配置无效。');
  const data = value as Record<string, unknown>;
  const allowed = ['interfaceName', 'controlNode', 'host', 'port', 'mode', 'enabled', 'controlSplit994', 'controlDefaults', ...controlHexKeys];
  const unknown = Object.keys(data).find(key => !allowed.includes(key));
  if (unknown !== undefined) throw Error('未知主控接口字段：' + unknown);
  const { interfaceName, controlNode, host, port, mode, enabled = true, controlSplit994, controlDefaults } = data;
  if (typeof interfaceName !== 'string' || !interfaceName.trim() || interfaceName.trim().length > 48 || /[\x00-\x1f\x7f]/.test(interfaceName))
    throw Error('主控接口名称须为 1 至 48 个字符。');
  if (!nodes.includes(controlNode as ControlNode)) throw Error('未知主控终端：' + controlNode);
  if (typeof host !== 'string' || !host.trim() || typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535)
    throw Error(interfaceName + ' 的 IP 或端口无效。');
  const targetMode = modeForTarget(host.trim());
  if ((mode !== undefined && mode !== targetMode) || typeof enabled !== 'boolean')
    throw Error(interfaceName + ' 的模式与目标不符，或启用状态无效。');
  const route: CommunicationRoute = {
    interfaceId: newId(), interfaceName: interfaceName.trim(), targetType: 'standard',
    host: host.trim(), port, mode: targetMode, enabled, standardEnvelope: 'sunwise_control',
    controlNode: controlNode as ControlNode, wrapStandard: true,
  };
  if (controlSplit994 !== undefined) {
    if (typeof controlSplit994 !== 'boolean') throw Error(interfaceName + ' 的分帧设置无效。');
    route.controlSplit994 = controlSplit994;
  }
  if (controlDefaults !== undefined) {
    if (!validControlDefaults(controlDefaults) || controlSplit994 === undefined ||
        Object.keys(controlDefaults).some(k => !['function_id', 'interface_id', 'unit_id'].includes(k)))
      throw Error(interfaceName + ' 须明确分帧设置、功能号、接口号和部件号。');
    route.controlDefaults = controlDefaults;
  }
  for (const key of controlHexKeys) {
    if (!(key in data)) continue;
    const hex = controlHex(data[key], key);
    if (hex) route[key] = hex;
  }
  return route;
}

export function planControlImport(text: string, settings: ModelCommunicationSettings): ControlImport[] {
  let document;
  try { document = JSON.parse(text.replace(/^\uFEFF/, '')); }
  catch { throw Error('接口文件不是有效的 JSON。'); }
  const endpoints = document?.legacy_main_control_endpoints;
  const names = new Set(activeRoutes(settings).map(r => label(r).trim().toLowerCase()));
  let routes: CommunicationRoute[];
  if (document?.controlRoutes !== undefined) {
    if (document.schemaVersion !== 1 || endpoints !== undefined || !Array.isArray(document.controlRoutes)
        || !document.controlRoutes.length || document.controlRoutes.length > controlImportLimit)
      throw Error('主控接口版本或数量无效。');
    routes = document.controlRoutes.map(readProfile);
  } else {
    if (!endpoints || typeof endpoints !== 'object' || Array.isArray(endpoints) || !Object.keys(endpoints).length)
      throw Error('未找到主控接口，请选择接口配置文件。');
    routes = Object.entries(endpoints).map(([node, value]) => {
      if (!nodes.includes(node as ControlNode) || !value || typeof value !== 'object') throw Error('未知主控终端：' + node);
      const { name, host, port, split_994, controlSplit994 } = value as Record<string, unknown>;
      const split = controlSplit994 === undefined ? split_994 : controlSplit994;
      const base = (typeof name === 'string' && name.trim() || node).slice(0, 44);
      let interfaceName = base;
      for (let n = 2; names.has(interfaceName.toLowerCase()); n++) interfaceName = base + ' ' + n;
      names.add(interfaceName.toLowerCase());
      return readProfile({ interfaceName, host, port, controlNode: node, controlSplit994: split === undefined ? true : split });
    });
  }
  const seen = new Set<string>(), labels = new Set<string>();
  return routes.map(route => {
    const key = controlProfileKey(route), name = route.interfaceName.toLowerCase();
    if (seen.has(key) || labels.has(name)) throw Error('文件中有重复的接口名称或封装规则：' + route.interfaceName);
    seen.add(key); labels.add(name);
    const prior = settings.routes?.find(r => controlProfileKey(r) === key);
    const status = prior ? !prior.enabled ? '已停用' :
      prior.host === route.host && prior.port === route.port ? '已存在' : '地址冲突' :
      endpoints === undefined && names.has(name) ? '名称冲突' : '新增';
    if (prior) route.interfaceName = prior.interfaceName;
    return { status, selected: status === '新增', route };
  });
}

export async function importControlRoutes(call: CommunicationSettingsCall, modelId: string,
    rows: ControlImport[], expectedRevision: string) {
  const entries = [];
  for (const { route, selected } of rows) {
    if (!selected) continue;
    const { targetType, configuration, bindingMessage } = await prepareInterface(call, modelId, route, expectedRevision, false);
    entries.push({ targetType, configuration, bindingMessage });
  }
  return call('communication.importControlRoutes', { modelId, entries, expectedRevision });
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
  const [available, setAvailable] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [removing, setRemoving] = useState(false);
  const fileInput = React.useRef<HTMLInputElement>(null);
  const [imports, setImports] = useState<ControlImport[]>([]);
  const importing = imports.length > 0;
  const additions = imports.filter(row => row.selected);
  const routes = activeRoutes(settings);
  const restoring = !draft.deleted && !draft.interfaceId && settings[draft.targetType].deleted;
  const empty = !!draft.deleted;
  const selectedButton = React.useRef<HTMLButtonElement>(null);
  const saved = routes.find(item => identifier(item) === identifier(draft));
  useEffect(() => { selectedButton.current?.scrollIntoView?.({ block: 'nearest' }); }, [saved]);
  const dirty = !empty && saved !== draft;
  const disabled = busy || !available || !model.rootPath || !settings.revision;
  const editing = disabled || removing || importing;
  const accept = (result: UiResult, selected?: string) => {
    if (result.status !== 'OK' || !result.settings) throw Error(resultMessage(result));
    const next = result.settings as unknown as ModelCommunicationSettings;
    setSettings(next); setRemoving(false);
    const choices = activeRoutes(next);
    setDraft(choices.find(r => identifier(r) === selected) ?? choices[0] ?? next.standard);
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
  const loadFile = async (file: File) => {
    if (editing || !discard()) return;
    setError(''); setNotice(''); setBusy(true);
    try {
      if (file.size > 1024 * 1024) throw Error('接口文件大小不能超过 1 MB。');
      const rows = planControlImport(await file.text(), settings);
      setDraft(saved ?? routes[0] ?? settings.standard);
      setImports(rows);
    } catch (e) { setError(resultMessage(e as UiResult)); }
    finally { setBusy(false); }
  };
  const applyImport = async () => {
    if (disabled || !additions.length) return;
    setBusy(true); setError('');
    try {
      accept(await importControlRoutes(call, model.id, imports, settings.revision), additions[0].route.interfaceId);
      setNotice('已导入 ' + additions.length + ' 个主控接口');
      setImports([]);
    } catch (e) { setError(resultMessage(e as UiResult)); }
    finally { setBusy(false); }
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
    if (draft.controlDefaults && !validControlDefaults(draft.controlDefaults)) {
      setError('请填写功能号、接口号（0–65535）和部件号（0–255）。');
      return;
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
            <input type="file" ref={fileInput} accept=".json" hidden onChange={event => {
              const file = event.target.files?.[0];
              event.target.value = '';
              if (file) void loadFile(file);
            }}/>
            <button type="button" className="vt-route-add" disabled={editing} onClick={() => fileInput.current?.click()}>导入主控接口…</button>
            <div className="vt-route-list">
            {routes.map(value => <button type="button" key={identifier(value)} disabled={editing} onClick={() => select(value)}
              ref={saved === value ? selectedButton : undefined} aria-pressed={saved === value} title={controlRouteLabel(label(value), value) + ' · ' + value.host + ' · ' + value.port}>
              <span>{controlRouteLabel(label(value), value)}</span><small>{value.enabled ? '' : '停用 · '}{value.host} · {value.port}</small>
            </button>)}
            </div>
          </nav>
          <div>
            {importing ? <div className="vt-route-import">
              <strong>主控 EB90 接口</strong>
              {imports.map(({ route, selected, status }, i) => <label key={route.interfaceId}>
                <input type="checkbox" checked={selected} disabled={busy || status !== '新增'}
                  onChange={() => setImports(rows => rows.map((row, j) => i === j ? { ...row, selected: !row.selected } : row))}/>
                <span>{controlRouteLabel(route.interfaceName, route)}<small>{route.controlNode} · {route.controlSplit994 === undefined ? '沿用指令分帧' : route.controlSplit994 ? '994 字节分帧' : '不分帧'}</small>
                  {route.controlDefaults && <small>默认参数 {route.controlDefaults.function_id} / {route.controlDefaults.interface_id} / {route.controlDefaults.unit_id}</small>}
                </span>
                <code>{route.host}:{route.port}<small>{route.mode === 'real' ? '真实设备' : '仿真'}{!route.enabled && ' · 停用'}</small></code>
                <small>{status}</small>
              </label>)}
              {imports.some(row => row.status !== '新增') && <p className="vt-form-help">保留已有终端的设置，仅新增勾选项。</p>}
            </div> : empty ? <p className="vt-form-help">暂无接口，请从左侧新增。</p> :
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
                {envelope === 'sunwise_control' && <label>原码用途与前缀<select
                  value={currentPreset(draft)}
                  onChange={e => {
                    setNotice(''); setError('');
                    setDraft(controlPreset(draft, e.target.value as Preset));
                  }}>
                  <option value="custom">{currentPreset(draft) === 'custom' && (draft.controlPrefixHex || draft.controlSuffixHex)
                    ? '自定义 · ' + prefixAction(draft) : '不补前缀 / 自定义'}</option>
                  <option value="closedLoop">{presetLabels.closedLoop}</option>
                  <option value="bCommand">{presetLabels.bCommand}</option>
                  <option value="dustMotor">{presetLabels.dustMotor}</option>
                </select></label>}
                {envelope === 'sunwise_control' && <label>主控终端<select value={draft.controlNode ?? ''} required
                  onChange={e => patch({ controlNode: e.target.value as ControlNode })}>
                  <option value="" disabled>选择终端</option>
                  {nodes.map(node => <option key={node} value={node}>{node}</option>)}
                </select></label>}
                {envelope === 'sunwise_control' && <label>分帧方式<select value={draft.controlSplit994 === undefined ? 'legacy' : draft.controlSplit994 ? 'split' : 'single'}
                  onChange={e => patch({ controlSplit994: e.target.value === 'split' })}>
                  {draft.controlSplit994 === undefined && <option value="legacy" disabled>沿用指令或原有分帧设置</option>}
                  <option value="split">按 994 字节分帧</option><option value="single">不分帧</option>
                </select></label>}
                {envelope === 'sunwise_control' && controlHexKeys.map(key =>
                  <label key={key}>{key === 'controlPrefixHex' ? '原码前补入' : '原码后追加'}（HEX）
                    <input className="vt-control-hex" placeholder="可选，最多 256 字节" spellCheck={false}
                      value={draft[key] ?? ''} onChange={e => patch({ [key]: e.target.value })}/>
                  </label>)}
                <label className="vt-checkbox"><input type="checkbox" checked={draft.enabled} onChange={e => patch({ enabled: e.target.checked })}/>启用接口</label>
                {envelope === 'sunwise_control' && <label className="vt-checkbox"><input type="checkbox" checked={!!draft.controlDefaults}
                  onChange={e => {
                    if (e.target.checked) patch({ controlDefaults: { function_id: NaN, interface_id: NaN, unit_id: NaN,
                      ...(draft.controlSplit994 === undefined && { split_994: false }) } });
                    else {
                      const { controlDefaults, ...data } = draft;
                      setNotice(''); setError(''); setDraft(data);
                    }
                  }}/>
                  接口默认参数</label>}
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
        {saved && !removing && !importing && <button type="button" className="vt-remove-route" disabled={disabled}
          onClick={() => setRemoving(true)}>删除接口</button>}
        <span role="status">{busy ? '正在处理…' : notice}</span>
        <div className="vt-comm-actions">
          {importing ? <>
            <button type="button" disabled={busy} onClick={() => { setImports([]); setError(''); }}>返回</button>
            <button type="button" className="vt-primary" disabled={disabled || !additions.length}
              onClick={() => void applyImport()}>导入 {additions.length} 个接口</button>
          </> : <>
          <button type="button" disabled={busy} onClick={close}>关闭</button>
          <button type="button" className="vt-primary" disabled={disabled || removing || !dirty || envelope === 'sunwise_control' && !draft.controlNode}
            onClick={() => void save()}>保存</button></>}
        </div>
      </footer>
    </section>
  </div>;
}
