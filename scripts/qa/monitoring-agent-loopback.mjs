// Test-only DSH Host driver. It exercises the real AgentLoop and ToolRuntime
// against a local Anthropic-Messages-compatible stub; it never contacts a model API.
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';

export const name = 'monitoring-agent-loopback-qa';
export const inject = ['vtsuiteLibrary', 'vtsuiteLibraryUi', 'vtsuiteTelemetry', 'sessionController', 'sessions', 'credentials', 'llm'];
export const LOOPBACK_PORT = 43191;
export const LOOPBACK_BASE_URL = `http://127.0.0.1:${LOOPBACK_PORT}/anthropic`;
export const LOOPBACK_MODEL = 'vtsuite-qa-loopback';
export const LOOPBACK_CREDENTIAL_REF = 'VTSUITE_QA_LOOPBACK_KEY';
const LOOPBACK_KEY = 'sk-vtsuite-qa-loopback-only-not-a-user-credential';
const PROFILE_ID = 'qa-primary';
const MODEL_SLOTS = new Set(['A', 'B']);
const MUTATIONS = new Set(['protocol_version', 'external_start_stop']);
const TOOL_FOR_ACTION = Object.freeze({
  start: 'vtsuite_monitor_start',
  pause: 'vtsuite_monitor_pause',
  stop: 'vtsuite_monitor_stop',
  clear_display: 'vtsuite_monitor_clear_display',
});
const TOOL_PROFILES = 'vtsuite_monitor_profiles';
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const safeId = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(value);

export async function waitForSeedReport(reportPath, signal = new AbortController().signal, timeoutMs = 60000) {
  const deadline = Date.now() + timeoutMs;
  let lastState = 'missing';
  while (!signal.aborted && Date.now() < deadline) {
    try {
      const report = JSON.parse(await readFile(reportPath, 'utf8'));
      if (report.status === 'READY' && Array.isArray(report.models)) return report;
      if (report.status === 'FAIL') throw new Error(`monitoring seed failed: ${report.error ?? 'unknown seed error'}`);
      lastState = String(report.status ?? 'invalid');
    } catch (error) {
      if (error instanceof SyntaxError) lastState = 'being-written';
      else if (error?.code === 'ENOENT') lastState = 'missing';
      else throw error;
    }
    await wait(100);
  }
  signal.throwIfAborted();
  throw new Error(`monitoring seed report did not become READY within ${timeoutMs} ms (last state: ${lastState})`);
}

export function createAgentLoopbackReport(baseURL = LOOPBACK_BASE_URL) {
  return {
    schemaVersion: 1,
    status: 'INITIALIZING',
    syntheticOnly: true,
    externalProviderRequests: 0,
    blockedExternalProviderAttempts: 0,
    loopbackProviderRequests: 0,
    deviceConnections: 0,
    telecommandCalls: 0,
    credentialRef: LOOPBACK_CREDENTIAL_REF,
    credentialValueLogged: false,
    provider: 'deepseek-official',
    model: LOOPBACK_MODEL,
    baseURL,
    profileId: PROFILE_ID,
    models: [],
    plans: [],
    pending: [],
    mutations: [],
    commands: [],
    providerRequests: [],
  };
}

function eventLine(event) {
  return `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
}

function toolResponse(messageId, toolCallId, name, input) {
  return [
    { type: 'message_start', message: { id: messageId, type: 'message', role: 'assistant', model: LOOPBACK_MODEL, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: toolCallId, name, input } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 1 } },
    { type: 'message_stop' },
  ].map(eventLine).join('');
}

function textResponse(messageId, text) {
  return [
    { type: 'message_start', message: { id: messageId, type: 'message', role: 'assistant', model: LOOPBACK_MODEL, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } },
    { type: 'message_stop' },
  ].map(eventLine).join('');
}

export function createMessagesServer({ getPlan, report, flush, loopbackKey }) {
  return createServer((request, response) => {
    void (async () => {
      if (request.method !== 'POST' || request.url !== '/anthropic/v1/messages') {
        report.providerRequests.push({ at: new Date().toISOString(), status: 404, method: request.method, path: request.url, reason: 'unexpected loopback route' });
        response.writeHead(404, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ type: 'error', error: { type: 'not_found', message: 'QA loopback exposes only /anthropic/v1/messages' } }));
        await flush();
        return;
      }
      if (request.headers['x-api-key'] !== loopbackKey) {
        report.providerRequests.push({ at: new Date().toISOString(), status: 401, reason: 'synthetic credential mismatch' });
        response.writeHead(401, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ type: 'error', error: { type: 'authentication_error', message: 'QA synthetic credential mismatch' } }));
        await flush();
        return;
      }
      const body = await readJsonRequest(request);
      if (body.model !== LOOPBACK_MODEL) throw new Error(`unexpected requested model ${String(body.model)}`);
      const plan = getPlan(request);
      if (!plan) throw new Error('loopback request arrived without an active QA plan');
      const step = plan.providerStep;
      let nextStep;
      let sse;
      if (step === 0) {
        if (!body.tools?.some(tool => tool.name === TOOL_PROFILES)) throw new Error('AgentLoop request did not include vtsuite_monitor_profiles');
        plan.allowedToolNames = body.tools.map(tool => tool.name);
        plan.profileCallId = `qa-profile-${plan.id}`;
        sse = toolResponse(`msg-${plan.id}-1`, plan.profileCallId, TOOL_PROFILES, { modelId: plan.model.modelId });
        nextStep = 1;
      } else if (step === 1) {
        const toolName = TOOL_FOR_ACTION[plan.toolAction];
        const availableTools = new Set([...(plan.allowedToolNames ?? []), ...(body.tools ?? []).map(tool => tool.name)]);
        if (!availableTools.has(toolName)) throw new Error(`AgentLoop has never declared ${toolName} for this loopback plan`);
        plan.actionCallId = `qa-action-${plan.id}`;
        const input = { modelId: plan.model.modelId };
        if (toolName !== 'vtsuite_monitor_clear_display') input.profileId = PROFILE_ID;
        if (['pause', 'stop'].includes(plan.toolAction)) input.sessionId = plan.activeSessionId;
        sse = toolResponse(`msg-${plan.id}-2`, plan.actionCallId, toolName, input);
        nextStep = 2;
      } else {
        sse = textResponse(`msg-${plan.id}-final`, 'Local VTSuite monitoring QA loopback completed. No external model was contacted.');
        nextStep = step + 1;
      }
      response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache', connection: 'keep-alive' });
      await new Promise(resolve => response.end(sse, resolve));
      plan.providerStep = nextStep;
      plan.loopbackRequests++;
      if (step >= 2) plan.finalResponseSent = true;
      report.loopbackProviderRequests++;
      report.providerRequests.push({
        at: new Date().toISOString(), planId: plan.id, step, model: body.model,
        toolNames: (body.tools ?? []).map(tool => tool.name).filter(name => name.startsWith('vtsuite_monitor_')),
        syntheticKeyAccepted: true, externalNetwork: false,
      });
      await flush();
    })().catch(async error => {
      report.providerRequests.push({ at: new Date().toISOString(), status: 400, reason: error instanceof Error ? error.message : String(error), externalNetwork: false });
      if (!response.headersSent) response.writeHead(400, { 'content-type': 'application/json' });
      if (!response.writableEnded) response.end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'Synthetic QA loopback request rejected.' } }));
      await flush();
    });
  });
}

async function readJsonRequest(request) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of request) {
    bytes += chunk.length;
    if (bytes > 8 * 1024 * 1024) throw new Error('loopback request body exceeded the QA limit');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

function turnIsOpen(session) {
  let open = false;
  for (const event of session.snapshotEvents()) {
    if (event.type === 'turn/start') open = true;
    else if (event.type === 'turn/end') open = false;
  }
  return open;
}

function approvalAudit(session, fromSeq) {
  return session.snapshotEvents(fromSeq)
    .filter(event => event.type === 'approval/asked' || event.type === 'approval/decided')
    .map(event => event.type === 'approval/asked'
      ? { seq: event.seq, type: event.type, id: event.data.id, toolName: event.data.toolName, callId: event.data.callId, reason: event.data.reason }
      : { seq: event.seq, type: event.type, id: event.data.id, outcome: event.data.outcome });
}

function toolResultEvent(events, callId) {
  return callId && events.find(event => event.type === 'tool/result' && event.data.message?.toolCallId === callId);
}

function toolResultValue(event) {
  const text = event?.data.message?.content?.find(block => block.type === 'text')?.text;
  if (typeof text !== 'string') return undefined;
  try { return JSON.parse(text); } catch { return { raw: text }; }
}

export function evaluateAgentPlanEvidence(events, plan) {
  const profileResult = toolResultEvent(events, plan.profileCallId);
  const actionResult = toolResultEvent(events, plan.actionCallId);
  const actionAsked = events.find(event => event.type === 'approval/asked'
    && event.data.callId === plan.actionCallId && event.data.toolName === TOOL_FOR_ACTION[plan.toolAction]);
  const actionDecision = actionAsked && events.find(event => event.type === 'approval/decided' && event.data.id === actionAsked.data.id);
  const nativeToolResult = toolResultValue(actionResult);
  const missingEvidence = [];
  if (!profileResult) missingEvidence.push('vtsuite_monitor_profiles tool/result');
  if (!actionResult) missingEvidence.push(`${TOOL_FOR_ACTION[plan.toolAction]} tool/result`);
  if (!actionAsked || !actionDecision) missingEvidence.push('matching approval/asked + approval/decided audit pair');
  const allowedButNotApplied = actionDecision?.data.outcome === 'allowed-once' && nativeToolResult?.status !== 'OK';
  return {
    status: missingEvidence.length || allowedButNotApplied ? 'FAIL' : 'SETTLED',
    missingEvidence,
    approvalOutcome: actionDecision?.data.outcome,
    nativeToolResult,
    allowedButNotApplied,
  };
}

export async function apply(ctx, config) {
  const root = path.resolve(config?.root ?? process.env.VTSUITE_MONITORING_QA_ROOT ?? '');
  if (root === path.parse(root).root || root === path.resolve('.') || !path.basename(root).toLowerCase().startsWith('qa-'))
    throw new Error('monitoring loopback QA requires an isolated qa-after root');
  const seedReportPath = path.join(root, 'report.json');
  const commandPath = path.join(root, 'agent-loopback-command.json');
  const reportPath = path.join(root, 'agent-loopback-report.json');
  const port = Number(config?.port ?? LOOPBACK_PORT);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('loopback port must be an integer from 1024 to 65535');
  const baseURL = `http://127.0.0.1:${port}/anthropic`;
  await mkdir(root, { recursive: true });
  const lifetime = new AbortController();
  const report = createAgentLoopbackReport(baseURL);
  let writes = Promise.resolve();
  const flush = () => {
    const content = JSON.stringify(report, null, 2);
    writes = writes.then(async () => {
      const temporary = `${reportPath}.tmp`;
      await writeFile(temporary, content, 'utf8');
      await rename(temporary, reportPath);
    });
    return writes;
  };
  const telemetry = ctx.vtsuiteTelemetry;
  const library = ctx.vtsuiteLibrary;
  const plans = new Map();
  const activePlansBySession = new Map();
  const seen = new Set();
  const pendingTasks = new Set();
  let credentialOwned = false;
  let server;
  let restoreFetch;

  const modelFor = slot => {
    if (!MODEL_SLOTS.has(slot)) throw new Error('model must be A or B');
    return report.models.find(model => model.slot === slot);
  };
  const currentAgent = async model => {
    const catalog = await library.catalog.load(lifetime.signal);
    const current = catalog.models.find(item => item.id === model.modelId);
    if (!current?.agentSessionId) throw new Error(`synthetic model ${model.slot} has no associated DSH Agent session`);
    const resolved = await ctx.sessionController.resolveAgent(current.agentSessionId);
    if (!resolved.agent || resolved.agent.id !== current.agentSessionId) throw new Error(`Agent session for model ${model.slot} is no longer live`);
    const session = ctx.sessions.get(resolved.agent.id);
    if (!session) throw new Error(`session log for model ${model.slot} is unavailable`);
    return { agent: resolved.agent, session, catalog, current };
  };
  const native = (agentId, modelId, operation, args = {}, signal = lifetime.signal) =>
    telemetry.forAgent(`tm.${operation}`, { ...args, modelId }, agentId, signal);
  const snapshot = async (agentId, model) => {
    const [listing, workspace] = await Promise.all([
      native(agentId, model.modelId, 'monitor.list'),
      native(agentId, model.modelId, 'monitor.workspace'),
    ]);
    const profile = listing.profiles?.find(value => value.profile_id === PROFILE_ID);
    const session = workspace.sessions?.find(value => value.profileId === PROFILE_ID);
    return {
      modelId: model.modelId,
      profileId: PROFILE_ID,
      binding: { resourceId: listing.binding?.resource_id, version: listing.binding?.version },
      profileState: profile?.runtime?.state ?? 'STOPPED',
      lastSessionId: profile?.runtime?.sessionId ?? '',
      activeSession: session ? { sessionId: session.sessionId, state: session.state, startedAt: session.startedAt } : null,
    };
  };
  const updatePending = () => {
    report.pending = [...plans.values()].filter(plan => ['QUEUED', 'AGENT_LOOP_RUNNING', 'PENDING_UI_APPROVAL'].includes(plan.status))
      .map(plan => ({ id: plan.id, model: plan.modelSlot, action: plan.toolAction, sessionId: plan.sessionId, approvalAsked: plan.approvalAsked ?? null }));
  };

  const installLoopbackOnlyProviderGuard = () => {
    const originalFetch = globalThis.fetch;
    const guardedFetch = (input, init = {}) => {
      const url = input instanceof URL ? input : new URL(typeof input === 'string' ? input : input.url);
      const inheritedHeaders = typeof input === 'object' && input !== null && 'headers' in input ? input.headers : undefined;
      const headers = new Headers(init.headers ?? inheritedHeaders);
      const modelRequest = headers.has('anthropic-version')
        || headers.has('x-api-key')
        || headers.has('x-dsh-auth-token')
        || /\/(?:v1\/messages|messages|chat\/completions|responses)$/i.test(url.pathname);
      const loopback = url.protocol === 'http:' && url.hostname === '127.0.0.1' && Number(url.port) === port;
      if (modelRequest && !loopback) {
        report.blockedExternalProviderAttempts++;
        void flush();
        throw new Error(`QA blocked external model request to ${url.origin}${url.pathname}; only ${baseURL}/v1/messages is allowed`);
      }
      return originalFetch(input, init);
    };
    globalThis.fetch = guardedFetch;
    return () => { if (globalThis.fetch === guardedFetch) globalThis.fetch = originalFetch; };
  };

  try {
    const seed = await waitForSeedReport(seedReportPath, lifetime.signal);
    let catalog = await library.catalog.load(lifetime.signal);
    for (const modelSlot of ['A', 'B']) {
      const seeded = seed.models.find(model => model.name === `合成型号 ${modelSlot}`);
      let model = seeded && catalog.models.find(item => item.id === seeded.id);
      if (!model) throw new Error(`seeded synthetic model ${modelSlot} is missing from the Catalog`);
      if (!catalog.sources.some(source => source.modelId === model.id && source.resourceKind === 'tm_protocol'))
        throw new Error(`synthetic model ${modelSlot} has no registered TM protocol directory`);
      if (!model.agentSessionId) {
        const created = await ctx.vtsuiteLibraryUi.request('agent_session', { modelId: model.id, createNew: true }, lifetime.signal);
        if (created.status !== 'OK' || typeof created.sessionId !== 'string')
          throw new Error(`cannot create a DSH Agent session for synthetic model ${modelSlot}: ${created.message ?? created.status}`);
        catalog = await library.catalog.load(lifetime.signal);
        model = catalog.models.find(item => item.id === model.id);
      }
      if (!model?.agentSessionId) throw new Error(`synthetic model ${modelSlot} has no DSH Agent session`);
      const resolved = await ctx.sessionController.resolveAgent(model.agentSessionId);
      if (!resolved.agent) throw new Error(`Agent session for synthetic model ${modelSlot} is not live`);
      report.models.push({ slot: modelSlot, modelId: model.id, name: model.name, agentSessionId: model.agentSessionId });
    }

    const existingCredential = await ctx.credentials.resolve(LOOPBACK_CREDENTIAL_REF);
    if (existingCredential && existingCredential.value !== LOOPBACK_KEY)
      throw new Error(`credential ${LOOPBACK_CREDENTIAL_REF} already exists with a different value; refusing to overwrite it`);
    if (!existingCredential) {
      await ctx.credentials.set(LOOPBACK_CREDENTIAL_REF, LOOPBACK_KEY);
      credentialOwned = true;
    }

    server = createMessagesServer({
      getPlan: request => activePlansBySession.get(String(request.headers['x-deepseek-harness-session-id'] ?? '')),
      report, flush, loopbackKey: LOOPBACK_KEY,
    });
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, '127.0.0.1', () => {
        server.removeListener('error', reject);
        resolve();
      });
    });
    restoreFetch = installLoopbackOnlyProviderGuard();
    const catalogued = await ctx.llm.listModels('deepseek-official');
    if (!catalogued.some(model => model.id === LOOPBACK_MODEL))
      throw new Error(`loopback model ${LOOPBACK_MODEL} is not configured in the QA-only provider profile`);
    report.status = 'READY';
    report.endpoint = { host: '127.0.0.1', port, path: '/anthropic/v1/messages' };
    report.localCredential = { reference: LOOPBACK_CREDENTIAL_REF, marker: 'synthetic-only-not-a-user-credential', valueLogged: false };
    await flush();
  } catch (error) {
    report.status = 'FAIL';
    report.error = error instanceof Error ? error.message : String(error);
    restoreFetch?.();
    if (server) await new Promise(resolve => server.close(resolve));
    if (credentialOwned) await ctx.credentials.unset(LOOPBACK_CREDENTIAL_REF).catch(() => {});
    await flush();
    return;
  }

  async function runLoopbackCommand(command) {
    const model = report.models.find(item => item.slot === command.model);
    if (!model) throw new Error('model must be A or B');
    const toolName = TOOL_FOR_ACTION[command.toolAction];
    if (!toolName) throw new Error('toolAction must be start, pause, stop, or clear_display');
    const actor = await currentAgent(model);
    if (activePlansBySession.has(actor.agent.id)) throw new Error(`Agent session for model ${model.slot} already has a loopback plan`);
    const before = await telemetry.forAgent('tm.monitor.workspace', { modelId: model.modelId }, actor.agent.id, lifetime.signal);
    const activeSession = before.sessions?.find(value => value.profileId === PROFILE_ID);
    if (['pause', 'stop'].includes(command.toolAction) && !activeSession)
      throw new Error(`${command.toolAction} requires qa-primary to be RUNNING or PAUSED`);
    if (command.toolAction === 'start' && activeSession)
      throw new Error('start requires qa-primary to be STOPPED');
    const existing = actor.session.snapshotEvents().reduce((open, event) => event.type === 'turn/start' ? true : event.type === 'turn/end' ? false : open, false);
    if (existing) throw new Error('the QA Agent already has an active turn');
    const selection = await ctx.sessionController.selectModel({ sessionId: actor.agent.id, provider: 'deepseek-official', model: LOOPBACK_MODEL, reasoningEffort: 'off' });
    const plan = {
      id: command.id,
      model,
      agent: actor.agent,
      session: actor.session,
      sessionId: actor.agent.id,
      toolAction: command.toolAction,
      before,
      activeSessionId: activeSession?.sessionId ?? '',
      selectedModel: selection.selected,
      providerStep: 0,
      loopbackRequests: 0,
      profileCallId: null,
      actionCallId: null,
      status: 'QUEUED',
      fromSeq: actor.session.seq,
      approvalAsked: null,
    };
    plans.set(plan.id, plan);
    activePlansBySession.set(plan.sessionId, plan);
    report.plans.push({ id: plan.id, model: model.slot, action: plan.toolAction, profileId: PROFILE_ID, status: plan.status, before, selectedModel: selection.selected });
    updatePending();
    await flush();
    const promptRequestId = randomUUID();
    try {
      await ctx.sessionController.prompt({
        requestId: promptRequestId,
        sessionId: actor.agent.id,
        mode: 'queue',
        content: [{ type: 'text', text: `QA local loopback plan ${plan.id}: inspect the current monitoring profiles, then perform ${plan.toolAction} on the fixed synthetic profile ${PROFILE_ID}. This is a synthetic local test; do not use any device.` }],
        clientTimeZone: 'UTC',
      }, lifetime.signal);
    } catch (error) {
      activePlansBySession.delete(plan.sessionId);
      plan.status = 'FAIL';
      const failedPlan = report.plans.find(value => value.id === plan.id);
      Object.assign(failedPlan, { status: 'FAIL', failure: error instanceof Error ? error.message : String(error), failedAt: new Date().toISOString() });
      updatePending();
      await flush();
      throw error;
    }
    plan.status = 'AGENT_LOOP_RUNNING';
    const reportPlan = report.plans.find(value => value.id === plan.id);
    Object.assign(reportPlan, { status: plan.status, promptRequestId, acceptedAt: new Date().toISOString() });
    updatePending();
    await flush();
    void watchPlan(plan, reportPlan);
  }

  async function watchPlan(plan, reportPlan) {
    const deadline = Date.now() + 180000;
    let turnNumber;
    let reportedPending = false;
    while (!lifetime.signal.aborted && Date.now() < deadline) {
      const events = plan.session.snapshotEvents(plan.fromSeq);
      const turnStart = events.find(event => event.type === 'turn/start');
      if (turnNumber === undefined && turnStart) turnNumber = turnStart.data.turn;
      const approval = events.find(event => event.type === 'approval/asked' && event.data.toolName === TOOL_FOR_ACTION[plan.toolAction]);
      if (approval && !reportedPending) {
        plan.approvalAsked = { id: approval.data.id, seq: approval.seq, toolName: approval.data.toolName, callId: approval.data.callId, reason: approval.data.reason };
        plan.status = 'PENDING_UI_APPROVAL';
        Object.assign(reportPlan, { status: plan.status, approvalAsked: plan.approvalAsked });
        updatePending();
        await flush();
        reportedPending = true;
      }
      const turnEnd = turnNumber !== undefined && events.find(event => event.type === 'turn/end' && event.data.turn === turnNumber);
      if (turnEnd) {
        const after = await telemetry.forAgent('tm.monitor.workspace', { modelId: plan.model.modelId }, plan.agent.id, lifetime.signal).catch(error => ({ error: error instanceof Error ? error.message : String(error) }));
        const audit = events.filter(event => event.type === 'approval/asked' || event.type === 'approval/decided')
          .map(event => event.type === 'approval/asked'
            ? { seq: event.seq, type: event.type, id: event.data.id, toolName: event.data.toolName, callId: event.data.callId, reason: event.data.reason }
            : { seq: event.seq, type: event.type, id: event.data.id, outcome: event.data.outcome });
        const toolCalls = events.filter(event => event.type === 'assistant/attempt' || event.type === 'tool/result')
          .map(event => ({ seq: event.seq, type: event.type, data: event.data }));
        const evidence = evaluateAgentPlanEvidence(events, plan);
        plan.status = evidence.status;
        Object.assign(reportPlan, {
          status: plan.status,
          settledAt: new Date().toISOString(),
          after,
          audit,
          toolEvents: toolCalls,
          actualToolResult: evidence.nativeToolResult,
          approvalOutcome: evidence.approvalOutcome,
          turnEnd: { seq: turnEnd.seq, reason: turnEnd.data.reason },
          ...(evidence.missingEvidence.length ? { failure: 'Missing expected Agent/Tool/approval evidence: ' + evidence.missingEvidence.join(', ') } : {}),
          ...(evidence.allowedButNotApplied ? { failure: 'The user approved the operation but the Native Tool did not return status OK.' } : {}),
        });
        if (activePlansBySession.get(plan.sessionId) === plan) activePlansBySession.delete(plan.sessionId);
        updatePending();
        await flush();
        return;
      }
      await wait(40);
    }
    if (activePlansBySession.get(plan.sessionId) === plan) activePlansBySession.delete(plan.sessionId);
    plan.status = 'TIMED_OUT';
    Object.assign(reportPlan, { status: plan.status, timedOutAt: new Date().toISOString() });
    updatePending();
    await flush();
  }

  async function mutate(command) {
    if (!MUTATIONS.has(command.action)) throw new Error('mutation must be protocol_version or external_start_stop');
    const model = report.models.find(item => item.slot === command.model);
    if (!model) throw new Error('model must be A or B');
    const actor = await currentAgent(model);
    const before = await telemetry.forAgent('tm.monitor.workspace', { modelId: model.modelId }, actor.agent.id, lifetime.signal);
    const record = { id: command.id, model: model.slot, action: command.action, status: 'RUNNING', before, startedAt: new Date().toISOString() };
    report.mutations.push(record);
    await flush();
    if (command.action === 'external_start_stop') {
      if (before.sessions?.some(value => value.profileId === PROFILE_ID))
        await telemetry.forAgent('tm.monitor.stop', { modelId: model.modelId, profileId: PROFILE_ID }, actor.agent.id, lifetime.signal);
      await telemetry.forAgent('tm.monitor.start', { modelId: model.modelId, profileId: PROFILE_ID }, actor.agent.id, lifetime.signal);
      record.result = await telemetry.forAgent('tm.monitor.stop', { modelId: model.modelId, profileId: PROFILE_ID }, actor.agent.id, lifetime.signal);
    } else {
      const catalog = await library.catalog.load(lifetime.signal);
      const source = catalog.sources.find(value => value.modelId === model.modelId && value.resourceKind === 'tm_protocol');
      if (!source) throw new Error('synthetic TM protocol directory is missing');
      const protocol = { schemaVersion: '2.0', protocolId: `qa-loopback-variant-${command.id}`, protocolName: `QA loopback variant ${command.id}`, telemetry: [
        { id: 'V_A', name: '母线电压 A', dataType: 'Float64', streamPosition: 0, declaredLength: 8, unit: 'V' },
        { id: 'V_B', name: '母线电压 B', dataType: 'Float64', streamPosition: 8, declaredLength: 8, unit: 'V' },
      ] };
      const set = { documentType: 'vtm.protocol-set', schemaVersion: '1.0', protocolSetId: `qa-loopback-set-${command.id}`, protocolSetName: `QA loopback variant ${command.id}`, sources: [{ sourceId: 'synthetic', groupName: 'Synthetic', channel: 'onboard', originalFilename: 'synthetic.json', protocol }] };
      record.result = await telemetry.forAgent('tm.protocol.create', { modelId: model.modelId, protocol: set, saveTo: { sourceId: source.id, relativePath: `qa-loopback-variant-${command.id}.json` }, activate: true }, actor.agent.id, lifetime.signal);
    }
    record.after = await telemetry.forAgent('tm.monitor.workspace', { modelId: model.modelId }, actor.agent.id, lifetime.signal);
    record.status = 'SETTLED';
    record.settledAt = new Date().toISOString();
    await flush();
  }

  async function dispatch(command) {
    if (!command || !safeId(command.id) || seen.has(command.id)) return;
    seen.add(command.id);
    if (command.action === 'cancel') {
      const plan = plans.get(command.targetId);
      if (!plan || plan.status === 'SETTLED' || plan.status === 'TIMED_OUT') throw new Error('cancel target must be a running loopback plan id');
      const result = await ctx.sessionController.cancel({ sessionId: plan.sessionId }, lifetime.signal);
      report.commands.push({ id: command.id, action: 'cancel', targetId: command.targetId, status: 'SETTLED', result, at: new Date().toISOString() });
      await flush();
      return;
    }
    if (command.action === 'loopback') {
      if (!safeId(command.id) || !TOOL_FOR_ACTION[command.toolAction]) throw new Error('loopback command requires a fixed toolAction: start/pause/stop/clear_display');
      await runLoopbackCommand(command);
      return;
    }
    if (command.action === 'protocol_version' || command.action === 'external_start_stop') {
      await mutate(command);
      return;
    }
    report.commands.push({ id: command.id, action: command.action, status: 'ERROR', error: 'unsupported QA action' });
    await flush();
  }

  let polling = false;
  const poller = setInterval(async () => {
    if (polling || lifetime.signal.aborted) return;
    polling = true;
    try {
      const command = JSON.parse(await readFile(commandPath, 'utf8'));
      if (command.id && !seen.has(command.id)) {
        const task = dispatch(command);
        pendingTasks.add(task);
        task.catch(async error => {
          report.commands.push({ id: command.id, action: command.action, status: 'ERROR', error: error instanceof Error ? error.message : String(error) });
          await flush();
        }).finally(() => pendingTasks.delete(task));
      }
    } catch (error) {
      if (error?.code !== 'ENOENT' && !(error instanceof SyntaxError)) {
        report.lastCommandError = error instanceof Error ? error.message : String(error);
        await flush();
      }
    } finally { polling = false; }
  }, 100);
  ctx.effect(() => async () => {
    clearInterval(poller);
    for (const plan of activePlansBySession.values())
      await ctx.sessionController.cancel({ sessionId: plan.sessionId }, new AbortController().signal).catch(() => {});
    lifetime.abort(new Error('loopback QA overlay disposed'));
    await Promise.allSettled([...pendingTasks]);
    await new Promise(resolve => server.close(resolve));
    restoreFetch?.();
    if (credentialOwned) await ctx.credentials.unset(LOOPBACK_CREDENTIAL_REF).catch(() => {});
    report.status = 'STOPPED';
    await flush();
  });
}
