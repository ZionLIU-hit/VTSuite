import { randomUUID } from 'node:crypto';
import type { SessionController } from '@deepseek-ai/dsh-api-session-controller';
import type { SessionFollowFrame } from '@deepseek-ai/dsh-api-session-controller/types';
type SessionId = Parameters<SessionController['projections']>[0]['sessionId'];

export interface MalformedAgentRecoveryInput {
  agentId: string;
  modelId: string;
  sessionId: string;
  queryId: string;
}

export interface AgentRecoveryContext {
  queryId: string;
  completedSteps: string[];
  remainingSafeSteps: string[];
  safeToContinue: boolean;
  summaryOnly: boolean;
  reportCompleted?: boolean;
  readOnlyResumeOperation?: 'vtsuite_history_investigate';
}

export type AgentRecoveryContextReader = (
  input: MalformedAgentRecoveryInput & { completedSteps: string[] },
  signal: AbortSignal,
) => Promise<AgentRecoveryContext | undefined>;

interface ToolCallState {
  name: string;
  completed: boolean;
  successful: boolean;
  queryId?: string;
}

interface TurnState {
  turn: number;
  ownerPrompt: boolean;
  automaticPrompt: boolean;
  assistantAttempt: boolean;
  ambiguousOutcome: boolean;
  calls: Map<string, ToolCallState>;
  queryIds: Set<string>;
  completedSteps: Set<string>;
}

interface SessionRecoveryWatch {
  input: MalformedAgentRecoveryInput;
  controller: AbortController;
  processedSequence: number;
  latestUserOrTurnStartSequence: number;
  queryIdsSeen: Set<string>;
  handledTurns: Set<number>;
  automaticRequestIds: Set<string>;
  continuationQueued: boolean;
  recoveryRequestId?: string;
  recoveryTurnPending: boolean;
  recoveryTurn?: number;
  recoveryTurnActive: boolean;
  recoveryTurnFinished: boolean;
  allowedRecoveryTools: Set<string>;
  expiry?: ReturnType<typeof setTimeout>;
  turn?: TurnState;
}

interface SessionEventValue {
  type: string;
  seq: number;
  data: Record<string, unknown>;
}

const readOnlyTools = new Set([
  'vtsuite_model_list', 'vtsuite_tm_protocol_list', 'vtsuite_tm_runtime_status', 'vtsuite_tm_current_values',
  'vtsuite_history_sources', 'vtsuite_history_variables', 'vtsuite_history_open',
  'vtsuite_history_describe', 'vtsuite_history_page', 'vtsuite_history_statistics',
  'vtsuite_history_sample', 'vtsuite_history_find_change', 'vtsuite_history_find_intervals',
  'vtsuite_history_packet', 'vtsuite_history_plot', 'vtsuite_history_open_plot',
  'vtsuite_history_investigate',
]);

const receiptOnlyTools = new Set(['vtsuite_history_report', 'vtsuite_history_finish']);
const readOnlyOperationTool: Record<string, string> = {
  'query.describe': 'vtsuite_history_describe', 'query.page': 'vtsuite_history_page',
  'query.statistics': 'vtsuite_history_statistics', 'query.sample': 'vtsuite_history_sample',
  'query.packet': 'vtsuite_history_packet', 'query.change': 'vtsuite_history_find_change',
  'query.intervals': 'vtsuite_history_find_intervals', 'query.plot': 'vtsuite_history_plot',
};

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function frameEvent(frame: SessionFollowFrame): SessionEventValue | undefined {
  if (frame.type !== 'event') return undefined;
  return frame.event as SessionEventValue;
}

function parseToolReceipt(message: Record<string, unknown>) {
  if (message.isError === true || !Array.isArray(message.content)) return undefined;
  for (const part of message.content) {
    const block = asRecord(part);
    if (block?.type !== 'text' || typeof block.text !== 'string' || block.text.length > 1_048_576) continue;
    try {
      const value = asRecord(JSON.parse(block.text));
      if (value) return value;
    } catch { /* A non-JSON tool message cannot identify a successful frozen query. */ }
  }
  return undefined;
}

// The two supported DSH hosts label a human/Host RPC prompt differently.
function rpcSource(value: unknown) {
  const source = asRecord(value);
  return source && (source.kind === 'user-rpc' || source.kind === 'user') && typeof source.rpcId === 'string'
    ? source : undefined;
}

function newTurn(turn: number): TurnState {
  return { turn, ownerPrompt: false, automaticPrompt: false, assistantAttempt: false,
    ambiguousOutcome: false, calls: new Map(), queryIds: new Set(), completedSteps: new Set() };
}

function recoveryPrompt(queryId: string, context: AgentRecoveryContext) {
  const completed = context.completedSteps.length ? context.completedSteps.join('、') : '尚无已完成的历史步骤';
  if (context.summaryOnly) return [
    `【VTSuite 自动续办】前一轮因模型工具参数格式错误结束；${context.reportCompleted ? '历史调查和报告已经完成' : '当前只读历史调查步骤已经完成'}。`,
    `已有冻结查询：${queryId}。已完成步骤：${completed}。`,
    '请只根据本会话已经持久化的工具回执，用简体中文向用户总结当前阶段；若原任务还需要回放退出、操作员实时输入或报告阶段，请说明仍待该阶段，不要声称已经完成。请勿调用工具、重新查询或写文件。',
  ].join('\n');
  return [
    '【VTSuite 自动续办】前一轮因模型工具参数格式错误结束。请从本会话已持久化的工具回执继续原请求。',
    `必须继续使用已有的冻结查询 ${queryId}，不要创建或打开新的查询。`,
    `已经完成：${completed}。仍可安全继续的只读历史步骤：${context.remainingSafeSteps.join('、')}。`,
    ...(context.readOnlyResumeOperation ? [`可用一次 vtsuite_history_investigate（queryId=${queryId}, readOnlyOnly=true）续跑调查服务记录的未完成只读步骤。`] : []),
    '只处理列出的剩余步骤，不重复已完成的操作；不要运行 shell/glob，不导出或写文件，不启动、定位、退出回放，不关闭查询。如果剩余请求需要这些有副作用的操作，说明待办并停止。',
  ].join('\n');
}

function currentOpenTurn(records: readonly SessionEventValue[]) {
  let start = -1;
  let turn = 0;
  for (let index = 0; index < records.length; index++) {
    const event = records[index]!;
    const data = event.data;
    if (event.type === 'turn/start' && typeof data.turn === 'number') {
      start = index;
      turn = data.turn;
    } else if (event.type === 'turn/end' && data.turn === turn) start = -1;
  }
  return start < 0 ? undefined : { start, turn };
}

/** Host-side continuation after a structured malformed model response. */
export class MalformedAgentRecovery {
  private readonly bySession = new Map<string, SessionRecoveryWatch>();

  constructor(
    private readonly sessions: Pick<SessionController, 'follow' | 'prompt' | 'list' | 'projections'>,
    private readonly readContext: AgentRecoveryContextReader,
    private readonly onError: (error: unknown, input: MalformedAgentRecoveryInput) => void = () => {},
  ) {}

  watch(input: MalformedAgentRecoveryInput) {
    this.stopSession(input.sessionId);
    const watch: SessionRecoveryWatch = {
      input, controller: new AbortController(), processedSequence: 0, latestUserOrTurnStartSequence: 0,
      queryIdsSeen: new Set(), handledTurns: new Set(), automaticRequestIds: new Set(), continuationQueued: false,
      recoveryTurnPending: false, recoveryTurnActive: false, recoveryTurnFinished: false, allowedRecoveryTools: new Set(),
    };
    this.bySession.set(input.sessionId, watch);
    void this.follow(watch).catch(error => {
      if (!watch.controller.signal.aborted) this.onError(error, input);
    }).finally(() => {
      if (this.bySession.get(input.sessionId) === watch) this.bySession.delete(input.sessionId);
    });
    return () => this.stopQuery(input.queryId);
  }

  stopQuery(queryId: string) {
    for (const [sessionId, watch] of this.bySession) {
      if (watch.input.queryId !== queryId) continue;
      if (watch.expiry) clearTimeout(watch.expiry);
      watch.controller.abort();
      this.bySession.delete(sessionId);
    }
  }

  stopSession(sessionId: string) {
    const watch = this.bySession.get(sessionId);
    if (!watch) return;
    if (watch.expiry) clearTimeout(watch.expiry);
    watch.controller.abort();
    this.bySession.delete(sessionId);
  }

  dispose() {
    for (const watch of this.bySession.values()) {
      if (watch.expiry) clearTimeout(watch.expiry);
      watch.controller.abort();
    }
    this.bySession.clear();
  }

  isRecoveryLocked(agentId: string | undefined) {
    return Boolean(agentId && this.bySession.get(agentId)?.recoveryTurnActive);
  }

  toolDenial(agentId: string | undefined, toolName: string, args: unknown) {
    if (!agentId) return undefined;
    const watch = this.bySession.get(agentId);
    if (!watch?.recoveryTurnActive) return undefined;
    const value = asRecord(args);
    if (toolName === 'vtsuite_history_open')
      return '【VTSuite 自动续办】原冻结查询已经存在，已拦截创建新 queryId。';
    if (!watch.allowedRecoveryTools.has(toolName))
      return '【VTSuite 自动续办】此续办回合仅允许同一冻结查询的已批准只读历史步骤。其他工具需要操作员的新请求。';
    if (value?.queryId !== watch.input.queryId)
      return '【VTSuite 自动续办】自动续办必须使用原冻结查询；另一个 queryId 已被拦截。';
    if (toolName === 'vtsuite_history_investigate' && value.readOnlyOnly !== true)
      return '【VTSuite 自动续办】调查续办必须设置 readOnlyOnly=true。';
    return undefined;
  }

  private async follow(watch: SessionRecoveryWatch) {
    const signal = watch.controller.signal;
    const stream = this.sessions.follow({ address: { kind: 'session', sessionId: watch.input.sessionId as SessionId }, maxMessages: 500 }, signal);
    for await (const frame of stream) {
      if (signal.aborted || watch.recoveryTurnFinished) return;
      if (frame.type === 'snapshot') {
        watch.processedSequence = frame.cursor;
        const failed = this.seedSnapshot(watch, frame.records.map(entry => entry.event as SessionEventValue));
        if (failed) void this.recover(watch, failed.state, failed.sequence);
        continue;
      }
      const event = frameEvent(frame);
      if (!event || event.seq <= watch.processedSequence) continue;
      watch.processedSequence = event.seq;
      const failure = this.observe(watch, event);
      if (failure) void this.recover(watch, failure, event.seq);
    }
  }

  private seedSnapshot(watch: SessionRecoveryWatch, events: readonly SessionEventValue[]) {
    const open = currentOpenTurn(events);
    if (!open) {
      const failedTurn = this.latestEndedTurn(watch, events);
      const failedReason = failedTurn ? asRecord(failedTurn.end.data.reason) : undefined;
      if (!failedTurn || failedReason?.kind !== 'error'
          || asRecord(failedReason.error)?.code !== 'MALFORMED_RESPONSE'
          || this.hasNewerUserActivity(events, failedTurn.end.seq)
          || !this.shouldRecover(watch, failedTurn.state)) return undefined;
      watch.latestUserOrTurnStartSequence = failedTurn.startSequence;
      watch.handledTurns.add(failedTurn.state.turn);
      return { state: failedTurn.state, sequence: failedTurn.end.seq };
    }
    const state = newTurn(open.turn);
    watch.latestUserOrTurnStartSequence = events[open.start]!.seq;
    for (const event of events.slice(open.start)) {
      if (event.type !== 'turn/start') this.apply(state, watch, event);
    }
    watch.turn = state;
    return undefined;
  }

  private latestEndedTurn(watch: SessionRecoveryWatch, events: readonly SessionEventValue[]) {
    let startIndex = -1;
    let startSequence = 0;
    let turnNumber: number | undefined;
    let end: SessionEventValue | undefined;
    for (let index = 0; index < events.length; index++) {
      const event = events[index]!;
      if (event.type === 'turn/start' && typeof event.data.turn === 'number') {
        startIndex = index;
        startSequence = event.seq;
        turnNumber = event.data.turn;
        end = undefined;
      } else if (event.type === 'turn/end' && event.data.turn === turnNumber && turnNumber !== undefined) end = event;
    }
    if (startIndex < 0 || !end || turnNumber === undefined) return undefined;
    const state = newTurn(turnNumber);
    const endIndex = events.indexOf(end);
    for (const event of events.slice(startIndex + 1, endIndex)) this.apply(state, watch, event);
    return { state, startSequence, end };
  }

  private hasNewerUserActivity(events: readonly SessionEventValue[], sequence: number) {
    return events.some(event => event.seq > sequence && (event.type === 'turn/start'
      || event.type === 'user/message' && rpcSource(event.data.source) !== undefined));
  }

  private shouldRecover(watch: SessionRecoveryWatch, active: TurnState) {
    if (watch.handledTurns.has(active.turn) || watch.continuationQueued || !active.ownerPrompt
        || active.automaticPrompt || !active.assistantAttempt || active.ambiguousOutcome
        || active.queryIds.size !== 1 || !active.queryIds.has(watch.input.queryId)) return false;
    return ![...active.calls.values()].some(call => !call.completed || !call.successful
      || (!readOnlyTools.has(call.name) && !receiptOnlyTools.has(call.name)));
  }

  private observe(watch: SessionRecoveryWatch, event: SessionEventValue) {
    if (event.type === 'user/message' && rpcSource(event.data.source) !== undefined)
      watch.latestUserOrTurnStartSequence = event.seq;
    if (event.type === 'turn/start') {
      if (typeof event.data.turn !== 'number') return undefined;
      watch.turn = newTurn(event.data.turn);
      if (watch.recoveryTurnPending && watch.recoveryTurn === undefined) watch.recoveryTurn = event.data.turn;
      watch.latestUserOrTurnStartSequence = event.seq;
      return undefined;
    }
    if (!watch.turn) return undefined;
    const active = watch.turn;
    this.apply(active, watch, event);
    if (event.type !== 'turn/end') return undefined;
    watch.turn = undefined;
    if (watch.recoveryTurn === active.turn) {
      watch.recoveryTurnActive = false;
      watch.recoveryTurnFinished = true;
      watch.recoveryTurnPending = false;
      if (watch.expiry) clearTimeout(watch.expiry);
    }
    const reason = asRecord(event.data.reason);
    const error = asRecord(reason?.error);
    if (reason?.kind !== 'error' || error?.code !== 'MALFORMED_RESPONSE') return undefined;
    if (!this.shouldRecover(watch, active)) return undefined;
    watch.handledTurns.add(active.turn);
    return active;
  }

  private apply(state: TurnState, watch: SessionRecoveryWatch, event: SessionEventValue) {
    if (event.type === 'user/message') {
      const source = rpcSource(event.data.source);
      if (!source) return state;
      const requestId = source.rpcId;
      if (typeof requestId === 'string' && requestId === watch.recoveryRequestId) {
        state.automaticPrompt = true;
        watch.recoveryTurn = state.turn;
        watch.recoveryTurnPending = false;
        watch.recoveryTurnActive = true;
      }
      else {
        state.ownerPrompt = true;
        watch.latestUserOrTurnStartSequence = event.seq;
        if (watch.recoveryTurnPending && watch.recoveryTurn === state.turn) {
          watch.recoveryTurn = undefined;
          watch.recoveryTurnPending = false;
          watch.recoveryTurnActive = false;
        }
      }
    } else if (event.type === 'assistant/attempt') state.assistantAttempt = true;
    else if (event.type === 'tool/call') {
      const callId = event.data.callId;
      const name = event.data.name;
      if (typeof callId === 'string' && typeof name === 'string') state.calls.set(callId, { name, completed: false, successful: false });
      else state.ambiguousOutcome = true;
    } else if (event.type === 'tool/result') {
      const message = asRecord(event.data.message);
      const callId = message?.toolCallId;
      if (!message || typeof callId !== 'string') { state.ambiguousOutcome = true; return state; }
      const call = state.calls.get(callId);
      if (!call) { state.ambiguousOutcome = true; return state; }
      call.completed = true;
      const result = parseToolReceipt(message);
      if (!result) { state.ambiguousOutcome = true; return state; }
      const status = result.status;
      call.successful = status === 'OK' || status === 'PARTIAL_RESULT'
        || (call.name === 'vtsuite_history_investigate' && status === 'PARTIAL');
      if (!call.successful) { state.ambiguousOutcome = true; return state; }
      if (call.name.startsWith('vtsuite_history_')) {
        state.completedSteps.add(call.name);
        if (typeof result.queryId === 'string') {
          state.queryIds.add(result.queryId);
          watch.queryIdsSeen.add(result.queryId);
        }
      }
    }
    return state;
  }

  private async waitForIdle(watch: SessionRecoveryWatch, failureSequence: number) {
    const signal = watch.controller.signal;
    const deadline = Date.now() + 8_000;
    while (!signal.aborted && Date.now() < deadline) {
      if (watch.latestUserOrTurnStartSequence > failureSequence) return false;
      const list = await this.sessions.list({}, signal);
      const summary = list.items.find(item => item.sessionId === watch.input.sessionId);
      if (!summary?.agentAvailable) return false;
      if (!summary.running) {
        const projections = await this.sessions.projections({ sessionId: watch.input.sessionId as SessionId }, signal);
        if (projections?.kind !== 'sequenced') return false;
        const inbox = asRecord(projections.values.inbox);
        const nextTurn = inbox?.['next-turn'];
        const nextStep = inbox?.['next-step'];
        return Array.isArray(nextTurn) && Array.isArray(nextStep) && nextTurn.length === 0 && nextStep.length === 0;
      }
      await new Promise<void>(resolve => setTimeout(resolve, 75));
    }
    return false;
  }

  private async recover(watch: SessionRecoveryWatch, failed: TurnState, failureSequence: number) {
    const signal = watch.controller.signal;
    const input = watch.input;
    let promptAccepted = false;
    try {
      if (!await this.waitForIdle(watch, failureSequence) || signal.aborted) return;
      const request = {
        agentId: input.agentId, modelId: input.modelId, sessionId: input.sessionId,
        queryId: input.queryId, completedSteps: [...failed.completedSteps],
      };
      let context = await this.readContext(request, signal);
      if (!context || context.queryId !== input.queryId || signal.aborted) return;
      const usesInvestigation = [...failed.calls.values()].some(call => call.name === 'vtsuite_history_investigate');
      if (usesInvestigation && context.readOnlyResumeOperation !== 'vtsuite_history_investigate') return;
      const reportWasCompleted = [...failed.calls.values()].some(call => receiptOnlyTools.has(call.name) && call.successful);
      const reportWasAttempted = [...failed.calls.values()].some(call => receiptOnlyTools.has(call.name));
      if (reportWasCompleted && !context.summaryOnly) return;
      if (!context.summaryOnly && (!context.safeToContinue || !context.remainingSafeSteps.length)) return;
      if (context.summaryOnly && [...failed.calls.values()].some(call => receiptOnlyTools.has(call.name) && !call.successful)) return;
      if (reportWasAttempted && (!reportWasCompleted || context.reportCompleted !== true)) return;

      if (!await this.waitForIdle(watch, failureSequence) || signal.aborted) return;
      context = await this.readContext(request, signal);
      if (!context || context.queryId !== input.queryId || signal.aborted
          || watch.latestUserOrTurnStartSequence > failureSequence
          || (usesInvestigation && context.readOnlyResumeOperation !== 'vtsuite_history_investigate')
          || (reportWasAttempted && (!reportWasCompleted || context.reportCompleted !== true))
          || (!context.summaryOnly && (!context.safeToContinue || !context.remainingSafeSteps.length))) return;
      watch.continuationQueued = true;
      const requestId = randomUUID();
      watch.recoveryRequestId = requestId;
      watch.automaticRequestIds.add(requestId);
      watch.allowedRecoveryTools = context.summaryOnly ? new Set() : new Set([
        ...context.remainingSafeSteps.map(step => readOnlyOperationTool[step]).filter((name): name is string => Boolean(name)),
        ...(context.readOnlyResumeOperation === 'vtsuite_history_investigate' ? ['vtsuite_history_investigate'] : []),
      ]);
      watch.expiry = setTimeout(() => this.stopQuery(input.queryId), 120_000);
      watch.expiry.unref?.();
      const text = recoveryPrompt(input.queryId, context);
      await this.sessions.prompt({ sessionId: input.sessionId as SessionId,
        requestId: requestId as never, mode: 'queue', content: [{ type: 'text', text }] }, signal);
      promptAccepted = true;
    } catch (error) {
      if (!signal.aborted) this.onError(error, input);
    } finally {
      if (watch.continuationQueued && !promptAccepted && !watch.recoveryTurnFinished) this.stopQuery(input.queryId);
    }
  }
}
