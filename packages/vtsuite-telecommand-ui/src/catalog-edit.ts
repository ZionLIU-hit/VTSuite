import { commandControl, controlDraft, type ControlDraft } from './command-control.js';
import type { TcResult } from './remote.js';
import type { TelecommandController } from './controller.js';
import { acceptsContent, routeOptions, type PendingRoute } from './pending.js';
import { binRoute, endpointId, type RouteRule } from './route-defaults.js';

export const bDestinations = {
  VXWORK: '前置站 VX', VXWORKBB: '系统管理单元', VXWORKB: '综1模拟器', VXWORKC: '高通模拟器',
};
type Metadata = { commandCode: string; category: string; targetType: string; payloadSemantics: string };
export type CatalogValues = Partial<Metadata> & { control?: ControlDraft; name: string; hex: string; node: string; defaultInterfaceId: string };
export type CatalogCommand = CatalogValues & {
  resourceId: string; revision: string; commandCode: string; isB: boolean;
  targetType: string; payloadSemantics: string; inherited?: ControlDraft;
  editableMetadata?: boolean; managedArtifact?: boolean; sourceCommandId?: string; payloadHash?: string;
  file?: { name: string; path: string; size: number };
};
export interface CatalogEdit {
  model: string; original: CatalogCommand; categories?: string[]; routes: PendingRoute[]; saved(): void;
}
const normalized = (hex: string) => hex.replace(/\s/g, '').toUpperCase();

export function catalogDraft(edit: CatalogEdit, values: CatalogValues, routes = edit.routes) {
  const { original } = edit;
  const hex = normalized(values.hex), name = values.name.trim();
  const max = original.isB ? 16383 : 65535;
  const node = original.isB ? values.node : original.node;
  const metadata: Partial<Metadata> = {};
  if (original.editableMetadata) {
    const code = (values.commandCode ?? original.commandCode).trim().toUpperCase();
    const category = (values.category ?? original.category ?? '').trim();
    if (code !== original.commandCode.trim().toUpperCase()) metadata.commandCode = code;
    if (category !== (original.category ?? '').trim()) metadata.category = category;
    if (!original.managedArtifact && values.payloadSemantics !== undefined && values.payloadSemantics !== original.payloadSemantics)
      metadata.payloadSemantics = values.payloadSemantics;
    if (!original.managedArtifact && values.targetType !== undefined && values.targetType !== original.targetType)
      metadata.targetType = values.targetType;
  }
  const targetType = metadata.targetType ?? original.targetType;
  const payloadSemantics = metadata.payloadSemantics ?? original.payloadSemantics;
  const { control, issue: controlIssue } = commandControl(values.control);
  const controlChanged = JSON.stringify(control) !== JSON.stringify(commandControl(original.control).control);
  // A main-control endpoint with no defaults can be selected for editing.
  // Recheck the actual binding before save. Other incompatibilities stay hidden.
  const options = routeOptions(routes, targetType).filter(r =>
    r.enabled && r.revision && acceptsContent(r, payloadSemantics, node || undefined, true));
  const selected = options.find(r => endpointId(r) === values.defaultInterfaceId);
  const needsControl = selected && !acceptsContent(selected, payloadSemantics, node || undefined, !!values.control);
  const issue = !name || name.length > 160 || /[\x00-\x1f\x7f]/.test(name) ? '请输入 1 至 160 个字符的指令名称。'
    : metadata.commandCode && (metadata.commandCode.length > 48 || /[\s\x00-\x1f\x7f]/.test(metadata.commandCode))
      ? '编号最多 48 个字符，不能包含空格或控制字符。'
    : metadata.category && (metadata.category.length > 64 || /[\x00-\x1f\x7f]/.test(metadata.category))
      ? '分类最多 64 个字符，不能包含控制字符。'
    : !['standard', 'dynamics'].includes(targetType) ? '请选择指令类别。'
    : !['command_payload', 'full_datagram', 'unknown'].includes(payloadSemantics) ? '请选择内容语义。'
    : values.control && (targetType !== 'standard' || payloadSemantics !== 'command_payload')
      ? '仅标准指令内容可指定主控封装参数，请先取消本条覆盖。'
    : !hex ? '请输入码字。'
    : /[^0-9A-F]/.test(hex) ? '码字只接受十六进制字符和空白。'
    : hex.length % 2 ? '码字需要每两位组成一个字节。'
    : hex.length > 2 * max ? '码字最多 ' + max + ' 字节。'
    : original.isB && !Object.hasOwn(bDestinations, node) ? '请选择发送方向。'
    : controlIssue || (needsControl ? '该主控接口未配置默认参数，请指定本条参数或先在接口设置中配置默认值。'
      : values.defaultInterfaceId && !selected ? '默认接口不可用，请重选或改为按发送管理分配。' : '');
  const dirty = !!Object.keys(metadata).length || controlChanged || name !== original.name || hex !== normalized(original.hex) || node !== original.node ||
    values.defaultInterfaceId !== original.defaultInterfaceId;
  return { metadata, targetType, payloadSemantics, controlChanged, control, name, hex, node, defaultInterfaceId: values.defaultInterfaceId, selected, issue, dirty, options };
}

export function catalogEditRoute(draft: ReturnType<typeof catalogDraft>, routes: PendingRoute[], rules: RouteRule[]) {
  if (draft.defaultInterfaceId) return { route: draft.selected, assignment: '指定' };
  const { targetType, payloadSemantics, node, control } = draft;
  const { route, rule } = binRoute(routeOptions(routes, targetType), rules,
    { targetType, payloadSemantics, vtcNode: node, vtcControl: control });
  return { route: route && draft.options.includes(route) ? route : undefined, assignment: rule ? '分组' : '自动' };
}

// A resolved group or automatic interface is used only to simulate the wire
// bytes. Saving must keep the implicit binding so future group changes apply.
export function catalogEditArgs(edit: CatalogEdit, draft: ReturnType<typeof catalogDraft>, route = draft.selected) {
  const { resourceId, revision } = edit.original;
  const { metadata, controlChanged, control, name, hex, node } = draft;
  return { resourceId, revision, name, hex, node, ...metadata, ...(controlChanged && { vtcControl: control ?? null }),
    defaultInterfaceId: route ? endpointId(route) : '', interfaceRevision: route?.revision ?? '' };
}

export function catalogFrames(result: TcResult, id: string) {
  const { hex, datagramSizes } = result;
  if (result.resourceId !== id || typeof hex !== 'string' || /[^A-F0-9]/.test(hex) ||
      !Array.isArray(datagramSizes) || !datagramSizes.length ||
      !datagramSizes.every(n => Number.isSafeInteger(n) && n > 0) ||
      datagramSizes.reduce((sum, n) => sum + n, 0) * 2 !== hex.length)
    throw Error('预览结果不完整，请重新核对指令与接口。');
  let offset = 0;
  return datagramSizes.map(size => {
    const data = hex.slice(offset, offset + size * 2);
    offset += size * 2;
    return data.match(/../g)!.join(' ');
  });
}

export async function openCatalogEdit(controller: TelecommandController, model: string, resourceId: string,
    routes: PendingRoute[], saved: () => void, categories?: string[]) {
  const live = () => {
    const s = controller.getSnapshot();
    return s.modelId === model && s.page === 'catalog' && !s.modal && !s.binSettingsDirty;
  };
  if (!live()) return;
  await controller.work('读取指令', async id => {
    const data = await controller.request('catalog_edit', { action: 'open', resourceId }, id);
    if (!live()) return;
    if (data.resourceId !== resourceId || !data.revision || typeof data.name !== 'string' || typeof data.hex !== 'string')
      throw Error('指令内容读取不完整，请刷新指令库。');
    const original: CatalogCommand = {
      resourceId, revision: data.revision, name: data.name, hex: data.hex, commandCode: data.commandCode ?? '',
      isB: data.isB === true, node: data.node ?? '', defaultInterfaceId: data.defaultInterfaceId ?? '',
      control: controlDraft(data.vtcControlOverride ?? data.vtcControl),
      inherited: data.node ? controlDraft(data.vtcControl) : undefined,
      targetType: data.targetType, payloadSemantics: data.payloadSemantics,
      managedArtifact: data.managedArtifact === true,
      editableMetadata: data.editableMetadata === true && !data.node && !data.isB,
      category: data.category ?? '', file: data.file, sourceCommandId: data.sourceCommandId, payloadHash: data.payloadHash,
    };
    const edit: CatalogEdit = { model, original, routes, saved, categories };
    controller.patch({ modal: { kind: 'catalog-edit', edit } }, id);
  }, true, model);
}

export async function saveCatalogEdit(controller: TelecommandController, edit: CatalogEdit, values: CatalogValues, routes = edit.routes) {
  const s = controller.getSnapshot();
  if (s.modelId !== edit.model || s.modal?.edit !== edit || s.busy || s.page !== 'catalog' || s.binSettingsDirty) return;
  const draft = catalogDraft(edit, values, routes);
  if (draft.issue || !draft.dirty) return;
  const { resourceId } = edit.original;
  await controller.work('保存指令', async id => {
    const result = await controller.request('catalog_edit', { action: 'save', ...catalogEditArgs(edit, draft) }, id);
    if (result.resourceId !== resourceId) throw Error('保存结果与当前指令不一致，请刷新指令库。');
    edit.saved();
    const current = controller.getSnapshot();
    const staged = current.modelId === id && current.pending.some(r =>
      r.source.kind === 'bin' && r.source.resourceId === resourceId && !r.result);
    // Never rewrite staged payload hashes, routes or names. The existing send
    // checks will reject obsolete rows until the user adds the edited command.
    controller.patch({ modal: null, binId: '', binInfo: undefined, binSettings: {}, binHex: undefined,
      binHexStale: false, binVerifiedHash: undefined, inspectedPending: undefined, decoded: undefined,
      notice: staged ? '指令已保存。待发区仍为旧版本，请移除后重新加入。' : '指令已保存。' }, id);
    controller.catalogChanged(id);
  }, true, edit.model);
}
