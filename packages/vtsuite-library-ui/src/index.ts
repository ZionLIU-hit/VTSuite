import { unregisterUnavailable } from './unregister-unavailable.js';
import { WindowBridgeHost } from './window-bridge-host.js';
import { categoryPaths, isProtocolDirectory, isRecordingSidecar, RESOURCE_CATEGORIES, resourceCategory, sourceResourceKind } from '../../vtsuite-library/src/resource-kinds.js';
import type { TypertRegistry } from '@deepseek-ai/dsh-typert-registry';
import type { Context } from '@deepseek-ai/cordis';
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol';
import { randomUUID } from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
let lastSystemAlert = { key: '', at: 0 };
let activeSystemAlerts = 0;
import { promisify } from 'node:util';
import type {} from '@deepseek-ai/dsh-api-session-controller';
import type {} from '@deepseek-ai/dsh-api-workspace-controller';
import type {} from '@deepseek-ai/dsh-workspace';
import type { ToolExecutionResult } from '@deepseek-ai/dsh-tools';
import { projectFolders, type createServices } from '../../vtsuite-library/src/index.js';
import { libraryRemote, type UiSource } from './remote.js';
import { TelemetryFileKinds } from './telemetry-file-kind.js';
import path from 'node:path';
import { copyFile, realpath } from 'node:fs/promises';
import { constants } from 'node:fs';
import { decodeResourceId, resourceId, sourceRoot } from '../../vtsuite-library/src/search/resources.js';
import { buildProtocolImportChanges, chunkProtocolImportChanges, protocolImportConflicts, type ProtocolDefinition } from './protocol-import.js';
import type { TelecommandService } from '../../vtsuite-telecommand/src/service.js';
import type { TelemetryService } from '../../vtsuite-telemetry/src/service.js';
import { createProtocolFile } from './create-protocol-file.js';
import { scanBinLibraries } from '../../vtsuite-telecommand/src/scan-bin-libraries.js';
import { LibraryScopeResolver, runtimeErrorResult } from '../../vtsuite-runtime-host/src/access.js';
import type { EventsService } from '../../vtsuite-events/src/index.js';
import { ModelCommunicationSettingsService, type CommunicationTarget } from '../../vtsuite-library/src/catalog/communication-settings.js';
import { listRegisteredDirectoryChildren, DirectoryBrowseError } from './directory-browser.js';
import { WindowManager, type WindowAuthenticator, type WindowWebServer } from './window-manager.js';
export { libraryRemote } from './remote.js';
export const name = 'vtsuite-library-ui';
export const inject = ['vtsuiteLibrary', 'typert', 'tools', 'sessionController', 'workspaceRegistry'];
export class LibraryUiHost extends TypertRemoteService {
  private readonly windowBridge = new WindowBridgeHost();
  static inject = inject;
  private readonly telemetryKinds = new TelemetryFileKinds();
  private readonly offlineSettings: ModelCommunicationSettingsService;
  readonly windowManager = new WindowManager();
  constructor(ctx: Context) {
    super(ctx, 'vtsuiteLibraryUi', { namespace: 'vtsuiteLibrary' });
    this.offlineSettings = (ctx.get('vtsuiteLibrary') as ReturnType<typeof createServices>).communications;
    (ctx.typert as TypertRegistry).register({ package: libraryRemote.package, face: 'host', schemas: [], model: { services: [], events: [], objects: [] }, invocations: libraryRemote.descriptors });
    ctx.effect(() => () => this.windowManager.dispose());
  }
  @Remote
  async request(operation: string, args: Record<string, unknown>, signal: AbortSignal): Promise<Record<string, unknown>> {
    const features = this.ctx.get('vtsuiteWorkbenchFeatures') as { disabled: string[]; reasons?: Record<string, string> } | undefined;
    if (operation === 'workbench.features') return { status: 'OK', disabled: features?.disabled ?? [],
      ...(features?.disabled.length ? { reasons: features.reasons } : {}) };
    if (features?.disabled.includes(name)) return { status: 'CAPABILITY_DISABLED', message: '型号工作台已关闭。' };
    const { catalog, native, project, search, resolver } = this.ctx.get('vtsuiteLibrary') as ReturnType<typeof createServices>;
    const tc = (() => { try { return this.ctx.get('vtsuiteTelecommand') as TelecommandService | undefined; } catch { return undefined; } })();
    // TC can arrive after the library or be replaced during a reload.
    const communicationSettings = tc?.communications ?? this.offlineSettings;
    const tools = ['model_create', 'model_list', 'model_update', 'source_register', 'source_list', 'source_update', 'source_unregister', 'resource_search', 'resource_read', 'resource_locate', 'resource_open'];
    const call = async (op: string, input: Record<string, unknown>) => {
      const name = 'vtsuite_' + op, callId = randomUUID() as never;
      // rc.3 executes one parsed call. rc.5 accepts a batch of raw model calls.
      // Supply both shapes to dispatch once, including for operations that write.
      const request = {
        name, arguments: input, signal, callId,
        calls: [{ type: 'tool-call', name, id: callId, arguments: JSON.stringify(input) }],
      };
      const response = await this.ctx.tools.execute(request) as ToolExecutionResult
        | { results: readonly { callId: string; result: ToolExecutionResult }[] };
      const result = 'results' in response
        ? response.results.find(entry => entry.callId === callId)?.result : response;
      if (!result) return { status: 'REQUEST_FAILED', message: 'DSH 未返回工具调用结果。' };
      if (result.isError) return { status: 'REQUEST_FAILED', message: result.error.message };
      return result.value as Record<string, unknown>;
    };
    const requireTelecommand = () => { if (!tc) throw Object.assign(new Error('遥控服务未启用，已登记资料仍可保留；请启用遥控能力后继续。'), { status: 'TC_UNAVAILABLE' }); return tc; };
    if (operation === 'telemetry_resource_copy') {
      const data = await catalog.load(signal);
      const [id, relative] = typeof args.resourceId === 'string' ? decodeResourceId(args.resourceId) : [args.sourceId, ''];
      const source = data.sources.find(item=>item.id===id && item.modelId===args.modelId);
      if (!source || sourceResourceKind(source) !== 'tm_protocol' || (source.type === 'file' ? !!relative : !relative)) {
        return {status:'MODEL_SCOPE_DENIED',message:'请选择当前型号已登记的遥测协议文件。'};
      }
      const file = (await resolver.resolve(resourceId(source.id, relative), signal)).absolutePath;
      const folder = data.sources.find(item=>item.id===args.destinationId && item.modelId===source.modelId && isProtocolDirectory(item, 'tm_protocol'));
      const filename = String(args.filename??'').trim();
      if (!folder || !filename || /[<>:"/\\|?*]/.test(filename) || path.extname(filename).toLowerCase()!==path.extname(file).toLowerCase()) return {status:'INVALID_ARGUMENT',message:'请选择已登记的遥测目录，并保留源文件扩展名。'};
      const target = path.join(await sourceRoot(folder,signal),filename);
      await copyFile(file,target,constants.COPYFILE_EXCL);
      try {
        const registered = await catalog.register({modelId:source.modelId,path:target,displayName:filename,category:folder.category,resourceKind:'tm_protocol'},signal);
        return {status:'OK',sourceId:registered.id,resourceId:resourceId(registered.id, ''),path:target};
      } catch {
        return {status:'CATALOG_REGISTRATION_PENDING',message:`副本已保存到 ${target}，请在型号库重新登记该文件。`};
      }
    }
    if (operation === 'resource_category_update') {
      const kind = String(args.action ?? ''), oldPath = String(args.category ?? ''), name = String(args.name ?? '').trim();
      if (!['create','rename','remove'].includes(kind) || (kind !== 'remove' && (!name || name.length > 64 || /[\\/]/.test(name)))) {
        return { status: 'INVALID_ARGUMENT', message: '分类名称不能为空、包含斜杠或超过 64 字。' };
      }
      const defaults: readonly string[] = RESOURCE_CATEGORIES;
      if (kind !== 'create' && (!oldPath || defaults.includes(oldPath))) return { status: 'INVALID_ARGUMENT', message: '内置分类不可重命名或删除。' };
      await catalog.change(signal, data => {
        const model = data.models.find(item => item.id === args.modelId);
        if (!model) throw Object.assign(new Error('型号不存在。'), { status: 'NOT_FOUND' });
        const sources = data.sources.filter(item => item.modelId === model.id);
        const categories = new Set(categoryPaths([...defaults, ...(model.telemetryCategories ?? []), ...sources.map(resourceCategory)]));
        const belongs = (value: string) => value === oldPath || value.startsWith(oldPath + '/');
        const parent = oldPath.includes('/') ? oldPath.slice(0,oldPath.lastIndexOf('/')) : '';
        if (oldPath && !categories.has(oldPath)) throw Object.assign(new Error('分类不存在。'), { status: 'NOT_FOUND' });
        const target = (kind === 'create' ? oldPath : parent) ? (kind === 'create' ? oldPath : parent) + '/' + name : name;
        if (kind !== 'remove' && (target.length>128 || [...categories].some(value=>value===target||value.startsWith(target+'/')))) throw Object.assign(new Error('分类名称已存在。'), { status: 'ALREADY_EXISTS' });
        if (kind === 'create') model.telemetryCategories = [...new Set([...(model.telemetryCategories ?? []), target])];
        else {
          const substitute = (value: string) => kind === 'remove' ? parent || '工程资料' : target + value.slice(oldPath.length);
          model.telemetryCategories = [...new Set((model.telemetryCategories ?? []).flatMap(value => !belongs(value) ? [value] : kind === 'rename' ? [substitute(value)] : []))];
          for (const source of sources) if (belongs(source.category)) {
            source.category = substitute(source.category);
            source.updatedAt = new Date().toISOString();
          }
        }
        model.updatedAt = new Date().toISOString();
      });
      return { status: 'OK' };
    }
    if (operation === 'communication.routeDefaults.get') return communicationSettings.getRouteDefaults(String(args.modelId ?? ''), signal);
    if (operation === 'communication.routeDefaults.save') return communicationSettings.saveRouteDefaults(
      String(args.modelId ?? ''), args.expectedRevision, args.interfaceRevision, args.rules, signal);
    if (operation === 'communication.get') return communicationSettings.get(String(args.modelId ?? ''), signal);
    if (operation === 'communication.reviewSplit' || operation === 'communication.saveSplit')
      return communicationSettings.changeSplit(String(args.modelId ?? ''), args.catalog, String(args.expectedRevision ?? ''),
        operation === 'communication.saveSplit', args.approvals, signal);
    if (operation === 'communication.check') return communicationSettings.check(String(args.modelId ?? ''), args.targetType as CommunicationTarget, args.configuration, signal);
    if (operation === 'communication.review') return communicationSettings.review(String(args.modelId ?? ''), args.targetType as CommunicationTarget, args.configuration, String(args.expectedRevision ?? ''), signal);
    if (operation === 'communication.remove') return communicationSettings.removeRoute(String(args.modelId ?? ''), String(args.interfaceId ?? ''), String(args.expectedRevision ?? ''), signal);
    if (operation === 'communication.importControlRoutes') return communicationSettings.importControlRoutes(String(args.modelId ?? ''), args.entries, String(args.expectedRevision ?? ''), signal);
    if (operation === 'communication.update') return communicationSettings.update(String(args.modelId ?? ''), args.targetType as CommunicationTarget, args.configuration, String(args.expectedRevision ?? ''), args.bindingMessage, signal);
    const protocolResource = async (value: unknown, modelId: string, format: 'source' | 'target') => {
      if (typeof value !== 'string') throw Object.assign(new Error('请选择当前型号已登记的协议文件。'), { status: 'INVALID_ARGUMENT' });
      const [sourceId, relative] = decodeResourceId(value), data = await catalog.load(signal), source = data.sources.find(row => row.id === sourceId && row.modelId === modelId);
      if (!source || sourceResourceKind(source) !== 'tc_protocol') throw Object.assign(new Error('协议来源必须登记为当前型号的遥控协议。'), { status: 'MODEL_SCOPE_DENIED' });
      const resource = await resolver.resolve(value, signal), extension = path.extname(resource.absolutePath).toLowerCase();
      if (format === 'target' && (source.type !== 'file' && !relative || extension !== '.json')) throw Object.assign(new Error('合并目标必须是当前型号已登记的 JSON 协议库文件。'), { status: 'INVALID_PROTOCOL_TARGET' });
      if (format === 'source' && !['.json', '.xml'].includes(extension)) throw Object.assign(new Error('协议来源必须是已登记的 JSON 或 XML 文件。'), { status: 'INVALID_PROTOCOL_SOURCE' });
      return { source, resource, resourceId: value, extension };
    };
    const readProtocol = async (modelId: string, rid: string, openMethod: 'tc.protocol.import' | 'tc.protocol.open') => {
      const service = requireTelecommand(), opened = await service.forModel(openMethod, { modelId, protocolResourceId: rid }, signal);
      if (opened.status !== 'OK') throw Object.assign(new Error(String(opened.message ?? opened.status)), { status: opened.status });
      const commands: ProtocolDefinition[] = [], categories = new Set<string>(opened.categories as string[] ?? []);
      let offset = 0, version = String(opened.version ?? '');
      for (;;) {
        signal.throwIfAborted();
        const page = await service.forModel('tc.protocol.snapshot', { modelId, protocolResourceId: rid, offset, limit: 20 }, signal);
        if (page.status !== 'OK') throw Object.assign(new Error(String(page.message ?? page.status)), { status: page.status });
        if (version && page.version && version !== page.version) throw Object.assign(new Error('协议文件在读取期间发生变化；请重新生成导入计划。'), { status: 'PROTOCOL_CHANGED' });
        version = String(page.version ?? version);
        for (const category of (page.categories as string[] | undefined) ?? []) categories.add(category);
        commands.push(...(page.commands as ProtocolDefinition[] ?? []));
        const next = page.nextOffset;
        if (next == null) break;
        if (!Number.isInteger(next) || Number(next) <= offset) throw Object.assign(new Error('协议分页结果无效，请重新打开来源。'), { status: 'INVALID_PAGE' });
        offset = Number(next);
      }
      return { ...opened, version, commands, categories: [...categories], warnings: Array.isArray(opened.warnings) ? opened.warnings.map(String) : [] };
    };
    const protocolImportPlan = async (modelId: string, sourceResourceId: unknown, targetResourceId: unknown) => {
      const source = await protocolResource(sourceResourceId, modelId, 'source'), target = await protocolResource(targetResourceId, modelId, 'target');
      if (source.resourceId === target.resourceId) throw Object.assign(new Error('来源和目标不能是同一份协议文件。'), { status: 'INVALID_ARGUMENT' });
      const [sourceDoc, targetDoc] = await Promise.all([readProtocol(modelId, source.resourceId, 'tc.protocol.import'), readProtocol(modelId, target.resourceId, 'tc.protocol.open')]);
      const conflicts = protocolImportConflicts(sourceDoc.commands, targetDoc.commands);
      return { status: 'OK', sourceResourceId: source.resourceId, targetResourceId: target.resourceId, sourceName: path.basename(source.resource.absolutePath), targetName: path.basename(target.resource.absolutePath), sourceVersion: sourceDoc.version, targetVersion: targetDoc.version, sourceCount: sourceDoc.commands.length, targetCount: targetDoc.commands.length, categories: sourceDoc.categories, warnings: sourceDoc.warnings ?? [], conflicts, importCount: sourceDoc.commands.length - conflicts.length };
    };
    if (!args || typeof args !== 'object' || Array.isArray(args)) return { status: 'INVALID_ARGUMENT', message: '需要参数对象。' };
    try {
      if (operation === 'window_bridge') return this.windowBridge.handle(args, this.windowManager);
      if (operation === 'window_open') {
        // Never trust a renderer-provided origin, including a loopback port.
        const connection = this.ctx.get('connection') as WindowAuthenticator | undefined;
        const webServer = this.ctx.get('webServer') as WindowWebServer | undefined;
        return JSON.parse(JSON.stringify(await this.windowManager.openWindow({
          presentation: args.presentation === 'web' ? 'web' : 'desktop',
          pluginId: String(args.pluginId ?? ''),
          label: typeof args.label === 'string' ? args.label : undefined,
          modelId: typeof args.modelId === 'string' ? args.modelId : undefined,
          width: typeof args.width === 'number' ? args.width : undefined,
          height: typeof args.height === 'number' ? args.height : undefined,
          screenX: typeof args.screenX === 'number' ? args.screenX : undefined,
          screenY: typeof args.screenY === 'number' ? args.screenY : undefined,
        }, { connection, webServer })));
      }
      if (operation === 'window_cancel') {
        return this.windowManager.cancelWebWindow(String(args.windowId ?? ''), String(args.backendInstanceId ?? ''));
      }
      if (operation === 'window_heartbeat') {
        return this.windowManager.heartbeat(
          String(args.windowId ?? ''), String(args.pluginId ?? ''),
          String(args.backendInstanceId ?? ''), String(args.clientId ?? ''),
          typeof args.modelId === 'string' ? args.modelId : undefined,
          typeof args.guardReason === 'string' ? args.guardReason : '',
          typeof args.previousClientId === 'string' ? args.previousClientId : undefined,
        );
      }
      if (operation === 'window_set_model') {
        return this.windowManager.setActiveModel(String(args.modelId ?? ''),
          typeof args.expectedModelRevision === 'number' ? args.expectedModelRevision : undefined);
      }
      if (operation === 'window_close' || operation === 'window_release') {
        return this.windowManager.closeWindow(String(args.windowId ?? ''), String(args.backendInstanceId ?? ''),
          String(args.clientId ?? ''), operation === 'window_release');
      }
      if (operation === 'window_list') return { status: 'OK', ...this.windowManager.getSharedState() };
      if (operation === 'catalog_status') {
        return { status: 'OK', catalogRevision: await catalog.revision(signal), ...this.windowManager.getSharedState() };
      }
      if (operation === 'snapshot') {
        const catalogRevision = await catalog.revision(signal);
        const models = await call('model_list', {}), sources = await call('source_list', {});
        if (models.status !== 'OK') return models;
        if (sources.status !== 'OK') return sources;
        const enhanced = await Promise.all((models.models as { id: string }[]).map(async model => {
          const result = await search.search({ query: '', modelId: model.id, limit: 1 }, signal);
          return { ...model, hasFiles: result.results.length > 0, contentUnknown: result.reasons.some(reason => reason !== 'MAX_RESULTS') };
        }));
        const visibleSources = (sources.sources as UiSource[]).filter(source =>
          !isRecordingSidecar(path.basename(source.absolutePath), source.type === 'directory'));
        const identified = await Promise.all(visibleSources.map(async source => {
          if (!source.exists || source.type !== 'file' || source.resourceKind !== 'tm_protocol') return source;
          const file = await sourceRoot(source, signal).catch(() => { signal.throwIfAborted(); return undefined; });
          if (!file) return source;
          const classification = await this.telemetryKinds.inspect(file);
          return classification ? { ...source, telemetryKind: classification.kind, telemetryName: classification.name,
            documentType: classification.documentType, documentValid: classification.valid, documentError: classification.reason } : source;
        }));
        if (catalogRevision !== await catalog.revision(signal)) throw new Error('型号库已更新，请重试。');
        const runtimeIdentity = this.ctx.get('vtsuiteRuntime')?.identity?.();
        return { status: 'OK', runtimeIdentity, models: enhanced, sources: identified, catalogPath: catalog.filename, catalogSelection: catalog.selection, catalogRevision, ...this.windowManager.getSharedState() };
      }
      if (operation === 'source_unregister_unavailable')
        return await unregisterUnavailable(catalog, args, signal, () => this.windowManager.getSharedState().activeModelId);
      if (operation === 'project_organize') return await project.organize(args.modelId, signal);
      if (operation === 'project_initialize') return await project.initialize(args, signal);
      if (operation === 'project_git_diagnose') {
        if (typeof args.sessionId === 'string' && args.sessionId) {
          const target = { kind: 'session', sessionId: args.sessionId };
          let inspection: { header?: { cwd?: unknown }; meta?: { cwd?: unknown } };
          try { inspection = await this.ctx.sessionController.inspect(args.sessionId as never, signal) as unknown as { header?: { cwd?: unknown }; meta?: { cwd?: unknown } }; }
          catch (error) {
            if (signal.aborted) throw error;
            return { status: 'OK', gitState: 'SESSION_CWD_UNAVAILABLE', available: false, target: { ...target, workingDirectory: null }, message: `无法读取 DSH 会话工作目录：${error instanceof Error ? error.message : String(error)}` };
          }
          const workingDirectory = inspection.header?.cwd ?? inspection.meta?.cwd;
          if (typeof workingDirectory !== 'string' || !workingDirectory || !path.isAbsolute(workingDirectory) || workingDirectory.includes('\0')) return { status: 'OK', available: false, gitState: 'SESSION_CWD_UNAVAILABLE', target: { ...target, workingDirectory: null }, message: 'DSH SessionInspection 未提供有效 cwd，不能用型号主目录代替诊断。' };
          try {
            const canonicalCwd = await realpath(workingDirectory);
            const sessionTarget = { ...target, workingDirectory, canonicalWorkingDirectory: canonicalCwd };
            try { return { ...(await project.diagnoseGitPath(workingDirectory, signal)), available: true, target: sessionTarget }; }
            catch (error) {
              if (signal.aborted) throw error;
              return { status: 'OK', available: false, gitState: 'STATUS_READ_FAILED', target: sessionTarget, message: error instanceof Error ? error.message : String(error) };
            }
          } catch (error) {
            if (signal.aborted) throw error;
            return { status: 'OK', available: false, gitState: 'SESSION_CWD_UNAVAILABLE', target: { ...target, workingDirectory }, message: `DSH 会话工作目录不可访问：${error instanceof Error ? error.message : String(error)}` };
          }
        }
        const data = await catalog.load(signal), model = data.models.find(row => row.id === args.modelId);
        if (!model) return { status: 'NOT_FOUND', message: '型号不存在或已取消登记。' };
        return { ...(await project.diagnoseGit(args.modelId, signal)), target: { kind: 'model-root', modelId: model.id, workingDirectory: model.rootPath ?? null } };
      }
      if (operation === 'model_root_open' || operation === 'model_root_locate' || operation === 'model_commands_open') {
        const data = await catalog.load(signal), model = data.models.find(row => row.id === args.modelId);
        if (!model) return { status: 'NOT_FOUND', message: '型号不存在或已取消登记。' };
        if (!model.rootPath) return { status: 'ROOT_REQUIRED', message: '此型号尚未设置主文件夹。' };
        if (operation === 'model_commands_open') {
          const root = await sourceRoot({ absolutePath: model.rootPath, type: 'directory' }, signal);
          const folder = path.join(root, '指令');
          await sourceRoot({ absolutePath: folder, type: 'directory' }, signal);
          return await native.modelRootAction(folder, 'open', signal);
        }
        return await native.modelRootAction(model.rootPath, operation === 'model_root_open' ? 'open' : 'locate', signal);
      }
      if (operation === 'source_children') {
        const data = await catalog.load(signal);
        const source = data.sources.find(item => item.id === args.sourceId && item.modelId === args.modelId && item.type === 'directory');
        if (!source) return { status: 'NOT_FOUND', message: '当前型号没有此登记目录。' };
        try {
          return { ...await listRegisteredDirectoryChildren({
            source,
            relativePath: args.relativePath,
            cursor: args.cursor,
            limit: args.limit,
            registeredSources: data.sources,
            signal,
          }) };
        } catch (error) {
          if (error instanceof DirectoryBrowseError) return { status: error.status, message: error.message };
          throw error;
        }
      }
      if (operation === 'source_child_inspect') {
        const modelId = typeof args.modelId === 'string' ? args.modelId : '';
        const id = typeof args.resourceId === 'string' ? args.resourceId : '';
        if (!modelId || !id) return { status: 'INVALID_ARGUMENT', message: '需要型号和文件资源 ID。' };
        try {
          const resource = await resolver.resolve(id, signal);
          if (resource.modelId !== modelId) return { status: 'MODEL_SCOPE_DENIED', message: '文件不属于当前型号。' };
          // Ordinary workbooks in other document folders must still open in Excel.
          const isWorkbook = resource.extension === 'xlsx';
          const document = isWorkbook && !(await catalog.load(signal)).sources.some(source =>
            source.id === resource.sourceId && source.modelId === modelId && isProtocolDirectory(source, 'tm_protocol'))
            ? undefined : await this.telemetryKinds.inspect(resource.absolutePath);
          return {
            status: 'OK',
            resourceId: resource.resourceId,
            filename: resource.filename,
            absolutePath: resource.absolutePath,
            telemetryKind: document?.kind ?? null,
            documentType: document?.documentType ?? null,
            documentValid: document?.valid ?? false,
            name: document?.name || resource.filename,
            reason: document?.reason ?? null,
          };
        } catch (error) {
          if (signal.aborted) throw error;
          return { status: (error as { status?: string }).status ?? 'READ_FAILED', message: error instanceof Error ? error.message : String(error) };
        }
      }
      if (operation === 'model_copy') {
        const sourceId = typeof args.sourceModelId === 'string' ? args.sourceModelId : '';
        const sourceData = await catalog.load(signal), original = sourceData.models.find(row => row.id === sourceId);
        if (!original) return { status: 'NOT_FOUND', message: '待复制的型号不存在。' };
        const rootPath = typeof args.rootPath === 'string' ? args.rootPath : '';
        if (!rootPath) return { status: 'INVALID_ARGUMENT', message: '请为副本选择新的主文件夹。' };
        const result = await project.initialize({ name: args.name, code: args.code, description: args.description, rootPath }, signal);
        const modelId = String(result.modelId), copied: string[] = [], skipped: string[] = [];
        for (const source of sourceData.sources.filter(row => row.modelId === original.id)) {
          signal.throwIfAborted();
          const relative = original.rootPath ? path.relative(original.rootPath, source.absolutePath) : '..';
          if (relative === '' || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`))) {
            const defaultFolder = source.type === 'directory' && projectFolders.some(([folder]) => relative.toLocaleLowerCase() === folder.toLocaleLowerCase());
            if (!defaultFolder) skipped.push(source.displayName || source.absolutePath);
            continue;
          }
          await catalog.register({ modelId, path: source.absolutePath, displayName: source.displayName, category: source.category, tags: source.tags }, signal);
          copied.push(source.absolutePath);
        }
        return { ...result, copiedSourceCount: copied.length, skippedModelRootSources: skipped, originalFilesUnchanged: true, sessionsCopied: false };
      }
      if (operation === 'create_protocol_file') {
        let tm: TelemetryService | undefined;
        try { tm = this.ctx.get('vtsuiteTelemetry') as TelemetryService | undefined; } catch { /* TM can be disabled independently. */ }
        try { return await createProtocolFile(this.ctx.get('vtsuiteLibrary') as ReturnType<typeof createServices>, { tc, tm }, args, signal); }
        catch (error) { return runtimeErrorResult(error, signal); }
      }
      if (operation === 'scan_bin_libraries') {
        const library = this.ctx.get('vtsuiteLibrary') as ReturnType<typeof createServices>;
        const scope = await new LibraryScopeResolver(library).forModel(args.modelId, signal);
        return await scanBinLibraries(scope, requireTelecommand(), signal);
      }
      if (operation === 'system_alert') {
        const message = String(args.message ?? '').trim().slice(0, 2000);
        const title = String(args.title ?? 'VTSuite 判读告警').trim().slice(0, 120) || 'VTSuite 判读告警';
        const icon = args.icon === 'Error' ? 'Error' : 'Warning';
        if (!message || process.platform !== 'win32') return { status: 'OK', shown: false };
        const key = `${title}\n${message}`;
        const now = Date.now();
        if ((key === lastSystemAlert.key && now - lastSystemAlert.at < 8000) || activeSystemAlerts >= 2) {
          return { status: 'OK', shown: false };
        }
        lastSystemAlert = { key, at: now };
        activeSystemAlerts++;
        const script = [
          'Add-Type -AssemblyName System.Windows.Forms',
          '$owner = New-Object System.Windows.Forms.Form',
          '$owner.TopMost = $true',
          '$owner.ShowInTaskbar = $false',
          "$owner.StartPosition = 'CenterScreen'",
          '$owner.Opacity = 0',
          '$owner.Show()',
          `$icon = [System.Windows.Forms.MessageBoxIcon]::${icon}`,
          'try { [void][System.Windows.Forms.MessageBox]::Show($owner, $env:VTSUITE_ALERT_BODY, $env:VTSUITE_ALERT_TITLE, [System.Windows.Forms.MessageBoxButtons]::OK, $icon) } finally { $owner.Dispose() }',
        ].join('; ');
        const child = spawn('powershell.exe', ['-NoProfile', '-STA', '-Command', script], {
          windowsHide: true,
          stdio: 'ignore',
          detached: true,
          env: { ...process.env, VTSUITE_ALERT_TITLE: title, VTSUITE_ALERT_BODY: message },
        });
        let settled = false;
        const release = () => {
          if (settled) return;
          settled = true;
          activeSystemAlerts = Math.max(0, activeSystemAlerts - 1);
        };
        child.once('exit', release);
        child.once('error', release);
        child.unref();
        return { status: 'OK', shown: true };
      }
      if (operation === 'pick_file') {
        if (process.platform !== 'win32') return { status: 'UNSUPPORTED_PLATFORM', message: '文件选择需要 Windows Desktop；也可手动填写 Host 绝对路径。' };
        const script = "[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new(); Add-Type -AssemblyName System.Windows.Forms; $picker=New-Object System.Windows.Forms.OpenFileDialog; $picker.Title='选择登记到 VTSuite 的文件'; if($env:VTSUITE_PICK_TM -in '1','3'){$picker.Multiselect=($env:VTSUITE_PICK_TM -eq '3'); $picker.Title=if($picker.Multiselect){'导入遥测协议（可多选 XLSX、XML）'}else{'导入遥测协议'}; $picker.Filter='遥测协议 (*.json;*.xlsx;*.xml;*.xls;*.lzp;*.docx)|*.json;*.xlsx;*.xml;*.xls;*.lzp;*.docx|Excel 工作簿 (*.xlsx)|*.xlsx|XML (*.xml)|*.xml|JSON (*.json)|*.json|所有文件 (*.*)|*.*'}; if($env:VTSUITE_PICK_TM -eq '2'){$picker.Title='导入分包 XLSX'; $picker.Filter='Excel 工作簿 (*.xlsx)|*.xlsx'}; if($env:VTSUITE_PICK_TM -eq '7'){$picker.Title='导入 B 令 · 发送指令集'; $picker.Filter='Excel 工作簿 (*.xlsx)|*.xlsx'}; if($env:VTSUITE_PICK_TM -in '5','6'){$picker.Multiselect=($env:VTSUITE_PICK_TM -eq '6'); $picker.Title='选择动力学工作簿'; $picker.Filter='Excel 工作簿 (*.xlsx)|*.xlsx'}; if($env:VTSUITE_PICK_TM -eq '8'){$picker.Title='导入 BIN'; $picker.Filter='BIN 文件 (*.bin)|*.bin'}; $picker.CheckFileExists=$true; $owner=New-Object System.Windows.Forms.Form; $owner.TopMost=$true; $owner.ShowInTaskbar=$false; $owner.Opacity=0; $owner.Show(); try{if($picker.ShowDialog($owner) -eq [System.Windows.Forms.DialogResult]::OK){if($picker.Multiselect){[Console]::Write((ConvertTo-Json -InputObject @($picker.FileNames) -Compress))}else{[Console]::Write($picker.FileName)}}}finally{$picker.Dispose();$owner.Dispose()}";
        const result = await promisify(execFile)('powershell.exe', ['-NoProfile', '-STA', '-Command', script], { windowsHide: true, signal, encoding: 'utf8',
          env: { ...process.env, VTSUITE_PICK_TM: args.purpose === 'bin' ? '8' : args.purpose === 'b-workbook' ? '7' : args.purpose === 'scene-batch' ? '6' : args.purpose === 'scene' ? '5' : args.purpose === 'tm-import-batch' ? '3' : args.purpose === 'tm-packet' ? '2' : args.purpose === 'tm-import' ? '1' : '0' } });
        if (args.purpose === 'tm-import-batch' || args.purpose === 'scene-batch') {
          const paths: string[] = JSON.parse(result.stdout.trim() || '[]');
          return { status: 'OK', path: paths[0] ?? null, paths };
        }
        return { status: 'OK', path: result.stdout.trim() || null };
      }
      if (operation === 'agent_session' || operation === 'agent_sessions') {
        const data = await catalog.load(signal);
        const model = data.models.find(m => m.id === args.modelId);
        if (!model) return { status: 'NOT_FOUND', message: '型号不存在。' };
        const workspace = this.ctx.workspaceRegistry.list().find(w => w.id === model.workspaceId);
        const ids = workspace?.sessionIds ?? [];
        if (operation === 'agent_sessions') return { status: 'OK', sessions: ids.map(id => ({ sessionId: id, legacy: false })) };
        let sessionId = typeof args.sessionId === 'string' ? args.sessionId : undefined;
        if (!sessionId && !args.createNew && ids.length) {
          const { items } = await this.ctx.sessionController.list({}, signal);
          const active = items.find(item => item.sessionId === model.agentSessionId && ids.includes(item.sessionId) && !item.blank);
          const latest = items.find(item => ids.includes(item.sessionId) && !item.blank && item.origin !== 'subagent');
          sessionId = active?.sessionId ?? latest?.sessionId ?? ids.find(id => id === model.agentSessionId) ?? ids[0];
        }
        if (sessionId && !ids.includes(sessionId as never)) return { status: 'MODEL_SCOPE_DENIED', message: '会话不属于当前型号。' };
        if (!sessionId) {
          if (!workspace && model.rootPath && model.workspaceId) return {
            status: 'WORKSPACE_REFRESH_REQUIRED', message: '此型号已有 DSH 工作区。请重启当前 DSH 窗口，重新载入工作区后再打开会话。',
          };
          if (!workspace) return { status: 'ROOT_REQUIRED', message: '请先在型号库设置主文件夹并绑定 DSH 工作区。' };
          sessionId = (await this.ctx.sessionController.create({ workspaceId: workspace.id })).sessionId;
        }
        await catalog.bindSession(model.id, sessionId, signal);
        return { status: 'OK', sessionId };
      }
      if (operation === 'agent_context') {
        if (typeof args.sessionId !== 'string' || !args.sessionId) return { status: 'INVALID_ARGUMENT', message: '需要真实 DSH 会话 ID。' };
        let owner;
        try { owner = await project.modelForSession(args.sessionId, signal); }
        catch (error) {
          const code = String((error as { status?: string }).status ?? 'SESSION_SCOPE_CONFLICT');
          if (['SESSION_MODEL_REBIND_REQUIRED', 'SESSION_SCOPE_CONFLICT'].includes(code)) return { status: 'OK', linked: false, errorCode: code, message: (error as Error).message };
          throw error;
        }
        if (!owner) return { status: 'OK', linked: false, errorCode: 'MODEL_CONTEXT_REQUIRED', message: '当前会话尚未关联型号。' };
        if (typeof args.modelId === 'string' && args.modelId !== owner.id) return { status: 'OK', linked: false, errorCode: 'MODEL_SCOPE_DENIED', message: '当前会话的型号关联与所选型号不一致。' };
        const data = await catalog.load(signal), model = data.models.find(row => row.id === owner.id);
        if (!model) return { status: 'OK', linked: false, errorCode: 'SESSION_MODEL_REBIND_REQUIRED', message: '会话关联的型号登记已失效，请显式重新绑定。' };
        const sources = data.sources.filter(row => row.modelId === model.id);
        const summaries = await Promise.all(sources.map(async source => {
          try { await sourceRoot(source, signal); return { sourceId: source.id, name: source.displayName || path.basename(source.absolutePath), category: source.category, path: source.absolutePath, exists: true }; }
          catch { return { sourceId: source.id, name: source.displayName || path.basename(source.absolutePath), category: source.category, path: source.absolutePath, exists: false }; }
        }));
        return { status: 'OK', linked: true, contextModel: { modelId: model.id, name: model.name, code: model.code, rootPath: model.rootPath ?? null, workspaceId: model.workspaceId ?? null }, contextSources: summaries };
      }
      if (operation === 'session_bind') {
        if (typeof args.modelId !== 'string' || typeof args.sessionId !== 'string' || !args.sessionId) return { status: 'INVALID_ARGUMENT', message: '需要型号和会话 ID。' };
        const data = await catalog.load(signal);
        let owner;
        try { owner = await project.modelForSession(args.sessionId, signal); }
        catch (error) { if (String((error as { status?: string }).status ?? '') !== 'SESSION_MODEL_REBIND_REQUIRED') throw error; }
        if (!data.models.some(m => m.id === args.modelId)) return { status: 'NOT_FOUND', message: '型号不存在。' };
        if (owner && owner.id !== args.modelId) return { status: 'MODEL_SCOPE_DENIED', message: '会话已经关联另一个型号工作区，不能覆盖其 DSH Workspace 归属。' };
        await this.ctx.sessionController.inspect(args.sessionId as never, signal);
        await catalog.bindSession(args.modelId, args.sessionId, signal);
        return { status: 'OK' };
      }
      if (operation === 'model_remove') {
        if (typeof args.modelId !== 'string') return { status: 'INVALID_ARGUMENT', message: '需要型号 ID。' };
        const data = await catalog.load(signal), model = data.models.find(row => row.id === args.modelId);
        if (!model) return { status: 'NOT_FOUND', message: '型号不存在或已取消登记。' };
        const workspaceSessions = (this.ctx.workspaceRegistry.list().find(workspace => workspace.id === model.workspaceId)?.sessionIds ?? []).map(id => String(id));
        return { status: 'OK', ...await catalog.removeModel(args.modelId, signal, workspaceSessions, model.workspaceId ? [model.workspaceId] : []) };
      }
      if (operation === 'firmware_status' || operation === 'firmware_select') {
        if (!tc) return { status: 'TC_UNAVAILABLE', message: '遥控服务尚未就绪，暂时无法查看固件解析状态。仍可管理型号资料。' };
        if (typeof args.modelId !== 'string') return { status: 'INVALID_ARGUMENT', message: '需要型号 ID。' };
        if (operation === 'firmware_status') return await tc.forModel('tc.firmware.status', { modelId: args.modelId }, signal);
        const sourceId = typeof args.sourceId === 'string' ? args.sourceId : '';
        const data = await catalog.load(signal), source = data.sources.find(row => row.id === sourceId && row.modelId === args.modelId);
        if (!source || source.type !== 'file' || !['.out', '.elf', '.axf'].includes(path.extname(source.absolutePath).toLowerCase())) return { status: 'INVALID_ARGUMENT', message: '请选择当前型号已登记的 OUT、ELF 或 AXF 文件。' };
        const firmwareResourceId = 'vts1.' + Buffer.from(JSON.stringify([source.id, ''])).toString('base64url');
        const result = await tc.forModel('tc.firmware.select', { modelId: args.modelId, firmwareResourceId, forceReparse: args.forceReparse === true }, signal);
        return result;
      }
      if (operation === 'source_open' || operation === 'source_locate') {
        if (typeof args.sourceId !== 'string') return { status: 'INVALID_ARGUMENT', message: '需要来源 ID。' };
        return await native.sourceAction(args.sourceId, operation === 'source_open' ? 'open' : 'locate', signal);
      }
      if (['event_export_options', 'event_export_resolve', 'event_export'].includes(operation)) {
        const events = this.ctx.get('vtsuiteEvents') as EventsService;
        if (operation === 'event_export_options') return await events.forModel('export.options', { modelId: args.modelId }, signal);
        if (operation === 'event_export_resolve') return await events.forModel('export.resolve', { modelId: args.modelId, directory: args.directory }, signal);
        return await events.forModel('export', { modelId: args.modelId, category: args.category ?? 'all', fileName: args.fileName, destination: args.destination }, signal);
      }
      if (['protocol_import_targets', 'protocol_import_preview', 'protocol_import_apply', 'bin_workset_open', 'bin_import_preview', 'bin_import_apply'].includes(operation)) {
        const service = requireTelecommand(), modelId = typeof args.modelId === 'string' ? args.modelId : '';
        if (!modelId || !(await catalog.load(signal)).models.some(row => row.id === modelId)) return { status: 'MODEL_NOT_FOUND', message: '型号不存在或已取消登记。' };
        if (operation === 'protocol_import_targets') {
          const targets: Record<string, unknown>[] = [], sourceFiles: Record<string, unknown>[] = [];
          let offset = 0;
          for (;;) {
            const page = await service.forModel('tc.protocol.list', { modelId, offset, limit: 500 }, signal);
            for (const value of (page.protocols as Record<string, unknown>[] | undefined) ?? []) {
              const id = String(value.resourceId), [sourceId, relativePath] = decodeResourceId(id);
              const extension = path.extname(String(value.path)).toLowerCase();
              const item = { ...value, resourceId: id, sourceId, relativePath };
              sourceFiles.push(item); if (extension === '.json') targets.push(item);
            }
            if (page.nextOffset == null) break;
            if (!Number.isInteger(page.nextOffset) || Number(page.nextOffset) <= offset) throw new Error('协议分页结果无效。');
            offset = Number(page.nextOffset);
          }
          return { status: 'OK', targets, sourceFiles, modelId };
        }
        if (operation.startsWith('protocol_import_')) {
          if (operation === 'protocol_import_preview') {
            if (typeof args.targetResourceId !== 'string' || typeof args.sourceResourceId !== 'string') return { status: 'INVALID_ARGUMENT', message: '请选择来源协议和目标 JSON 协议库。' };
            return await protocolImportPlan(modelId, args.sourceResourceId, args.targetResourceId);
          }
          const plan = await protocolImportPlan(modelId, args.sourceResourceId, args.targetResourceId);
          if (plan.status !== 'OK') return plan;
          if (args.expectedSourceVersion !== plan.sourceVersion || args.expectedTargetVersion !== plan.targetVersion) return { status: 'VERSION_CONFLICT', message: '导入计划生成后，来源或目标协议已改变。请重新预览，再确认冲突处理。' };
          const sourceDoc = await readProtocol(modelId, String(plan.sourceResourceId), 'tc.protocol.import');
          const targetDoc = await readProtocol(modelId, String(plan.targetResourceId), 'tc.protocol.open');
          if (sourceDoc.version !== plan.sourceVersion || targetDoc.version !== plan.targetVersion) return { status: 'VERSION_CONFLICT', message: '协议在确认期间发生变化。请重新预览导入计划。' };
          const decisions = args.decisions && typeof args.decisions === 'object' && !Array.isArray(args.decisions) ? args.decisions as Record<string, unknown> : {};
          const merged = buildProtocolImportChanges(sourceDoc.commands, targetDoc.commands, decisions), categories = [...new Set([...targetDoc.categories, ...sourceDoc.categories])];
          if (!merged.changes.length && categories.every(category => targetDoc.categories.includes(category))) return { status: 'NO_CHANGES', message: '所选冲突处理没有新内容可写入目标协议库。', skipped: merged.skipped };
          const changes = merged.changes, chunks = chunkProtocolImportChanges(changes);
          const upload = await service.forModel('tc.protocol.patch.begin', { modelId, protocolResourceId: String(plan.targetResourceId), expectedVersion: String(plan.targetVersion) }, signal);
          if (upload.status !== 'OK' || typeof upload.uploadId !== 'string') throw Object.assign(new Error(String(upload.message ?? 'Runtime 未创建协议导入分段。')), { status: upload.status ?? 'UPLOAD_START_FAILED' });
          const uploadId = upload.uploadId;
          try {
            for (const chunk of chunks) {
              signal.throwIfAborted();
              const result = await service.forModel('tc.protocol.patch.append', { modelId, protocolResourceId: String(plan.targetResourceId), uploadId, commandChanges: chunk }, signal);
              if (result.status !== 'OK') throw Object.assign(new Error(String(result.message ?? result.status)), { status: result.status });
            }
            const saved = await service.forModel('tc.protocol.update', { modelId, protocolResourceId: String(plan.targetResourceId), expectedVersion: String(plan.targetVersion), uploadId, categories }, signal);
            if (saved.status !== 'OK') throw Object.assign(new Error(String(saved.message ?? saved.status)), { status: saved.status });
            return { status: 'OK', targetResourceId: plan.targetResourceId, targetVersion: saved.version, imported: merged.imported, skipped: merged.skipped, categories, warnings: plan.warnings };
          } catch (error) {
            try { await service.forModel('tc.protocol.patch.cancel', { modelId, protocolResourceId: String(plan.targetResourceId), uploadId }, signal); } catch {}
            throw error;
          }
        }
        const id = typeof args.resourceId === 'string' ? args.resourceId : '';
        let sourceId = '', relativePath = '', isDirectory = false;
        try { [sourceId, relativePath] = decodeResourceId(id); } catch { return { status: 'INVALID_RESOURCE_ID', message: '请选择当前型号已登记的 BIN 文件或目录。' }; }
        const data = await catalog.load(signal), source = data.sources.find(row => row.id === sourceId && row.modelId === modelId);
        if (!source || sourceResourceKind(source) !== 'command_library') return { status: 'MODEL_SCOPE_DENIED', message: 'BIN 来源必须登记为当前型号的指令库。' };
        if (source.type === 'directory') { await sourceRoot(source, signal); isDirectory = true; }
        else {
          if (relativePath) return { status: 'OUTSIDE_REGISTERED_SCOPE', message: '文件来源 resourceId 不应附带相对路径。' };
          const file = await resolver.resolve(id, signal); if (path.extname(file.absolutePath).toLowerCase() !== '.bin') return { status: 'INVALID_RESOURCE_TYPE', message: '此操作需要已登记的 BIN 文件。' };
        }
        if (operation === 'bin_workset_open') return await service.forModel(isDirectory ? 'tc.bin.workset.openDirectory' : 'tc.bin.workset.openFile', { modelId, resourceId: id }, signal);
        if (operation === 'bin_import_preview') return await service.forModel('tc.bin.import', { modelId, resourceId: id }, signal);
        return await service.forModel('tc.bin.import', { modelId, resourceId: id, confirmCopy: true, expectedVersion: args.expectedVersion, decisions: args.decisions }, signal);
      }
      if (tools.includes(operation)) return call(operation, args);
      return { status: 'INVALID_ARGUMENT', message: '未知综合库操作。' };
    } catch (error) {
      return { status: signal.aborted ? 'CANCELLED' : typeof error === 'object' && error && 'status' in error ? String(error.status) : 'REQUEST_FAILED', message: error instanceof Error ? error.message : '操作失败。' };
    }
  }
}
export function apply(ctx: Context) { ctx.plugin(LibraryUiHost); }
