import type { VTSuiteWorkbench, TelemetryBrowseRequest } from './workbench.js';
import { criterionTelemetryOptions } from './telemetry-options.js';
import { deliveryTimeout, panelForAction, selectionTimeout, type WindowAction, type WindowMessage, type WindowReply } from './window-bridge.js';

type Json = Record<string, any>;
type Pending = { modelId: string; resolve(value: any): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout> };
const reason = (error: unknown) => error instanceof Error ? error.message : String(error);
const required = <T>(value: T | undefined) => {
  if (!value) throw new Error('请先打开目标工作区。');
  return value;
};
const focus = () => { if (typeof window !== 'undefined') window.focus(); };

// Match on the window that owns the live protocol. Keep one extra result so
// the 50-row chooser can indicate that the user should refine the search.
function matchingDefinitions(definitions: Json[], query: string) {
  if (typeof query !== 'string') throw new Error('无效的遥测搜索词。');
  const term = query.trim().toLocaleLowerCase();
  if (!term) return [];
  if (term.length > 256) throw new Error('遥测搜索词过长，请缩短后重试。');
  // Keep full definitions, including enum tables and all packet bindings.
  // Leave headroom under the bridge message limit for the reply envelope.
  const encoder = new TextEncoder();
  let remaining = 512 * 1024;
  const hits: Json[] = [];
  for (const {definition: row} of criterionTelemetryOptions(definitions, term, 51)) {
    remaining -= encoder.encode(JSON.stringify(row)).byteLength + 1;
    // A partial list could turn an ambiguous name into an automatic selection.
    if (remaining < 0) throw new Error('匹配的遥测定义过大，请细化搜索词或使用浏览遥测。');
    hits.push(row);
  }
  return hits;
}

function definitionKey(row: Json) {
  const id = row.id ?? row.telemetryId ?? row.identity?.telemetryId;
  if (!id) return;
  const bindings = row.packetBindings?.length
    ? row.packetBindings.map((binding: Json) => [binding.sourceId, binding.packetId]) : undefined;
  return JSON.stringify([id, row.sourceIds?.length ? row.sourceIds : row.sourceId ?? (bindings ? '' : row.identity?.sourceId),
    bindings ?? row.packetId ?? row.identity?.packetId]);
}

/** Only send UI intents. The receiving workbench applies its own live callback,
 * which performs the same validation and navigation as an in-window action. */
export function createWindowBridge(w: VTSuiteWorkbench, notify: (message: string, error: boolean) => void) {
  const library = w.library, { windowId } = library.windowContext();
  const pending = new Map<string, Pending>();
  const model = () => library.getSnapshot().selectedId;
  const local = (action: WindowAction) => library.isPanelOwner(panelForAction[action]);
  let stopped = false, polling = false;
  const rpc = async (kind: string, modelId: string, args: Json) => library.call('window_bridge', {
    kind, modelId, ...library.windowContext(), ...JSON.parse(JSON.stringify(args)),
  });
  // Preserve enum labels for rows just chosen in the other window. Never copy
  // the entire protocol, or reuse rows across a model or owner change.
  const listeners = new Set<() => void>();
  let rows: Json[] = [], selectionKey = '';
  const currentSelection = () => {
    const { backendInstanceId, modelRevision } = library.windowContext();
    return JSON.stringify([backendInstanceId, model(), modelRevision,
      library.detachedWindow(panelForAction.telemetryBrowse)?.windowId ?? 'main']);
  };
  const definitions = () => {
    if (selectionKey !== currentSelection()) { rows = []; selectionKey = currentSelection(); }
    return rows;
  };
  const remember = (values: Json[]) => {
    const map = new Map(definitions().map(item => [definitionKey(item), item]));
    for (const item of values) {
      const key = definitionKey(item);
      if (!key) continue;
      map.delete(key);
      map.set(key, item);
    }
    rows = [...map.values()].slice(-1024);
    for (const listener of listeners) listener();
  };
  const send = (action: WindowAction, payload: Json) => {
    const id = crypto.randomUUID(), modelId = model();
    if (stopped || !modelId) return Promise.reject(new Error('请先选择当前型号。'));
    return new Promise<any>((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error('目标窗口未及时响应，请核对结果后再操作。'));
      }, action === 'telemetryBrowse' ? selectionTimeout + deliveryTimeout : deliveryTimeout);
      pending.set(id, { modelId, resolve, reject, timer });
      void rpc('post', modelId, { id, action, payload }).catch(error => {
        clearTimeout(timer); pending.delete(id); reject(error);
      });
    });
  };
  const invoke = (action: WindowAction, payload: Json) => {
    void send(action, payload).then(() => notify('已转交目标窗口。', false), error => notify(reason(error), true));
  };
  const suggestions = new WeakMap<Json, string>();
  const remoteSelection: NonNullable<VTSuiteWorkbench['telemetrySelection']> = {
    remote: true, definitions,
    search: Object.assign(async (query: string) => {
      const term = query.trim();
      if (!term) return [];
      const key = currentSelection();
      const matches: Json[] = await send('telemetrySearch', { query: term });
      if (stopped || key !== currentSelection()) return [];
      for (const row of matches) suggestions.set(row, key);
      return matches;
    }, {
      remember(definition: Json) {
        if (!stopped && suggestions.get(definition) === currentSelection()) remember([definition]);
      },
    }),
    subscribe: fn => {
      listeners.add(fn);
      const off = library.subscribe(fn);
      return () => { listeners.delete(fn); off(); };
    },
    browse(request) {
      const { completed, cancelled, ...options } = request;
      void send('telemetryBrowse', options).then(reply => {
        if (reply?.rows) {
          if (!options.comparison) remember(reply.rows);
          focus(); completed(reply.rows);
        }
        else cancelled(reply?.restore);
      }, error => { cancelled(false); notify(reason(error), true); });
    },
  };
  const routedTesting: NonNullable<VTSuiteWorkbench['testing']> = {
    addTelemetry: rows => local('testingTelemetry') ? required(w.testing).addTelemetry(rows) : invoke('testingTelemetry', { rows }),
    commandDestination: () => local('testingDestination') ? required(w.testing).commandDestination() : send('testingDestination', {}),
    addCommands: (rows, expected) => local('testingCommands') ? required(w.testing).addCommands(rows, expected) : send('testingCommands', { rows, expected }),
    addCommand: row => local('testingCommands') ? required(w.testing).addCommand(row) : invoke('testingCommands', { rows: [row] }),
  };

  // A detached monitor may have a different storage origin. Wait for the
  // report owner's next policy sample on the existing 500 ms bridge, without
  // sending a report intent, opening the archive or changing foreground UI.
  const policyWaiters = new Set<(sequence:number, enabled:boolean)=>void>();
  const reportScope = () => {
    const {backendInstanceId,modelRevision} = library.windowContext();
    return JSON.stringify([backendInstanceId,modelRevision,model(),library.detachedWindow('vtsuite-testing')?.windowId ?? 'main']);
  };
  const autoReportEnabled = async () => {
    if (stopped || !model() || !library.isPanelOwner('vtsuite-monitoring')) return false;
    if (local('monitoringReport')) return w.report?.policy() === 'auto';
    const scope = reportScope();
    // A previously unseen policy may already be stale when the session ends.
    // First establish a sequence baseline, then require a fresh owner poll.
    let baseline: number | undefined;
    return new Promise<boolean>(resolve=>{
      const receive = (sequence:number, enabled:boolean) => {
        if (sequence !== 0 && scope === reportScope()) {
          baseline ??= sequence;
          if (sequence === baseline) return;
        }
        clearTimeout(timer);
        policyWaiters.delete(receive);
        resolve(enabled && scope === reportScope() && library.isPanelOwner('vtsuite-monitoring'));
      };
      const timer = setTimeout(()=>receive(0,false),5000);
      policyWaiters.add(receive);
    });
  };

  const links: NonNullable<VTSuiteWorkbench['links']> = {
    autoReportEnabled,
    get testing() { return w.disabled?.has('vtsuite-testing-ui') || (local('testingCommands') && !w.testing) ? undefined : routedTesting; },
    monitoringReport(modelId, profileId, sessionId, automatic) {
      if (stopped || !modelId || modelId !== model() || !library.isPanelOwner('vtsuite-monitoring'))
        return Promise.reject(new Error('监视窗口或型号已变化，未打开报告。'));
      return local('monitoringReport') ? required(w.monitoringReport)(modelId, profileId, sessionId, automatic)
        : send('monitoringReport', {profileId, sessionId, automatic});
    },
    get monitoring() { return w.disabled?.has('vtsuite-monitoring') ? undefined : local('monitoringAdd') ? w.monitoring : { add: (rows: Json[]) => invoke('monitoringAdd', { rows }) }; },
    get history() { return w.disabled?.has('vtsuite-history') ? undefined : local('historyAppend') ? w.history : {
      append: (rows: Json[]) => invoke('historyAppend', { rows }),
      fromEvent: (event: Json) => invoke('historyEvent', { event }),
    }; },
    get telemetrySelection() { return w.disabled?.has('vtsuite-telemetry-ui') ? undefined : local('telemetryBrowse') ? w.telemetrySelection : remoteSelection; },
    telemetryResource: (action, resourceId, name) => local('telemetryResource')
      ? w.telemetryResource?.(action, resourceId, name) : invoke('telemetryResource', { action, resourceId, name }),
    telecommandResource: (action, resourceId, name) => local('telecommandResource')
      ? w.telecommandResource?.(action, resourceId, name) : invoke('telecommandResource', { action, resourceId, name }),
  };

  if (w.disabled?.has('vtsuite-monitoring') || w.disabled?.has('vtsuite-testing-ui')) links.monitoringReport = undefined;
  if (w.disabled?.has('vtsuite-telecommand-ui')) links.telecommandResource = undefined;
  if (w.disabled?.has('vtsuite-telemetry-ui')) links.telemetryResource = undefined;

  const apply = (msg: WindowMessage) => {
    const { action, modelId, payload: p } = msg;
    if (stopped || modelId !== model() || !local(action)) throw new Error('型号或目标窗口已变化，未转入。');
    if (action !== 'testingDestination' && action !== 'telemetrySearch' && !(action === 'monitoringReport' && p.automatic)) focus();
    switch (action) {
      case 'historyAppend': return required(w.history).append(p.rows);
      case 'historyEvent': return required(w.history).fromEvent(p.event);
      case 'monitoringReport': return required(w.monitoringReport)(modelId, p.profileId, p.sessionId, p.automatic);
      case 'monitoringAdd': remember(p.rows); return required(w.monitoring).add(p.rows);
      case 'testingTelemetry':
        remember(p.rows);
        if (required(w.testing).addTelemetry(p.rows) === false) throw new Error('测试细则忙或没有可转入的遥测。');
        return;
      case 'testingDestination': return required(w.testing).commandDestination();
      case 'testingCommands': {
        const testing = required(w.testing);
        const destination = testing.commandDestination();
        if (destination instanceof Promise || destination.modelId !== modelId ||
            (p.expected && JSON.stringify(destination) !== JSON.stringify(p.expected)))
          throw new Error('目标细则已变化，请取消后重新选择。');
        return testing.addCommands(p.rows);
      }
      case 'telemetryResource':
        if (!['load','edit','import','sources','export','add-source','new-protocol','open-import'].includes(p.action)) throw new Error('无效的遥测资源操作。');
        return required(w.telemetryResource)(p.action, p.resourceId, p.name);
      case 'telecommandResource':
        if (!['edit','copy','create','import'].includes(p.action)) throw new Error('无效的遥控资源操作。');
        return required(w.telecommandResource)(p.action, p.resourceId, p.name);
      case 'telemetrySearch': {
        const items = required(w.telemetrySelection).definitions(modelId);
        if (!items.length) throw new Error('请先在遥测显示中加载协议。');
        return matchingDefinitions(items, p.query);
      }
      case 'telemetryBrowse': {
        const selection = required(w.telemetrySelection);
        if (!p.comparison && !selection.definitions(modelId).length) throw new Error('请先在遥测显示中加载协议。');
        return new Promise((resolve, reject) => {
          const options: TelemetryBrowseRequest = {
            max: p.max, ids: p.ids, initial: p.initial, allowEmpty: p.allowEmpty, title: p.title, comparison: p.comparison,
            completed: rows => resolve({ rows }), cancelled: restore => queueMicrotask(() => resolve({ restore })),
          };
          const error = selection.browse(options);
          if (error) reject(new Error(error));
        });
      }
    }
  };

  const deliver = async (msg: WindowMessage) => {
    const reply: WindowReply = { id: msg.id };
    try { reply.value = await apply(msg); } catch (error) { reply.error = reason(error); }
    if (!stopped && model() === msg.modelId) {
      try { await rpc('reply', msg.modelId, reply); }
      catch (error) { notify(reason(error), true); }
    }
  };
  const poll = async () => {
    if (stopped || polling) return;
    const modelId = model();
    for (const [id, entry] of pending) if (entry.modelId !== modelId) {
      clearTimeout(entry.timer); pending.delete(id); entry.reject(new Error('型号已切换，请核对目标窗口。'));
    }
    if (!modelId || (!pending.size && windowId === 'main' &&
        !Object.values(panelForAction).some(panel => library.detachedWindow(panel)))) return;
    polling = true;
    try {
      const scope = reportScope();
      const waiting = [...policyWaiters];
      const result = await rpc('poll', modelId, local('monitoringReport')
        ? {autoReportEnabled:w.report?.policy() === 'auto'} : {});
      if (stopped || modelId !== model()) return;
      const policy = result.reportPolicy as {owner:string;sequence:number;enabled:boolean}|undefined;
      if (policy && scope === reportScope() && policy.owner === (library.detachedWindow('vtsuite-testing')?.windowId ?? 'main')) {
        for (const receive of waiting) if (policyWaiters.has(receive)) receive(policy.sequence,policy.enabled === true);
      }
      const reply = result.reply as WindowReply | undefined;
      if (reply) {
        const entry = pending.get(reply.id);
        if (entry) {
          clearTimeout(entry.timer); pending.delete(reply.id);
          if (reply.error) entry.reject(new Error(reply.error));
          else entry.resolve(reply.value);
        }
      }
      if (result.delivery) void deliver(result.delivery as WindowMessage);
    } catch { /* Transient disconnects retry only the poll, never the edit. */ }
    finally { polling = false; }
  };
  return {
    links, poll,
    start() {
      stopped = false;
      const timer = setInterval(() => void poll(), 500);
      return () => {
        stopped = true; clearInterval(timer);
        for (const receive of policyWaiters) receive(0,false);
        for (const task of pending.values()) { clearTimeout(task.timer); task.reject(new Error('窗口已关闭。')); }
        pending.clear();
      };
    },
  };
}
