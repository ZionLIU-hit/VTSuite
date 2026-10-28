import type { TypertRegistry } from '@deepseek-ai/dsh-typert-registry';
import type { Context } from '@deepseek-ai/cordis';
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type {} from '@deepseek-ai/dsh-api-session-controller';
import type {} from '@deepseek-ai/dsh-api-workspace-controller';
import type {} from '@deepseek-ai/dsh-workspace';
import type {} from '@deepseek-ai/dsh-tools';
import { projectFolders, type createServices } from '../../vtsuite-library/src/index.js';
import { libraryRemote } from './remote.js';
import path from 'node:path';
import { realpath } from 'node:fs/promises';
import { sourceRoot } from '../../vtsuite-library/src/search/resources.js';
import type { TelecommandService } from '../../vtsuite-telecommand/src/service.js';
export { libraryRemote } from './remote.js';
export const name = 'vtsuite-library-ui';
export const inject = ['vtsuiteLibrary', 'typert', 'tools', 'sessionController', 'workspaceRegistry'];
export class LibraryUiHost extends TypertRemoteService {
  static inject = inject;
  constructor(ctx: Context) {
    super(ctx, 'vtsuiteLibraryUi', { namespace: 'vtsuiteLibrary' });
    (ctx.typert as TypertRegistry).register({ package: libraryRemote.package, face: 'host', schemas: [], model: { services: [], events: [], objects: [] }, invocations: libraryRemote.descriptors });
  }
  @Remote
  async request(operation: string, args: Record<string, unknown>, signal: AbortSignal) {
    const { catalog, native, project, search } = this.ctx.get('vtsuiteLibrary') as ReturnType<typeof createServices>;
    const tc = (() => { try { return this.ctx.get('vtsuiteTelecommand') as TelecommandService | undefined; } catch { return undefined; } })();
    const tools = ['model_create', 'model_list', 'model_update', 'source_register', 'source_list', 'source_update', 'source_unregister', 'resource_search', 'resource_read', 'resource_locate', 'resource_open'];
    const call = async (op: string, input: Record<string, unknown>) => {
      const result = await this.ctx.tools.execute({ name: 'vtsuite_' + op, arguments: input, signal, callId: randomUUID() as never });
      if (result.isError) return { status: 'REQUEST_FAILED', message: result.error.message };
      return result.value as Record<string, unknown>;
    };
    if (!args || typeof args !== 'object' || Array.isArray(args)) return { status: 'INVALID_ARGUMENT', message: '需要参数对象。' };
    try {
      if (operation === 'snapshot') {
        const models = await call('model_list', {}), sources = await call('source_list', {});
        if (models.status !== 'OK') return models;
        if (sources.status !== 'OK') return sources;
        const enhanced = await Promise.all((models.models as { id: string }[]).map(async model => {
          const result = await search.search({ query: '', modelId: model.id, limit: 1 }, signal);
          return { ...model, hasFiles: result.results.length > 0, contentUnknown: result.reasons.some(reason => reason !== 'MAX_RESULTS') };
        }));
        return { status: 'OK', models: enhanced, sources: sources.sources };
      }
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
      if (operation === 'model_root_open' || operation === 'model_root_locate') {
        const data = await catalog.load(signal), model = data.models.find(row => row.id === args.modelId);
        if (!model) return { status: 'NOT_FOUND', message: '型号不存在或已取消登记。' };
        if (!model.rootPath) return { status: 'ROOT_REQUIRED', message: '此型号尚未设置主文件夹。' };
        return await native.modelRootAction(model.rootPath, operation === 'model_root_open' ? 'open' : 'locate', signal);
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
      if (operation === 'pick_file') {
        if (process.platform !== 'win32') return { status: 'UNSUPPORTED_PLATFORM', message: '文件选择需要 Windows Desktop；也可手动填写 Host 绝对路径。' };
        const script = "[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new(); Add-Type -AssemblyName System.Windows.Forms; $picker=New-Object System.Windows.Forms.OpenFileDialog; $picker.Title='选择登记到 VTSuite 的文件'; $picker.CheckFileExists=$true; if($picker.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK){[Console]::Write($picker.FileName)}; $picker.Dispose()";
        const result = await promisify(execFile)('powershell.exe', ['-NoProfile', '-STA', '-Command', script], { windowsHide: true, signal, encoding: 'utf8' });
        return { status: 'OK', path: result.stdout.trim() || null };
      }
      if (operation === 'agent_session' || operation === 'agent_sessions') {
        const data = await catalog.load(signal);
        const model = data.models.find(m => m.id === args.modelId);
        if (!model) return { status: 'NOT_FOUND', message: '型号不存在。' };
        const workspace = this.ctx.workspaceRegistry.list().find(w => w.id === model.workspaceId);
        const ids = [...new Set([...(workspace?.sessionIds ?? []), ...(model.agentSessionIds ?? []), ...(model.agentSessionId ? [model.agentSessionId] : [])])];
        if (operation === 'agent_sessions') return { status: 'OK', sessions: ids.map(id => ({ sessionId: id, legacy: !workspace?.sessionIds.some(sid => sid === id) })) };
        let sessionId = typeof args.sessionId === 'string' ? args.sessionId : args.createNew ? undefined : model.agentSessionId;
        if (sessionId && !ids.includes(sessionId as never)) return { status: 'MODEL_SCOPE_DENIED', message: '会话不属于当前型号。' };
        if (!sessionId) {
          if (!workspace) return { status: 'ROOT_REQUIRED', message: '请先设置型号主文件夹，再新建工作区会话；已有会话仍可继续打开。' };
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
        if (!tc) return { status: 'TC_UNAVAILABLE', message: '遥控服务尚未加载。型号资料管理仍可继续；启用 VTSuite 遥控插件后可查看固件解析状态。' };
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
      if (tools.includes(operation)) return call(operation, args);
      return { status: 'INVALID_ARGUMENT', message: '未知综合库操作。' };
    } catch (error) {
      return { status: signal.aborted ? 'CANCELLED' : typeof error === 'object' && error && 'status' in error ? String(error.status) : 'REQUEST_FAILED', message: error instanceof Error ? error.message : '操作失败。' };
    }
  }
}
export function apply(ctx: Context) { ctx.plugin(LibraryUiHost); }
