import { legacyPairs, pairLabels } from './split-settings.js';
import { bindingId, expandSplit, splitFile, type SplitFile } from './split-runtime.js';
import { createHash, randomUUID } from 'node:crypto';
import { replaceConfiguration, withConfigurationLock } from './configuration-commit.js';
import { lstat, readFile, realpath } from 'node:fs/promises';
import { isIP } from 'node:net';
import path from 'node:path';
import { controlHex, controlHexKeys, controlImportLimit, controlProfileKey, validControlDefaults } from './control-envelope.js';
import type { CatalogService } from './catalog.js';
import { LibraryError } from '../types.js';

export type CommunicationTarget = 'standard' | 'dynamics';
const controlNodes = ['VXWORKBB', 'VXWORK', 'VXWORKB', 'VXWORKC'] as const;
export type ControlNode = typeof controlNodes[number];
const isControlNode = (value: unknown): value is ControlNode => controlNodes.some(node => node === value);

interface BinRouteRule {
  targetType: CommunicationTarget;
  payloadSemantics: 'command_payload' | 'full_datagram';
  node: '' | ControlNode;
  hasControl?: true;
  interfaceId: string;
}
interface BinRouteDefaults { schemaVersion: 1; revision: string; rules: BinRouteRule[] }
export interface CommunicationEndpoint {
  targetType: CommunicationTarget;
  host: string;
  port: number;
  mode: 'simulation' | 'real';
  enabled: boolean;
  wrapStandard: boolean;
  interfaceName?: string;
  /** Disabled placeholder keeps old unqualified references from falling back. */
  deleted?: true;
  completeDatagramOnly?: true;
  /** Absence preserves the original EB65/custom-prefix layout. */
  standardEnvelope?: 'eb65' | 'zlq_eb90' | 'dms_eb90' | 'sunwise_control';
  controlNode?: ControlNode;
  /** Explicitly set on new VX interfaces. Legacy routes retain their original indexed split policy. */
  controlSplit994?: boolean;
  controlPrefixHex?: string;
  controlSuffixHex?: string;
  controlDefaults?: { function_id: number; interface_id: number; unit_id: number; split_994?: boolean };
  standardPrefixEncoding?: 'hex' | 'ascii';
  standardPrefix?: string;
}
export interface CommunicationRoute extends CommunicationEndpoint {
  interfaceId: string;
  interfaceName: string;
}
const routeId = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
export interface ModelCommunicationSettings {
  fileSha256?: string;
  storageVersion?: 2 | 3;
  split?: import('./split-settings.js').SplitCatalog;
  pairs?: import('./split-settings.js').Pair[];
  routes?: CommunicationRoute[];
  schemaVersion: 1;
  revision: string;
  standard: CommunicationEndpoint;
  dynamics: CommunicationEndpoint;
}
export interface CommunicationNativeAdapter {
  invoke(method: string, args: Record<string, unknown>, signal: AbortSignal): Promise<Record<string, unknown>>;
  confirm(method: string, args: Record<string, unknown>, signal: AbortSignal): Promise<Record<string, unknown>>;
}
type SettingsResult = Record<string, unknown> & { status: string; settings?: ModelCommunicationSettings; runtimeAvailable?: boolean; persisted?: boolean; migratedFromRuntime?: boolean; bindingMessage?: string; message?: string; targetType?: CommunicationTarget; configuration?: CommunicationEndpoint };
// Supplied profiles can predate standardEnvelope. Only a missing interface
// should acquire a new default, never a stored endpoint with legacy fields.
const defaultEndpoint = (targetType: CommunicationTarget, fresh = true): CommunicationEndpoint => ({
  targetType, host: '127.0.0.1', port: targetType === 'standard' ? 50006 : 50007,
  mode: 'simulation', enabled: true, wrapStandard: fresh && targetType === 'standard',
  ...(fresh && targetType === 'standard' ? { standardEnvelope: 'zlq_eb90' as const } : {}),
  ...(targetType === 'standard' ? { standardPrefixEncoding: 'hex' as const, standardPrefix: 'EB65EB65' } : {}),
});
const endpointKeys = [...controlHexKeys, 'interfaceName', 'controlNode', 'controlSplit994', 'controlDefaults', 'completeDatagramOnly', 'targetType', 'host', 'port', 'mode', 'enabled', 'wrapStandard', 'standardEnvelope', 'standardPrefixEncoding', 'standardPrefix'] as const;
const fail = (status: string, message: string): never => { throw Object.assign(new Error(message), { status }); };
const isNotFound = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT';
function prefixProblem(config: CommunicationEndpoint): [string, string] | undefined {
  if (config.standardPrefixEncoding !== 'hex' && config.standardPrefixEncoding !== 'ascii')
    return ['INVALID_PREFIX_ENCODING', '前缀编码只支持 Hex 或 ASCII。'];
  const prefix = config.standardPrefix;
  if (typeof prefix !== 'string' || !prefix.length || prefix.length > 512)
    return ['INVALID_PREFIX', '前缀不能为空且最多 512 字符。'];
  if (config.standardPrefixEncoding === 'hex' && !/^(?:[0-9a-fA-F]{2})+$/.test(prefix.replace(/[\s:_-]/g, '')))
    return ['INVALID_PREFIX', 'Hex 前缀须由完整字节组成，例如 EB65 EB65。'];
  if (config.standardPrefixEncoding === 'ascii' && [...prefix].some(character => character.charCodeAt(0) > 127))
    return ['INVALID_PREFIX', 'ASCII 前缀只能包含 ASCII 字符。'];
}
const cleanEndpoint = (value: unknown, targetType: CommunicationTarget): CommunicationEndpoint => {
  const source = value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
  const defaults = defaultEndpoint(targetType, value === undefined), result: Record<string, unknown> = { ...defaults };
  for (const key of endpointKeys) if (key in source && key !== 'targetType') result[key] = source[key];
  if ('standardEnvelope' in result && (targetType !== 'standard'
      || !['eb65', 'zlq_eb90', 'dms_eb90', 'sunwise_control'].some(layout => result.standardEnvelope === layout))) {
    fail('INVALID_ENVELOPE', '外层封装格式无效。');
  }
  if (result.standardEnvelope === 'sunwise_control') {
    if (typeof source.interfaceId !== 'string' || !routeId.test(source.interfaceId) ||
        result.wrapStandard !== true || ('controlNode' in result && !isControlNode(result.controlNode)))
      fail('INVALID_ENVELOPE', '主控封装的接口或终端标识无效。');
    if ('controlSplit994' in result && typeof result.controlSplit994 !== 'boolean')
      fail('INVALID_ENVELOPE', '主控接口分帧设置无效。');
    for (const key of controlHexKeys) {
      if (!(key in result)) continue;
      const hex = controlHex(result[key], key);
      if (hex) result[key] = hex;
      else delete result[key];
    }
    if ('controlDefaults' in result) {
      const defaults = result.controlDefaults as CommunicationEndpoint['controlDefaults'];
      if (!validControlDefaults(defaults)
          || ((!('controlSplit994' in result) || 'split_994' in defaults) && typeof defaults.split_994 !== 'boolean'))
        return fail('INVALID_ENVELOPE', '请填写普通 BIN 的功能号、接口号（0–65535）和部件号（0–255），或取消该选项。');
      const { function_id, interface_id, unit_id, split_994 } = defaults;
      result.controlDefaults = { function_id, interface_id, unit_id,
        ...(!('controlSplit994' in result) && { split_994 }) };
    }
  } else if (controlHexKeys.some(key => key in result) || 'controlNode' in result || 'controlDefaults' in result || 'controlSplit994' in result) {
    fail('INVALID_ENVELOPE', '只有主控专用封装可以指定终端节点、分帧和主控参数。');
  }
  if ('completeDatagramOnly' in result && (result.completeDatagramOnly !== true || targetType !== 'standard' || result.wrapStandard !== false))
    fail('INVALID_ENVELOPE', '原主控接口只接受完整报文，不能追加外层封装。');
  if (result.interfaceName !== undefined) {
    const name = typeof result.interfaceName === 'string' ? result.interfaceName.trim() : '';
    if (!name || name.length > 48 || /[\x00-\x1f\x7f]/.test(name)) fail('INVALID_INTERFACE', '请输入 1 至 48 个字符的接口名称。');
    result.interfaceName = name;
  }
  // Retired profile data is deliberately discarded. Unknown keys are not
  // copied into the model-owned, newly written schema.
  delete result.maxDatagramBytes;
  result.targetType = targetType;
  return result as unknown as CommunicationEndpoint;
};
const disabledDefault = (target: CommunicationTarget): CommunicationEndpoint => ({
  ...defaultEndpoint(target), enabled: false, deleted: true,
});
function assertDistinctNames(settings: ModelCommunicationSettings) {
  const names = new Set<string>();
  for (const item of [settings.standard, settings.dynamics, ...settings.routes ?? []]) {
    if (item.deleted) continue;
    const name = (item.interfaceName || (item.targetType === 'standard' ? '标准接口' : '动力学接口')).toLowerCase();
    if (names.has(name)) fail('INVALID_INTERFACE', '型号中已有同名接口，请使用其他名称。');
    names.add(name);
  }
  return settings;
}
function routeIdentity(source: Record<string, unknown>, routes: CommunicationRoute[], target: CommunicationTarget) {
  const interfaceId = source.interfaceId;
  const interfaceName = typeof source.interfaceName === 'string' ? source.interfaceName.trim() : '';
  if (typeof interfaceId !== 'string' || !routeId.test(interfaceId) || /^0+(-0+)+$/.test(interfaceId) ||
      source.targetType !== target || !['standard', 'dynamics'].includes(target))
    return fail('INVALID_INTERFACE', '接口标识或所属目标无效。');
  if (!interfaceName || interfaceName.length > 48 || /[\x00-\x1f\x7f]/.test(interfaceName))
    return fail('INVALID_INTERFACE', '请输入 1 至 48 个字符的接口名称。');
  if (routes.length >= 128 || ['标准接口', '动力学接口', '标准', '动力学'].includes(interfaceName) ||
      routes.some(item => item.interfaceId === interfaceId || item.interfaceName.toLowerCase() === interfaceName.toLowerCase()))
    return fail('INVALID_INTERFACE', '接口名称或标识重复，或自定义接口已达到 128 个。');
  return { interfaceId, interfaceName };
}
const assertSettings = (raw: unknown): ModelCommunicationSettings => {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) fail('CONFIGURATION_INVALID', '型号通信配置不是 JSON 对象；原文件已保留。');
  const value = raw as Record<string, unknown>;
  if (value.schemaVersion === 2 || value.schemaVersion === 3) return expandSplit(value, assertSettings);
  const revision = value.revision;
  if (value.schemaVersion !== 1 || typeof revision !== 'string' || !revision) return fail('CONFIGURATION_INVALID', '型号通信配置格式无效或不受支持；原文件已保留。');
  const endpoint = (rawEndpoint: unknown, targetType: CommunicationTarget) => {
    if (!rawEndpoint || typeof rawEndpoint !== 'object' || Array.isArray(rawEndpoint)) return fail('CONFIGURATION_INVALID', '型号通信配置缺少 ' + targetType + ' 接口；原文件已保留。');
    const source = rawEndpoint as Record<string, unknown>;
    if ('deleted' in source) {
      if (source.deleted !== true || source.enabled !== false || 'interfaceId' in source || source.targetType !== targetType)
        return fail('CONFIGURATION_INVALID', '已删除接口的配置标记无效。');
      return disabledDefault(targetType);
    }
    const isLoopback = source.host === '::1' || source.host === '0:0:0:0:0:0:0:1'
      || (typeof source.host === 'string' && isIP(source.host) === 4 && source.host.startsWith('127.'));
    if ((source.targetType !== undefined && source.targetType !== targetType)
      || typeof source.host !== 'string' || isIP(source.host) === 0
      || typeof source.port !== 'number' || !Number.isInteger(source.port) || source.port < 1 || source.port > 65535
      || (source.mode !== 'simulation' && source.mode !== 'real')
      || typeof source.enabled !== 'boolean' || typeof source.wrapStandard !== 'boolean'
      || (source.mode === 'simulation' && !isLoopback)) {
      return fail('CONFIGURATION_INVALID', '型号 ' + targetType + ' 接口配置无效；原文件已保留。');
    }
    if (targetType === 'standard'
      && ((source.standardPrefixEncoding !== 'hex' && source.standardPrefixEncoding !== 'ascii')
        || typeof source.standardPrefix !== 'string' || !source.standardPrefix || source.standardPrefix.length > 512)) {
      return fail('CONFIGURATION_INVALID', '型号接口前缀配置无效；原文件已保留。');
    }
    return cleanEndpoint(source, targetType);
  };
  const routes: CommunicationRoute[] = [];
  if (value.routes !== undefined) {
    if (!Array.isArray(value.routes)) return fail('CONFIGURATION_INVALID', '自定义接口列表损坏。');
    for (const item of value.routes) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) return fail('CONFIGURATION_INVALID', '自定义接口配置无效。');
      const identity = routeIdentity(item, routes, item.targetType);
      routes.push({ ...endpoint(item, item.targetType), ...identity });
    }
  }
  return assertDistinctNames({ schemaVersion: 1, revision, standard: endpoint(value.standard, 'standard'),
    dynamics: endpoint(value.dynamics, 'dynamics'), ...(routes.length ? { routes } : {}) });
};
export function parseSaved(bytes: Buffer): ModelCommunicationSettings {
  const settings = assertSettings(JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/,'')));
  return { ...settings, fileSha256:createHash('sha256').update(bytes).digest('hex') };
}
const emptyFile = (revision:string): SplitFile => ({ schemaVersion:3, revision, endpoints:[], envelopes:[], pairs:[] });

// Expose old implicit destinations to the editor as explicit UUIDs while
// leaving the actual v1/v2 snapshots intact for previously approved plans.
export function boundRoutes(settings: ModelCommunicationSettings) {
  const {catalog,pairs} = settings.split && settings.pairs ? {catalog:settings.split,pairs:settings.pairs} : legacyPairs(settings);
  const labels = pairLabels(catalog,pairs);
  const routes = [...settings.routes ?? []];
  for (const key of ['standard','dynamics'] as const) {
    const endpoint = settings[key], label = labels.get(key);
    if (endpoint.deleted || !label) continue;
    const id = bindingId(label.endpointId,label.envelopeId);
    if (routes.some(row => row.interfaceId === id)) return fail('CONFIGURATION_INVALID','旧接口标识与已有接口冲突。');
    routes.push({...endpoint, interfaceId:id, interfaceName:label.endpointName});
    labels.delete(key);
    labels.set(id,label);
  }
  return { routes, labels };
}
export function nativeCommunicationSettings(settings:ModelCommunicationSettings | undefined) {
  const revision = settings?.revision ?? '';
  const {routes,labels} = settings ? boundRoutes(settings) : {routes:[],labels:new Map()};
  const previous = (key:CommunicationTarget) => {
    const old = settings?.[key];
    const migrated = settings?.storageVersion === 3 && routes.find(r => {
      const label = labels.get(r.interfaceId);
      return label?.legacyTarget === key;
    });
    return {...(migrated || old || disabledDefault(key)), revision};
  };
  return { revision, ...(settings?.fileSha256 && { fileSha256:settings.fileSha256 }),
    standard:previous('standard'), dynamics:previous('dynamics'), routes };
}

const pathExists = async (value: string) => { try { await lstat(value); return true; } catch (error) { if (isNotFound(error)) return false; throw error; } };

const groupKey = (r: BinRouteRule) => [r.targetType, r.payloadSemantics, r.node, !!r.hasControl].join('/');

function parseBinRouteRules(raw: unknown): BinRouteRule[] {
  if (!Array.isArray(raw)) return fail('INVALID_ARGUMENT', '接口偏好必须是规则列表。');
  const groups = new Set<string>();
  return raw.map((item): BinRouteRule => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return fail('INVALID_ARGUMENT', '接口偏好规则格式错误。');
    const { targetType, payloadSemantics, node, interfaceId, hasControl } = item;
    if ((targetType !== 'standard' && targetType !== 'dynamics')
        || (payloadSemantics !== 'command_payload' && payloadSemantics !== 'full_datagram')
        || (hasControl !== undefined && (hasControl !== true || node !== '' || payloadSemantics !== 'command_payload'))
        || (node !== '' && (!isControlNode(node) || payloadSemantics !== 'command_payload'))
        || typeof interfaceId !== 'string' || (interfaceId !== targetType && !routeId.test(interfaceId)))
      return fail('INVALID_ARGUMENT', '无效的指令分组或接口标识。');
    const rule = { targetType, payloadSemantics, node, interfaceId, ...(hasControl && { hasControl: true as const }) };
    const key = groupKey(rule);
    if (groups.has(key)) return fail('INVALID_ARGUMENT', '每个指令分组只能设置一个默认接口。');
    groups.add(key);
    return rule;
  });
}

async function readBinRouteDefaults(file: string): Promise<BinRouteDefaults> {
  const stat = await lstat(file).catch(error => { if (!isNotFound(error)) throw error; });
  if (!stat) return { schemaVersion: 1, revision: '', rules: [] };
  if (!stat.isFile() || stat.isSymbolicLink()) return fail('CONFIGURATION_PATH_INVALID', '接口偏好必须是普通文件。');
  const content = await readFile(file, 'utf8');
  try {
    const data = JSON.parse(content);
    if (data?.schemaVersion === 1 && typeof data.revision === 'string' && data.revision)
      return { schemaVersion: 1, revision: data.revision, rules: parseBinRouteRules(data.rules) };
  } catch { /* Do not replace malformed preference files with empty defaults. */ }
  return fail('CONFIGURATION_INVALID', '接口偏好文件格式无效，已保留原文件。');
}

type AdapterProvider = (modelId: string) => CommunicationNativeAdapter | undefined;

function immutable<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) immutable(child);
    Object.freeze(value);
  }
  return value;
}

/** Per-model communication configuration stored with the model root. */
export class ModelCommunicationSettingsService {
  private readonly writes = new Map<string, Promise<unknown>>();
  constructor(private readonly catalog: CatalogService, private runtimeForModel: AdapterProvider = () => undefined) {}

  attachRuntime(provider: AdapterProvider) {
    this.runtimeForModel = provider;
    return () => { if (this.runtimeForModel === provider) this.runtimeForModel = () => undefined; };
  }

  private async storage(modelId: string, signal: AbortSignal) {
    signal.throwIfAborted();
    const data = await this.catalog.load(signal), model = data.models.find(item => item.id === modelId);
    if (!model) return fail('MODEL_NOT_FOUND', '型号不存在或已取消登记。');
    const modelRoot = model.rootPath;
    if (!modelRoot) return fail('ROOT_REQUIRED', '请先为此型号设置主文件夹，再保存通信接口配置。');
    const root = await realpath(modelRoot);
    const info = await lstat(root);
    if (!info.isDirectory()) fail('ROOT_REQUIRED', '当前型号主路径不是可访问的文件夹。');
    for (const sibling of data.models) {
      if (sibling.id === model.id || !sibling.rootPath) continue;
      if (path.resolve(sibling.rootPath).toLocaleLowerCase() === root.toLocaleLowerCase()) fail('MODEL_ROOT_SHARED', '此主文件夹已由另一个型号使用；请先为其中一个型号指定独立主目录，避免通信接口配置互相覆盖。');
    }
    const directory = path.join(root, '.vtsuite'), file = path.join(directory, 'communications.json');
    if (await pathExists(directory)) {
      const privateDirectory = await lstat(directory);
      if (!privateDirectory.isDirectory() || privateDirectory.isSymbolicLink()) fail('CONFIGURATION_PATH_INVALID', '型号通信配置目录不能是链接或非文件夹。');
    }
    if (await pathExists(file)) {
      const configuration = await lstat(file);
      if (!configuration.isFile() || configuration.isSymbolicLink()) fail('CONFIGURATION_PATH_INVALID', '型号通信配置必须是普通文件。');
    }
    return { directory, file };
  }

  private async exclusive<T>(key: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.writes.get(key) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>(resolve => { release = resolve; });
    this.writes.set(key, current);
    await previous.catch(() => {});
    try { return await operation(); }
    finally { release(); if (this.writes.get(key) === current) this.writes.delete(key); }
  }

  private async save(file: string, value: ModelCommunicationSettings | SplitFile, expectedRevision?: string, expectedHash?: string) {
    await withConfigurationLock(file, async check => {
      const exists = await pathExists(file);
      if (expectedRevision === undefined ? exists : !exists) fail('VERSION_CONFLICT', '型号通信配置已在另一处创建或移除；未覆盖。');
      if (exists) {
        const latest = parseSaved(await readFile(file));
        if (latest.revision !== expectedRevision || (expectedHash && latest.fileSha256 !== expectedHash)) fail('VERSION_CONFLICT', '型号通信配置已变化；请重新读取后再保存。');
      }
      await replaceConfiguration(file, value, check);
    });
  }

  async getRouteDefaults(modelId: string, signal: AbortSignal) {
    const { models } = await this.catalog.load(signal);
    if (models.some(model => model.id === modelId && !model.rootPath)) return { status: 'OK', revision: '', rules: [] };
    const { directory } = await this.storage(modelId, signal);
    const { revision, rules } = await readBinRouteDefaults(path.join(directory, 'bin-route-preferences.json'));
    return { status: 'OK', revision, rules };
  }

  async saveRouteDefaults(modelId: string, expectedRevision: unknown, interfaceRevision: unknown, raw: unknown, signal: AbortSignal) {
    const location = await this.storage(modelId, signal);
    // Serialize with interface edits, without migrating or writing the interface file.
    return withConfigurationLock(location.file, async check => {
      const { directory, file } = await this.storage(modelId, signal);
      if (file !== location.file || !await pathExists(file)) return fail('VERSION_CONFLICT', '型号目录或接口配置已变化，请刷新。');
      const settings = assertSettings(JSON.parse(await readFile(file, 'utf8')));
      if (settings.revision !== interfaceRevision) return fail('VERSION_CONFLICT', '接口配置已变化，请刷新后再选择。');
      const preferences = path.join(directory, 'bin-route-preferences.json');
      const current = await readBinRouteDefaults(preferences);
      if (current.revision !== expectedRevision) return fail('VERSION_CONFLICT', '接口偏好已变化，请刷新后再保存。');
      const rules = parseBinRouteRules(raw);
      const prior = new Map(current.rules.map(r => [groupKey(r), r.interfaceId]));
      const all = nativeCommunicationSettings(settings);
      for (const rule of rules) {
        // Stale choices stay visible until the user explicitly removes or replaces them.
        if (prior.get(groupKey(rule)) === rule.interfaceId) continue;
        const route = rule.interfaceId === 'standard' || rule.interfaceId === 'dynamics'
          ? all[rule.interfaceId] : all.routes.find(item => item.interfaceId === rule.interfaceId);
        if (!route?.enabled || route.deleted)
          return fail('INVALID_INTERFACE', '请选择当前型号已启用的接口。');
        if ((route.completeDatagramOnly && rule.payloadSemantics !== 'full_datagram') ||
            (rule.node && route.wrapStandard && (route.standardEnvelope === 'zlq_eb90' || route.standardEnvelope === 'dms_eb90')) ||
            (route.standardEnvelope === 'sunwise_control' &&
              (rule.payloadSemantics !== 'command_payload' ||
                (rule.node && (route.controlPrefixHex || route.controlSuffixHex)) || (!rule.node && !rule.hasControl && !route.controlDefaults))))
          return fail('INVALID_ENVELOPE', '该指令分组与所选接口的封装不匹配。');
      }
      signal.throwIfAborted();
      const revision = randomUUID();
      await replaceConfiguration(preferences, { schemaVersion: 1, revision, rules }, check);
      return { status: 'OK', revision, rules };
    });
  }

  private async legacy(modelId: string, signal: AbortSignal) {
    const runtime = this.runtimeForModel(modelId);
    if (!runtime) return fail('TC_UNAVAILABLE', '遥控 Runtime 未加载，无法读取旧接口配置完成安全迁移。');
    const result = await this.invokeRuntime(runtime, 'tc.interface.list', { modelId }, signal);
    if (result.status !== 'OK' || !Array.isArray(result.interfaces)) fail(String(result.status ?? 'TC_UNAVAILABLE'), String(result.message ?? '读取原有接口配置失败；旧配置未修改。'));
    const rows = result.interfaces as Record<string, unknown>[];
    if (result.persisted === false || !rows.some(row => row.configuration && !(row.configuration as CommunicationEndpoint).deleted)) return;
    const find = (targetType: CommunicationTarget) => {
      const source = rows.find(row => row.targetType === targetType)?.configuration as CommunicationEndpoint | undefined;
      return source && !source.deleted ? cleanEndpoint(source,targetType) : disabledDefault(targetType);
    };
    return { standard: find('standard'), dynamics: find('dynamics') };
  }

  async get(modelId: string, signal: AbortSignal): Promise<SettingsResult> {
    const data = await this.catalog.load(signal), model = data.models.find(item => item.id === modelId);
    if (!model) return fail('MODEL_NOT_FOUND', '型号不存在或已取消登记。');
    // No model root means no implicit network destinations.
    if (!model.rootPath) return { status: 'OK', settings: { schemaVersion:1, storageVersion:3, split:{endpoints:[],envelopes:[]}, pairs:[], revision:'', standard:disabledDefault('standard'), dynamics:disabledDefault('dynamics') }, persisted: false, message: '设置型号主文件夹后，通信配置才可随型号保存。' };
    const location = await this.storage(modelId, signal);
    const runtime = this.runtimeForModel(modelId);
    if (await pathExists(location.file)) {
      let runtimeAvailable = false;
      if (runtime) try { const status = await runtime.invoke('tc.interface.list', { modelId }, signal); runtimeAvailable = status.status === 'OK'; } catch { /* Saved model settings remain viewable while TC is unavailable. */ }
      return { status: 'OK', settings: parseSaved(await readFile(location.file)), persisted: true, runtimeAvailable };
    }
    const migrated = await this.legacy(modelId, signal);
    const settings: ModelCommunicationSettings | SplitFile = migrated
      ? { schemaVersion:1, revision:randomUUID(), ...migrated } : emptyFile(randomUUID());
    return this.exclusive(location.file, async () => {
      if (await pathExists(location.file)) return { status: 'OK', settings: parseSaved(await readFile(location.file)), persisted: true, runtimeAvailable: true };
      try { await this.save(location.file, settings); }
      catch (error) {
        if (!(error instanceof LibraryError) || error.status !== 'VERSION_CONFLICT') throw error;
        return { status: 'OK', settings: parseSaved(await readFile(location.file)), persisted: true, runtimeAvailable: true };
      }
      return { status:'OK', settings:parseSaved(await readFile(location.file)), persisted:true,
        ...(migrated && {migratedFromRuntime:true}), runtimeAvailable:true };
    });
  }

  /** Snapshot only an already persisted model file. Host uses this before
   * Runtime calls so scope injection cannot trigger migration or recurse. */
  async snapshot(modelId: string, signal: AbortSignal): Promise<ModelCommunicationSettings | undefined> {
    const data = await this.catalog.load(signal), model = data.models.find(item => item.id === modelId);
    if (!model?.rootPath) return undefined;
    const { file } = await this.storage(modelId, signal);
    if (!await pathExists(file)) return undefined;
    return immutable(parseSaved(await readFile(file)));
  }

  private validateConfiguration(targetType: CommunicationTarget, current: ModelCommunicationSettings, raw: unknown) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return fail('INVALID_ARGUMENT', '需要完整接口配置对象。');
    if (targetType !== 'standard' && targetType !== 'dynamics') return fail('INVALID_TARGET_TYPE', '接口目标无效。');
    const fields = raw as Record<string, unknown>;
    const named = 'interfaceId' in fields;
    if ('deleted' in fields) return fail('INVALID_INTERFACE', '已删除的接口不能直接修改。');
    const prior = named ? current.routes?.find(r => r.interfaceId === fields.interfaceId) : current[targetType];
    const identity = named ? routeIdentity(fields, (current.routes ?? []).filter(r => r !== prior), targetType) : undefined;
    if (prior && prior.targetType !== targetType) return fail('INVALID_TARGET_TYPE', '已保存的接口不可变更所属目标。');
    if (prior?.deleted && fields.restoreDefault !== true)
      return fail('INVALID_INTERFACE', '该默认接口已删除，请在通信设置中显式恢复。');
    const base = prior && !prior.deleted ? prior : defaultEndpoint(targetType);
    const merged: Record<string, unknown> = { ...base, ...raw };
    // A complete layout selection replaces legacy flags. Editing IP alone never changes framing.
    const selectedLayout = !!identity && typeof fields.standardEnvelope === 'string' && typeof fields.wrapStandard === 'boolean';
    // Legacy single-route edits need a node when converting a complete-only input.
    // Split catalogs review the destination and its allowed profiles together.
    if (prior?.completeDatagramOnly && fields.standardEnvelope === 'sunwise_control' && !fields.controlNode)
      return fail('INVALID_ENVELOPE', '请在接口与封装中选择可用于主控源包的封装。');
    if (selectedLayout && !('completeDatagramOnly' in fields)) delete merged.completeDatagramOnly;
    if (selectedLayout) {
      for (const key of ['controlDefaults', ...controlHexKeys]) if (!(key in fields)) delete merged[key];
    }
    if (selectedLayout && fields.standardEnvelope !== 'sunwise_control') {
      if (!('controlNode' in fields)) delete merged.controlNode;
      if (!('controlSplit994' in fields)) delete merged.controlSplit994;
    }
    const config = cleanEndpoint(merged, targetType);
    if (fields.targetType !== undefined && fields.targetType !== targetType)
      return fail('INVALID_TARGET_TYPE', '接口所属目标不一致。');
    if (prior && !prior.deleted && prior.completeDatagramOnly !== config.completeDatagramOnly && !(selectedLayout && prior.completeDatagramOnly))
      return fail('INVALID_ENVELOPE', '不能更改已有接口的完整报文限制。');
    if (isIP(config.host) === 0) fail('INVALID_TARGET', '目标 IP 格式无效。');
    if (!Number.isInteger(config.port) || config.port < 1 || config.port > 65535) fail('INVALID_INTERFACE', 'UDP 端口需为 1–65535。');
    if (config.mode !== 'simulation' && config.mode !== 'real') fail('INVALID_INTERFACE_MODE', '接口必须为仿真或真实设备。');
    if (typeof config.enabled !== 'boolean' || typeof config.wrapStandard !== 'boolean') fail('INVALID_INTERFACE', '接口启用与外层封装选项必须是布尔值。');
    if (targetType === 'dynamics') { delete config.standardPrefix; delete config.standardPrefixEncoding; }
    else {
      const problem = prefixProblem(config);
      if (problem) {
        if (config.wrapStandard && (config.standardEnvelope ?? 'eb65') === 'eb65') return fail(problem[0], problem[1]);
        // Switching away from EB65 hides its editor. Discard an incomplete
        // edit in that case, keeping the model's previously saved prefix.
        config.standardPrefix = base.standardPrefix;
        config.standardPrefixEncoding = base.standardPrefixEncoding;
      }
    }
    const simulationLoopback = config.host === '::1' || config.host === '0:0:0:0:0:0:0:1'
      || (isIP(config.host) === 4 && config.host.startsWith('127.'));
    if (config.mode === 'simulation' && !simulationLoopback) fail('SIMULATION_TARGET_REQUIRED', '仿真接口仅允许 loopback 目标。');
    if (!identity) return { settings: assertDistinctNames({ ...current, [targetType]: config }), configuration: config };
    const route = { ...config, ...identity };
    const routes = prior ? current.routes!.map(r => r === prior ? route : r) : [...current.routes ?? [], route];
    return { settings: assertDistinctNames({ ...current, routes }), configuration: route };
  }

  async check(modelId: string, targetType: CommunicationTarget, raw: unknown, signal: AbortSignal): Promise<SettingsResult> {
    const current = await this.get(modelId, signal); if (!current.settings) return current;
    const candidate = this.validateConfiguration(targetType, current.settings, raw);
    const runtime = this.runtimeForModel(modelId);
    if (!runtime) return { status: candidate.configuration.mode === 'real' ? 'TC_UNAVAILABLE' : 'OK', modelId, configuration: candidate.configuration, modelRevision: current.settings.revision, deviceConnectionVerified: false };
    const result = await this.invokeRuntime(runtime, 'tc.interface.review', { modelId, targetType, configuration: candidate.configuration, expectedRevision: current.settings.revision, externalStorage: true }, signal);
    return { ...result, status: String(result.status ?? 'CONFIGURATION_REVIEW_FAILED') === 'REVIEW_REQUIRED' ? 'OK' : String(result.status ?? 'CONFIGURATION_REVIEW_FAILED'), modelId, configuration: candidate.configuration, modelRevision: current.settings.revision, deviceConnectionVerified: false };
  }

  async review(modelId: string, targetType: CommunicationTarget, raw: unknown, expectedRevision: string, signal: AbortSignal): Promise<SettingsResult> {
    const current = await this.get(modelId, signal);
    if (!current.settings || current.settings.revision !== expectedRevision) return { status: 'VERSION_CONFLICT', message: '型号接口配置已变化，请重新加载。' };
    const candidate = this.validateConfiguration(targetType, current.settings, raw), runtime = this.runtimeForModel(modelId);
    if (!runtime) return { status: 'TC_UNAVAILABLE', message: '申请真实接口审核需要 VTSuite Runtime。' };
    const review = await this.invokeRuntime(runtime, 'tc.interface.review', { modelId, targetType, configuration: candidate.configuration, expectedRevision, externalStorage: true }, signal);
    if (review.status !== 'REVIEW_REQUIRED') return { ...review, status: String(review.status ?? 'CONFIGURATION_REVIEW_FAILED') };
    return { ...review, status: 'REVIEW_REQUIRED', configuration: candidate.configuration, expectedRevision };
  }

  async update(modelId: string, targetType: CommunicationTarget, raw: unknown, expectedRevision: string, bindingMessage: unknown, signal: AbortSignal): Promise<SettingsResult> {
    return this.saveEntries(modelId, [{ targetType, configuration: raw, bindingMessage }], expectedRevision, signal, false);
  }

  // All persisted addresses and profiles are edited together. Native reviews are
  // bound to each changed wire configuration and the same model revision.
  async changeSplit(modelId: string, input: unknown, expectedRevision: string, publish: boolean, approvals: unknown,
      signal: AbortSignal): Promise<SettingsResult> {
    const {file} = await this.storage(modelId, signal);
    return this.exclusive(file, async () => {
      const current = await this.snapshot(modelId, signal);
      if (!current || !expectedRevision || current.revision !== expectedRevision)
        return fail('VERSION_CONFLICT', '通信配置已变化，请刷新后重新核对。');
      const next = splitFile(input, current);
      const settings = expandSplit(next, assertSettings);
      const runtime = this.runtimeForModel(modelId);
      if (!runtime) return fail('TC_UNAVAILABLE', '保存接口与封装需要遥控运行时。');
      const checks: {args:Record<string, unknown>; binding?:string}[] = [];
      const required: string[] = [];
      for (const configuration of [settings.standard,settings.dynamics,...settings.routes ?? []]) {
        if (configuration.deleted) continue;
        const targetType = configuration.targetType;
        const previous = 'interfaceId' in configuration
          ? current.routes?.find(r => r.interfaceId === configuration.interfaceId) : current[targetType];
        if (JSON.stringify(configuration) === JSON.stringify(previous)) continue;
        const args = { modelId, targetType, configuration, expectedRevision, externalStorage:true };
        const review = await this.invokeRuntime(runtime,'tc.interface.review',args,signal);
        if (review.status !== 'REVIEW_REQUIRED' || typeof review.bindingMessage !== 'string' || !review.bindingMessage)
          return fail(String(review.status ?? 'INVALID_INTERFACE'),String(review.message ?? '接口或封装校验失败。'));
        const binding = configuration.mode === 'real' ? review.bindingMessage : undefined;
        if (binding) required.push(binding);
        checks.push({args, binding});
      }
      if (!publish) return {status:'OK', approvals:required};
      if (!Array.isArray(approvals) || approvals.length !== required.length || required.some((v,i) => approvals[i] !== v))
        return fail('HUMAN_APPROVAL_REQUIRED', '真实接口配置已变化，请重新核对。');
      for (const {args,binding} of checks) {
        signal.throwIfAborted();
        const saved = await this.invokeRuntime(runtime,'tc.interface.update',
          binding ? { ...args, bindingMessage:binding } : args,signal,!!binding);
        if (saved.status !== 'OK') return fail(String(saved.status ?? 'INVALID_INTERFACE'),String(saved.message ?? '接口校验失败。'));
      }
      signal.throwIfAborted();
      next.revision = randomUUID();
      await this.save(file, next, current.revision, current.fileSha256);
      return {status:'OK', settings:parseSaved(await readFile(file)), persisted:true, runtimeAvailable:true};
    });
  }

  async importControlRoutes(modelId: string, entries: unknown, expectedRevision: string, signal: AbortSignal): Promise<SettingsResult> {
    if (!Array.isArray(entries) || !entries.length || entries.length > controlImportLimit ||
        entries.some(entry => !entry || entry.targetType !== 'standard' || !entry.configuration?.interfaceId))
      return fail('INVALID_ARGUMENT', '请选择需要新增的主控接口。');
    return this.saveEntries(modelId, entries, expectedRevision, signal, true);
  }

  // Native validation uses external storage. Publish one new model revision only after all entries pass.
  private async saveEntries(modelId: string, entries: { targetType: CommunicationTarget; configuration: unknown; bindingMessage?: unknown }[],
      expectedRevision: string, signal: AbortSignal, addOnly: boolean): Promise<SettingsResult> {
    const location = await this.storage(modelId, signal);
    return this.exclusive(location.file, async () => {
      if (!await pathExists(location.file)) return { status: 'VERSION_CONFLICT', message: '型号通信配置不存在或尚未读取。' };
      const current = assertSettings(JSON.parse(await readFile(location.file, 'utf8')));
      if (!expectedRevision || current.revision !== expectedRevision) return { status: 'VERSION_CONFLICT', message: '型号接口配置已变化；请重新加载，旧审核不会被使用。' };
      if (current.split) return fail('INVALID_INTERFACE', '请在型号的接口与封装管理中修改分离配置。');
      let next = current;
      let saved: CommunicationEndpoint | undefined;
      const runtime = this.runtimeForModel(modelId);
      if (!runtime) return { status: 'TC_UNAVAILABLE', message: '保存通信设置需要 VTSuite Runtime。' };
      for (const { targetType, configuration: raw, bindingMessage } of entries) {
        const { configuration, settings } = this.validateConfiguration(targetType, next, raw);
        if (addOnly && (configuration.standardEnvelope !== 'sunwise_control' || !configuration.controlNode ||
            !configuration.wrapStandard ||
            (settings.routes?.length ?? 0) !== (next.routes?.length ?? 0) + 1 ||
            next.routes?.some(r => controlProfileKey(r) === controlProfileKey(configuration))))
          return fail('INVALID_INTERFACE', '主控终端的封装配置已存在或接口无效，未导入任何接口。');
        const review = await this.invokeRuntime(runtime, 'tc.interface.review', { modelId, targetType, configuration, expectedRevision, externalStorage: true }, signal);
        if (review.status !== 'REVIEW_REQUIRED') return { status: String(review.status ?? 'CONFIGURATION_REJECTED'), message: String(review.message ?? 'Native Runtime 拒绝此接口配置。') };
        const isReal = configuration.mode === 'real';
        if (isReal && (typeof bindingMessage !== 'string' || review.bindingMessage !== bindingMessage)) return { status: 'HUMAN_APPROVAL_REQUIRED', message: '请先在当前型号的配置窗口重新检查并确认这一份具体接口配置。' };
        const savedNative = isReal
          ? await this.invokeRuntime(runtime, 'tc.interface.update', { modelId, targetType, configuration, expectedRevision, externalStorage: true, bindingMessage }, signal, true)
          : await this.invokeRuntime(runtime, 'tc.interface.update', { modelId, targetType, configuration, expectedRevision, externalStorage: true }, signal);
        if (savedNative.status !== 'OK') return { status: String(savedNative.status ?? 'CONFIGURATION_REJECTED'), message: String(savedNative.message ?? 'Native Runtime 拒绝保存接口配置。') };
        next = settings;
        saved = configuration;
      }
      const revision = randomUUID();
      const settings: ModelCommunicationSettings = { ...next, revision };
      await this.save(location.file, settings, current.revision);
      return { status: 'OK', settings, ...(!addOnly && saved && { configuration: { ...saved, revision } }), persisted: true, runtimeAvailable: true };
    });
  }

  async removeRoute(modelId: string, interfaceId: string, expectedRevision: string, signal: AbortSignal): Promise<SettingsResult> {
    const { file } = await this.storage(modelId, signal);
    return this.exclusive(file, async () => {
      if (!await pathExists(file)) return fail('VERSION_CONFLICT', '接口配置文件已移除。');
      const current = assertSettings(JSON.parse(await readFile(file, 'utf8')));
      if (current.revision !== expectedRevision) return fail('VERSION_CONFLICT', '接口配置已变化，请重新打开。');
      if (current.split) return fail('INVALID_INTERFACE', '请在型号的接口与封装管理中删除接口。');
      const settings = { ...current, revision: randomUUID() };
      if (interfaceId === 'standard' || interfaceId === 'dynamics') {
        if (current[interfaceId].deleted) return fail('INVALID_INTERFACE', '接口已删除。');
        settings[interfaceId] = disabledDefault(interfaceId);
      } else {
        if (!current.routes?.some(r => r.interfaceId === interfaceId)) return fail('INVALID_INTERFACE', '接口不存在。');
        settings.routes = current.routes.filter(r => r.interfaceId !== interfaceId);
      }
      signal.throwIfAborted();
      await this.save(file, settings, current.revision);
      return { status: 'OK', settings, persisted: true };
    });
  }

  private async invokeRuntime(runtime: CommunicationNativeAdapter, method: string, args: Record<string, unknown>, signal: AbortSignal, confirm = false) {
    try { return await (confirm ? runtime.confirm(method, args, signal) : runtime.invoke(method, args, signal)); }
    catch (error) {
      const value = error as { code?: unknown; status?: unknown; message?: unknown };
      if (signal.aborted) throw error;
      const code = typeof value.code === 'string' ? value.code : typeof value.status === 'string' ? value.status : 'TC_UNAVAILABLE';
      return { status: code, message: typeof value.message === 'string' ? value.message : String(error) };
    }
  }
}

// Also support Host adapters that expose only the catalog (legacy API).
const byCatalog = new WeakMap<CatalogService, ModelCommunicationSettingsService>();
export function communicationSettingsFor(catalog: CatalogService) {
  if (!catalog || typeof catalog !== 'object' || typeof catalog.load !== 'function')
    throw new LibraryError('CATALOG_UNAVAILABLE', '型号库不可用，无法访问通信设置。');
  let service = byCatalog.get(catalog);
  if (!service) {
    service = new ModelCommunicationSettingsService(catalog);
    byCatalog.set(catalog, service);
  }
  return service;
}
