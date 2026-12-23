import type { TypertRegistry } from '@deepseek-ai/dsh-typert-registry';
import type { Context } from '@deepseek-ai/cordis';
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { realpath, stat } from 'node:fs/promises';
import { sourceRoot } from '../../vtsuite-library/src/search/resources.js';
import type { createServices } from '../../vtsuite-library/src/tools/index.js';
import { LibraryScopeResolver, runtimeErrorResult, type NativeModelScope } from '../../vtsuite-runtime-host/src/access.js';
import type { RuntimeManager } from '../../vtsuite-runtime-host/src/manager.js';
import { eventsRemote } from './remote.js';
import { readRunNames } from './run-names.js';
export * from './types.js';
export const name = 'vtsuite-events';
export const inject = ['vtsuiteRuntime', 'vtsuiteLibrary', 'typert'];
export class EventsService {
  readonly access: LibraryScopeResolver;
  constructor(readonly runtime: RuntimeManager, library: ReturnType<typeof createServices>) { this.access = new LibraryScopeResolver(library); }
  async request(operation: string, args: Record<string, unknown>, scope: NativeModelScope, signal: AbortSignal) {
    if (operation === 'export.resolve') return this.resolveDestination(args, scope, signal);
    if (operation === 'run.names') {
      const release = await this.runtime.acquire('events:' + randomUUID(), ['test'], signal);
      try {
        return await readRunNames(scope.modelId, args.runIds, signal, (method, params) =>
          this.runtime.call(method, this.access.nativeArguments(scope, params), signal));
      } finally { await release(); }
    }
    if (!['query', 'describe', 'subscribe', 'clear', 'export', 'export.options'].includes(operation)) throw new Error('Unknown public event operation.');
    const release = await this.runtime.acquire('events:' + randomUUID(), [], signal);
    try { return await this.runtime.call('event.' + operation, this.access.nativeArguments(scope, args), signal, operation === 'export' ? 60000 : 15000); }
    finally { await release(); }
  }
  private async resolveDestination(args: Record<string, unknown>, scope: NativeModelScope, signal: AbortSignal) {
    if (typeof args.directory !== 'string' || !args.directory.trim()) throw new Error('请选择一个已有的数据目录。');
    signal.throwIfAborted();
    const requested = await realpath(path.resolve(args.directory.trim()));
    const choices: { sourceId: string; relativePath: string; path: string; displayName: string }[] = [];
    for (const source of scope.sources) {
      if (source.type !== 'directory' || source.category !== '试验数据') continue;
      signal.throwIfAborted();
      try {
        const sourcePath = await sourceRoot(source as Pick<import('../../vtsuite-library/src/types.js').Source, 'absolutePath' | 'type'>, signal), relativePath = path.relative(sourcePath, requested);
        if (relativePath === '..' || relativePath.startsWith(`..${path.sep}`) || path.isAbsolute(relativePath)) continue;
        const info = await stat(requested);
        if (!info.isDirectory()) continue;
        choices.push({ sourceId: source.id, relativePath: relativePath === '.' ? '' : relativePath, path: sourcePath, displayName: source.displayName });
      } catch { /* A missing or revoked source is not an eligible export destination. */ }
    }
    choices.sort((a, b) => b.path.length - a.path.length);
    const selected = choices[0];
    if (!selected) return { status: 'EXPORT_SOURCE_UNAVAILABLE', code: 'EXPORT_SOURCE_UNAVAILABLE', message: '所选目录不属于当前型号仍有效的“试验数据”来源。请先在型号库登记该目录。' };
    return { status: 'OK', destination: { sourceId: selected.sourceId, relativePath: selected.relativePath }, directory: selected.relativePath ? path.join(selected.path, selected.relativePath) : selected.path };
  }
  async forModel(operation: string, args: Record<string, unknown>, signal: AbortSignal) { return this.request(operation, args, await this.access.forModel(args.modelId, signal), signal); }
  async forAgent(operation: string, args: Record<string, unknown>, agentId: string | undefined, signal: AbortSignal) { return this.request(operation, args, await this.access.forAgent(agentId, args.modelId, signal), signal); }
}
export class EventsGateway extends TypertRemoteService {
  static inject = ['vtsuiteEvents', 'typert'];
  constructor(ctx: Context) { super(ctx, 'vtsuiteEventsUi', { namespace: 'vtsuiteEvents' }); (ctx.typert as TypertRegistry).register({ package: eventsRemote.package, face: 'host', schemas: [], model: { services: [], events: [], objects: [] }, invocations: eventsRemote.descriptors }); }
  @Remote
  async request(operation: string, args: Record<string, unknown>, signal: AbortSignal) {
    try { return JSON.parse(JSON.stringify(await this.ctx.vtsuiteEvents.forModel(operation, args, signal))); }
    catch (error) { return runtimeErrorResult(error, signal); }
  }
}
export function apply(ctx: Context) {
  const events = new EventsService(ctx.vtsuiteRuntime, ctx.get('vtsuiteLibrary') as ReturnType<typeof createServices>);
  ctx.provide('vtsuiteEvents', events); ctx.plugin(EventsGateway);
}
declare module '@deepseek-ai/cordis' { interface Context { vtsuiteEvents: EventsService } }
