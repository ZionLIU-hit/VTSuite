import { compatibleProfile, splitSettings, type SplitCatalog, type SplitEndpoint, type EnvelopeProfile } from '../../vtsuite-library/src/catalog/split-settings.js';
import { applySelection, planCatalogImport, reviewCatalog, saveCatalog, type ImportPreview } from './split-editor.js';
import { prefixAction, presetLabels, spacedHex } from './control-labels.js';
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
  sunwise_control: '主控 EB90',
  dms_eb90: 'DMS 注入 · EB90',
} as const;
const envelopeFor = (endpoint: EnvelopeProfile) =>
  endpoint.completeDatagramOnly ? 'complete' : endpoint.wrapStandard ? endpoint.standardEnvelope ?? 'eb65' : 'raw';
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
function currentPreset(draft: EnvelopeProfile): Preset {
  const key = controlProfileKey({ ...draft, controlNode: 'VXWORKBB' });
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

export function CommunicationSettingsDialog(props: CommunicationSettingsDialogProps) {
  return <InterfaceEditor key={props.model.id} {...props}/>;
}

type Kind = 'endpoints' | 'envelopes';
const kindName = { endpoints: '接口', envelopes: '封装' };
const nodeTitles = { VXWORK: '前置站 VX', VXWORKB: '综1模拟器', VXWORKBB: '系统管理单元', VXWORKC: '高通模拟器' };
const isDefault = (id: string) => id === 'standard' || id === 'dynamics';
type Layout = keyof typeof envelopeNames;

function createProfile(id: string, name: string, layout: Layout): EnvelopeProfile {
  const identity = { id, name };
  if (layout === 'raw') return { ...identity, wrapStandard: false };
  if (layout === 'complete') return { ...identity, wrapStandard: false, completeDatagramOnly: true };
  return { ...identity, wrapStandard: true, standardEnvelope: layout,
    ...(layout === 'eb65' && { standardPrefixEncoding: 'hex', standardPrefix: 'EB65EB65' }) };
}

function optionLabel(profile: EnvelopeProfile) {
  const name = profile.name || '未命名封装';
  const action = prefixAction(profile);
  return action && !name.includes(action) ? name + '（' + action + '）' : name;
}

function profileSummary(profile: EnvelopeProfile) {
  if (profile.standardEnvelope === 'sunwise_control') {
    const action = prefixAction(profile);
    return profile.name?.includes(action) ? '主控 EB90' : action;
  }
  if (profile.standardEnvelope === 'zlq_eb90') return prefixAction(profile);
  if (profile.standardEnvelope === 'eb65' && profile.wrapStandard)
    return profile.standardPrefixEncoding === 'ascii' ? profile.standardPrefix : spacedHex(profile.standardPrefix);
  return envelopeNames[envelopeFor(profile)];
}

function EndpointFields({ endpoint, catalog, fresh, update, create }: {
    endpoint: SplitEndpoint; catalog: SplitCatalog; fresh: boolean;
    update(item: SplitEndpoint): void; create(): void }) {
  const patch = (fields: Partial<SplitEndpoint>) => {
    const next = { ...endpoint, ...fields };
    if (next.targetType === 'dynamics' || !next.controlNode) delete next.controlNode;
    if (next.id !== next.targetType && isDefault(next.id)) next.id = newId();
    if (!catalog.envelopes.some(p => p.id === next.defaultEnvelopeId && compatibleProfile(next, p)))
      next.defaultEnvelopeId = '';
    update(next);
  };
  const options = catalog.envelopes.filter(profile => compatibleProfile(endpoint, profile));
  const missing = !options.some(p => p.id === endpoint.defaultEnvelopeId);
  const canRestore = fresh && !endpoint.controlNode &&
    !catalog.endpoints.some(p => p.id === endpoint.targetType && p.id !== endpoint.id);
  return <div className="vt-comm-grid">
    <label>接口名称<input maxLength={48} value={endpoint.name} placeholder="输入接口名称"
      onChange={e => patch({ name: e.target.value })}/></label>
    <label>指令类型<select value={endpoint.targetType} disabled={!fresh} onChange={e => patch({ targetType: e.target.value as CommunicationTarget })}>
      <option value="standard">标准</option><option value="dynamics">动力学</option>
    </select></label>
    <label>目标 IP<input value={endpoint.host} placeholder="输入 IP 地址" spellCheck={false}
      onChange={e => patch({ host: e.target.value.trim(), mode: modeForTarget(e.target.value.trim()) })}/></label>
    <label>UDP 端口<input type="number" min={1} max={65535} value={endpoint.port || ''} placeholder="1 – 65535"
      onChange={e => patch({ port: Number(e.target.value) })}/></label>
    {endpoint.targetType === 'standard' && <label>主控终端<select value={endpoint.controlNode ?? ''} disabled={isDefault(endpoint.id)}
      onChange={e => patch({ controlNode: (e.target.value || undefined) as ControlNode | undefined })}>
      <option value="">无</option>
      {nodes.map(n => <option key={n} value={n}>{nodeTitles[n]} · {n}</option>)}
    </select></label>}
    <label>默认封装<select value={missing ? '' : endpoint.defaultEnvelopeId} onChange={e => patch({ defaultEnvelopeId: e.target.value })}>
      <option value="" disabled>{options.length ? '请选择封装' : '暂无兼容封装'}</option>
      {options.map(p => <option key={p.id} value={p.id}>{optionLabel(p)}</option>)}
    </select></label>
    <label className="vt-checkbox"><input type="checkbox" checked={endpoint.enabled} onChange={e => patch({ enabled: e.target.checked })}/>
      启用接口{endpoint.host && (endpoint.mode === 'real' ? ' · 真实设备' : ' · 仿真')}</label>
    {canRestore && <label className="vt-checkbox"><input type="checkbox" checked={isDefault(endpoint.id)}
      onChange={e => patch({ id: e.target.checked ? endpoint.targetType : newId() })}/>
      恢复默认{endpoint.targetType === 'standard' ? '标准' : '动力学'}接口</label>}
    {!options.length && <button className="vt-route-create" onClick={create}>＋ 新增兼容封装</button>}
  </div>;
}

function EnvelopeFields({ profile, update }: { profile: EnvelopeProfile; update(item: EnvelopeProfile): void }) {
  const applyLayout = (next: EnvelopeProfile) => {
    // Generated names must follow the actual bytes even after a manual edit.
    // Hand-entered names are retained when switching the layout.
    const presetNames = Object.values(presetLabels).map(label => label.split('（')[0]);
    const canRename = !profile.name || [
      ...presetNames, ...Object.values(presetLabels), '闭环注入', 'B 令原码', '指令自带地址（不补前缀）',
      '闭环注入（旧 ZLQ）', 'DMS 注入', '标准前缀', '自定义主控', '完整报文直发', '直发',
    ].includes(profile.name);
    if (canRename) {
      const prefix = spacedHex(next.controlPrefixHex);
      const key = (Object.keys(presets) as (keyof typeof presets)[]).find(k => spacedHex(presets[k].controlPrefixHex) === prefix);
      const names: Record<Layout, string> = {
        raw:'直发', complete:'完整报文直发', eb65:'标准前缀',
        zlq_eb90:'闭环注入（旧 ZLQ）', dms_eb90:'DMS 注入',
        sunwise_control:key ? presetLabels[key].split('（')[0] :
          next.controlPrefixHex || next.controlSuffixHex || next.controlDefaults ? '自定义主控' : '指令自带地址（不补前缀）',
      };
      next.name = names[envelopeFor(next)];
    }
    update(next);
  };
  const patch = (fields: Partial<EnvelopeProfile>) => {
    const next = { ...profile, ...fields };
    if ('controlPrefixHex' in fields || 'controlSuffixHex' in fields) applyLayout(next);
    else update(next);
  };
  const layout = envelopeFor(profile);
  const preset = currentPreset(profile);
  const changePreset = (key: Preset) => {
    const base = createProfile(profile.id, profile.name, 'sunwise_control');
    if (key === 'custom') return applyLayout(base);
    const { controlNode, ...fields } = presets[key];
    applyLayout({ ...base, ...fields });
  };
  const split = profile.controlSplit994 ?? profile.controlDefaults?.split_994;
  return <>
    <div className="vt-comm-grid">
      <label>封装名称<input value={profile.name} maxLength={48} placeholder="输入封装名称"
        onChange={e => patch({ name: e.target.value })}/></label>
      <label>封装格式<select value={layout} onChange={e => applyLayout(createProfile(profile.id, profile.name, e.target.value as Layout))}>
        {Object.entries(envelopeNames).map(([key, title]) => <option key={key} value={key}>{title}</option>)}
      </select></label>
      {layout === 'sunwise_control' && <>
        <label>原码用途与前缀<select value={preset} onChange={e => changePreset(e.target.value as Preset)}>
          <option value="custom">不补前缀 / 自定义</option>
          {Object.entries(presetLabels).map(([key, title]) => <option key={key} value={key}>{title}</option>)}
        </select></label>
        <label>分帧方式<select value={split === undefined ? 'legacy' : split ? 'split' : 'single'} onChange={e => {
          const { controlSplit994, ...next } = profile;
          if (next.controlDefaults) {
            const { split_994, ...ids } = next.controlDefaults;
            next.controlDefaults = ids;
          }
          update(e.target.value === 'legacy' ? next : { ...next, controlSplit994: e.target.value === 'split' });
        }}>
          <option value="legacy" disabled={!!profile.controlDefaults}>沿用指令设置</option>
          <option value="split">按 994 字节分帧</option><option value="single">不分帧</option>
        </select></label>
        {controlHexKeys.map(key => <label key={key}>{key === 'controlPrefixHex' ? '原码前补入' : '原码后追加'}（HEX）
          <input className="vt-control-hex" placeholder="可选，最多 256 字节" spellCheck={false}
            value={profile[key] ?? ''} onChange={e => patch({ [key]: e.target.value })}/>
        </label>)}
        <label className="vt-checkbox"><input type="checkbox" checked={!!profile.controlDefaults}
          onChange={e => {
            if (e.target.checked) patch({ controlDefaults: { function_id: NaN, interface_id: NaN, unit_id: NaN },
              controlSplit994: split ?? false });
            else {
              const { controlDefaults, ...next } = profile;
              update(split === undefined ? next : { ...next, controlSplit994: split });
            }
          }}/>封装默认参数</label>
      </>}
      {layout === 'eb65' && <>
        <label>前缀编码<select value={profile.standardPrefixEncoding ?? 'hex'} onChange={e => patch({ standardPrefixEncoding: e.target.value as 'hex' | 'ascii' })}>
          <option value="hex">HEX</option><option value="ascii">ASCII</option>
        </select></label>
        <label>前缀<input value={profile.standardPrefix ?? ''} onChange={e => patch({ standardPrefix: e.target.value })}/></label>
      </>}
    </div>
    {layout === 'sunwise_control' && profile.controlDefaults && <div className="vt-comm-grid vt-comm-defaults">
      {([['function_id','功能号',65535], ['interface_id','接口号',65535], ['unit_id','部件号',255]] as const).map(([key,name,max]) => {
        const current = profile.controlDefaults![key];
        return <label key={key}>{name}<input type="number" min={0} max={max} placeholder={'0 – ' + max}
          value={Number.isFinite(current) ? current : ''} required
          onChange={e => patch({ controlDefaults: { ...profile.controlDefaults!, [key]: e.target.valueAsNumber } })}/></label>;
      })}
    </div>}
  </>;
}
function ImportRows({ plan, selected, select }: {
    plan: ImportPreview; selected: Set<string>; select(ids: Set<string>): void }) {
  const toggle = (kind: Kind, id: string) => {
    const next = new Set(selected);
    if (next.delete(kind + id)) {
      if (kind === 'envelopes') {
        for (const item of plan.endpoints) if (item.defaultEnvelopeId === id) next.delete('endpoints' + item.id);
      }
    } else {
      next.add(kind + id);
      const defaultId = plan.endpoints.find(item => item.id === id)?.defaultEnvelopeId;
      if (kind === 'endpoints' && defaultId && plan.envelopes.some(item => item.id === defaultId)) next.add('envelopes' + defaultId);
    }
    select(next);
  };
  return <div className="vt-split-import">
    {(['endpoints','envelopes'] as const).map(kind => {
      const items = plan[kind];
      if (!items.length) return null;
      return <section key={kind}><strong>新增{kindName[kind]} · {items.length}</strong>
        {items.map(item => <label className="vt-checkbox" key={item.id}>
          <input type="checkbox" checked={selected.has(kind + item.id)} onChange={() => toggle(kind, item.id)}/>
          <span>{item.name}</span>
          <code>{'host' in item ? item.host + ':' + item.port : profileSummary(item)}</code>
          {'host' in item && <span>{item.mode === 'real' ? '真实设备' : '仿真'}{!item.enabled && ' · 停用'}</span>}
        </label>)}
      </section>;
    })}
    {plan.messages.map((text, i) => <p key={i}>{text}</p>)}
    {!plan.endpoints.length && !plan.envelopes.length && <strong>没有可新增的接口或封装</strong>}
  </div>;
}

// The binding text is returned unchanged. Extract labels only for the human summary.
function ReviewTargets({ approvals }: { approvals: string[] }) {
  return <div className="vt-comm-review" role="alert">
    <strong>确认真实设备配置</strong>
    <p>保存将更新以下接口和封装，当前不会发令。</p>
    {approvals.map((item, i) => {
      try {
        const { configuration } = JSON.parse(item);
        if (configuration?.host && configuration?.port)
          return <div key={i}>{configuration.interfaceName || kindName.endpoints} · {configuration.host}:{configuration.port}
            {' · '}{configuration.enabled ? '启用' : '停用'} · {profileSummary(configuration)}</div>;
      } catch { /* A runtime may return a plain-text description. */ }
      return <div key={i}>{item}</div>;
    })}
  </div>;
}

type Review = Awaited<ReturnType<typeof reviewCatalog>>;

function InterfaceEditor({ model, call, onClose, onChanged }: CommunicationSettingsDialogProps) {
  const [revision, setRevision] = useState('');
  const [base, setBase] = useState<SplitCatalog>({ endpoints: [], envelopes: [] });
  const [catalog, setCatalog] = useState(base);
  const [kind, setKind] = useState<Kind>('endpoints');
  const [ids, setIds] = useState({ endpoints: '', envelopes: '' });
  const [migrating, setMigrating] = useState(false);
  const [available, setAvailable] = useState(false);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [removing, setRemoving] = useState(false);
  const [review, setReview] = useState<Review>();
  const [plan, setPlan] = useState<ImportPreview>();
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const fileInput = React.useRef<HTMLInputElement>(null);
  const selectedButton = React.useRef<HTMLButtonElement>(null);
  const dirty = JSON.stringify(catalog) !== JSON.stringify(base);
  const items = catalog[kind];
  const current = items.find(item => item.id === ids[kind]) ?? items[0];
  const title = kindName[kind];
  const disabled = busy || !available || !model.rootPath || !revision;
  const editing = disabled || removing || !!plan || !!review;
  const fresh = current && !base[kind].some(item => item.id === current.id);
  const reset = () => { setError(''); setNotice(''); };
  const select = (tab: Kind, id?: string) => {
    reset(); setKind(tab);
    if (id) setIds(old => ({ ...old, [tab]: id }));
  };
  const change = (next: SplitCatalog) => { setCatalog(next); reset(); };
  const accept = (result: UiResult) => {
    if (result.status !== 'OK' || !result.settings) throw Error(resultMessage(result));
    const settings = result.settings as ModelCommunicationSettings;
    const next = splitSettings(settings);
    setMigrating(!!settings.routes?.length && !settings.split);
    setCatalog(next); setBase(next); setRevision(settings.revision);
    if (result.runtimeAvailable !== undefined) setAvailable(result.runtimeAvailable === true);
    onChanged?.(settings);
  };
  useEffect(() => { selectedButton.current?.scrollIntoView?.({ block: 'nearest' }); }, [current?.id, kind, plan, review]);
  useEffect(() => {
    let active = true;
    call('communication.get', { modelId: model.id }).then(result => {
      if (active) accept(result);
    }).catch(reason => { if (active) setError(resultMessage(reason)); }).finally(() => { if (active) setBusy(false); });
    return () => { active = false; };
  }, [model.id]);

  const createEnvelope = (forEndpoint?: SplitEndpoint) => {
    const layout = forEndpoint?.targetType === 'dynamics' ? 'raw' : forEndpoint && !forEndpoint.controlNode ? 'eb65' : 'sunwise_control';
    const item = createProfile(newId(), '', layout);
    change({ endpoints: forEndpoint ? catalog.endpoints.map(e => e === forEndpoint ? { ...e, defaultEnvelopeId: item.id } : e)
      : catalog.endpoints, envelopes: [...catalog.envelopes, item] });
    select('envelopes', item.id);
  };
  const add = () => {
    if (kind === 'envelopes') return createEnvelope();
    const endpoint: SplitEndpoint = { id: newId(), name: '', targetType: 'standard', host: '', port: 0, enabled: false, mode: 'simulation', defaultEnvelopeId: '' };
    change({ ...catalog, endpoints: [...catalog.endpoints, endpoint] });
    select('endpoints', endpoint.id);
  };
  const remove = () => {
    if (!current || disabled) return;
    if (kind === 'envelopes') {
      const inUse = catalog.endpoints.filter(item => item.defaultEnvelopeId === current.id);
      if (inUse.length) {
        setRemoving(false);
        setError('请先更换以下接口的默认封装：' + inUse.map(item => item.name || '未命名接口').join('、'));
        return;
      }
      change({ ...catalog, envelopes: catalog.envelopes.filter(item => item.id !== current.id) });
    } else change({ ...catalog, endpoints: catalog.endpoints.filter(item => item.id !== current.id) });
    setRemoving(false);
  };
  const loadFile = async (file: File) => {
    if (editing) return;
    reset(); setBusy(true);
    try {
      if (file.size > 1024 * 1024) throw Error('接口文件大小不能超过 1 MB。');
      const next = planCatalogImport(await file.text(), catalog);
      setPlan(next);
      setSelected(new Set([...next.endpoints.map(item => 'endpoints' + item.id), ...next.envelopes.map(item => 'envelopes' + item.id)]));
    } catch (e) { setError(resultMessage(e as UiResult)); }
    finally { setBusy(false); }
  };
  const apply = () => {
    if (!plan || disabled || !selected.size) return;
    try {
      change(applySelection(catalog, plan, selected));
      const item = plan.endpoints.find(e => selected.has('endpoints' + e.id));
      if (item) select('endpoints', item.id);
      else select('envelopes', plan.envelopes.find(e => selected.has('envelopes' + e.id))?.id);
      setPlan(undefined);
      setNotice('已加入草稿，请保存');
    } catch (e) { setError(resultMessage(e as UiResult)); }
  };
  const save = async () => {
    if (disabled || !(dirty || migrating) || removing || plan) return;
    reset(); setBusy(true);
    try {
      const checked = review ?? await reviewCatalog(call, model.id, catalog, revision);
      if (!review && checked.approvals.length) { setReview(checked); return; }
      setReview(undefined);
      accept(await saveCatalog(call, checked));
      setNotice('已保存接口和封装');
    } catch (e) { setError(resultMessage(e as UiResult)); }
    finally { setBusy(false); }
  };
  const back = () => { reset(); setPlan(undefined); setReview(undefined); setRemoving(false); };
  const close = () => {
    if (busy) return;
    if (plan || removing || review) return back();
    if (!dirty || window.confirm('放弃未保存的接口和封装修改？')) onClose();
  };
  return <div className="vt-modal-backdrop" onKeyDown={e => {
    if (e.key === 'Escape') { e.stopPropagation(); close(); }
  }}>
    <section className="vt-dialog vt-communication-dialog" role="dialog" aria-modal="true" aria-labelledby="vt-communication-title">
      <header>
        <h2 id="vt-communication-title">接口与封装 · {model.name}{dirty && ' *'}</h2>
        <button type="button" aria-label="关闭通信设置" disabled={busy} onClick={close}>×</button>
      </header>
      <div className="vt-communication-body">
        {review ? <ReviewTargets approvals={review.approvals}/> : plan ?
          <ImportRows plan={plan} selected={selected} select={setSelected}/> : <>
          <div className="vt-split-toolbar">
            <div role="group" aria-label="配置类别">
              {(['endpoints', 'envelopes'] as const).map(tab => <button key={tab} type="button"
                aria-pressed={kind === tab} disabled={busy || removing} onClick={() => select(tab)}>
                {kindName[tab]} <small>{catalog[tab].length}</small></button>)}
            </div>
            <input type="file" ref={fileInput} accept=".json" hidden onChange={event => {
              const file = event.target.files?.[0];
              event.target.value = '';
              if (file) void loadFile(file);
            }}/>
            <button type="button" disabled={editing} onClick={() => fileInput.current?.click()}>导入配置…</button>
          </div>
          <div className="vt-route-editor">
            <nav aria-label={'型号' + title}>
              <button type="button" className="vt-route-add" disabled={editing} onClick={add}>＋ 新增{title}</button>
              <div className="vt-route-list">
                {items.map(item => {
                  const description = 'host' in item ? (item.enabled ? '' : '停用 · ') +
                    (item.host && item.port ? item.host + ':' + item.port : '未设置地址') : profileSummary(item);
                  return <button type="button" key={item.id} disabled={busy || removing} onClick={() => select(kind, item.id)}
                    ref={item === current ? selectedButton : undefined} aria-pressed={item === current} title={item.name + ' · ' + description}>
                    <span>{item.name || '未命名' + title}</span><small>{description}</small>
                  </button>;
                })}
              </div>
            </nav>
            {!current ? <p className="vt-form-help">暂无{title}，请新增或导入配置。</p> : removing ?
              <div className="vt-comm-review" role="alert">
                <p>删除{title}「{current.name || '未命名'}」？保存后，已引用它的指令、待发项或细则可能无法使用。</p>
                <div className="vt-comm-actions">
                  <button disabled={busy} onClick={back}>取消</button>
                  <button className="vt-remove-route" disabled={busy} onClick={remove}>确认删除</button>
                </div>
              </div> :
              <fieldset className="vt-route-fields" disabled={editing}>
                {'host' in current ?
                  <EndpointFields endpoint={current} catalog={catalog} fresh={fresh} create={() => createEnvelope(current)}
                    update={next => {
                      change({ ...catalog, endpoints: catalog.endpoints.map(item => item === current ? next : item) });
                      if (next.id !== current.id) select('endpoints', next.id);
                    }}/> :
                  <EnvelopeFields profile={current} update={next =>
                    change({ ...catalog, envelopes: catalog.envelopes.map(item => item === current ? next : item) })}/>}
              </fieldset>}
          </div>
        </>}
        {!model.rootPath ? <p className="vt-form-error">请先设置型号主目录。</p> :
          !busy && !available && !error && <p className="vt-form-error">遥控运行服务未就绪，暂时无法保存。</p>}
        {error && <p className="vt-form-error" role="alert">{error}</p>}
      </div>
      <footer className="vt-comm-footer">
        {current && !removing && !plan && !review && <button type="button" className="vt-remove-route" disabled={disabled}
          onClick={() => { reset(); setRemoving(true); }}>删除{title}</button>}
        <span role="status">{busy ? '正在处理…' : notice || (dirty ? '有未保存修改' : '')}</span>
        <div className="vt-comm-actions">
          {plan ? <>
            <button type="button" disabled={busy} onClick={back}>返回</button>
            <button type="button" className="vt-primary" disabled={disabled || !selected.size}
              onClick={apply}>加入草稿（{selected.size}）</button>
          </> : !removing && <>
            <button type="button" disabled={busy} onClick={close}>{review ? '返回修改' : '关闭'}</button>
            <button type="button" className="vt-primary" disabled={disabled || !(dirty || migrating)}
              onClick={() => void save()}>{review ? '确认保存' : migrating ? '保存为分离配置' : '保存'}</button>
          </>}
        </div>
      </footer>
    </section>
  </div>;
}
