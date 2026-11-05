// Test-only Desktop overlay. Load only in an isolated DSH QA profile.
// It invokes the registered Agent tools through DSH ToolRuntime; no model request is made.
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';

export const name = 'monitoring-approval-qa';
export const inject = ['vtsuiteLibrary', 'vtsuiteLibraryUi', 'vtsuiteTelemetry', 'tools', 'sessionController', 'sessions'];

const FIXED_PROFILE_ID = 'qa-primary';
const TOOL_BY_ACTION = Object.freeze({
  start: 'vtsuite_monitor_start',
  pause: 'vtsuite_monitor_pause',
  stop: 'vtsuite_monitor_stop',
  clear_display: 'vtsuite_monitor_clear_display',
});
const MODEL_SLOTS = new Set(['A', 'B']);
const MUTATIONS = new Set(['protocol_version', 'external_start_stop']);
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const safeId = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(value);

function failReport(report, error) {
  report.status = 'FAIL';
  report.error = error instanceof Error ? error.message : String(error);
}

function activeTurn(session) {
  let open = null;
  for (const event of session.snapshotEvents()) {
    if (event.type === 'turn/start') open = event.data.turn;
    else if (event.type === 'turn/end') open = null;
  }
  return open;
}

function approvalAudit(session, fromSeq, callId) {
  const events = session.snapshotEvents(fromSeq);
  const asked = events.find(event => event.type === 'approval/asked' && event.data.callId === callId);
  const decision = asked && events.find(event => event.type === 'approval/decided' && event.data.id === asked.data.id);
  return {
    asked: asked ? { id: asked.data.id, toolName: asked.data.toolName, callId: asked.data.callId, seq: asked.seq } : null,
    decided: decision ? { id: decision.data.id, outcome: decision.data.outcome, seq: decision.seq } : null,
  };
}

export async function apply(ctx, config) {
  const root = path.resolve(config?.root ?? process.env.VTSUITE_MONITORING_QA_ROOT ?? '');
  if (root === path.parse(root).root || root === path.resolve('.')) {
    throw new Error('monitoring approval QA requires a dedicated isolated root directory');
  }
  const seedReportPath = path.join(root, 'report.json');
  const commandPath = path.join(root, 'approval-command.json');
  const reportPath = path.join(root, 'approval-report.json');
  await mkdir(root, { recursive: true });
  const telemetry = ctx.vtsuiteTelemetry;
  const library = ctx.vtsuiteLibrary;
  const lifetime = new AbortController();
  const inFlight = new Map();
  const activeTasks = new Set();
  const seenCommands = new Set();
  const report = {
    schemaVersion: 1,
    status: 'INITIALIZING',
    syntheticOnly: true,
    llmRequests: 0,
    deviceConnections: 0,
    profileId: FIXED_PROFILE_ID,
    models: [],
    pending: [],
    commands: [],
  };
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
  const commandRecord = (id, action, modelSlot) => {
    let entry = report.commands.find(command => command.id === id);
    if (!entry) {
      entry = { id, action, model: modelSlot, status: 'RUNNING', startedAt: new Date().toISOString() };
      report.commands.push(entry);
    }
    return entry;
  };

  try {
    const seed = JSON.parse(await readFile(seedReportPath, 'utf8'));
    if (seed.status !== 'READY' || !Array.isArray(seed.models))
      throw new Error('monitoring seed report is not READY');
    let catalog = await library.catalog.load(lifetime.signal);
    for (const modelSlot of ['A', 'B']) {
      const seeded = seed.models.find(model => model.name === `合成型号 ${modelSlot}`);
      let model = seeded && catalog.models.find(item => item.id === seeded.id);
      if (!model) throw new Error(`seeded synthetic model ${modelSlot} is missing from the Catalog`);
      if (!catalog.sources.some(source => source.modelId === model.id && source.resourceKind === 'tm_protocol'))
        throw new Error(`synthetic model ${modelSlot} has no registered TM protocol directory`);
      let resolved;
      if (model.agentSessionId) {
        try { resolved = await ctx.sessionController.resolveAgent(model.agentSessionId); } catch { resolved = undefined; }
      }
      if (!resolved?.agent) {
        const created = await ctx.vtsuiteLibraryUi.request('agent_session', { modelId: model.id, createNew: true }, lifetime.signal);
        if (created.status !== 'OK' || typeof created.sessionId !== 'string')
          throw new Error(`cannot create a synthetic DSH Agent session for model ${modelSlot}: ${created.message ?? created.status}`);
        const refreshed = await library.catalog.load(lifetime.signal);
        catalog = refreshed;
        model = refreshed.models.find(item => item.id === model.id);
        if (!model) throw new Error(`synthetic model ${modelSlot} disappeared while binding its DSH session`);
        resolved = await ctx.sessionController.resolveAgent(created.sessionId);
      }
      if (!resolved?.agent) throw new Error(`DSH Agent session for model ${modelSlot} is not live`);
      report.models.push({ slot: modelSlot, modelId: model.id, name: model.name, agentSessionId: resolved.agent.id });
    }
    for (const model of report.models) {
      const current = catalog.models.find(value => value.id === model.modelId);
      if (!current?.agentSessionId) throw new Error(`synthetic model ${model.slot} has no associated DSH Agent session`);
      const resolved = await ctx.sessionController.resolveAgent(current.agentSessionId);
      if (!resolved.agent) throw new Error(`DSH Agent session for model ${model.slot} is not live`);
      const listing = await telemetry.forAgent('tm.monitor.list', { modelId: model.modelId }, resolved.agent.id, lifetime.signal);
      if (!listing.profiles?.some(profile => profile.profile_id === FIXED_PROFILE_ID))
        throw new Error(`fixed profile ${FIXED_PROFILE_ID} is missing on model ${model.slot}`);
      model.agentSessionId = current.agentSessionId;
    }
    report.status = 'READY';
    report.readyAt = new Date().toISOString();
    await flush();
  } catch (error) {
    failReport(report, error);
    await flush();
    return;
  }

  const modelFor = modelSlot => {
    if (!MODEL_SLOTS.has(modelSlot)) throw new Error('model must be A or B');
    return report.models.find(model => model.slot === modelSlot);
  };
  const currentAgent = async model => {
    const catalog = await library.catalog.load(lifetime.signal);
    const record = catalog.models.find(value => value.id === model.modelId);
    if (!record?.agentSessionId) throw new Error(`model ${model.slot} no longer has an Agent session`);
    const resolved = await ctx.sessionController.resolveAgent(record.agentSessionId);
    if (!resolved.agent || resolved.agent.id !== record.agentSessionId)
      throw new Error(`Agent session for model ${model.slot} changed or is no longer live`);
    const session = ctx.sessions.get(resolved.agent.id);
    if (!session) throw new Error(`session log for model ${model.slot} is unavailable`);
    return { agent: resolved.agent, session };
  };
  const native = (agentId, modelId, operation, args = {}, signal = lifetime.signal) =>
    telemetry.forAgent(`tm.${operation}`, { ...args, modelId }, agentId, signal);
  const snapshot = async (agentId, model) => {
    const [listing, workspace] = await Promise.all([
      native(agentId, model.modelId, 'monitor.list'),
      native(agentId, model.modelId, 'monitor.workspace'),
    ]);
    const profile = listing.profiles?.find(value => value.profile_id === FIXED_PROFILE_ID);
    const session = workspace.sessions?.find(value => value.profileId === FIXED_PROFILE_ID);
    return {
      modelId: model.modelId,
      profileId: FIXED_PROFILE_ID,
      binding: { resourceId: listing.binding?.resource_id, version: listing.binding?.version },
      profileState: profile?.runtime?.state ?? 'STOPPED',
      lastSessionId: profile?.runtime?.sessionId ?? '',
      activeSession: session ? { sessionId: session.sessionId, state: session.state, startedAt: session.startedAt } : null,
    };
  };
  const updatePending = () => {
    report.pending = [...inFlight.values()].map(item => ({
      id: item.id,
      action: item.action,
      model: item.model.slot,
      status: item.status,
      callId: item.callId,
      toolName: item.toolName,
      before: item.before,
      approvalAsked: item.approvalAsked,
    }));
  };

  async function runToolCommand(command) {
    const model = modelFor(command.model);
    const { agent, session } = await currentAgent(model);
    const toolName = TOOL_BY_ACTION[command.action];
    if (!toolName) throw new Error('tool action must be start, pause, stop, or clear_display');
    if (!ctx.tools.get(toolName, agent)) throw new Error(`registered DSH tool ${toolName} is not visible to the QA Agent`);
    const before = await snapshot(agent.id, model);
    const beforeSession = activeTurn(session);
    if (beforeSession !== null)
      throw new Error(`Agent session ${agent.id} already has open turn ${beforeSession}; refusing to nest QA execution`);
    const nextTurn = session.snapshotEvents()
      .filter(event => event.type === 'turn/start')
      .reduce((largest, event) => Math.max(largest, Number(event.data.turn) || 0), 0) + 1;
    const controller = new AbortController();
    const callId = `qa-monitor-approval-${command.id}`;
    const record = commandRecord(command.id, command.action, model.slot);
    Object.assign(record, { toolName, callId, before, status: 'WAITING_FOR_TOOL', sessionId: agent.id });
    inFlight.set(command.id, {
      id: command.id, action: command.action, model, callId, toolName, before,
      approvalAsked: null, status: 'WAITING_FOR_TOOL', controller,
    });
    updatePending();
    await flush();

    const operationArgs = { modelId: model.modelId, ...(toolName === TOOL_BY_ACTION.clear_display ? {} : { profileId: FIXED_PROFILE_ID }) };
    if (['pause', 'stop'].includes(command.action)) {
      const active = before.activeSession;
      if (!active) throw new Error(`${command.action} requires an active qa-primary session`);
      operationArgs.sessionId = active.sessionId;
    }
    session.append('turn/start', { turn: nextTurn });
    const fromSeq = session.seq;
    let completed;
    try {
      const execution = ctx.tools.execute({ name: toolName, arguments: operationArgs, signal: controller.signal, callId, agent });
      let settled = false;
      const completion = execution.then(
        value => { settled = true; return { ok: true, value }; },
        error => { settled = true; return { ok: false, error }; },
      );
      let asked = null;
      const deadline = Date.now() + 10000;
      while (!asked && !settled && Date.now() < deadline) {
        asked = session.snapshotEvents(fromSeq).find(event => event.type === 'approval/asked' && event.data.callId === callId) ?? null;
        if (!asked) await wait(20);
      }
      const pending = inFlight.get(command.id);
      if (pending && asked) {
        pending.status = 'PENDING_UI_APPROVAL';
        pending.approvalAsked = { id: asked.data.id, seq: asked.seq, reason: asked.data.reason };
        Object.assign(record, { status: pending.status, approvalAsked: pending.approvalAsked });
        updatePending();
        await flush();
      } else if (!asked && !settled) {
        controller.abort(new Error('QA timed out waiting for the real DSH approval/request event'));
      }
      completed = await completion;
      let result;
      if (completed.ok) result = { isError: completed.value.isError, value: completed.value.isError ? undefined : completed.value.value, error: completed.value.isError ? completed.value.error : undefined };
      else result = { isError: true, error: completed.error instanceof Error ? completed.error.message : String(completed.error) };
      const after = await snapshot(agent.id, model).catch(error => ({ error: error instanceof Error ? error.message : String(error) }));
      const audit = approvalAudit(session, fromSeq, callId);
      Object.assign(record, { status: completed.ok ? 'SETTLED' : 'ERROR', settledAt: new Date().toISOString(), result, after, audit });
    } finally {
      const end = completed?.ok
        ? { kind: 'completed' }
        : { kind: 'error', error: { message: completed?.error instanceof Error ? completed.error.message : 'QA ToolRuntime execution failed', code: 'QA_TOOL_ERROR' } };
      session.append('turn/end', { turn: nextTurn, reason: end });
      inFlight.delete(command.id);
      updatePending();
      await flush();
    }
  }

  async function runMutation(command) {
    if (!MUTATIONS.has(command.action)) throw new Error('mutation must be protocol_version or external_start_stop');
    const model = modelFor(command.model);
    const { agent } = await currentAgent(model);
    const record = commandRecord(command.id, command.action, model.slot);
    const before = await snapshot(agent.id, model);
    Object.assign(record, { before, status: 'MUTATING' });
    await flush();
    let result;
    if (command.action === 'external_start_stop') {
      if (before.activeSession) await native(agent.id, model.modelId, 'monitor.stop', { profileId: FIXED_PROFILE_ID });
      await native(agent.id, model.modelId, 'monitor.start', { profileId: FIXED_PROFILE_ID });
      await native(agent.id, model.modelId, 'monitor.stop', { profileId: FIXED_PROFILE_ID });
      result = { status: 'OK', mutation: 'synthetic start-stop completed' };
    } else {
      const catalog = await library.catalog.load(lifetime.signal);
      const source = catalog.sources.find(value => value.modelId === model.modelId && value.resourceKind === 'tm_protocol');
      if (!source) throw new Error(`model ${model.slot} has no registered TM protocol directory`);
      const protocol = {
        schemaVersion: '2.0',
        protocolId: `qa-approval-variant-${command.id}`,
        protocolName: `合成审批版本 ${command.id}`,
        telemetry: [
          { id: 'V_A', name: '母线电压 A', dataType: 'Float64', streamPosition: 0, declaredLength: 8, unit: 'V' },
          { id: 'V_B', name: '母线电压 B', dataType: 'Float64', streamPosition: 8, declaredLength: 8, unit: 'V' },
        ],
      };
      const protocolSet = {
        documentType: 'vtm.protocol-set', schemaVersion: '1.0',
        protocolSetId: `qa-approval-set-${command.id}`,
        protocolSetName: `合成审批协议集 ${command.id}`,
        sources: [{ sourceId: 'synthetic', groupName: '合成遥测', channel: 'onboard', originalFilename: 'synthetic.json', protocol }],
      };
      result = await native(agent.id, model.modelId, 'protocol.create', {
        protocol: protocolSet,
        saveTo: { sourceId: source.id, relativePath: `qa-approval-variant-${command.id}.json` },
        activate: true,
      });
    }
    Object.assign(record, { status: 'SETTLED', settledAt: new Date().toISOString(), result, after: await snapshot(agent.id, model) });
    await flush();
  }

  async function dispatch(command) {
    if (!command || !safeId(command.id) || seenCommands.has(command.id)) return;
    seenCommands.add(command.id);
    if (command.action === 'cancel') {
      if (!safeId(command.targetId)) throw new Error('cancel requires targetId of a pending command');
      const pending = inFlight.get(command.targetId);
      if (!pending) throw new Error('targetId is not pending');
      pending.controller.abort(new Error('QA requested approval withdrawal'));
      const record = commandRecord(command.id, 'cancel', pending.model.slot);
      Object.assign(record, { status: 'SETTLED', result: { status: 'CANCEL_REQUESTED', targetId: command.targetId } });
      await flush();
      return;
    }
    const record = commandRecord(command.id, command.action, command.model);
    try {
      if (!MODEL_SLOTS.has(command.model)) throw new Error('model must be A or B');
      if (Object.hasOwn(TOOL_BY_ACTION, command.action)) await runToolCommand(command);
      else await runMutation(command);
    } catch (error) {
      Object.assign(record, { status: 'ERROR', settledAt: new Date().toISOString(), error: error instanceof Error ? error.message : String(error) });
      inFlight.delete(command.id);
      updatePending();
      await flush();
    }
  }

  let polling = false;
  const timer = setInterval(async () => {
    if (polling || lifetime.signal.aborted) return;
    polling = true;
    try {
      const command = JSON.parse(await readFile(commandPath, 'utf8'));
      if (command.id && !seenCommands.has(command.id)) {
        const task = dispatch(command);
        activeTasks.add(task);
        task.catch(error => { report.lastCommandError = error instanceof Error ? error.message : String(error); return flush(); })
          .finally(() => activeTasks.delete(task));
      }
    } catch (error) {
      if (error?.code !== 'ENOENT' && !(error instanceof SyntaxError)) {
        report.lastPollError = error instanceof Error ? error.message : String(error);
        await flush();
      }
    } finally { polling = false; }
  }, 100);
  ctx.effect(() => async () => {
    clearInterval(timer);
    lifetime.abort(new Error('QA overlay disposed'));
    for (const pending of inFlight.values()) pending.controller.abort(new Error('QA overlay disposed'));
    await Promise.allSettled([...activeTasks]);
    updatePending();
    report.status = 'STOPPED';
    await flush();
  });
}
