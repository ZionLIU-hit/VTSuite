import type { Context } from '@deepseek-ai/cordis';
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol';
import { randomUUID } from 'node:crypto';
import type {} from '@deepseek-ai/dsh-tools';
import type { createServices } from '../../vtsuite-library/src/index.js';
import { libraryRemote } from './remote.js';
export { libraryRemote } from './remote.js';
export const name = 'vtsuite-library-ui';
export const inject = ['vtsuiteLibrary', 'typert', 'tools'];
export class LibraryUiHost extends TypertRemoteService {
  static inject = ['vtsuiteLibrary', 'typert', 'tools'];
  constructor(ctx: Context) {
    super(ctx, 'vtsuiteLibraryUi', { namespace: 'vtsuiteLibrary' });
    ctx.typert.remotes.register(libraryRemote);
  }
  @Remote
  async request(operation: string, args: Record<string, unknown>, signal: AbortSignal) {
    const { catalog, native } = this.ctx.get('vtsuiteLibrary') as ReturnType<typeof createServices>;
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
        return { status: 'OK', models: models.models, sources: sources.sources };
      }
      if (operation === 'session_bind') {
        if (typeof args.modelId !== 'string' || typeof args.sessionId !== 'string' || !args.sessionId) return { status: 'INVALID_ARGUMENT', message: '需要型号和会话 ID。' };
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
