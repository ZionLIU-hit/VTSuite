import type { TypertRegistry } from '@deepseek-ai/dsh-typert-registry';
import type { Context } from '@deepseek-ai/cordis';
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol';
import { realpath } from 'node:fs/promises';
import path from 'node:path';
import type { createServices } from '../../vtsuite-library/src/tools/index.js';
import { inspectSourcePath } from '../../vtsuite-library/src/catalog/catalog.js';
import { sourceRoot, resourceId, stableResourceId } from '../../vtsuite-library/src/search/resources.js';
import { LibraryScopeResolver, runtimeErrorResult } from '../../vtsuite-runtime-host/src/access.js';
import { RuntimeFailure } from '../../vtsuite-runtime-host/src/manager.js';
import type { TelecommandService } from '../../vtsuite-telecommand/src/service.js';
import { listProtocolFolders, protocolDestination } from '../../vtsuite-telecommand/src/protocol-folder.js';
import { telecommandRemote } from './remote.js';
import type { WindowManager } from '../../vtsuite-library-ui/src/window-manager.js';
import { preparesSend } from '../../vtsuite-telecommand/src/send-method.js';
import { protocolSelection } from './protocol-selection.js';
import { checkSendOwner, checkTestingReader } from './send-owner.js';
import { storeSplitRange } from './zlq-split-store.js';
import { listBinFolders, prepareBinDirectory, resolveBinDirectory } from './bin-directory.js';
import { importLocalBin, inspectLocalBin } from './local-bin.js';
import { injectionFormats } from './injection-format-store.js';
import { SceneStore } from './scene-store.js';
import { VtcCatalogStore } from './vtc-catalog-store.js';
import { ParameterTableStore } from './parameter-table-store.js';
export const name = 'vtsuite-telecommand-ui';
export const inject = ['typert', 'vtsuiteLibrary'];
export class TelecommandGateway extends TypertRemoteService {
  private readonly scenes = new SceneStore();
  private readonly catalogs = new VtcCatalogStore();
  private readonly parameterTables = new ParameterTableStore();
  static inject = inject;
  constructor(ctx: Context) { super(ctx, 'vtsuiteTelecommandUi', { namespace: 'vtsuiteTc' }); (ctx.typert as TypertRegistry).register({ package: telecommandRemote.package, face: 'host', schemas: [], model: { services: [], events: [], objects: [] }, invocations: telecommandRemote.descriptors }); }
  @Remote
  async request(operation: string, args: Record<string, unknown>, signal: AbortSignal) {
    try {
      const library = this.ctx.get('vtsuiteLibrary') as ReturnType<typeof createServices>;
      const service = this.ctx.get('vtsuiteTelecommand') as TelecommandService | undefined;
      if (['vt_policy_get', 'vt_policy_set', 'synchronize'].includes(operation)) {
        if (!service) throw new RuntimeFailure('CAPABILITY_UNAVAILABLE', '遥控服务未启用。');
        if (operation === 'vt_policy_get') return await service.policyForUi(args, signal);
        if (operation === 'vt_policy_set') { await service.policy.set(args.mode); return { status: 'OK', available: true, ...service.policy.snapshot() }; }
        return JSON.parse(JSON.stringify(await service.synchronize(args, signal)));
      }
      if (operation === 'status') return JSON.parse(JSON.stringify(service ? await service.status() : { status: 'CAPABILITY_UNAVAILABLE', message: '遥控服务未启用或缺少依赖，请检查工作台配置。' }));
      if (operation === 'restart') { if (!service) throw new RuntimeFailure('CAPABILITY_UNAVAILABLE', '遥控服务未启用或缺少依赖。'); return JSON.parse(JSON.stringify(await service.restartForOperator())); }
      const access = new LibraryScopeResolver(library), scope = await access.forModel(args.modelId, signal);
      if (operation === 'protocol_selection') {
        const ui = this.ctx.get('vtsuiteLibraryUi') as { windowManager?: WindowManager } | undefined;
        access.checkReferences(scope, args);
        const verify = args.action === 'read' && args.reader === 'vtsuite-testing' ? checkTestingReader : checkSendOwner;
        return await protocolSelection(library.catalog.filename, scope, args, signal,
          () => verify(ui?.windowManager, scope.modelId, args.windowContext));
      }
      if (operation === 'injection_formats') return await injectionFormats(scope, args, signal);
      if (operation === 'scene') {
        if (!service) throw new RuntimeFailure('CAPABILITY_UNAVAILABLE', '遥控服务未启用。');
        return await this.scenes.request(scope, args, signal, async multiple => {
          const picker = this.ctx.get('vtsuiteLibraryUi') as { request(op: string, args: Record<string, string>, signal: AbortSignal): Promise<any> } | undefined;
          const result = await picker?.request('pick_file', {purpose: multiple ? 'scene-batch' : 'scene'}, signal);
          if (result?.status !== 'OK') throw new RuntimeFailure('FILE_PICK_FAILED', '请选择 XLSX 工作簿。');
          return result.paths ?? (result.path ? [result.path] : []);
        }, async (parts, targetType) => {
          const fresh = await access.forModel(scope.modelId, signal);
          const rows = parts.map(part => ({ ...part, targetType, payloadSemantics:'full_datagram' }));
          const result = await service.runtime.call('tc.bin.workset.openBatch',
            access.nativeArguments(fresh, {modelId:scope.modelId, scene:true, sceneKind:args.kind, rows}), signal);
          if (result.status !== 'OK' || result.count !== rows.length)
            throw new RuntimeFailure('SCENE_BATCH_FAILED','场景帧未完整登记，请检查工作集。');
        });
      }
      if (operation === 'catalog_edit') {
        if (!service) throw new RuntimeFailure('CAPABILITY_UNAVAILABLE', '遥控服务未启用。');
        if (args.action !== 'open' && args.action !== 'save' && args.action !== 'preview' && args.action !== 'routePreview' && args.action !== 'routeApply') throw new RuntimeFailure('INVALID_ARGUMENT','无效的指令编辑操作。');
        return service.editCatalogForOperator(args.action, scope, args, signal);
      }
      if (operation === 'vtc_catalog') {
        if (!service) throw new RuntimeFailure('CAPABILITY_UNAVAILABLE', '遥控服务未启用。');
        return await this.catalogs.request(scope, args, signal, async () => {
          const picker = this.ctx.get('vtsuiteLibraryUi') as { request(op: string, args: {}, signal: AbortSignal): Promise<any> } | undefined;
          const result = await picker?.request('pick_file', args.action==='pick_b'?{purpose:'b-workbook'}:{}, signal);
          if (result?.status !== 'OK') throw new RuntimeFailure('FILE_PICK_FAILED', '无法选择 VTC 协议文件。');
          return result.path || null;
        }, (id, replaceWorkbook, workbookOnly) => service.forModel('tc.bin.workset.openDirectory',
          { modelId: scope.modelId, resourceId: id, ...(replaceWorkbook ? { replaceWorkbook: true } : {}), ...(workbookOnly ? { workbookOnly:true } : {}) }, signal),
        async file => {
          const source = await library.catalog.register({modelId: scope.modelId, path: file, displayName: 'VTC · ' + path.basename(path.dirname(file)),
            category: '协议与配置', resourceKind: 'tc_protocol'}, signal);
          return resourceId(source.id, '');
        }, (resourceId, offset) => service.editCatalogForOperator('changes', scope, { resourceId, offset }, signal));
      }
      if (operation === 'split_store') return await storeSplitRange(scope, args, signal);
      if (operation === 'parameter_table') {
        return await this.parameterTables.request(scope, args, signal, async () => {
          const picker = this.ctx.get('vtsuiteLibraryUi') as { request(operation: string, args: Record<string, unknown>, signal: AbortSignal): Promise<unknown> } | undefined;
          if (!picker) throw new RuntimeFailure('PICKER_UNAVAILABLE', '原生文件选择器不可用。');
          const picked = await picker.request('pick_file', {}, signal) as { status: string; path?: string; message?: string };
          if (picked.status !== 'OK') throw new RuntimeFailure('FILE_PICK_FAILED', picked.message ?? '无法选择参数总表。');
          return picked.path || null;
        });
      }
      if (operation === 'resolve_path') {
        if (args.binDirectory === true) return await resolveBinDirectory(scope, args.path, signal);
        if (args.prepareBinDirectory === true) return await prepareBinDirectory(scope, args.path, signal);
        const selected = await inspectSourcePath(args.path, signal), actual = await realpath(selected.absolutePath);
        for (const source of scope.sources) {
          let root: string; try { root = await sourceRoot(source, signal); } catch { continue; }
          const relative = path.relative(root, actual);
          const same = relative === '', inside = same || !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep);
          if (source.type === 'file' ? same : inside) {
            const relativePath = source.type === 'file' ? '' : relative.replaceAll('\\', '/');
            const id = await stableResourceId(source, relativePath, signal);
            return { status: 'OK', resourceId: id, sourceId: source.id, relativePath, path: selected.absolutePath, type: selected.type };
          }
        }
        return { status: 'REGISTRATION_REQUIRED', path: selected.absolutePath, type: selected.type, message: '此路径尚未登记到当前型号。可先登记引用，再打开；不会复制原文件。' };
      }
      if (operation === 'inspect_local_bin') return await inspectLocalBin(scope, args.path, signal);
      if (operation === 'import_local_bin') {
        if (!service) throw new RuntimeFailure('CAPABILITY_UNAVAILABLE', '遥控服务未启用。');

        return await importLocalBin(scope, args, library.catalog, service, signal);
      }
      if (operation === 'pick_path') {
        const picker = this.ctx.get('vtsuiteLibraryUi') as { request(operation: string, args: Record<string, unknown>, signal: AbortSignal): Promise<unknown> } | undefined;
        if (!picker) throw new RuntimeFailure('PICKER_UNAVAILABLE', '请手动填写路径，或启用型号工作台的原生路径选择能力。');
        return await picker.request('pick_file', args.purpose === 'bin' ? { purpose: 'bin' } : {}, signal);
      }
      if (operation === 'bin_folders')
        return await listBinFolders(scope, String(args.sourceId ?? ''), String(args.folder ?? ''), signal);
      if (operation === 'protocol_folders')
        return await listProtocolFolders(scope, String(args.sourceId ?? ''), String(args.folder ?? ''), signal);
      if (operation === 'create_model_protocol') {
        if (!service) throw new RuntimeFailure('CAPABILITY_UNAVAILABLE', '遥控服务未启用。');
        const target = await protocolDestination(scope, String(args.sourceId ?? ''), String(args.folder ?? ''), String(args.relativePath ?? ''), signal);
        return await service.createPickedProtocol(target.destination, target.registration, target.scope, signal);
      }
      if (operation === 'prepare_picked_protocol_import') {
        if (!service) throw new RuntimeFailure('CAPABILITY_UNAVAILABLE', '遥控服务未启用。');
        const picker = this.ctx.get('vtsuiteLibraryUi') as { request(operation: string, args: Record<string, unknown>, signal: AbortSignal): Promise<unknown> } | undefined;
        if (!picker) throw new RuntimeFailure('PICKER_UNAVAILABLE', '原生文件选择器不可用。');
        const picked = await picker.request('pick_file', {}, signal) as { status?: string; path?: string | null; message?: string };
        if (picked.status !== 'OK') throw new RuntimeFailure('FILE_PICK_FAILED', picked.message ?? '无法读取选择的协议文件。');
        if (!picked.path) return { status: 'OK', cancelled: true };
        const selected = await inspectSourcePath(picked.path, signal);
        if (selected.type !== 'file' || !/\.(json|xml)$/i.test(selected.absolutePath)) {
          throw new RuntimeFailure('FORMAT_UNSUPPORTED', '请选择 JSON 或 XML 遥控协议文件。');
        }
        return JSON.parse(JSON.stringify(await service.preparePickedProtocolImport(
          selected.absolutePath, String(args.restoreProtocolResourceId ?? ''), scope, signal,
        )));
      }
      if (operation === 'commit_picked_protocol_import') {
        if (!service) throw new RuntimeFailure('CAPABILITY_UNAVAILABLE', '遥控服务未启用。');
        return JSON.parse(JSON.stringify(await service.commitPickedProtocolImport(String(args.token ?? ''),
          String(args.destinationSourceId ?? ''), String(args.relativePath ?? ''), scope, signal, String(args.folder ?? ''))));
      }
      if (operation === 'cancel_picked_protocol_import') {
        if (!service) throw new RuntimeFailure('CAPABILITY_UNAVAILABLE', '遥控服务未启用。');
        return service.cancelPickedProtocolImport(String(args.token ?? ''), scope.modelId);
      }
      if (operation === 'locate') { access.checkReferences(scope, args); return await library.native.locate(String(args.resourceId), true, signal); }
      if (!service) throw new RuntimeFailure('CAPABILITY_UNAVAILABLE', '遥控服务未启用或缺少依赖。');
      if (operation === 'api' || operation === 'confirm_send') {
        const { windowContext, ...input } = args;
        const method = String(input.method ?? '');
        if (operation === 'api' && method === 'tc.send.confirm')
          throw new RuntimeFailure('BINDING_REQUIRED', '请通过遥控审核窗口确认发送。');
        const checkOwner = operation === 'confirm_send' || preparesSend(method) ? () => {
          const ui = this.ctx.get('vtsuiteLibraryUi') as { windowManager?: WindowManager } | undefined;
          checkSendOwner(ui?.windowManager, input.modelId, windowContext);
        } : undefined;
        checkOwner?.();
        const result = operation === 'confirm_send'
          ? await service.confirmForOperator(input, signal, checkOwner)
          : await service.forModel(method, input, signal, checkOwner);
        return JSON.parse(JSON.stringify(result));
      }
      if (operation === 'confirm_interface') return JSON.parse(JSON.stringify(await service.updateInterfaceForOperator(args, signal)));
      throw new RuntimeFailure('METHOD_NOT_FOUND', '未知遥控界面操作。');
    } catch (error) { return runtimeErrorResult(error, signal); }
  }
}
export function apply(ctx: Context) { ctx.plugin(TelecommandGateway); }
