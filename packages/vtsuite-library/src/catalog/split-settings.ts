import type { CommunicationEndpoint, ControlNode, ModelCommunicationSettings } from './communication-settings.js';
import { controlHex, controlHexKeys, validControlDefaults } from './control-envelope.js';

export type SplitEndpoint = Pick<CommunicationEndpoint, 'host' | 'port' | 'enabled' | 'mode' | 'controlNode'> &
  { id: string; name: string; defaultEnvelopeId?: string;
    /** Read-only v2 migration input, omitted from new endpoint records. */
    targetType?: CommunicationEndpoint['targetType'] };
export type EnvelopeProfile = Pick<CommunicationEndpoint, 'wrapStandard' | 'standardEnvelope' | 'standardPrefix' |
  'standardPrefixEncoding' | 'completeDatagramOnly' | 'controlSplit994' | 'controlPrefixHex' | 'controlSuffixHex' |
  'controlDefaults'> & { id: string; name: string; endpointIds?: string[] };
export type SplitCatalog = { endpoints: SplitEndpoint[]; envelopes: EnvelopeProfile[] };
export type Pair = { endpointId: string; envelopeId: string; interfaceId: string; aliasIds?: string[]; legacyTarget?: "standard" | "dynamics" };
const nodes: Record<ControlNode, string> = {
  VXWORK: '前置站 VX', VXWORKB: '综1模拟器', VXWORKBB: '系统管理单元', VXWORKC: '高通模拟器',
};
const fail = (message: string): never => { throw Object.assign(Error(message), { status: 'INVALID_INTERFACE' }); };
const address = (r: Pick<SplitEndpoint, 'host'|'port'|'enabled'|'mode'>) => JSON.stringify([r.host, r.port, r.mode, r.enabled]);
const profileKey = (p: EnvelopeProfile) => {
  const d = p.controlDefaults;
  const layout = p.wrapStandard ? p.standardEnvelope ?? 'eb65' : 'raw';
  return JSON.stringify([layout, !!p.completeDatagramOnly, layout === 'eb65' ? [p.standardPrefixEncoding, p.standardPrefix] : null,
    p.endpointIds?.slice().sort(), p.controlPrefixHex, p.controlSuffixHex, p.controlSplit994 ?? d?.split_994, d?.function_id, d?.interface_id, d?.unit_id]);
};
const builtin = (id: string) => id === 'standard' || id === 'dynamics';
export const plainControlName = '主控封装（不补前后缀）';
const generic = (r: Partial<EnvelopeProfile>) => !r.controlPrefixHex && !r.controlSuffixHex && !r.controlDefaults && r.controlSplit994 === undefined;
const profileName = (r: CommunicationEndpoint) =>
  r.completeDatagramOnly ? '完整报文直发' : !r.wrapStandard ? '直发' :
  r.standardEnvelope === 'zlq_eb90' ? '闭环注入（旧 ZLQ）' : r.standardEnvelope === 'dms_eb90' ? 'DMS 注入' :
  r.standardEnvelope !== 'sunwise_control' ? '标准前缀' : generic(r) ? plainControlName :
  r.interfaceName?.split(' · ')[0] || '自定义主控';
function unique(name: string, rows: {name:string}[]) {
  let next = name;
  for (let i = 2; rows.some(r => r.name.toLowerCase() === next.toLowerCase()); i++) next = name.slice(0,42) + ' ' + i;
  return next;
}

export function compatibleProfile(endpoint: SplitEndpoint, profile: EnvelopeProfile) {
  return !profile.endpointIds || profile.endpointIds.includes(endpoint.id);
}

// V2 stored only these pairs. Check its original matrix before projection.
export function compatibleV2(endpoint: SplitEndpoint, profile: EnvelopeProfile) {
  if (endpoint.targetType === 'dynamics') return !profile.wrapStandard && !profile.completeDatagramOnly;
  if (endpoint.controlNode) return profile.standardEnvelope === 'sunwise_control' && !builtin(endpoint.id);
  return profile.standardEnvelope !== 'sunwise_control' && (!builtin(endpoint.id) || !profile.completeDatagramOnly);
}

// Group main-control profiles by node and transport.
// Two aliases for exactly the same pair keep their independent identities.
export function legacyPairs(s: ModelCommunicationSettings) {
  const endpoints: SplitEndpoint[] = [], envelopes: EnvelopeProfile[] = [], pairs: Pair[] = [];
  const rows = [s.standard, s.dynamics, ...s.routes ?? []] as (CommunicationEndpoint & {interfaceId?:string})[];
  for (const row of rows) {
    if (row.deleted) continue;
    const { targetType, host, port, mode, enabled, controlNode, interfaceId, interfaceName, deleted, ...layout } = row;
    const id = interfaceId ?? targetType;
    if (targetType === 'dynamics') {
      delete layout.standardPrefix;
      delete layout.standardPrefixEncoding;
      delete layout.standardEnvelope;
    }
    const p = { ...layout, ...(targetType === 'dynamics' && {wrapStandard:false}), id: builtin(id) ? 'default-' + id : id, name: unique(profileName(row), envelopes) };
    let profile = envelopes.find(item => profileKey(item) === profileKey(p));
    if (!profile) { profile = p; envelopes.push(p); }
    const envelopeId = profile.id;
    let endpoint = controlNode && endpoints.find(item => item.controlNode === controlNode && address(item) === address(row) &&
      !pairs.some(pair => pair.endpointId === item.id && pair.envelopeId === envelopeId));
    if (!endpoint) {
      const label = interfaceName || (host + ':' + port);
      const standardName = controlNode && / · (指令自带参数|RT\d+ SA\d+)$/.test(label) ? nodes[controlNode] : label;
      endpoint = { id, name: unique(standardName, endpoints), host, port, mode, enabled,
        ...(controlNode && {controlNode}), defaultEnvelopeId: envelopeId };
      endpoints.push(endpoint);
    } else if (generic(row)) endpoint.defaultEnvelopeId = envelopeId;
    pairs.push({endpointId:endpoint.id, envelopeId, interfaceId:id});
  }
  // Preserve the source identities for independentCatalog and old command IDs.
  return { catalog: { endpoints, envelopes }, pairs };
}
// Fold legacy copies by transport only. Never coalesce a disabled destination
// with an enabled one, a simulator with a real device, or legacy built-ins.
export function independentCatalog(source: SplitCatalog) {
  const endpoints: SplitEndpoint[] = [];
  const canonical = new Map<string,string>();
  const addresses = new Map<string,SplitEndpoint>();
  for (const {id,name,host,port,enabled,mode} of source.endpoints) {
    const row = {id,name,host,port,enabled,mode};
    const key = builtin(id) ? id : address(row);
    const existing = addresses.get(key);
    if (existing) {
      canonical.set(id,existing.id);
      // Prefer the original unsuffixed name even in a reordered legacy file.
      if (/ [2-9]\d*$/.test(existing.name) && existing.name.replace(/ [2-9]\d*$/, '') === name)
        existing.name = name;
    } else {
      endpoints.push(row);
      addresses.set(key,row);
      canonical.set(id,id);
    }
  }
  const envelopes = source.envelopes.map(({endpointIds: _scope,...profile}) => structuredClone(profile));
  return {catalog:{endpoints,envelopes}, canonical};
}

export function splitSettings(s: ModelCommunicationSettings): SplitCatalog {
  return independentCatalog(s.split ?? legacyPairs(s).catalog).catalog;
}

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
export function validateCatalog(input: unknown): SplitCatalog {
  const c = input as SplitCatalog;
  if (!c || !Array.isArray(c.endpoints) || !Array.isArray(c.envelopes) ||
      c.endpoints.length > 130 || c.envelopes.length > 130) return fail('接口或封装列表格式或数量无效。');
  for (const rows of [c.endpoints,c.envelopes]) {
    const names = new Set<string>(), ids = new Set<string>();
    for (const row of rows) {
      if (!row || typeof row.id !== 'string' || (!uuid.test(row.id) && !(rows === c.endpoints ? builtin(row.id) :
          ['default-standard','default-dynamics'].includes(row.id))) || ids.has(row.id)) fail('接口或封装标识重复或无效。');
      if (typeof row.name !== 'string' || !row.name.trim() || row.name.trim() !== row.name || row.name.length > 48 ||
          /[\x00-\x1f\x7f]/.test(row.name) || names.has(row.name.toLowerCase())) fail('名称重复或无效，最多 48 个字符。');
      ids.add(row.id); names.add(row.name.toLowerCase());
    }
  }
  for (const p of c.envelopes) {
    if (Object.keys(p).some(k => !['id','name','wrapStandard','standardEnvelope','completeDatagramOnly','standardPrefix',
        'standardPrefixEncoding','controlSplit994','controlPrefixHex','controlSuffixHex','controlDefaults','endpointIds'].includes(k)) ||
        typeof p.wrapStandard !== 'boolean' || (p.standardEnvelope !== undefined &&
        !['sunwise_control','eb65','zlq_eb90','dms_eb90'].includes(p.standardEnvelope)) ||
        (p.completeDatagramOnly !== undefined && (p.completeDatagramOnly !== true || p.wrapStandard)))
      fail('封装字段或类型无效。');
    if (p.endpointIds !== undefined && (!Array.isArray(p.endpointIds) ||
        p.endpointIds.some(id => !c.endpoints.some(e => e.id === id)) ||
        new Set(p.endpointIds).size !== p.endpointIds.length)) fail('封装适用接口不存在或重复。');
    if (p.standardEnvelope === 'sunwise_control') {
      if (!p.wrapStandard || (p.controlSplit994 !== undefined && typeof p.controlSplit994 !== 'boolean')) fail('主控分帧设置无效。');
      const d = p.controlDefaults;
      if (d !== undefined && (!validControlDefaults(d) || Object.keys(d).some(k => !['function_id','interface_id','unit_id','split_994'].includes(k)) ||
          ((p.controlSplit994 === undefined || 'split_994' in d) && typeof d.split_994 !== 'boolean'))) fail('主控封装参数无效。');
      for (const k of controlHexKeys) if (k in p && (!p[k] || controlHex(p[k],k) !== p[k])) fail('请填写完整的十六进制前后缀。');
    } else if (Object.keys(p).some(k => k.startsWith('control'))) fail('该封装不支持主控参数。');
    if (p.standardPrefix !== undefined || p.standardPrefixEncoding !== undefined) {
      const text = p.standardPrefix;
      if (typeof text !== 'string' || !text || text.length > 512 ||
          (p.standardPrefixEncoding === 'ascii' ? /[^\x00-\x7f]/.test(text) :
            p.standardPrefixEncoding !== 'hex' || !/^(?:[a-f\d]{2})+$/i.test(text.replace(/[\s:_-]/g,'')))) fail('标准前缀格式错误。');
    }
  }
  for (const e of c.endpoints) {
    if (Object.keys(e).some(k => !['name','id','targetType','host','port','mode','enabled','controlNode','defaultEnvelopeId'].includes(k)) ||
        (e.targetType !== undefined && !['standard','dynamics'].includes(e.targetType)) ||
        (e.controlNode !== undefined && !Object.hasOwn(nodes,e.controlNode)) ||
        typeof e.host !== 'string' || !e.host.trim() || !Number.isInteger(e.port) || e.port < 1 || e.port > 65535 ||
        !['simulation','real'].includes(e.mode) || typeof e.enabled !== 'boolean') fail('通信地址、端口或终端配置无效。');
    if (e.defaultEnvelopeId && !c.envelopes.some(p => p.id === e.defaultEnvelopeId && compatibleProfile(e,p))) fail(e.name + ' 缺少兼容的默认封装。');
  }
  return c;
}

function newRouteId() {
  if (crypto.randomUUID) return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 15) | 64;
  bytes[8] = (bytes[8] & 63) | 128;
  return [...bytes].map((b,i) => ([4,6,8,10].includes(i) ? '-' : '') + b.toString(16).padStart(2,'0')).join('');
}
function readLegacyFile(doc: Record<string, any>) {
  const legacy = doc.legacy_main_control_endpoints;
  const routes = legacy && !doc.controlRoutes ? Object.entries(legacy).map(([node, config]) => {
    const r = config as Record<string, any>;
    return { controlNode:node, interfaceName:r.name ?? node, host:r.host, port:r.port,
      controlSplit994:r.controlSplit994 ?? r.split_994 ?? true };
  }) : doc.schemaVersion === 1 && !legacy ? doc.controlRoutes : null;
  if (!Array.isArray(routes) || !routes.length || routes.length > 128) return fail('没有可导入的主控接口。');
  const settings = { standard:{ deleted:true }, dynamics:{ deleted:true }, routes:routes.map(r => {
    if (!r || typeof r !== 'object' || !Object.hasOwn(nodes,r.controlNode) || !r.interfaceName?.trim() ||
        Object.keys(r).some(k => !['interfaceName','controlNode','host','port','mode','enabled','controlSplit994',
          'controlDefaults',...controlHexKeys].includes(k as any))) fail('主控接口文件格式无效。');
    const layout = { ...r };
    for (const key of controlHexKeys) if (key in r) {
      const hex = controlHex(r[key],key);
      if (hex) layout[key] = hex;
      else delete layout[key];
    }
    return { enabled:true, mode:/^(127\.|::1$|0:0:0:0:0:0:0:1$)/.test(r.host) ? 'simulation':'real',
      ...layout, interfaceId:newRouteId(), targetType:'standard', wrapStandard:true, standardEnvelope:'sunwise_control' };
  }) } as ModelCommunicationSettings;
  return legacyPairs(settings).catalog;
}

export function importSplitFile(text: string, catalog: SplitCatalog) {
  const doc = JSON.parse(text.replace(/^\uFEFF/,''));
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) fail('请选择接口与封装配置文件。');
  const incoming = independentCatalog(validateCatalog(doc.schemaVersion === 2 || doc.schemaVersion === 3 ? doc : readLegacyFile(doc))).catalog;
  // Reserved endpoint IDs identify old local bindings only. A portable import
  // must not reactivate another model's implicit legacy destinations.
  for (const e of incoming.endpoints) {
    if (builtin(e.id)) e.id = newRouteId();
  }
  const next = independentCatalog(catalog).catalog, messages:string[] = [];
  for (const p of incoming.envelopes) {
    const prior = next.envelopes.find(row => profileKey(row) === profileKey(p));
    if (prior) {
      messages.push('沿用已有封装 · ' + prior.name);
    } else {
      if (next.envelopes.some(row => row.id === p.id || row.name.toLowerCase() === p.name.toLowerCase()))
        fail('同名或同标识封装规则不同，未覆盖 · ' + p.name);
      next.envelopes.push(p);
    }
  }
  for (const row of incoming.endpoints) {
    const prior = next.endpoints.find(item => item.id === row.id ||
      item.name.toLowerCase() === row.name.toLowerCase() || address(item) === address(row));
    if (prior) {
      const same = address(prior) === address(row);
      messages.push((same ? '已存在 · ' : '配置冲突，保留原接口 · ') + prior.name);
      continue;
    }
    next.endpoints.push(row);
  }
  return { catalog: validateCatalog(next), messages };
}

export function pairLabels(catalog: SplitCatalog, pairs: Pair[]) {
  const {catalog:clean,canonical} = independentCatalog(catalog);
  const ends = new Map(clean.endpoints.map(e => [e.id,e]));
  const profiles = new Map(clean.envelopes.map(p => [p.id,p]));
  const original = new Map(catalog.endpoints.map(e => [e.id,e]));
  return new Map(pairs.flatMap(({endpointId,envelopeId,interfaceId,aliasIds,legacyTarget}) => {
    const e = ends.get(canonical.get(endpointId)!)!, p = profiles.get(envelopeId)!;
    const legacy = legacyTarget ?? (builtin(endpointId) && original.get(endpointId)?.defaultEnvelopeId === envelopeId
      ? endpointId : undefined);
    return [interfaceId,...aliasIds ?? []].map(id => [id, {
      endpointId:e.id, endpointName:e.name, envelopeId, envelopeName:p.name,
      ...(legacy && id === interfaceId && {legacyTarget:legacy}),
      ...(id !== interfaceId || e.id !== endpointId ? {pickerEndpointId:e.id, pickerEndpointName:e.name} : {}),
    }] as const);
  }));
}
