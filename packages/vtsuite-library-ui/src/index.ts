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
import type { createServices } from '../../vtsuite-library/src/index.js';
import { libraryRemote } from './remote.js';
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
      if (operation === 'session_bind') {
        if (typeof args.modelId !== 'string' || typeof args.sessionId !== 'string' || !args.sessionId) return { status: 'INVALID_ARGUMENT', message: '需要型号和会话 ID。' };
        const data = await catalog.load(signal);
        const owner = await project.modelForSession(args.sessionId, signal);
        if (owner && owner.id !== args.modelId) return { status: 'MODEL_SCOPE_DENIED', message: '会话已经属于另一个型号。' };
        if (!data.models.some(m => m.id === args.modelId)) return { status: 'NOT_FOUND', message: '型号不存在。' };
        await this.ctx.sessionController.inspect(args.sessionId as never, signal);
        await catalog.bindSession(args.modelId, args.sessionId, signal);
        return { status: 'OK' };
      }
      if (operation === 'model_remove') {
        if (typeof args.modelId !== 'string') return { status: 'INVALID_ARGUMENT', message: '需要型号 ID。' };
        return { status: 'OK', ...await catalog.removeModel(args.modelId, signal) };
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
