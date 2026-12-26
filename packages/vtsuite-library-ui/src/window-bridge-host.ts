import { deliveryTimeout, panelForAction, selectionTimeout, type WindowAction, type WindowMessage, type WindowReply } from './window-bridge.js';

interface Shared {
  backendInstanceId: string;
  disposed: boolean;
  activeModelId: string;
  modelRevision: number;
  windows: Array<{ windowId: string; modelId: string; pluginId: string; ready: boolean }>;
}
interface WindowAuthority {
  getSharedState(): Shared;
  isOwner(pluginId: string, windowId: string, backendInstanceId: string, clientId: string): boolean;
}
interface Ticket {
  fromWindow: string; fromClient: string; toWindow: string; toClient?: string;
  revision: number; message: WindowMessage; expiresAt: number; reply?: WindowReply;
}
const invalid = (message: string) => ({ status: 'WINDOW_ROUTING_ERROR', message });
const maxBytes = 768 * 1024;
const validToken = (value: unknown): value is string => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,100}$/.test(value);
function owner(state: Shared, panel: string) {
  const record = state.windows.find(w => w.pluginId === panel || (panel === 'vtsuite-testing' && w.pluginId === 'vtsuite-testing-run'));
  return record ? record.ready && record.modelId === state.activeModelId ? record.windowId : undefined : 'main';
}

/** Process-local, bounded, single-consumer mailbox. A claimed edit is never
 * replayed, even if the receiver closes or its acknowledgement gets lost. */
export class WindowBridgeHost {
  // Only the current testing owner can advertise its session preference. A
  // monitor consumes it on its ordinary bridge poll, not a report request.
  private report?: {owner:string; client:string; revision:number; enabled:boolean; sequence:number};
  private readonly tickets = new Map<string, Ticket>();
  constructor(private readonly now = Date.now) {}
  handle(args: Record<string, unknown>, manager: WindowAuthority): Record<string, unknown> {
    const state = manager.getSharedState();
    const { windowId, clientId, id, modelId } = args;
    const current = (window: string, client: string) => window === 'main' || state.windows.some(w =>
      w.windowId === window && w.modelId === state.activeModelId && w.ready &&
      manager.isOwner(w.pluginId, window, state.backendInstanceId, client));
    const now = this.now();
    for (const [key, ticket] of this.tickets) {
      if (ticket.expiresAt <= now) this.tickets.delete(key);
      else if (state.modelRevision !== ticket.revision ||
          state.activeModelId !== ticket.message.modelId || owner(state, panelForAction[ticket.message.action]) !== ticket.toWindow ||
          (ticket.message.action === 'monitoringReport' && owner(state, 'vtsuite-monitoring') !== ticket.fromWindow) ||
          !current(ticket.fromWindow, ticket.fromClient) || (ticket.toClient && !current(ticket.toWindow, ticket.toClient))) {
        if (ticket.reply?.error) continue;
        ticket.reply = { id: key, error: '目标窗口或型号已变化，请核对操作结果。' };
        ticket.expiresAt = now + deliveryTimeout;
      }
    }
    if (state.disposed || args.backendInstanceId !== state.backendInstanceId || args.modelRevision !== state.modelRevision ||
        !validToken(windowId) || !validToken(clientId) || !modelId || state.activeModelId !== modelId ||
        !current(windowId, clientId))
      return invalid('窗口与当前型号未同步，请稍后再试。');
    if (args.kind === 'poll') {
      const testing = owner(state, 'vtsuite-testing');
      if (windowId === testing && typeof args.autoReportEnabled === 'boolean') {
        this.report = {owner:windowId, client:clientId, revision:state.modelRevision,
          enabled:args.autoReportEnabled, sequence:(this.report?.sequence ?? 0) + 1};
      }
      const result: Record<string,unknown> = {status:'OK'};
      if (this.report && this.report.owner === testing && this.report.revision === state.modelRevision &&
          current(testing, this.report.client) && owner(state, 'vtsuite-monitoring') === windowId) {
        result.reportPolicy = {owner:testing, sequence:this.report.sequence, enabled:this.report.enabled};
      }
      for (const [key, ticket] of this.tickets) {
        if (ticket.fromWindow === windowId && ticket.fromClient === clientId && ticket.reply) {
          this.tickets.delete(key);
          return { ...result, reply: ticket.reply };
        }
        if (ticket.toWindow === windowId && !ticket.reply && !ticket.toClient) {
          ticket.toClient = clientId;
          ticket.expiresAt = now + (ticket.message.action === 'telemetryBrowse' ? selectionTimeout : deliveryTimeout);
          return { ...result, delivery: ticket.message };
        }
      }
      return result;
    }
    if (!validToken(id)) return invalid('窗口请求编号无效。');
    if (args.kind === 'reply') {
      const ticket = this.tickets.get(id);
      if (!ticket || ticket.reply || ticket.toWindow !== windowId || ticket.toClient !== clientId)
        return invalid('原窗口已关闭或请求已失效。');
      const error = typeof args.error === 'string' ? args.error.slice(0, 512) : '';
      ticket.reply = error ? { id, error } : Buffer.byteLength(JSON.stringify(args.value ?? null)) > maxBytes
        ? { id, error: '所选数据过多，请分批选择。' } : { id, value: args.value ?? null };
      ticket.expiresAt = now + deliveryTimeout;
      return { status: 'OK' };
    }
    if (args.kind !== 'post' || typeof args.action !== 'string' || !Object.hasOwn(panelForAction, args.action))
      return invalid('不支持此跨窗口操作。');
    const action = args.action as WindowAction;
    const target = owner(state, panelForAction[action]);
    if (!target || target === windowId) return invalid('目标工作区的窗口已变化，请稍后再试。');
    if (this.tickets.size >= 32 || this.tickets.has(id)) return invalid('窗口请求重复或过多，请核对结果。');
    if (!args.payload || typeof args.payload !== 'object' || Array.isArray(args.payload) ||
        Buffer.byteLength(JSON.stringify(args.payload)) > maxBytes) return invalid('请选择较少的项目，分批转入。');
    if (action === 'monitoringReport') {
      const {profileId, sessionId, automatic} = args.payload as Record<string, unknown>;
      if (owner(state, 'vtsuite-monitoring') !== windowId || typeof automatic !== 'boolean' ||
          ![profileId, sessionId].every(id => typeof id === 'string' && id.trim() && id.length <= 256))
        return invalid('监视窗口已移交或会话无效。');
    }
    const message = { id, modelId, action, payload: args.payload as Record<string, any> };
    this.tickets.set(id, { message, fromWindow: windowId, fromClient: clientId, toWindow: target,
      revision: state.modelRevision, expiresAt: now + deliveryTimeout });
    return { status: 'OK' };
  }
}
