import { createHash } from 'node:crypto';
import { isIP } from 'node:net';
import { compatibleProfile, compatibleV2, independentCatalog, legacyPairs, validateCatalog, type Pair, type SplitCatalog } from './split-settings.js';
import type { CommunicationEndpoint, CommunicationRoute, ModelCommunicationSettings } from './communication-settings.js';

export type SplitFile = SplitCatalog & {schemaVersion:3; revision:string; pairs:Pair[]};
function invalid(message: string): never {
  throw Object.assign(Error(message), {status:'CONFIGURATION_INVALID'});
}
// Keep opaque binding IDs stable across edits and moves. No IP, name or bytes in the key.
export function bindingId(endpoint: string, envelope: string) {
  const hex = createHash('sha256').update('vtsuite.bind.v2/' + endpoint + '/' + envelope).digest('hex');
  return [hex.slice(0,8),hex.slice(8,12),'8'+hex.slice(13,16),'a'+hex.slice(17,20),hex.slice(20,32)].join('-');
}
export function splitFile(input: unknown, current: ModelCommunicationSettings): SplitFile {
  const draft = validateCatalog(input);
  const {catalog} = independentCatalog(draft);
  const {endpoints} = catalog;
  if (endpoints.length !== draft.endpoints.length && !draft.endpoints.some(e => e.defaultEnvelopeId || e.controlNode))
    invalid('存在重复的 IP 地址和端口，请保留一个接口。');
  const { catalog:previous, pairs:prior } = current.split && current.pairs
    ? {catalog:current.split,pairs:current.pairs} : legacyPairs(current);
  const {canonical} = independentCatalog(previous);
  for (const row of endpoints) {
    if ((row.id === 'standard' || row.id === 'dynamics') && !previous.endpoints.some(item => item.id === row.id))
      invalid('不能新增或复用旧的默认通道标识。');
  }
  // Resolve every previously saved command ID, including duplicate copies of
  // the same wire format. Only the primary ID appears as a new choice.
  const saved = new Map<string, Pair[]>();
  for (const pair of prior) {
    const key = canonical.get(pair.endpointId) + '/' + pair.envelopeId;
    const group = saved.get(key) ?? [];
    group.push(pair);
    saved.set(key,group);
  }
  if (endpoints.length * catalog.envelopes.length > 128) invalid('接口与封装组合超过运行时上限 128 项。');
  const pairs: Pair[] = [];
  for (const e of endpoints) {
    for (const p of catalog.envelopes) {
      const matches = saved.get(e.id+'/'+p.id) ?? [];
      const ids = matches.flatMap(m => [m.interfaceId,...m.aliasIds ?? []]);
      const id = !ids.length || ids[0] === 'standard' || ids[0] === 'dynamics' ? bindingId(e.id,p.id) : ids[0];
      const old = previous.endpoints.find(row => row.id === e.id);
      const legacyTarget = matches[0]?.legacyTarget ??
        (matches.length && (e.id === 'standard' || e.id === 'dynamics') && old?.defaultEnvelopeId === p.id ? e.id : undefined);
      pairs.push({endpointId:e.id, envelopeId:p.id, interfaceId:id,
        ...(ids.length > 1 && {aliasIds:ids.slice(1)}), ...(legacyTarget && {legacyTarget})});
    }
  }
  return {schemaVersion:3, revision:current.revision, endpoints, envelopes:catalog.envelopes, pairs};
}

// Expand only at the native boundary. Stored settings contain each address and profile once.
export function expandSplit(raw: unknown, validate: (v:unknown)=>ModelCommunicationSettings): ModelCommunicationSettings {
  const { endpoints, envelopes } = validateCatalog(raw);
  const { revision, pairs } = raw as SplitFile;
  const legacy = (raw as {schemaVersion:number}).schemaVersion === 2;
  const allowed = legacy ? compatibleV2 : compatibleProfile;
  if (legacy && endpoints.some(e => !e.targetType || ((e.id === 'standard' || e.id === 'dynamics') &&
      (e.targetType !== e.id || e.controlNode)))) invalid('旧版接口绑定不完整。');
  if (!legacy && endpoints.some(e => 'targetType' in e)) invalid('新版接口不应包含旧通道类别。');
  if (!Array.isArray(pairs) || pairs.length > 130) invalid('接口与封装的有效组合超过 130 项或索引缺失。');
  for (const e of endpoints) {
    if (!isIP(e.host)) invalid('接口 IP 地址无效。');
    if (e.mode === 'simulation' && e.host !== '::1' && e.host !== '0:0:0:0:0:0:0:1' &&
        !(isIP(e.host) === 4 && e.host.startsWith('127.'))) invalid('仿真接口仅允许回环地址。');
  }
  const split = { endpoints, envelopes };
  const migrated = new Set<string>();
  const routes:CommunicationRoute[] = [];
  const builtins:Record<string,unknown> = {
    standard:{deleted:true, enabled:false, targetType:'standard'}, dynamics:{deleted:true,enabled:false,targetType:'dynamics'},
  };
  const seen = new Set<string>(), ids = new Set<string>();
  const names = new Set(endpoints.map(e => e.name.toLowerCase()));
  names.add('标准'); names.add('动力学'); names.add('标准接口'); names.add('动力学接口');
  for (const pair of pairs) {
    const e = endpoints.find(row => row.id === pair?.endpointId);
    const p = envelopes.find(row => row.id === pair?.envelopeId);
    if (!e || !p || !allowed(e,p)) invalid('接口与封装引用无效。');
    const key = e.id + '/' + p.id;
    if (seen.has(key) || ids.has(pair.interfaceId)) invalid('接口封装组合重复。');
    seen.add(key); ids.add(pair.interfaceId);
    if (pair.legacyTarget !== undefined) {
      if (legacy || (e.id !== 'standard' && e.id !== 'dynamics') || pair.legacyTarget !== e.id ||
          migrated.has(e.id) || (e.defaultEnvelopeId && e.defaultEnvelopeId !== p.id)) invalid('旧接口引用无效。');
      migrated.add(e.id);
    }
    if (pair.aliasIds !== undefined && (legacy || !Array.isArray(pair.aliasIds) ||
        pair.aliasIds.length + routes.length >= 128)) invalid('旧组合引用无效。');
    const {id,name,defaultEnvelopeId,...endpoint} = e;
    const {id:profileId,name:profileName,endpointIds: _scope,...layout} = p;
    const cfg:CommunicationEndpoint = { ...endpoint, ...layout, targetType:legacy ? e.targetType! : 'standard' };
    if (cfg.standardEnvelope !== 'sunwise_control') delete cfg.controlNode;
    if (cfg.targetType === 'standard') {
      cfg.standardPrefix ??= 'EB65EB65';
      cfg.standardPrefixEncoding ??= 'hex';
      if (cfg.wrapStandard) cfg.standardEnvelope ??= 'eb65';
    } else {
      delete cfg.standardPrefix;
      delete cfg.standardPrefixEncoding;
      delete cfg.standardEnvelope;
    }
    if (legacy && (id === 'standard' || id === 'dynamics') && defaultEnvelopeId === profileId) {
      if (pair.interfaceId !== id) invalid('内建接口绑定无效。');
      builtins[id] = { ...cfg, interfaceName:name };
    } else {
      const full = name + ' · ' + profileName;
      let display = full.slice(0,48);
      for (let n=2; names.has(display.toLowerCase()); n++) display = full.slice(0,42) + ' ' + n;
      names.add(display.toLowerCase());
      routes.push({ ...cfg, interfaceId:pair.interfaceId, interfaceName:display });
      for (const id of pair.aliasIds ?? []) {
        if (ids.has(id)) invalid('旧组合标识重复。');
        ids.add(id);
        let alias = '';
        for (let n=1; !alias || names.has(alias.toLowerCase()); n++) alias = full.slice(0,38) + ' · 旧引用 ' + n;
        names.add(alias.toLowerCase());
        routes.push({ ...cfg, interfaceId:id, interfaceName:alias });
      }
    }
  }
  for (const e of endpoints) for (const p of envelopes) {
    // Older v3 catalogs never created EB90 pairs for untagged endpoints.
    // Do not invent a new binding when opening one of those files.
    if (!legacy && e.defaultEnvelopeId && !e.controlNode && !p.endpointIds && p.standardEnvelope === 'sunwise_control') continue;
    if (allowed(e,p) && !seen.has(e.id + '/' + p.id)) invalid('缺少接口封装组合，请重新核对配置。');
  }
  return { ...validate({schemaVersion:1, revision, ...builtins, routes}), split, pairs,
    storageVersion: legacy ? 2 : 3 };
}
