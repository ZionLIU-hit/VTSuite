import type { TypertRegistry } from '@deepseek-ai/dsh-typert-registry';
import type { Context } from '@deepseek-ai/cordis';
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol';
import { randomUUID } from 'node:crypto';
import type { createServices } from '../../vtsuite-library/src/tools/index.js';
import { LibraryScopeResolver, runtimeErrorResult, type NativeModelScope } from '../../vtsuite-runtime-host/src/access.js';
import type { RuntimeManager } from '../../vtsuite-runtime-host/src/manager.js';
import { eventsRemote } from './remote.js';
export * from './types.js';
export const name = 'vtsuite-events';
export const inject = ['vtsuiteRuntime', 'vtsuiteLibrary', 'typert'];
export class EventsService {
  readonly access: LibraryScopeResolver;
  constructor(readonly runtime: RuntimeManager, library: ReturnType<typeof createServices>) { this.access = new LibraryScopeResolver(library); }
  async request(operation: string, args: Record<string, unknown>, scope: NativeModelScope, signal: AbortSignal) {
    if (!['query', 'describe', 'subscribe', 'export'].includes(operation)) throw new Error('Unknown public event operation.');
    const release = await this.runtime.acquire('events:' + randomUUID(), [], signal);
    try { return await this.runtime.call('event.' + operation, this.access.nativeArguments(scope, args), signal, operation === 'export' ? 60000 : 15000); }
    finally { await release(); }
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
