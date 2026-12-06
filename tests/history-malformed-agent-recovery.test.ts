import assert from 'node:assert/strict';
import test from 'node:test';
import type { SessionController, SessionFollowFrame } from '@deepseek-ai/dsh-api-session-controller';
import { MalformedAgentRecovery, type AgentRecoveryContext } from '../packages/vtsuite-history/src/malformed-agent-recovery.js';

type SessionId = Parameters<SessionController['projections']>[0]['sessionId'];
const sessionId = 'session-recovery-test' as SessionId;
const agentId = sessionId;
const modelId = 'model-recovery-test';
const queryId = 'q-existing-frozen-0001';

type Event = { type: string; seq: number; time: number; data: Record<string, unknown> };
type Frame = SessionFollowFrame;

class EventFeed {
  private readonly queued: Frame[] = [];
  private readonly waiters: ((frame: Frame) => void)[] = [];
  readonly opening: Frame;
  lastSequence: number;

  constructor(records: Event[]) {
    const cursor = records.at(-1)?.seq ?? 0;
    this.lastSequence = cursor;
    this.opening = {
      type: 'snapshot', header: { version: 1, id: sessionId, createdAt: 1, isSeeded: false },
      cursor, records: records.map(event => ({ type: 'event', event })), hasMore: false,
      projections: { asOfSeq: cursor, values: {} },
    } as Frame;
  }

  push(event: Event) {
    this.lastSequence = Math.max(this.lastSequence, event.seq);
    const frame = { type: 'event', event } as Frame;
    const waiter = this.waiters.shift();
    if (waiter) waiter(frame); else this.queued.push(frame);
  }

  async *follow(signal: AbortSignal): AsyncIterable<Frame> {
    yield this.opening;
    while (!signal.aborted) {
      const frame = this.queued.shift() ?? await new Promise<Frame | undefined>(resolve => {
        const onAbort = () => { const index = this.waiters.indexOf(onAbortWaiter); if (index >= 0) this.waiters.splice(index, 1); resolve(undefined); };
        const onAbortWaiter = (value: Frame) => { signal.removeEventListener('abort', onAbort); resolve(value); };
        this.waiters.push(onAbortWaiter);
        signal.addEventListener('abort', onAbort, { once: true });
      });
      if (!frame) return;
      yield frame;
    }
  }
}

class TestSessionController {
  readonly prompts: Record<string, unknown>[] = [];
  running = false;
  agentAvailable = true;
  nextTurnInbox: unknown[] = [];
  nextStepInbox: unknown[] = [];
  idleReads = 0;
  admitRecoveryPrompt = false;
  failPrompt = false;

  constructor(readonly feed: EventFeed) {}

  follow(_request: unknown, signal: AbortSignal) { return this.feed.follow(signal); }

  async list() {
    this.idleReads++;
    return { items: [{ sessionId, agentAvailable: this.agentAvailable, running: this.running, blank: false }] };
  }

  async projections() {
    return { kind: 'sequenced', asOfSeq: 100, values: { inbox: {
      'next-turn': this.nextTurnInbox, 'next-step': this.nextStepInbox,
    } } };
  }

  async prompt(request: Record<string, unknown>) {
    if (this.failPrompt) throw new Error('prompt admission failed');
    this.prompts.push(request);
    if (this.admitRecoveryPrompt) {
      const turn = this.prompts.length + 1;
      this.feed.push(event(this.feed.lastSequence + 1, 'turn/start', { turn }));
      this.feed.push(event(this.feed.lastSequence + 1, 'user/message', {
        role: 'user', source: { kind: 'user-rpc', rpcId: request.requestId },
      }));
    }
    return { accepted: true as const };
  }
}

function event(seq: number, type: string, data: Record<string, unknown>): Event {
  return { seq, type, data, time: 1_800_000_000_000 + seq };
}

function textToolResult(seq: number, callId: string, output: Record<string, unknown>) {
  return event(seq, 'tool/result', { turn: 1, step: seq, message: {
    role: 'tool', toolCallId: callId, source: { kind: 'tool' },
    content: [{ type: 'text', text: JSON.stringify(output) }],
  } });
}

function openedQueryEvents() {
  return [
    event(1, 'turn/start', { turn: 1 }),
    event(2, 'user/message', { role: 'user', source: { kind: 'user-rpc', rpcId: 'operator-prompt' } }),
    event(3, 'tool/call', { turn: 1, step: 1, callId: 'open-call', name: 'vtsuite_history_open', arguments: '{}' }),
    textToolResult(4, 'open-call', { status: 'OK', queryId }),
    event(5, 'tool/call', { turn: 1, step: 2, callId: 'stats-call', name: 'vtsuite_history_statistics', arguments: '{}' }),
    textToolResult(6, 'stats-call', { status: 'OK', queryId, variables: [] }),
    event(7, 'assistant/attempt', { turn: 1, step: 3, stream: [] }),
  ];
}

const context: AgentRecoveryContext = {
  queryId, completedSteps: ['query.open', 'query.statistics'],
  remainingSafeSteps: ['query.sample', 'query.packet', 'query.intervals', 'query.plot'],
  safeToContinue: true, summaryOnly: false,
};

async function allowRecovery(controller: TestSessionController, input = context) {
  let contextReads = 0;
  const recovery = new MalformedAgentRecovery(controller as unknown as SessionController, async request => {
    contextReads++;
    assert.equal(request.agentId, agentId);
    assert.equal(request.sessionId, sessionId);
    assert.equal(request.modelId, modelId);
    assert.equal(request.queryId, queryId);
    assert.deepEqual(request.completedSteps, ['vtsuite_history_open', 'vtsuite_history_statistics']);
    return input;
  });
  recovery.watch({ agentId, modelId, sessionId, queryId });
  return { recovery, contextReads: () => contextReads };
}

async function flush() { await new Promise(resolve => setTimeout(resolve, 5)); }

test('the Host follows the same DSH Session and resumes only remaining read-only steps with the frozen queryId', async () => {
  const feed = new EventFeed(openedQueryEvents());
  const controller = new TestSessionController(feed);
  const { recovery, contextReads } = await allowRecovery(controller);
  feed.push(event(8, 'turn/end', { turn: 1, reason: { kind: 'error', error: { code: 'MALFORMED_RESPONSE' } } }));
  await flush();
  assert.equal(contextReads(), 2, 'the query owner is revalidated immediately before prompt admission');
  assert.equal(controller.prompts.length, 1);
  assert.equal(controller.prompts[0]!.sessionId, sessionId);
  assert.equal(controller.prompts[0]!.mode, 'queue');
  assert.match(String((controller.prompts[0]!.content as { text: string }[])[0]!.text), new RegExp(queryId));
  assert.match(String((controller.prompts[0]!.content as { text: string }[])[0]!.text), /不要创建或打开新的查询/);
  assert.match(String((controller.prompts[0]!.content as { text: string }[])[0]!.text), /query\.sample、query\.packet/);
  assert.equal(controller.idleReads >= 2, true);
  recovery.dispose();
});

test('the same malformed failure in the queued recovery turn does not create a retry loop', async () => {
  const feed = new EventFeed(openedQueryEvents());
  const controller = new TestSessionController(feed);
  controller.admitRecoveryPrompt = true;
  const recovery = new MalformedAgentRecovery(controller as unknown as SessionController, async () => context);
  recovery.watch({ agentId, modelId, sessionId, queryId });
  feed.push(event(8, 'turn/end', { turn: 1, reason: { kind: 'error', error: { code: 'MALFORMED_RESPONSE' } } }));
  await flush();
  assert.equal(controller.prompts.length, 1);
  assert.equal(recovery.isRecoveryLocked(sessionId), true);
  assert.equal(recovery.toolDenial(sessionId, 'vtsuite_history_sample', { queryId }), undefined);
  assert.match(String(recovery.toolDenial(sessionId, 'vtsuite_history_open', { queryId: 'wrong-query' })), /原冻结查询/);
  assert.match(String(recovery.toolDenial(sessionId, 'pwsh', {})), /仅允许同一冻结查询/);
  feed.push(event(feed.lastSequence + 1, 'assistant/attempt', { turn: 2, step: 1, stream: [] }));
  feed.push(event(feed.lastSequence + 1, 'turn/end', { turn: 2, reason: { kind: 'error', error: { code: 'MALFORMED_RESPONSE' } } }));
  await flush();
  assert.equal(controller.prompts.length, 1);
  assert.equal(recovery.isRecoveryLocked(sessionId), false);
  recovery.dispose();
});

test('recovers a recently ended MALFORMED_RESPONSE when the Host follow opening includes that closed turn', async () => {
  const records = [...openedQueryEvents(), event(10, 'turn/end', {
    turn: 1, reason: { kind: 'error', error: { code: 'MALFORMED_RESPONSE' } },
  })];
  const feed = new EventFeed(records);
  const controller = new TestSessionController(feed);
  const recovery = new MalformedAgentRecovery(controller as unknown as SessionController, async () => context);
  recovery.watch({ agentId, modelId, sessionId, queryId });
  await flush();
  assert.equal(controller.prompts.length, 1);
  assert.match(String((controller.prompts[0]!.content as { text: string }[])[0]!.text), new RegExp(queryId));
  recovery.dispose();
});

test('does not recover a closed snapshot tail after a newer user message is already durable', async () => {
  const records = [...openedQueryEvents(),
    event(10, 'turn/end', { turn: 1, reason: { kind: 'error', error: { code: 'MALFORMED_RESPONSE' } } }),
    event(11, 'user/message', { role: 'user', source: { kind: 'user-rpc', rpcId: 'new-human-request' } }),
  ];
  const feed = new EventFeed(records);
  const controller = new TestSessionController(feed);
  const recovery = new MalformedAgentRecovery(controller as unknown as SessionController, async () => context);
  recovery.watch({ agentId, modelId, sessionId, queryId });
  await flush();
  assert.equal(controller.prompts.length, 0);
  recovery.dispose();
});

test('no auto prompt is admitted when a later user message arrives while checking safe recovery', async () => {
  const feed = new EventFeed(openedQueryEvents());
  const controller = new TestSessionController(feed);
  const recovery = new MalformedAgentRecovery(controller as unknown as SessionController, async () => {
    feed.push(event(9, 'user/message', { role: 'user', source: { kind: 'user-rpc', rpcId: 'new-human-request' } }));
    return context;
  });
  recovery.watch({ agentId, modelId, sessionId, queryId });
  feed.push(event(8, 'turn/end', { turn: 1, reason: { kind: 'error', error: { code: 'MALFORMED_RESPONSE' } } }));
  controller.nextTurnInbox.push({ requestId: 'new-human-request' });
  await flush();
  assert.equal(controller.prompts.length, 0);
  recovery.dispose();
});

test('no auto prompt is admitted for another or ambiguous query, an unknown tool, other failure, running or closed Session', async t => {
  const scenarios = ['different-query', 'second-query', 'unsafe-tool', 'other-error', 'busy', 'closed', 'scope-changed'] as const;
  for (const scenario of scenarios) await t.test(scenario, async () => {
    const records = openedQueryEvents();
    if (scenario === 'different-query') records[7] = textToolResult(8, 'stats-call', { status: 'OK', queryId: 'other-query', variables: [] });
    if (scenario === 'second-query') {
      records.pop();
      records.push(
        event(9, 'tool/call', { turn: 1, step: 3, callId: 'other-open', name: 'vtsuite_history_open', arguments: '{}' }),
        textToolResult(10, 'other-open', { status: 'OK', queryId: 'other-query' }),
        event(11, 'assistant/attempt', { turn: 1, step: 4, stream: [] }));
    }
    if (scenario === 'unsafe-tool') {
      records.pop();
      records.push(
        event(9, 'tool/call', { turn: 1, step: 3, callId: 'shell-call', name: 'pwsh', arguments: '{}' }),
        textToolResult(10, 'shell-call', { status: 'OK' }),
        event(11, 'assistant/attempt', { turn: 1, step: 4, stream: [] }));
    }
    if (scenario === 'busy') { /* Session remains active when the error is observed. */ }
    if (scenario === 'closed') { /* The exact-query Host recovery reader declines the closed owner query. */ }
    const feed = new EventFeed(records);
    const controller = new TestSessionController(feed);
    if (scenario === 'busy') controller.running = true;
    if (scenario === 'closed') controller.agentAvailable = false;
    const endedSeq = records.at(-1)!.seq + 1;
    feed.push(event(endedSeq, 'turn/end', { turn: 1, reason: {
      kind: 'error', error: { code: scenario === 'other-error' ? 'PROVIDER_UNAVAILABLE' : 'MALFORMED_RESPONSE' },
    } }));
    const recovery = new MalformedAgentRecovery(controller as unknown as SessionController,
      async request => scenario === 'closed' || scenario === 'scope-changed'
        ? undefined : { ...context, queryId: scenario === 'different-query' ? 'other-query' : request.queryId });
    recovery.watch({ agentId, modelId, sessionId, queryId });
    await flush();
    assert.equal(controller.prompts.length, 0);
    recovery.dispose();
  });
});

test('a completed report can continue as a receipt-only summary without repeating its write', async () => {
  const records = openedQueryEvents();
  records.pop();
  records.push(
    event(9, 'tool/call', { turn: 1, step: 3, callId: 'report-call', name: 'vtsuite_history_report', arguments: '{}' }),
    textToolResult(10, 'report-call', { status: 'OK', queryId }),
    event(11, 'assistant/attempt', { turn: 1, step: 4, stream: [] }));
  const feed = new EventFeed(records);
  const controller = new TestSessionController(feed);
  controller.admitRecoveryPrompt = true;
  const recovery = new MalformedAgentRecovery(controller as unknown as SessionController, async () => ({
    ...context, completedSteps: [...context.completedSteps, 'query.report'], remainingSafeSteps: [],
    safeToContinue: false, summaryOnly: true, reportCompleted: true,
  }));
  recovery.watch({ agentId, modelId, sessionId, queryId });
  feed.push(event(12, 'turn/end', { turn: 1, reason: { kind: 'error', error: { code: 'MALFORMED_RESPONSE' } } }));
  await flush();
  assert.equal(controller.prompts.length, 1);
  const text = (controller.prompts[0]!.content as { text: string }[])[0]!.text;
  assert.match(text, /历史调查和报告已经完成/);
  assert.match(text, /请勿调用工具/);
  await flush();
  assert.equal(recovery.isRecoveryLocked(sessionId), true);
  assert.match(String(recovery.toolDenial(sessionId, 'vtsuite_history_report', { queryId })), /仅允许同一冻结查询/);
  recovery.dispose();
});

test('a rejected Host prompt does not leave an automatic-tool lock behind', async () => {
  const feed = new EventFeed(openedQueryEvents());
  const controller = new TestSessionController(feed);
  controller.failPrompt = true;
  const recovery = new MalformedAgentRecovery(controller as unknown as SessionController, async () => context);
  recovery.watch({ agentId, modelId, sessionId, queryId });
  feed.push(event(8, 'turn/end', { turn: 1, reason: { kind: 'error', error: { code: 'MALFORMED_RESPONSE' } } }));
  await flush();
  assert.equal(recovery.isRecoveryLocked(sessionId), false);
  recovery.dispose();
});

test('a completed investigation can continue only with a summary while report work remains pending', async () => {
  const feed = new EventFeed(openedQueryEvents());
  const controller = new TestSessionController(feed);
  const recovery = new MalformedAgentRecovery(controller as unknown as SessionController, async () => ({
    ...context, remainingSafeSteps: [], safeToContinue: false, summaryOnly: true, reportCompleted: false,
  }));
  recovery.watch({ agentId, modelId, sessionId, queryId });
  feed.push(event(10, 'turn/end', { turn: 1, reason: { kind: 'error', error: { code: 'MALFORMED_RESPONSE' } } }));
  await flush();
  assert.equal(controller.prompts.length, 1);
  const text = (controller.prompts[0]!.content as { text: string }[])[0]!.text;
  assert.match(text, /只读历史调查步骤已经完成/);
  assert.match(text, /说明仍待该阶段，不要声称已经完成/);
  assert.match(text, /请勿调用工具/);
  recovery.dispose();
});

test('a composite investigation resumes through its explicit read-only continuation mode', async () => {
  const records = openedQueryEvents();
  records.pop();
  records.push(
    event(9, 'tool/call', { turn: 1, step: 4, callId: 'investigate-call', name: 'vtsuite_history_investigate', arguments: '{}' }),
    textToolResult(10, 'investigate-call', { status: 'PARTIAL', queryId }),
    event(11, 'assistant/attempt', { turn: 1, step: 5, stream: [] }));
  const feed = new EventFeed(records);
  const controller = new TestSessionController(feed);
  const recovery = new MalformedAgentRecovery(controller as unknown as SessionController, async () => ({
    ...context, completedSteps: [...context.completedSteps, 'query.investigate'],
    readOnlyResumeOperation: 'vtsuite_history_investigate',
  }));
  recovery.watch({ agentId, modelId, sessionId, queryId });
  feed.push(event(12, 'turn/end', { turn: 1, reason: { kind: 'error', error: { code: 'MALFORMED_RESPONSE' } } }));
  await flush();
  assert.equal(controller.prompts.length, 1);
  const text = (controller.prompts[0]!.content as { text: string }[])[0]!.text;
  assert.match(text, new RegExp(`vtsuite_history_investigate.*queryId=${queryId}.*readOnlyOnly=true`));
  recovery.dispose();
});
