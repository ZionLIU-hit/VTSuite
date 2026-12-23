import { binRoute, type RouteRule } from '../../vtsuite-telecommand-ui/src/route-defaults.js';
import type { PendingRoute } from '../../vtsuite-telecommand-ui/src/pending.js';
import { resolveBinding } from '../../vtsuite-telecommand-ui/src/route-pairs.js';
import { displayCommandCode } from '../../vtsuite-telecommand-ui/src/bin-identity.js';
import type { VTSuiteWorkbench } from '../../vtsuite-library-ui/src/workbench.js';
import type { EditorResources } from './step-editor.js';
import type { Json, Payload, Specification } from './model.js';

const lists = {
  'tc.protocol.list': { rows: 'protocols', limit: 500 },
  'tc.bin.list': { rows: 'items', limit: 2000 },
  'tc.command.list': { rows: 'commands', limit: 200 },
} as const;
type ListMethod = keyof typeof lists;
export type CommandRead = (method: ListMethod, args: Json, signal?: AbortSignal) => Promise<Json>;
export type CommandOption = { payloadSemantics?: string; hasControl?: boolean; defaultInterfaceId?: string; id: string; label: string; vtcNode?: string; targetType?: string; path?: string; displayFolder?: string;
  code?: string; originalLabel?: string; category?: string; specialKind?: 'parameter_injection' | 'telemetry_replacement' };

// Picker labels may include a code and a disambiguating path. Neither belongs
// in a new step title. Match only the catalog's actual code, never arbitrary digits.
export function commandStepName(row: CommandOption, bin: boolean) {
  const code = bin ? row.code : displayCommandCode(row.id, row.vtcNode);
  let name = (row.originalLabel ?? row.label).trim();
  if (bin && row.path === name) name = name.split(/[\\/]/).pop() || name;
  if (code && name.startsWith(code + ' ')) name = name.slice(code.length).trim();
  // Some B workbooks repeat the serial in the name itself (BZ2001转太阳定向).
  if (code && /^[A-Za-z]{1,8}\d+$/.test(code) && name.startsWith(code) && /^[\s_\-—\u3400-\u9fff]/.test(name.slice(code.length)))
    name = name.slice(code.length).replace(/^[\s_\-—]+/, '') || name;
  return name || row.label;
}

type RouteSource = Pick<CommandOption, 'defaultInterfaceId' | 'targetType' | 'vtcNode' | 'payloadSemantics' | 'hasControl'>;

// Share the TC assignment order: explicit command assignment, then content group.
// A stale explicit ID must stay visible and block review instead of retargeting.
export function initialCommandRoute(source: RouteSource, interfaces?: Json[], rules: RouteRule[] = [],
    kind: 'bin' | 'protocol' = 'bin'):
    Pick<Payload, 'target_type' | 'interface_id' | 'interface_name'> {
  const routes = (interfaces ?? []) as unknown as PendingRoute[];
  // The TC queue never applies a raw BIN group to an ordinary protocol.
  const groups = kind === 'protocol' && !source.vtcNode ? [] : rules;
  const { route: candidate, rule } = binRoute(routes, groups, { ...source, vtcControl: source.hasControl });
  const id = rule?.interfaceId;
  const legacy = id === 'standard' || id === 'dynamics';
  const route = candidate ?? resolveBinding(routes, id);
  return {
    ...(source.targetType && { target_type: source.targetType }),
    interface_id: route?.interfaceId ?? (legacy ? '' : id ?? ''),
    ...(route?.interfaceName && { interface_name: route.interfaceName }),
  };
}

// Editable steps follow the same assignment as the command catalog. Published
// snapshots and complete scene frames keep their reviewed destination.
export function inheritDraftRoutes(spec: Specification,
    resources: Pick<EditorResources, 'interfaces' | 'bins' | 'catalog' | 'routeRules'>): Specification {
  if (spec.review_status !== 'DRAFT' || !resources.interfaces) return spec;
  const routes = resources.interfaces as unknown as PendingRoute[];
  let bins: Map<string, CommandOption> | undefined;
  let commands: Map<string, CommandOption> | undefined;
  function inherit(payload?: Payload) {
    if (!payload || payload.scene_frame) return payload;
    let row: CommandOption | undefined;
    const bin = payload.command_source === 'bin' || payload.command_source === 'bin_artifact';
    if (bin && payload.bin_resource_id) {
      bins ??= new Map(resources.bins.map(item => [item.id, item]));
      row = bins.get(payload.bin_resource_id);
    } else if (!bin && payload.protocol_resource_id && payload.command_id) {
      commands ??= new Map(resources.catalog?.rows.map(item => [JSON.stringify([item.protocolResourceId, item.id]), item]));
      row = commands.get(JSON.stringify([payload.protocol_resource_id, payload.command_id]));
    }
    if (!row) return payload;
    const binding = initialCommandRoute(row, resources.interfaces, resources.routeRules, bin ? 'bin' : 'protocol');
    // An unassigned catalog row must not erase an existing step binding.
    if (!binding.interface_id) return payload;
    // A missing ID historically selected the target's legacy alias. An empty
    // string is an explicitly unassigned new step. Never let a catalog refresh
    // replace a missing/disabled route or cross from simulation to real.
    const oldId = payload.interface_id ?? payload.interfaceId ?? payload.target_type ?? payload.targetType ?? row.targetType;
    if (oldId) {
      const prior = typeof oldId === 'string' && resolveBinding(routes, oldId);
      const next = resolveBinding(routes, binding.interface_id);
      if (!prior || !prior.enabled || prior.deleted || !next?.enabled || next.deleted ||
          prior.mode !== next.mode) return payload;
    }
    if (payload.interface_id === binding.interface_id && payload.interface_name === binding.interface_name &&
        payload.interfaceId == null && payload.interfaceName == null &&
        (!binding.target_type || payload.target_type === binding.target_type)) return payload;
    const { interfaceId, interfaceName, interface_name, ...rest } = payload;
    return { ...rest, ...binding };
  }
  const steps = spec.steps.map(step => {
    if (step.step_kind === 'COMMAND') {
      const payload = inherit(step.payload);
      return payload === step.payload ? step : { ...step, payload };
    }
    const branches = step.payload?.conditional_branches;
    if (step.step_kind !== 'CONDITIONAL_SINGLE' || !branches?.length) return step;
    const next = branches.map(branch => {
      const payload = inherit(branch.payload);
      return payload === branch.payload ? branch : { ...branch, payload };
    });
    return next.every((branch, i) => branch === branches[i]) ? step
      : { ...step, payload: { ...step.payload, conditional_branches: next } };
  });
  return steps.every((step, i) => step === spec.steps[i]) ? spec : { ...spec, steps };
}

// Only request summaries. In particular, do not open a BIN or load the fields of
// every command in a protocol just to populate the authoring picker.
async function readList(read: CommandRead, method: ListMethod, args: Json, signal?: AbortSignal) {
  const { rows, limit } = lists[method];
  const result = new Map<string, CommandOption>();
  const commands = method === 'tc.command.list';
  let offset = 0;
  let version: unknown;
  for (;;) {
    signal?.throwIfAborted();
    const page = await read(method, { ...args, offset, limit }, signal);
    signal?.throwIfAborted();
    if (page.status && page.status !== 'OK') throw new Error(String(page.message || '遥控资源读取失败。'));
    if (commands && offset && page.protocolVersion !== version) throw new Error('遥控协议在读取期间发生变化，请重新选择。');
    version = page.protocolVersion;
    const items = page[rows];
    if (!Array.isArray(items)) throw new Error('无法读取遥控资源列表，请刷新后重试。');
    for (const item of items) {
      if (!item || typeof item !== 'object') continue;
      const source = item as Json;
      if (method === 'tc.bin.list' && source.status && source.status !== 'OK') continue;
      const row: Json = method === 'tc.bin.list'
        ? { ...source, ...(source.metadata as Json), resourceId: source.resourceId }
        : source;
      // The runtime resolves overlapping registrations to the most specific
      // owner. Reconstructing IDs from sourceId would lose directory members.
      const id = commands ? row.command_id : row.resourceId;
      if (row.exists === false || row.enabled === false || typeof id !== 'string' || !id || result.has(id)) continue;
      const name = typeof row.name === 'string' ? row.name.trim() : '';
      const path = !commands && typeof row.path === 'string' ? row.path : undefined;
      const bin = method === 'tc.bin.list';
      // This virtual folder is a list projection, never part of the resource ID or physical path.
      const displayFolder = bin && typeof source.displayFolder === 'string' ? source.displayFolder.trim() : '';
      const code = bin && typeof row.commandCode === 'string' ? row.commandCode.trim() : '';
      const title = bin && typeof row.commandName === 'string' ? row.commandName.trim() : '';
      const category = typeof row.category === 'string' ? row.category.trim() : '';
      const displayCode = displayCommandCode(commands ? id : code, row.vtcNode);
      const label = commands ? (name && name !== id ? displayCode + ' ' + name : displayCode)
        : [displayCode, title || name || path?.split(/[\\/]/).at(-1)].filter(Boolean).join(' ');
      if (!label) continue;
      const target = row.target_type ?? row.targetType;
      result.set(id, { id, label, ...(bin && displayCode ? { code: displayCode } : {}), ...(path ? { path } : {}),
        ...(displayFolder ? { displayFolder } : {}),
        ...(typeof row.defaultInterfaceId === 'string' && row.defaultInterfaceId.trim()
          ? { defaultInterfaceId: row.defaultInterfaceId.trim() } : {}),
        ...(category ? { category } : {}),
        ...(bin && typeof row.payloadSemantics === 'string' && { payloadSemantics: row.payloadSemantics }),
        ...((row.hasControl === true || row.vtcControl || row.vtcControlOverride) ? { hasControl: true } : {}),
        ...(typeof row.vtcNode === 'string' && row.vtcNode ? { vtcNode: row.vtcNode } : {}),
        ...(row.specialKind === 'parameter_injection' || row.specialKind === 'telemetry_replacement' ? { specialKind: row.specialKind } : {}),
        ...(typeof target === 'string' && target ? { targetType: target } : {}) });
    }
    const next = page.nextOffset;
    if (next == null) break;
    if (typeof next !== 'number' || !Number.isSafeInteger(next) || next <= offset || !items.length ||
        (typeof page.total === 'number' && next >= page.total))
      throw new Error('遥控资源分页异常，请刷新后重试。');
    offset = next;
  }
  const options = [...result.values()];
  if (!commands) {
    const names = new Set<string>(), duplicates = new Set<string>();
    for (const { label } of options) {
      if (names.has(label)) duplicates.add(label);
      names.add(label);
    }
    for (const item of options) {
      if (item.path && duplicates.has(item.label)) {
        item.originalLabel = item.label;
        item.label = item.path.endsWith(item.label) ? item.path : item.label + ' · ' + item.path;
      }
    }
  }
  return options;
}

export const loadProtocolFiles = (read: CommandRead, signal?: AbortSignal) =>
  readList(read, 'tc.protocol.list', {}, signal);
export const loadBinFiles = (read: CommandRead, signal?: AbortSignal) =>
  readList(read, 'tc.bin.list', { openedOnly: true, authoringSummary: true }, signal);

export async function loadCommandFiles(read: CommandRead, signal?: AbortSignal) {
  const [protocols, bins] = await Promise.all([loadProtocolFiles(read, signal), loadBinFiles(read, signal)]);
  return { protocols, bins };
}

export async function loadCommands(read: CommandRead, protocolResourceId: string, signal?: AbortSignal) {
  if (!protocolResourceId) return [];
  return readList(read, 'tc.command.list', { protocolResourceId }, signal);
}

// The TC store replaces its immutable BIN array on edits. Reuse the exact
// snapshot string for repeated React reads while the operator switches steps.
const sourceSignatures = new WeakMap<object, { header: string; value: string }>();
// Use the protocol actually open in this model. Parsed files in the runtime
// include cached and historical protocols, so PARSED is not a selection.
export function activeCommandSource(selection: VTSuiteWorkbench['telecommandSelection'], modelId: string) {
  const state = selection?.getSnapshot();
  if (!state || state.modelId !== modelId) return '';
  const protocol = state.protocol;
  // A filtered TC page is neither a workset nor a change notification. Only
  // older hosts without a revision need the fallback signature below.
  if (state.catalogRevision !== undefined) return JSON.stringify([protocol?.resourceId ?? '',
    protocol?.file?.name ?? '', protocol?.version ?? '']);
  const fields = [protocol?.resourceId ?? '', protocol?.file?.name ?? '', protocol?.version ?? '', state.binTotal];
  const header = JSON.stringify(fields);
  const last = sourceSignatures.get(state.bins);
  if (last?.header === header) return last.value;
  const value = JSON.stringify([...fields, state.bins.map(item => item.resourceId)]);
  sourceSignatures.set(state.bins, { header, value });
  return value;
}
export function currentProtocols(source: string, catalog: CommandOption[] | undefined): CommandOption[] {
  if (!source) return [];
  const [id, label] = JSON.parse(source);
  return id ? [catalog?.find(item => item.id === id) ?? { id, label: label || '当前遥控协议' }] : [];
}
