import { createHash } from 'node:crypto';
import { isIP } from 'node:net';
import { compatibleProfile, compatibleV2, legacyPairs, validateCatalog, type Pair, type SplitCatalog } from './split-settings.js';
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
  const catalog = validateCatalog(input);
  const endpoints = catalog.endpoints.map(({targetType: _legacy, ...e}) => e);
  const previous = current.split ?? legacyPairs(current).catalog;
  for (const row of endpoints) {
    if ((row.id === 'standard' || row.id === 'dynamics') && !previous.endpoints.some(item => item.id === row.id))
      invalid('不能新增或复用旧的默认通道标识。');
  }
  const prior = current.pairs ?? legacyPairs(current).pairs;
  const saved = new Map(prior.map(p => [p.endpointId + '/' + p.envelopeId, p.interfaceId]));
  const pairs: Pair[] = [];
  for (const e of endpoints) {
    for (const p of catalog.envelopes) {
      if (!compatibleProfile(e,p)) continue;
      const prev = saved.get(e.id+'/'+p.id);
      const id = prev && prev !== 'standard' && prev !== 'dynamics' ? prev : bindingId(e.id,p.id);
      pairs.push({ endpointId:e.id, envelopeId:p.id, interfaceId:id });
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
  const split = { endpoints, envelopes };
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
    const {id,name,defaultEnvelopeId,...endpoint} = e;
    const {id:profileId,name:profileName,endpointIds: _scope,...layout} = p;
    if (!isIP(e.host)) invalid('接口 IP 地址无效。');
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
